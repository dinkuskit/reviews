import test from "node:test";
import assert from "node:assert/strict";
import { BRIDGE_LIMIT, bridgeMeter, plugin, store } from "./store.mjs";

const DAY = 86_400_000;
// Workers Free allows 50 D1 queries in one invocation. Each plugin storage call is one query.
const FREE_QUERIES = 50;
const run = ctx => plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: new Date().toISOString() }, ctx);

/** The id version 0.1.0 stores for one product of one order: the leading hex of SHA-256(`[orderId, productId]`). */
const reviewIdOf = async (orderId, productId) => Buffer.from(
  await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([orderId, productId]))),
).toString("hex").slice(0, 32);

const linesOf = (prefix, count) => Array.from({ length: count }, (_, index) => {
  const productId = `${prefix}-${String(index + 1).padStart(2, "0")}`;
  return { productId, productName: `Item ${productId}` };
});

/** A shipment and its one review, in the shape version 0.1.0 already kept. Nothing here is written by the candidate. */
async function plant(ctx, id, orderId, email, lines, askedAt) {
  const asked = Date.parse(askedAt);
  await ctx.storage.shipped.put(id, {
    orderId, email, name: "Sam Taylor", lines,
    shippedAt: new Date(asked - 14 * DAY).toISOString(),
    state: "asked", receivedAt: new Date(asked - 14 * DAY).toISOString(),
    askedAt, key: "ab".repeat(32), tries: 1,
  });
  const [reviewed] = lines;
  await ctx.storage.reviews.put(await reviewIdOf(orderId, reviewed.productId), {
    productId: reviewed.productId, productName: reviewed.productName, stars: 5, body: "Kept.", name: "Sam T.",
    status: "published", createdAt: "2026-11-01T12:00:00.000Z", orderId,
  });
}

/** Two due orders: 50 products, then 7, each with the first product already reviewed. The larger order was asked first. */
async function dueOrders() {
  const ctx = store();
  const now = Date.now();
  const large = linesOf("large", 50);
  const small = linesOf("small", 7);
  await plant(ctx, "large", "order-large", "large@example.test", large, new Date(now - 8 * DAY).toISOString());
  await plant(ctx, "small", "order-small", "small@example.test", small, new Date(now - 7 * DAY - 60_000).toISOString());
  return { ctx, large, small };
}

/** Counts plugin storage calls and refuses the call that would pass the ceiling. */
function budget(ctx, limit) {
  let queries = 0;
  const wrap = collection => new Proxy(collection, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args) => {
        queries += 1;
        if (queries > limit) throw Object.assign(new Error(`storage query ${queries} refused`), { queries });
        return value.apply(target, args);
      };
    },
  });
  return {
    ctx: {
      ...ctx,
      storage: {
        reviews: wrap(ctx.storage.reviews), ratings: wrap(ctx.storage.ratings),
        shipped: wrap(ctx.storage.shipped), stops: wrap(ctx.storage.stops), refunds: wrap(ctx.storage.refunds),
      },
    },
    get queries() { return queries; },
    reset() { queries = 0; },
  };
}

const isReview = row => Boolean(row && row.productId && row.orderId && row.name && row.status && typeof row.stars === "number");

/**
 * The version 0.1.0 reminder pass: one storage read per product. The calls are the same ones the
 * hourly run made then (the waiting-order read, the asked-order read, each order, its stop, each
 * product, then the write), so the query count stays the one measured on that version.
 */
async function perProductPass(ctx) {
  await ctx.storage.shipped.query({ where: { state: "waiting" }, orderBy: { shippedAt: "asc" }, limit: 25 });
  const cutoff = Date.now() - 7 * DAY;
  const page = await ctx.storage.shipped.query({ where: { state: "asked" }, orderBy: { askedAt: "asc" }, limit: 25 });
  for (const { id } of page.items) {
    const stored = await ctx.storage.shipped.getVersioned(id);
    const order = stored?.value;
    if (!stored || !order || order.state !== "asked" || !order.askedAt) continue;
    if (!(Date.parse(order.askedAt) <= cutoff)) break;
    const late = Date.parse(order.askedAt) < cutoff - 30 * DAY;
    const open = [];
    if (!late && !(await ctx.storage.stops.get(order.email))) {
      for (const line of order.lines) {
        if (!isReview(await ctx.storage.reviews.get(await reviewIdOf(order.orderId, line.productId)))) open.push(line.productId);
      }
    }
    if (open.length === 0) {
      await ctx.storage.shipped.compareAndSet(id, stored.revision, { ...order, state: "settled" });
      continue;
    }
    await ctx.storage.shipped.compareAndSet(id, stored.revision, {
      ...order, state: "reminded", remindedAt: new Date().toISOString(), remindKey: "cd".repeat(32), remindTries: 1,
    });
    await ctx.email.send({ to: order.email, products: open });
  }
}

const remaining = lines => lines.slice(1).map(line => line.productId);
const linked = message => [...message.text.matchAll(/https:\/\/\S+/g)].map(found => found[0])
  .filter(url => !url.endsWith("&stop=1"))
  .map(url => new URL(url).searchParams.get("p"));

test("version 0.1.0 exceeds a 50-query storage budget on one 50-product order and sends no reminder", async () => {
  const openBudget = await dueOrders();
  const open = budget(openBudget.ctx, Number.POSITIVE_INFINITY);
  await perProductPass(open.ctx);
  assert.equal(open.queries, 65);
  assert.deepEqual(open.ctx.sent.map(message => message.products), [remaining(openBudget.large), remaining(openBudget.small)]);
  open.reset();
  await perProductPass(open.ctx);
  assert.equal(open.ctx.sent.length, 2);

  const cappedBudget = await dueOrders();
  const capped = budget(cappedBudget.ctx, FREE_QUERIES);
  await assert.rejects(perProductPass(capped.ctx), error => {
    assert.equal(error.queries, 51);
    return true;
  });
  assert.equal(capped.queries, 51);
  assert.equal(capped.ctx.sent.length, 0);
  assert.equal((await cappedBudget.ctx.storage.shipped.get("large")).state, "asked");
  assert.equal((await cappedBudget.ctx.storage.shipped.get("small")).state, "asked");
  capped.reset();
  await assert.rejects(perProductPass(capped.ctx), error => {
    assert.equal(error.queries, 51);
    return true;
  });
  assert.equal(capped.ctx.sent.length, 0);
  assert.equal((await cappedBudget.ctx.storage.shipped.get("large")).state, "asked");
  assert.equal((await cappedBudget.ctx.storage.shipped.get("small")).state, "asked");
});

test("the built plugin reminds a 50-product order and the order behind it inside a 50-query budget", async () => {
  const { ctx, large, small } = await dueOrders();
  const watched = budget(ctx, FREE_QUERIES);
  await run(watched.ctx);
  // The two reminder orders cost 14 reads/writes in total (including the refund check) with the primary queue reads.
  // Two reads check expired queues, and two bounded background reconciliation discovery reads use remaining bridge headroom.
  assert.equal(watched.queries, 18);
  assert.ok(watched.queries < FREE_QUERIES);
  assert.equal(ctx.sent.length, 2);
  assert.equal(ctx.sent[0].to, "large@example.test");
  assert.equal(ctx.sent[1].to, "small@example.test");
  assert.equal(ctx.sent[0].subject, "A reminder: how was your order from Camp Store?");
  assert.deepEqual(linked(ctx.sent[0]), remaining(large));
  assert.deepEqual(linked(ctx.sent[1]), remaining(small));
  assert.equal(linked(ctx.sent[0]).length, 49);
  assert.equal(linked(ctx.sent[1]).length, 6);
  const keptLarge = await ctx.storage.shipped.get("large");
  const keptSmall = await ctx.storage.shipped.get("small");
  assert.equal(keptLarge.state, "reminded");
  assert.equal(keptSmall.state, "reminded");
  assert.equal(keptLarge.orderId, "order-large");
  assert.equal(keptLarge.lines.length, 50);
  assert.equal(keptLarge.key, "ab".repeat(32));
  const review = await ctx.storage.reviews.get(await reviewIdOf("order-large", large[0].productId));
  assert.equal(review.body, "Kept.");
  assert.equal(review.orderId, "order-large");

  watched.reset();
  await run(watched.ctx);
  assert.equal(ctx.sent.length, 2);
  assert.equal((await ctx.storage.shipped.get("large")).state, "reminded");
  assert.equal((await ctx.storage.shipped.get("small")).state, "reminded");
});

const putWaiting = (ctx, id, shippedAt, over = {}) => ctx.storage.shipped.put(id, {
  orderId: `order-${id}`,
  shippedAt: new Date(shippedAt).toISOString(),
  email: `${id}@example.test`,
  name: "Sam Taylor",
  lines: [{ productId: "mug", productName: "Camp Mug" }],
  state: "waiting",
  receivedAt: new Date(shippedAt).toISOString(),
  ...over,
});

const putAsked = (ctx, id, askedAt, over = {}) => ctx.storage.shipped.put(id, {
  orderId: `order-${id}`,
  shippedAt: new Date(askedAt - 14 * DAY).toISOString(),
  email: `${id}@example.test`,
  name: "Sam Taylor",
  lines: [{ productId: "mug", productName: "Camp Mug" }],
  state: "asked",
  receivedAt: new Date(askedAt - 14 * DAY).toISOString(),
  askedAt: new Date(askedAt).toISOString(),
  key: "ab".repeat(32),
  tries: 1,
  ...over,
});

test("page 0 request backlog enforces REMIND_QUERY_RESERVE so due reminders are never starved", async () => {
  const ctx = store();
  const now = Date.now();
  // 20 due initial requests fit on page 0 (SCAN_PAGE_SIZE = 50), alongside 3 due reminders.
  for (let i = 0; i < 20; i++) {
    await putWaiting(ctx, `wait-${String(i).padStart(2, "0")}`, now - (20 - i) * 60_000 - 15 * DAY);
  }
  for (let i = 0; i < 3; i++) {
    await putAsked(ctx, `ask-${i}`, now - (3 - i) * 60_000 - 8 * DAY);
  }

  for (let tick = 1; tick <= 3; tick++) {
    const meter = bridgeMeter(ctx);
    await run(meter.ctx);
    assert.ok(meter.total <= BRIDGE_LIMIT, `tick ${tick} used ${meter.total} bridge calls`);
    const requestsSent = ctx.sent.filter(m => !m.subject.startsWith("A reminder:")).length;
    const remindersSent = ctx.sent.filter(m => m.subject.startsWith("A reminder:")).length;
    assert.equal(requestsSent, tick, `tick ${tick} admitted expected initial requests without starving reminders`);
    assert.equal(remindersSent, tick, `tick ${tick} sent 1 due reminder instead of being starved`);
  }

  // Once all 3 due reminders are sent, initial requests accelerate using the full budget.
  const tick4Meter = bridgeMeter(ctx);
  await run(tick4Meter.ctx);
  assert.ok(tick4Meter.total <= BRIDGE_LIMIT, `tick 4 used ${tick4Meter.total} bridge calls`);
  assert.equal(ctx.sent.filter(m => !m.subject.startsWith("A reminder:")).length, 6);
});

test("without due reminders or with headroom, initial requests make full forward progress under 30 bridge calls", async () => {
  // Case A: empty asked queue -> 3 requests on tick 1 and all 10 drained in 4 ticks.
  const noReminders = store();
  const now = Date.now();
  for (let i = 0; i < 10; i++) {
    await putWaiting(noReminders, `w-${i}`, now - (10 - i) * 60_000 - 15 * DAY);
  }
  const tick1 = bridgeMeter(noReminders);
  await run(tick1.ctx);
  assert.ok(tick1.total <= BRIDGE_LIMIT);
  assert.equal(noReminders.sent.length, 3);
  for (let tick = 2; tick <= 4; tick++) {
    const meter = bridgeMeter(noReminders);
    await run(meter.ctx);
    assert.ok(meter.total <= BRIDGE_LIMIT);
  }
  assert.equal(noReminders.sent.length, 10);

  // Case B: asked rows exist on page 0 but are still inside their 7-day wait -> full request progress.
  const futureReminders = store();
  for (let i = 0; i < 6; i++) {
    await putWaiting(futureReminders, `fw-${i}`, now - (6 - i) * 60_000 - 15 * DAY);
  }
  await putAsked(futureReminders, "future-ask", now - 2 * DAY);
  const fTick1 = bridgeMeter(futureReminders);
  await run(fTick1.ctx);
  assert.ok(fTick1.total <= BRIDGE_LIMIT);
  assert.equal(futureReminders.sent.length, 3);
  assert.equal(futureReminders.sent.some(m => m.subject.startsWith("A reminder:")), false);

  // Case C: plenty of headroom (1 due request + 1 due reminder) -> both send in one tick.
  const headroom = store();
  await putWaiting(headroom, "one-wait", now - 15 * DAY);
  await putAsked(headroom, "one-ask", now - 8 * DAY);
  const hMeter = bridgeMeter(headroom);
  await run(hMeter.ctx);
  assert.ok(hMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(
    headroom.sent.map(m => m.to),
    ["one-wait@example.test", "one-ask@example.test"],
  );
});

test("page-0 reserve preserves empty queues, partial pages, expired requests, and sender retries", async () => {
  // Empty queues stay quiet well within the bridge cap.
  const empty = store();
  const emptyMeter = bridgeMeter(empty);
  await run(emptyMeter.ctx);
  assert.ok(emptyMeter.total <= BRIDGE_LIMIT);
  assert.equal(empty.sent.length, 0);

  // Partial page with expired waiting row + due waiting row + due reminder.
  const partial = store();
  const now = Date.now();
  await putWaiting(partial, "expired-wait", now - 50 * DAY);
  await putWaiting(partial, "due-wait", now - 15 * DAY);
  await putAsked(partial, "due-ask", now - 8 * DAY);
  const pMeter = bridgeMeter(partial);
  await run(pMeter.ctx);
  assert.ok(pMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(partial.sent.map(m => m.to), ["due-wait@example.test", "due-ask@example.test"]);
  assert.equal((await partial.storage.shipped.get("expired-wait")).state, "missed");

  // Retry on page 0: first request fails handover and rolls back, yet due reminder still sends in tick 1.
  const retry = store();
  await putWaiting(retry, "retry-wait", now - 16 * DAY);
  await putWaiting(retry, "queued-wait", now - 15 * DAY);
  await putAsked(retry, "due-remind", now - 8 * DAY);
  const realSend = retry.email.send;
  let refusedOnce = false;
  retry.email.send = async message => {
    if (message.to === "retry-wait@example.test" && !refusedOnce) {
      refusedOnce = true;
      throw new Error("SMTP refused the message");
    }
    await realSend(message);
  };
  const rTick1 = bridgeMeter(retry);
  await run(rTick1.ctx);
  assert.ok(rTick1.total <= BRIDGE_LIMIT);
  assert.equal(refusedOnce, true);
  assert.equal((await retry.storage.shipped.get("retry-wait")).state, "waiting");
  assert.equal((await retry.storage.shipped.get("retry-wait")).tries, 1);
  assert.deepEqual(retry.sent.map(m => m.to), ["due-remind@example.test"]);

  const rTick2 = bridgeMeter(retry);
  await run(rTick2.ctx);
  assert.ok(rTick2.total <= BRIDGE_LIMIT);
  assert.equal((await retry.storage.shipped.get("retry-wait")).state, "asked");
  assert.equal((await retry.storage.shipped.get("retry-wait")).tries, 2);
  assert.deepEqual(retry.sent.map(m => m.to), ["due-remind@example.test", "retry-wait@example.test", "queued-wait@example.test"]);
});
