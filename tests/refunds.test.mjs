import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { bridgeMeter } from "./request-budget-fixture.mjs";
import { courier, review, shopper, staff, store } from "./store.mjs";

const DAY = 86_400_000;
const SHIPPED_BOOKMARK = "courier:after:dinkus-commerce:order.shipped";
const REFUNDED_BOOKMARK = "courier:after:dinkus-commerce:order.refunded";

const inbox = (ctx, input) => plugin.routes["courier/inbox"].handler(courier(input), ctx);
const deliverShipped = (ctx, items, after, next) =>
  inbox(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.shipped", items, after, next });
const deliverRefunded = (ctx, items, after, next) =>
  inbox(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.refunded", items, after, next });

const run = ctx => plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: new Date().toISOString() }, ctx);
const admin = (ctx, input = { type: "page_load" }) => plugin.routes.admin.handler(staff(input, 50), ctx);
const write = (ctx, input) => plugin.routes.write.handler({ input, request: { url: "", method: "POST", headers: {} } }, ctx);
const send = (ctx, input) => plugin.routes.send.handler({ input, request: { url: "", method: "POST", headers: {} } }, ctx);
const readPublic = async (ctx, name, url) => {
  const response = await plugin.routes[name].handler(shopper(url), ctx);
  assert.equal(response.status, 200);
  return JSON.parse(response.body.value);
};

let seq = 0;
const shippedItem = ({ orderId, email, test, days = 15, lines } = {}) => {
  seq += 1;
  const id = orderId ?? `order-${seq}`;
  const at = new Date(Date.now() - days * DAY).toISOString();
  const data = {
    orderId: id,
    shippedAt: at,
    email: email ?? `${id}@example.test`,
    name: "Sam Taylor",
    lines: lines ?? [{ productId: "mug", productName: "Camp Mug" }, { productId: "tent", productName: "Trail Tent" }],
  };
  if (test !== undefined) data.test = test;
  return { id: `${id}:shipment-1`, at, data };
};

const refundedItem = ({ orderId, minor = "2500", totalMinor = "2500", test, at, lines } = {}) => {
  seq += 1;
  const oid = orderId ?? `order-${seq}`;
  const when = at ?? new Date().toISOString();
  const data = {
    orderId: oid,
    number: seq,
    email: `${oid}@example.test`,
    name: "Sam Taylor",
    refunded: { currency: "USD", minor: String(minor) },
    total: { currency: "USD", minor: String(totalMinor) },
    lines: lines ?? [{ catalogItemId: "mug", name: "Camp Mug", options: "", quantity: 1 }],
  };
  if (test !== undefined) data.test = test;
  return { id: `${oid}:refunded:${minor}`, at: when, data };
};

const allLinks = message => [...message.text.matchAll(/https:\/\/\S+/g)].map(([href]) => new URL(href));
const reviewLinks = message => allLinks(message).filter(url => url.searchParams.has("p"));
const stopLink = message => allLinks(message).find(url => url.searchParams.has("stop"));
const fieldsOf = (url, extra = {}) => ({ ...Object.fromEntries(url.searchParams), ...extra });

test("wants subscribes to both shipped and refunded topics with independent bookmarks", async () => {
  const ctx = store();
  assert.deepEqual(await inbox(ctx, { op: "wants" }), {
    courier: 1,
    wants: [
      { from: "dinkus-commerce", topic: "order.shipped", after: null, limit: 25 },
      { from: "dinkus-commerce", topic: "order.refunded", after: null, limit: 25 },
    ],
  });
  assert.deepEqual(await deliverRefunded(ctx, [refundedItem({ orderId: "r-1" })], null, "ref-1"), {
    courier: 1,
    saved: 1,
    moved: true,
  });
  assert.deepEqual(await inbox(ctx, { op: "wants" }), {
    courier: 1,
    wants: [
      { from: "dinkus-commerce", topic: "order.shipped", after: null, limit: 25 },
      { from: "dinkus-commerce", topic: "order.refunded", after: "ref-1", limit: 25 },
    ],
  });
  assert.equal(await ctx.kv.get(SHIPPED_BOOKMARK), null);
  assert.equal(await ctx.kv.get(REFUNDED_BOOKMARK), "ref-1");
});

test("deliver order.refunded ignores TEST and malformed items, is idempotent, and stays within 30 bridge calls", async () => {
  const ctx = store();
  const batch = Array.from({ length: 25 }, (_, i) => refundedItem({ orderId: `batch-${i}`, minor: "1000", totalMinor: "2500", test: false }));
  const metered = bridgeMeter(ctx);
  assert.deepEqual(await deliverRefunded(metered.ctx, batch, null, "b-25"), { courier: 1, saved: 25, moved: true });
  assert.equal(metered.total, 27);
  assert.equal(await ctx.storage.refunds.count(), 25);

  // Repeat delivery and follow-up refund on the same orderId write nothing extra and stay idempotent.
  assert.deepEqual(
    await deliverRefunded(ctx, [
      refundedItem({ orderId: "batch-0", minor: "2500", totalMinor: "2500" }),
      refundedItem({ orderId: "test-1", test: true }),
      refundedItem({ orderId: "zero-1", minor: "0" }),
      { id: "bad-missing-refunded", at: new Date().toISOString(), data: { orderId: "missing-refunded-order" } },
      { id: "bad-empty-refund", at: new Date().toISOString(), data: { orderId: "empty-refund-order", refunded: {} } },
      { id: "bad-missing-minor", at: new Date().toISOString(), data: { orderId: "missing-minor-order", refunded: { currency: "USD" } } },
      { id: "bad-no-order", at: new Date().toISOString(), data: { email: "a@example.test" } },
      { id: "bad-date", at: "never", data: { orderId: "bad-date-order" } },
    ], "b-25", "b-30"),
    { courier: 1, saved: 0, moved: true },
  );
  assert.equal(await ctx.storage.refunds.count(), 25);
  assert.equal(await ctx.storage.refunds.get("test-1"), null);
  assert.equal(await ctx.storage.refunds.get("zero-1"), null);
  assert.equal(await ctx.storage.refunds.get("missing-refunded-order"), null);
  assert.equal(await ctx.storage.refunds.get("empty-refund-order"), null);
  assert.equal(await ctx.storage.refunds.get("missing-minor-order"), null);
  assert.equal(await ctx.kv.get(REFUNDED_BOOKMARK), "b-30");

  // Stale `after` does not move the bookmark backwards.
  assert.deepEqual(await deliverRefunded(ctx, [refundedItem({ orderId: "late-1" })], "b-25", "b-26"), {
    courier: 1,
    saved: 1,
    moved: false,
  });
  assert.equal(await ctx.kv.get(REFUNDED_BOOKMARK), "b-30");
  assert.ok(await ctx.storage.refunds.get("late-1"));
});

test("out-of-order order.refunded before order.shipped suppresses emails, transitions to refunded, and blocks links", async () => {
  const ctx = store();
  await deliverRefunded(ctx, [refundedItem({ orderId: "order-ooo", minor: "1200", totalMinor: "5000" })], null, "r-1");
  const shipment = shippedItem({ orderId: "order-ooo", days: 15 });
  await deliverShipped(ctx, [shipment], null, "s-1");

  await run(ctx);
  assert.equal(ctx.sent.length, 0);
  const stored = await ctx.storage.shipped.get(shipment.id);
  assert.equal(stored.state, "refunded");
  assert.equal(stored.key, undefined);
  assert.equal(stored.askedAt, undefined);

  assert.deepEqual(await write(ctx, { o: shipment.id, p: "mug", k: "ab".repeat(32) }), { ok: false, error: { code: "CLOSED" } });
  assert.deepEqual(
    await send(ctx, { o: shipment.id, p: "mug", k: "ab".repeat(32), stars: "5", body: "Great", name: "" }),
    { ok: false, error: { code: "CLOSED" } },
  );
});

test("sendDue suppresses requests for refunded orders and respects MAIL_WORK_BUDGET across mixed queues", async () => {
  const ctx = store();
  const refundedShipments = [
    shippedItem({ orderId: "ref-wait-1", days: 18 }),
    shippedItem({ orderId: "ref-wait-2", days: 17 }),
  ];
  const ordinaryShipments = Array.from({ length: 5 }, (_, i) => shippedItem({ orderId: `ord-wait-${i}`, days: 16 - i * 0.01 }));
  await deliverShipped(ctx, [...refundedShipments, ...ordinaryShipments], null, "s-7");
  await deliverRefunded(ctx, [
    refundedItem({ orderId: "ref-wait-1", minor: "500", totalMinor: "2000" }),
    refundedItem({ orderId: "ref-wait-2", minor: "2000", totalMinor: "2000" }),
  ], null, "r-2");

  // Run multiple ticks with bridgeMeter enforcing <= 30 bridge calls per invocation.
  for (let tick = 0; tick < 4; tick++) {
    const metered = bridgeMeter(ctx);
    await run(metered.ctx);
    assert.ok(metered.total <= 30, `tick ${tick} used ${metered.total} bridge calls`);
  }

  for (const s of refundedShipments) {
    assert.equal((await ctx.storage.shipped.get(s.id)).state, "refunded");
  }
  assert.deepEqual(
    ctx.sent.map(m => m.to),
    ordinaryShipments.map(s => s.data.email),
  );
});

test("remindDue suppresses reminders for refunded orders, blocks open 60-day links immediately, keeps stop=1 working, and leaves published reviews untouched", async () => {
  const ctx = store();
  const shipment = shippedItem({ orderId: "order-asked-refund", days: 15 });
  await deliverShipped(ctx, [shipment], null, "s-1");

  // Send initial request email.
  await run(ctx);
  assert.equal(ctx.sent.length, 1);
  const requestMsg = ctx.sent[0];
  const [mugLink, tentLink] = reviewLinks(requestMsg);
  const stopUrl = stopLink(requestMsg);

  // Buyer reviews "mug" BEFORE the refund happens.
  assert.deepEqual(
    await send(ctx, fieldsOf(mugLink, { stars: "5", body: "Great mug!", name: "Sam Taylor" })),
    { ok: true, result: "sent" },
  );
  // Before refund, the unreviewed "tent" link is still open.
  assert.equal((await write(ctx, fieldsOf(tentLink))).state, "open");

  // Commerce emits a partial refund (item-level details unknown).
  await deliverRefunded(ctx, [refundedItem({ orderId: "order-asked-refund", minor: "1500", totalMinor: "8000" })], null, "r-1");

  // Immediately after refund (even before cron runs), open 60-day links return CLOSED on write and send.
  assert.deepEqual(await write(ctx, fieldsOf(tentLink)), { ok: false, error: { code: "CLOSED" } });
  assert.deepEqual(await write(ctx, fieldsOf(mugLink)), { ok: false, error: { code: "CLOSED" } });
  assert.deepEqual(
    await send(ctx, fieldsOf(tentLink, { stars: "1", body: "Refunded!", name: "Sam" })),
    { ok: false, error: { code: "CLOSED" } },
  );

  // Stop link (stop=1) still loads before cron runs.
  assert.deepEqual(await write(ctx, fieldsOf(stopUrl)), { ok: true, state: "stop", store: "Camp Store" });

  // Admin reports 1 buyer asked so far, and that historical count stays 1 after refund + reminder cron.
  const askedBefore = JSON.stringify(await admin(ctx));
  assert.match(askedBefore, /1 buyer has been asked so far/);

  // Advance askedAt past reminder wait (7 days) and run cron.
  const current = await ctx.storage.shipped.get(shipment.id);
  await ctx.storage.shipped.put(shipment.id, { ...current, askedAt: new Date(Date.now() - 8 * DAY).toISOString() });
  const metered = bridgeMeter(ctx);
  await run(metered.ctx);
  assert.ok(metered.total <= 30);

  // No reminder email sent, state transitioned to "settled" so cumulative asked count stays 1.
  assert.equal(ctx.sent.length, 1);
  assert.equal((await ctx.storage.shipped.get(shipment.id)).state, "settled");
  const askedAfter = JSON.stringify(await admin(ctx));
  assert.match(askedAfter, /1 buyer has been asked so far/);

  // Open links still return CLOSED after state transitions to "settled".
  assert.deepEqual(await write(ctx, fieldsOf(tentLink)), { ok: false, error: { code: "CLOSED" } });
  assert.deepEqual(
    await send(ctx, fieldsOf(tentLink, { stars: "1", body: "Still closed", name: "Sam" })),
    { ok: false, error: { code: "CLOSED" } },
  );

  // Stop link (stop=1) STILL succeeds after state transitioned to "settled"!
  assert.deepEqual(await write(ctx, fieldsOf(stopUrl)), { ok: true, state: "stop", store: "Camp Store" });
  assert.deepEqual(await send(ctx, fieldsOf(stopUrl)), { ok: true, result: "stopped", store: "Camp Store" });
  assert.deepEqual(await write(ctx, fieldsOf(stopUrl)), { ok: true, state: "stopped", store: "Camp Store" });
  assert.equal(await ctx.storage.stops.count(), 1);

  // Already-published review for "mug" and its rating / verifiedBuyer remain untouched.
  const rating = await readPublic(ctx, "rating", "/rating?product=mug");
  assert.deepEqual(rating.rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });
  const list = await readPublic(ctx, "list", "/list?product=mug");
  assert.equal(list.reviews.length, 1);
  assert.equal(list.reviews[0].stars, 5);
  assert.equal(list.reviews[0].body, "Great mug!");
  assert.equal(list.reviews[0].verifiedBuyer, true);
});

test("remindDue stays inside MAIL_WORK_BUDGET across mixed refunded and failing reminders", async () => {
  const ctx = store();
  const now = Date.now();
  const askedAt = new Date(now - 8 * DAY).toISOString();
  const shippedAt = new Date(now - 23 * DAY).toISOString();
  const orders = ["rem-ref-1", "rem-ok-1", "rem-fail-1", "rem-ok-2"];
  for (let i = 0; i < orders.length; i++) {
    const orderId = orders[i];
    await ctx.storage.shipped.put(`${orderId}:shipment-1`, {
      orderId,
      shippedAt,
      email: `${orderId}@example.test`,
      name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }],
      state: "asked",
      receivedAt: shippedAt,
      askedAt: new Date(Date.parse(askedAt) + i * 60_000).toISOString(),
      key: "ab".repeat(32),
      tries: 1,
    });
  }
  await deliverRefunded(ctx, [refundedItem({ orderId: "rem-ref-1" })], null, "r-budget");

  const realSend = ctx.email.send;
  let refusedOnce = false;
  ctx.email.send = async message => {
    if (message.to === "rem-fail-1@example.test" && !refusedOnce) {
      refusedOnce = true;
      throw new Error("SMTP refused reminder");
    }
    await realSend(message);
  };

  for (let tick = 0; tick < 3; tick++) {
    const metered = bridgeMeter(ctx);
    await run(metered.ctx);
    assert.ok(metered.total <= 30, `tick ${tick} used ${metered.total} bridge calls`);
  }

  assert.equal(refusedOnce, true);
  assert.equal((await ctx.storage.shipped.get("rem-ref-1:shipment-1")).state, "settled");
  assert.equal((await ctx.storage.shipped.get("rem-ok-1:shipment-1")).state, "reminded");
  assert.equal((await ctx.storage.shipped.get("rem-fail-1:shipment-1")).state, "reminded");
  assert.equal((await ctx.storage.shipped.get("rem-fail-1:shipment-1")).remindTries, 2);
  assert.equal((await ctx.storage.shipped.get("rem-ok-2:shipment-1")).state, "reminded");
  assert.deepEqual(
    ctx.sent.map(m => m.to),
    ["rem-ok-1@example.test", "rem-fail-1@example.test", "rem-ok-2@example.test"],
  );
});

test("long orderId accepted by shippedOrder is also accepted by refundedOrder when item.id exceeds 200 chars", async () => {
  const ctx = store();
  const longOrderId = "o".repeat(190);
  const at = new Date(Date.now() - 15 * DAY).toISOString();
  const shipped = {
    id: `${longOrderId}:shipped`,
    at,
    data: {
      orderId: longOrderId,
      shippedAt: at,
      email: "long-order@example.test",
      name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }],
    },
  };
  const refund = refundedItem({ orderId: longOrderId, minor: "2500", totalMinor: "2500" });
  assert.ok(shipped.id.length <= 200);
  assert.ok(refund.id.length > 200 && refund.id.length <= 250);
  const tooLongId = { ...refund, id: "r".repeat(251), data: { ...refund.data, orderId: "too-long-id-order" } };

  assert.deepEqual(await deliverShipped(ctx, [shipped], null, "s-long"), { courier: 1, saved: 1, moved: true });
  assert.deepEqual(await deliverRefunded(ctx, [refund, tooLongId], null, "r-long"), { courier: 1, saved: 1, moved: true });
  assert.ok(await ctx.storage.refunds.get(longOrderId));
  assert.equal(await ctx.storage.refunds.get("too-long-id-order"), null);

  await run(ctx);
  assert.equal(ctx.sent.length, 0);
  assert.equal((await ctx.storage.shipped.get(shipped.id)).state, "refunded");
  assert.match(JSON.stringify(await admin(ctx)), /0 buyers have been asked so far/);
});

test("pre-upgrade storage without refunds rows or refunded bookmark loads and works cleanly", async () => {
  const ctx = store();
  const now = Date.now();
  const oldShipped = new Date(now - 20 * DAY).toISOString();
  const oldAsked = new Date(now - 9 * DAY).toISOString();

  // Seed legacy pre-upgrade state: only order.shipped bookmark, existing shipped states, review, rating, and stop.
  await ctx.kv.set(SHIPPED_BOOKMARK, "legacy-shipped-cursor");
  await ctx.kv.set("courier:last-visit", new Date(now).toISOString());
  await ctx.storage.shipped.put("legacy-waiting:shipment-1", {
    orderId: "legacy-waiting", shippedAt: oldShipped, email: "wait@example.test", name: "Pat Lee",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: oldShipped,
  });
  await ctx.storage.shipped.put("legacy-asked:shipment-1", {
    orderId: "legacy-asked", shippedAt: oldShipped, email: "asked@example.test", name: "Alex Kim",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: oldShipped,
    askedAt: oldAsked, key: "cd".repeat(32), tries: 1,
  });
  await ctx.storage.shipped.put("legacy-reminded:shipment-1", {
    orderId: "legacy-reminded", shippedAt: oldShipped, email: "rem@example.test", name: "Jo Fox",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "reminded", receivedAt: oldShipped,
    askedAt: oldAsked, remindedAt: new Date(now - DAY).toISOString(), key: "ef".repeat(32), tries: 1, remindTries: 1,
  });
  await ctx.storage.shipped.put("legacy-settled:shipment-1", {
    orderId: "legacy-settled", shippedAt: oldShipped, email: "set@example.test", name: "Bo Ray",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "settled", receivedAt: oldShipped,
    askedAt: oldAsked, key: "12".repeat(32), tries: 1,
  });
  await ctx.storage.reviews.put("legacy-rev-1", review({ orderId: "legacy-settled", productId: "mug", stars: 5 }));
  await ctx.storage.ratings.put("mug", { value: 5, scale_min: 1, scale_max: 5, count: 1 });

  // Courier wants keeps the pre-existing order.shipped bookmark and initializes order.refunded at null.
  const wants = await inbox(ctx, { op: "wants" });
  assert.deepEqual(wants.wants, [
    { from: "dinkus-commerce", topic: "order.shipped", after: "legacy-shipped-cursor", limit: 25 },
    { from: "dinkus-commerce", topic: "order.refunded", after: null, limit: 25 },
  ]);

  // Existing admin page sees all 3 historical asked orders (asked + reminded + settled).
  assert.match(JSON.stringify(await admin(ctx)), /3 buyers have been asked so far/);

  // Refund the legacy asked order, then run cron: legacy waiting order gets emailed (asked -> 4), legacy asked settles without reminder.
  await deliverRefunded(ctx, [refundedItem({ orderId: "legacy-asked" })], null, "r-legacy");
  await run(ctx);
  assert.deepEqual(ctx.sent.map(m => m.to), ["wait@example.test"]);
  assert.equal((await ctx.storage.shipped.get("legacy-waiting:shipment-1")).state, "asked");
  assert.equal((await ctx.storage.shipped.get("legacy-asked:shipment-1")).state, "settled");
  assert.match(JSON.stringify(await admin(ctx)), /4 buyers have been asked so far/);

  // Existing published review & rating remain intact after upgrade.
  assert.deepEqual((await readPublic(ctx, "rating", "/rating?product=mug")).rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });
});
