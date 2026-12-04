import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { courier, shopper, store } from "./store.mjs";

const DAY = 86_400_000;
const BOOKMARK = "courier:after:dinkus-commerce:order.shipped";
const door = plugin.routes["courier/inbox"];
const deliver = (ctx, items, after, next) => door.handler(courier({ op: "deliver", from: "dinkus-commerce", topic: "order.shipped", items, after, next }), ctx);
const run = ctx => plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: new Date().toISOString() }, ctx);
const post = (ctx, input) => plugin.routes.send.handler({ input, request: { url: "", method: "POST", headers: {} } }, ctx);
const read = async (ctx, name, url) => {
  const response = await plugin.routes[name].handler(shopper(url), ctx);
  assert.equal(response.status, 200);
  return JSON.parse(response.body.value);
};
const reviewLinks = message => [...message.text.matchAll(/https:\/\/\S+/g)].map(found => found[0]).filter(url => !url.endsWith("&stop=1"));
const fieldsOf = (url, more) => {
  const query = new URL(url).searchParams;
  return { o: query.get("o"), p: query.get("p"), k: query.get("k"), ...more };
};
const sha256 = async text => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map(byte => byte.toString(16).padStart(2, "0")).join("");
let n = 0;
/** One courier item. `test` is set only when passed, so an unmarked shipment omits the field. */
const item = ({ test, email, orderId, name, days = 15 } = {}) => {
  n += 1;
  const at = new Date(Date.now() - days * DAY).toISOString();
  const data = {
    orderId: orderId ?? `order-${n}`, shippedAt: at, email: email ?? `buyer${n}@example.test`, name: name ?? "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }],
  };
  if (test !== undefined) data.test = test;
  return { id: `order-${n}:shipment-1`, at, data };
};
const published = reviews => reviews.map(review => ({ stars: review.stars, name: review.name, verifiedBuyer: review.verifiedBuyer, body: review.body }));

test("a mixed batch keeps the ordinary shipment, advances past the TEST shipment, and publishes only the ordinary review", async () => {
  const ctx = store();
  const ordinary = item({ test: false, email: "buyer@example.test", orderId: "order-paid", name: "Sam Taylor" });
  const practice = item({ test: true, email: "test-buyer@example.test", orderId: "order-test", name: "Test Buyer" });
  const delivered = await deliver(ctx, [ordinary, practice], null, "2");
  const kept = await ctx.storage.shipped.get(ordinary.id);
  const intake = {
    delivered, bookmark: await ctx.kv.get(BOOKMARK), stored: await ctx.storage.shipped.count(),
    storedIds: [...ctx.storage.shipped.rows.keys()], keptKeys: kept ? Object.keys(kept).sort() : [], keptTest: kept?.test,
  };
  await run(ctx);
  const sent = [];
  for (const message of ctx.sent) {
    const stars = message.to === "test-buyer@example.test" ? "1" : "5";
    const body = message.to === "test-buyer@example.test" ? "A TEST review" : "Kept coffee hot.";
    for (const url of reviewLinks(message)) sent.push({ to: message.to, subject: message.subject, ...(await post(ctx, fieldsOf(url, { stars, body, name: "" }))) });
  }
  // No link was issued for the TEST shipment. Posting one anyway must not publish.
  const forged = await post(ctx, { o: practice.id, p: "mug", k: "ab".repeat(32), stars: "1", body: "A TEST review", name: "" });
  const rating = await read(ctx, "rating", "/rating?product=mug");
  const list = await read(ctx, "list", "/list?product=mug");
  assert.deepEqual({
    ...intake,
    emails: ctx.sent.map(message => message.to), testEmails: ctx.sent.filter(message => message.to === "test-buyer@example.test").length,
    sent, forged, rating: rating.rating, listed: published(list.reviews),
  }, {
    delivered: { courier: 1, saved: 1, moved: true }, bookmark: "2", stored: 1,
    storedIds: [ordinary.id], keptKeys: ["email", "lines", "name", "orderId", "receivedAt", "shippedAt", "state"], keptTest: undefined,
    emails: ["buyer@example.test"], testEmails: 0,
    sent: [{ to: "buyer@example.test", subject: "How was your order from Camp Store?", ok: true, result: "sent" }],
    forged: { ok: false, error: { code: "CLOSED" } },
    rating: { value: 5, scale_min: 1, scale_max: 5, count: 1 },
    listed: [{ stars: 5, name: "Verified buyer", verifiedBuyer: true, body: "Kept coffee hot." }],
  });
});

test("a shipment with test omitted still queues, sends, and publishes", async () => {
  const ctx = store();
  const unmarked = item({ email: "buyer@example.test", orderId: "order-unmarked" });
  assert.equal("test" in unmarked.data, false);
  const delivered = await deliver(ctx, [unmarked], null, "1");
  const kept = await ctx.storage.shipped.get(unmarked.id);
  const intakeKeys = Object.keys(kept).sort();
  await run(ctx);
  const [message] = ctx.sent;
  const [url] = reviewLinks(message);
  const result = await post(ctx, fieldsOf(url, { stars: "5", body: "Kept coffee hot.", name: "" }));
  const rating = await read(ctx, "rating", "/rating?product=mug");
  const list = await read(ctx, "list", "/list?product=mug");
  assert.deepEqual({
    delivered, bookmark: await ctx.kv.get(BOOKMARK), stored: await ctx.storage.shipped.count(), intakeKeys,
    email: message.to, subject: message.subject, result, rating: rating.rating, listed: published(list.reviews),
  }, {
    delivered: { courier: 1, saved: 1, moved: true }, bookmark: "1", stored: 1,
    intakeKeys: ["email", "lines", "name", "orderId", "receivedAt", "shippedAt", "state"],
    email: "buyer@example.test", subject: "How was your order from Camp Store?", result: { ok: true, result: "sent" },
    rating: { value: 5, scale_min: 1, scale_max: 5, count: 1 },
    listed: [{ stars: 5, name: "Verified buyer", verifiedBuyer: true, body: "Kept coffee hot." }],
  });
});

test("a batch of only TEST shipments advances the bookmark and keeps nothing", async () => {
  const ctx = store();
  const first = item({ test: true, email: "one@example.test", orderId: "order-test-1" });
  const second = item({ test: true, email: "two@example.test", orderId: "order-test-2" });
  const delivered = await deliver(ctx, [first, second], null, "4");
  await run(ctx);
  for (const message of ctx.sent) for (const url of reviewLinks(message)) await post(ctx, fieldsOf(url, { stars: "1", body: "A TEST review", name: "" }));
  const rating = await read(ctx, "rating", "/rating?product=mug");
  const list = await read(ctx, "list", "/list?product=mug");
  assert.deepEqual({
    delivered, bookmark: await ctx.kv.get(BOOKMARK), stored: await ctx.storage.shipped.count(),
    emails: ctx.sent.map(message => message.to), rating: rating.rating, listed: published(list.reviews),
  }, {
    delivered: { courier: 1, saved: 0, moved: true }, bookmark: "4", stored: 0,
    emails: [], rating: null, listed: [],
  });
  // The bookmark is a real advance: the next ordinary shipment is still taken.
  const ordinary = item({ test: false, email: "buyer@example.test", orderId: "order-after" });
  assert.deepEqual(await deliver(ctx, [ordinary], "4", "5"), { courier: 1, saved: 1, moved: true });
  assert.equal(await ctx.kv.get(BOOKMARK), "5");
  await run(ctx);
  assert.deepEqual(ctx.sent.map(message => message.to), ["buyer@example.test"]);
});

test("a shipment already stored without a test field still sends and publishes", async () => {
  const ctx = store();
  const at = new Date(Date.now() - 15 * DAY).toISOString();
  await ctx.storage.shipped.put("order-old:shipment-1", {
    orderId: "order-old", shippedAt: at, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at,
  });
  await run(ctx);
  const [message] = ctx.sent;
  const result = await post(ctx, fieldsOf(reviewLinks(message)[0], { stars: "5", body: "Kept coffee hot.", name: "" }));
  const rating = await read(ctx, "rating", "/rating?product=mug");
  const list = await read(ctx, "list", "/list?product=mug");
  assert.deepEqual({
    stored: await ctx.storage.shipped.count(), email: message.to, subject: message.subject, result,
    rating: rating.rating, listed: published(list.reviews),
  }, {
    stored: 1, email: "buyer@example.test", subject: "How was your order from Camp Store?", result: { ok: true, result: "sent" },
    rating: { value: 5, scale_min: 1, scale_max: 5, count: 1 },
    listed: [{ stars: 5, name: "Verified buyer", verifiedBuyer: true, body: "Kept coffee hot." }],
  });
});

test("a stored shipment marked test true is not emailed and cannot publish", async () => {
  const ctx = store();
  const secret = "cd".repeat(32);
  const at = new Date(Date.now() - 20 * DAY).toISOString();
  await ctx.storage.shipped.put("test-waiting", {
    orderId: "order-test-waiting", shippedAt: at, email: "waiting-test@example.test", name: "Test Buyer",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at, test: true,
  });
  await ctx.storage.shipped.put("test-asked", {
    orderId: "order-test-asked", shippedAt: at, email: "asked-test@example.test", name: "Test Buyer",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: at,
    askedAt: new Date().toISOString(), key: await sha256(secret), test: true,
  });
  const ordinaryAt = new Date(Date.now() - 16 * DAY).toISOString();
  await ctx.storage.shipped.put("ordinary-waiting", {
    orderId: "order-ordinary", shippedAt: ordinaryAt, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: ordinaryAt,
  });
  await run(ctx);
  const opened = await plugin.routes.write.handler({ input: { o: "test-asked", p: "mug", k: secret }, request: { url: "", method: "POST", headers: {} } }, ctx);
  const refused = await post(ctx, { o: "test-asked", p: "mug", k: secret, stars: "1", body: "A TEST review", name: "" });
  // The stored TEST invitation is refused before a review is kept.
  const reviewsBefore = ctx.storage.reviews.rows.size;
  const sent = [];
  for (const message of ctx.sent) {
    if (message.to !== "buyer@example.test") continue;
    for (const url of reviewLinks(message)) sent.push(await post(ctx, fieldsOf(url, { stars: "5", body: "Kept coffee hot.", name: "" })));
  }
  const rating = await read(ctx, "rating", "/rating?product=mug");
  const list = await read(ctx, "list", "/list?product=mug");
  const retainedWaiting = await ctx.storage.shipped.get("test-waiting");
  const retainedAsked = await ctx.storage.shipped.get("test-asked");
  assert.deepEqual({
    emails: ctx.sent.map(message => message.to),
    waiting: retainedWaiting.state, waitingTest: retainedWaiting.test, waitingEmail: retainedWaiting.email, waitingOrder: retainedWaiting.orderId,
    asked: retainedAsked.state, askedTest: retainedAsked.test, askedEmail: retainedAsked.email, askedOrder: retainedAsked.orderId,
    opened, refused, reviewsBefore, sent, rating: rating.rating, listed: published(list.reviews),
  }, {
    emails: ["buyer@example.test"],
    waiting: "skipped", waitingTest: true, waitingEmail: "waiting-test@example.test", waitingOrder: "order-test-waiting",
    asked: "skipped", askedTest: true, askedEmail: "asked-test@example.test", askedOrder: "order-test-asked",
    opened: { ok: false, error: { code: "CLOSED" } }, refused: { ok: false, error: { code: "CLOSED" } }, reviewsBefore: 0,
    sent: [{ ok: true, result: "sent" }],
    rating: { value: 5, scale_min: 1, scale_max: 5, count: 1 },
    listed: [{ stars: 5, name: "Verified buyer", verifiedBuyer: true, body: "Kept coffee hot." }],
  });
});

/** Past the hourly page of 25, so the ordinary row is not on the first query. */
const AHEAD = 30;
const keptTest = async (ctx, count = AHEAD) => {
  let kept = 0;
  for (let index = 0; index < count; index++) {
    const row = await ctx.storage.shipped.get(`test-${index}`);
    if (row?.test === true && row.state === "skipped" && row.email === `test-${index}@example.test` && row.orderId === `order-test-${index}`) kept++;
  }
  return kept;
};

/** Counts plugin storage and KV calls and refuses any call past the Workers Free ceiling. */
const FREE_QUERIES = 50;
function budget(ctx, limit) {
  let storage = 0, kv = 0;
  const wrap = (target, bump) => new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args) => {
        bump();
        if (storage + kv > limit) throw Object.assign(new Error(`query ${storage + kv} refused`), { storage, kv });
        return value.apply(obj, args);
      };
    },
  });
  return {
    ctx: {
      ...ctx,
      kv: wrap(ctx.kv, () => { kv += 1; }),
      storage: {
        reviews: wrap(ctx.storage.reviews, () => { storage += 1; }),
        ratings: wrap(ctx.storage.ratings, () => { storage += 1; }),
        shipped: wrap(ctx.storage.shipped, () => { storage += 1; }),
        stops: wrap(ctx.storage.stops, () => { storage += 1; }),
      },
    },
    get storage() { return storage; },
    get total() { return storage + kv; },
    reset() { storage = 0; kv = 0; },
  };
}

test("30 older stored TEST shipments do not crowd out an ordinary review request", async () => {
  const ctx = store();
  const ordinaryAt = Date.now() - 15 * DAY;
  for (let index = 0; index < AHEAD; index++) {
    const at = new Date(ordinaryAt - (AHEAD - index) * 60_000).toISOString();
    await ctx.storage.shipped.put(`test-${index}`, {
      orderId: `order-test-${index}`, shippedAt: at, email: `test-${index}@example.test`, name: "Test Buyer",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at, test: true,
    });
  }
  const at = new Date(ordinaryAt).toISOString();
  await ctx.storage.shipped.put("ordinary-waiting", {
    orderId: "order-ordinary", shippedAt: at, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at,
  });
  await run(ctx);
  const afterFirst = await keptTest(ctx);
  assert.ok(afterFirst > 0 && afterFirst < AHEAD);
  await run(ctx);
  assert.deepEqual({
    emails: ctx.sent.map(message => message.to),
    subjects: ctx.sent.map(message => message.subject),
    stored: await ctx.storage.shipped.count(),
    ordinary: (await ctx.storage.shipped.get("ordinary-waiting")).state,
    retained: await keptTest(ctx),
  }, {
    emails: ["buyer@example.test"],
    subjects: ["How was your order from Camp Store?"],
    stored: AHEAD + 1,
    ordinary: "asked",
    retained: AHEAD,
  });
});

test("30 older stored TEST reminders do not crowd out an ordinary reminder", async () => {
  const ctx = store();
  const asked = Date.now() - 8 * DAY;
  const key = "ab".repeat(32);
  for (let index = 0; index < AHEAD; index++) {
    const at = new Date(asked - (AHEAD - index) * 60_000).toISOString();
    await ctx.storage.shipped.put(`test-${index}`, {
      orderId: `order-test-${index}`, shippedAt: at, email: `test-${index}@example.test`, name: "Test Buyer",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: at, askedAt: at, key, test: true,
    });
  }
  const at = new Date(asked).toISOString();
  await ctx.storage.shipped.put("ordinary-asked", {
    orderId: "order-ordinary", shippedAt: at, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: at, askedAt: at, key,
  });
  await run(ctx);
  const afterFirst = await keptTest(ctx);
  assert.ok(afterFirst > 0 && afterFirst < AHEAD);
  await run(ctx);
  assert.deepEqual({
    emails: ctx.sent.map(message => message.to),
    subjects: ctx.sent.map(message => message.subject),
    stored: await ctx.storage.shipped.count(),
    ordinary: (await ctx.storage.shipped.get("ordinary-asked")).state,
    reviews: ctx.storage.reviews.rows.size,
    retained: await keptTest(ctx),
  }, {
    emails: ["buyer@example.test"],
    subjects: ["A reminder: how was your order from Camp Store?"],
    stored: AHEAD + 1,
    ordinary: "reminded",
    reviews: 0,
    retained: AHEAD,
  });
});

/** One hourly read is 8 pages of 25. A buyer past that stays unseen until earlier TEST rows are skipped. */
const PAST_CAP = 205;
const keptRows = async (ctx, count, check = () => true, prefix = "test") => {
  let kept = 0;
  for (let index = 0; index < count; index++) {
    const row = await ctx.storage.shipped.get(`${prefix}-${index}`);
    if (row?.test === true && row.state === "skipped" && row.email === `${prefix}-${index}@example.test` && row.orderId === `order-${prefix}-${index}` && row.name === "Test Buyer" && row.lines?.[0]?.productId === "mug" && check(row)) kept++;
  }
  return kept;
};
const ticksOf = async (ctx, times) => {
  const ticks = [];
  for (let tick = 0; tick < times; tick++) {
    const before = ctx.sent.length;
    await run(ctx);
    ticks.push(ctx.sent.slice(before).map(message => ({ to: message.to, subject: message.subject })));
  }
  return ticks;
};
const putTest = (ctx, index, at, over = {}, prefix = "test") => ctx.storage.shipped.put(`${prefix}-${index}`, {
  orderId: `order-${prefix}-${index}`, shippedAt: at, email: `${prefix}-${index}@example.test`, name: "Test Buyer",
  lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at, test: true, ...over,
});

test("205 older stored TEST shipments cannot block an ordinary review request across hourly runs", async () => {
  const ctx = store();
  const ordinaryAt = Date.now() - 15 * DAY;
  for (let index = 0; index < PAST_CAP; index++) await putTest(ctx, index, new Date(ordinaryAt - (PAST_CAP - index) * 60_000).toISOString());
  const at = new Date(ordinaryAt).toISOString();
  await ctx.storage.shipped.put("ordinary-waiting", {
    orderId: "order-ordinary", shippedAt: at, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at,
  });
  const ticks = await ticksOf(ctx, 3);
  assert.deepEqual({
    ticks, stored: await ctx.storage.shipped.count(),
    ordinary: (await ctx.storage.shipped.get("ordinary-waiting")).state,
  }, {
    ticks: [[], [{ to: "buyer@example.test", subject: "How was your order from Camp Store?" }], []],
    stored: PAST_CAP + 1, ordinary: "asked",
  });
  assert.ok((await keptRows(ctx, PAST_CAP, row => row.shippedAt < at)) > 0);
  await ticksOf(ctx, 12);
  assert.equal(ctx.sent.length, 1);
  assert.equal(await keptRows(ctx, PAST_CAP, row => row.shippedAt < at), PAST_CAP);
});

test("205 older stored TEST reminders cannot block an ordinary reminder across hourly runs", async () => {
  const ctx = store();
  const asked = Date.now() - 8 * DAY;
  const key = "ab".repeat(32);
  for (let index = 0; index < PAST_CAP; index++) {
    const at = new Date(asked - (PAST_CAP - index) * 60_000).toISOString();
    await putTest(ctx, index, at, { state: "asked", askedAt: at, key });
  }
  const at = new Date(asked).toISOString();
  await ctx.storage.shipped.put("ordinary-asked", {
    orderId: "order-ordinary", shippedAt: at, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: at, askedAt: at, key,
  });
  const ticks = await ticksOf(ctx, 3);
  assert.deepEqual({
    ticks, stored: await ctx.storage.shipped.count(),
    ordinary: (await ctx.storage.shipped.get("ordinary-asked")).state,
    reviews: ctx.storage.reviews.rows.size,
  }, {
    ticks: [[], [{ to: "buyer@example.test", subject: "A reminder: how was your order from Camp Store?" }], []],
    stored: PAST_CAP + 1, ordinary: "reminded", reviews: 0,
  });
  assert.ok((await keptRows(ctx, PAST_CAP, row => row.askedAt < at && row.key === key)) > 0);
  await ticksOf(ctx, 12);
  assert.equal(ctx.sent.length, 1);
  assert.equal(await keptRows(ctx, PAST_CAP, row => row.askedAt < at && row.key === key), PAST_CAP);
});

test("an ordinary order still inside its wait is asked once that wait is over, after a long TEST prefix", async () => {
  const ctx = store();
  const dueAt = Date.now() - 20 * DAY;
  for (let index = 0; index < PAST_CAP; index++) await putTest(ctx, index, new Date(dueAt - (PAST_CAP - index) * 60_000).toISOString());
  const waitingAt = new Date(Date.now() - DAY).toISOString();
  await ctx.storage.shipped.put("ordinary-waiting", {
    orderId: "order-ordinary", shippedAt: waitingAt, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: waitingAt,
  });
  const ticks = await ticksOf(ctx, 3);
  assert.deepEqual({
    ticks, ordinary: (await ctx.storage.shipped.get("ordinary-waiting")).state,
    stored: await ctx.storage.shipped.count(),
  }, {
    ticks: [[], [], []], ordinary: "waiting", stored: PAST_CAP + 1,
  });
  assert.ok((await keptRows(ctx, PAST_CAP)) > 0);
  const aged = new Date(dueAt).toISOString();
  const ordinary = await ctx.storage.shipped.get("ordinary-waiting");
  await ctx.storage.shipped.put("ordinary-waiting", { ...ordinary, shippedAt: aged });
  await run(ctx);
  assert.deepEqual({
    emails: ctx.sent.map(message => message.to),
    subjects: ctx.sent.map(message => message.subject),
    ordinary: (await ctx.storage.shipped.get("ordinary-waiting")).state,
  }, {
    emails: ["buyer@example.test"],
    subjects: ["How was your order from Camp Store?"],
    ordinary: "asked",
  });
});

test("an ordinary order that arrives inside a long stored TEST prefix is still asked", async () => {
  const ctx = store();
  const oldest = Date.now() - 40 * DAY;
  for (let index = 0; index < PAST_CAP; index++) await putTest(ctx, index, new Date(oldest + index * 60_000).toISOString());
  await run(ctx);
  const at = new Date(oldest + 200 * 60_000 - 30_000).toISOString();
  await ctx.storage.shipped.put("ordinary-waiting", {
    orderId: "order-ordinary", shippedAt: at, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at,
  });
  const ticks = await ticksOf(ctx, 2);
  assert.deepEqual({
    ticks, stored: await ctx.storage.shipped.count(),
    ordinary: (await ctx.storage.shipped.get("ordinary-waiting")).state,
  }, {
    ticks: [[{ to: "buyer@example.test", subject: "How was your order from Camp Store?" }], []],
    stored: PAST_CAP + 1, ordinary: "asked",
  });
  assert.ok((await keptRows(ctx, PAST_CAP)) > 0);
});

test("205 older stored TEST shipments drain inside Workers Free's 50-query ceiling without starving the buyer", async () => {
  const ctx = store();
  const ordinaryAt = Date.now() - 15 * DAY;
  for (let index = 0; index < PAST_CAP; index++) await putTest(ctx, index, new Date(ordinaryAt - (PAST_CAP - index) * 60_000).toISOString());
  const at = new Date(ordinaryAt).toISOString();
  await ctx.storage.shipped.put("ordinary-waiting", {
    orderId: "order-ordinary", shippedAt: at, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at,
  });
  const watched = budget(ctx, FREE_QUERIES);
  let previous = 0, ticks = 0;
  while (previous < PAST_CAP && ticks < 20) {
    watched.reset();
    await run(watched.ctx);
    ticks += 1;
    assert.ok(watched.storage <= 40, `tick ${ticks} used ${watched.storage} storage queries`);
    assert.ok(watched.total <= FREE_QUERIES, `tick ${ticks} used ${watched.total} total queries`);
    const skipped = await keptRows(ctx, PAST_CAP, row => row.shippedAt < at);
    assert.ok(skipped > previous, `tick ${ticks} made no cleanup progress (${skipped} vs ${previous})`);
    previous = skipped;
    if (ticks === 2) assert.equal((await ctx.storage.shipped.get("ordinary-waiting")).state, "asked");
  }
  assert.equal(previous, PAST_CAP);
  assert.deepEqual(ctx.sent.map(message => ({ to: message.to, subject: message.subject })), [
    { to: "buyer@example.test", subject: "How was your order from Camp Store?" },
  ]);
});

test("205 waiting and 205 asked TEST rows drain together inside Workers Free's 50-query ceiling", async () => {
  const ctx = store();
  const now = Date.now();
  const waitingAt = now - 15 * DAY;
  const askedAt = now - 8 * DAY;
  const key = "ab".repeat(32);
  for (let index = 0; index < PAST_CAP; index++) {
    await putTest(ctx, index, new Date(waitingAt - (PAST_CAP - index) * 60_000).toISOString(), {}, "wait-test");
    const t = new Date(askedAt - (PAST_CAP - index) * 60_000).toISOString();
    await putTest(ctx, index, t, { state: "asked", askedAt: t, key }, "ask-test");
  }
  const wAt = new Date(waitingAt).toISOString();
  await ctx.storage.shipped.put("ordinary-waiting", {
    orderId: "order-ordinary-wait", shippedAt: wAt, email: "buyer-wait@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: wAt,
  });
  const aAt = new Date(askedAt).toISOString();
  await ctx.storage.shipped.put("ordinary-asked", {
    orderId: "order-ordinary-ask", shippedAt: aAt, email: "buyer-ask@example.test", name: "Kim Lee",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: aAt, askedAt: aAt, key,
  });
  const watched = budget(ctx, FREE_QUERIES);
  let waitSkipped = 0, askSkipped = 0, ticks = 0;
  while ((waitSkipped < PAST_CAP || askSkipped < PAST_CAP) && ticks < 40) {
    watched.reset();
    await run(watched.ctx);
    ticks += 1;
    assert.ok(watched.storage <= 40, `tick ${ticks} used ${watched.storage} storage queries`);
    assert.ok(watched.total <= FREE_QUERIES, `tick ${ticks} used ${watched.total} total queries`);
    const nextWait = await keptRows(ctx, PAST_CAP, () => true, "wait-test");
    const nextAsk = await keptRows(ctx, PAST_CAP, row => row.key === key, "ask-test");
    if (waitSkipped < PAST_CAP) assert.ok(nextWait > waitSkipped, `tick ${ticks} made no waiting cleanup progress`);
    if (askSkipped < PAST_CAP) assert.ok(nextAsk > askSkipped, `tick ${ticks} made no asked cleanup progress`);
    waitSkipped = nextWait;
    askSkipped = nextAsk;
    if (ticks === 2) {
      assert.equal((await ctx.storage.shipped.get("ordinary-waiting")).state, "asked");
      assert.equal((await ctx.storage.shipped.get("ordinary-asked")).state, "reminded");
    }
  }
  assert.equal(waitSkipped, PAST_CAP);
  assert.equal(askSkipped, PAST_CAP);
  assert.deepEqual(ctx.sent.map(message => ({ to: message.to, subject: message.subject })), [
    { to: "buyer-wait@example.test", subject: "How was your order from Camp Store?" },
    { to: "buyer-ask@example.test", subject: "A reminder: how was your order from Camp Store?" },
  ]);
});

test("50 retained TEST waiting rows followed by 11 due ordinary orders never strand an order under the 50-query ceiling", async () => {
  const ctx = store();
  const baseAt = Date.now() - 15 * DAY;
  const TEST_COUNT = 50, BUYER_COUNT = 11;
  for (let index = 0; index < TEST_COUNT; index++) {
    await putTest(ctx, index, new Date(baseAt - (TEST_COUNT - index) * 60_000).toISOString());
  }
  for (let index = 0; index < BUYER_COUNT; index++) {
    const at = new Date(baseAt + index * 60_000).toISOString();
    await ctx.storage.shipped.put(`ordinary-${index}`, {
      orderId: `order-ordinary-${index}`, shippedAt: at, email: `buyer-${index}@example.test`, name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at,
    });
  }
  const watched = budget(ctx, FREE_QUERIES);
  let skipped = 0, ticks = 0;
  while ((skipped < TEST_COUNT || ctx.sent.length < BUYER_COUNT) && ticks < 15) {
    watched.reset();
    await run(watched.ctx);
    ticks += 1;
    assert.ok(watched.storage <= 40, `tick ${ticks} used ${watched.storage} storage queries`);
    assert.ok(watched.total <= FREE_QUERIES, `tick ${ticks} used ${watched.total} total queries`);
    // Every order moved to `asked` must match an email actually handed to the sender (none stranded).
    let asked = 0;
    for (let index = 0; index < BUYER_COUNT; index++) {
      if ((await ctx.storage.shipped.get(`ordinary-${index}`)).state === "asked") asked += 1;
    }
    assert.equal(asked, ctx.sent.length, `tick ${ticks} stranded an order (${asked} asked vs ${ctx.sent.length} sent)`);
    const nextSkipped = await keptRows(ctx, TEST_COUNT);
    if (skipped < TEST_COUNT) assert.ok(nextSkipped > skipped, `tick ${ticks} made no TEST cleanup progress (${nextSkipped} vs ${skipped})`);
    skipped = nextSkipped;
  }
  assert.equal(skipped, TEST_COUNT);
  assert.deepEqual(ctx.sent.map(message => message.to), Array.from({ length: BUYER_COUNT }, (_, index) => `buyer-${index}@example.test`));
});

test("50 retained TEST asked rows followed by 11 due ordinary reminders never strand an order under the 50-query ceiling", async () => {
  const ctx = store();
  const baseAt = Date.now() - 8 * DAY;
  const key = "ab".repeat(32);
  const TEST_COUNT = 50, BUYER_COUNT = 11;
  for (let index = 0; index < TEST_COUNT; index++) {
    const at = new Date(baseAt - (TEST_COUNT - index) * 60_000).toISOString();
    await putTest(ctx, index, at, { state: "asked", askedAt: at, key });
  }
  for (let index = 0; index < BUYER_COUNT; index++) {
    const at = new Date(baseAt + index * 60_000).toISOString();
    await ctx.storage.shipped.put(`ordinary-${index}`, {
      orderId: `order-ordinary-${index}`, shippedAt: at, email: `buyer-${index}@example.test`, name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: at, askedAt: at, key,
    });
  }
  const watched = budget(ctx, FREE_QUERIES);
  let skipped = 0, ticks = 0;
  while ((skipped < TEST_COUNT || ctx.sent.length < BUYER_COUNT) && ticks < 15) {
    watched.reset();
    await run(watched.ctx);
    ticks += 1;
    assert.ok(watched.storage <= 40, `tick ${ticks} used ${watched.storage} storage queries`);
    assert.ok(watched.total <= FREE_QUERIES, `tick ${ticks} used ${watched.total} total queries`);
    // Every order moved to `reminded` must match a reminder actually handed to the sender (none stranded).
    let reminded = 0;
    for (let index = 0; index < BUYER_COUNT; index++) {
      if ((await ctx.storage.shipped.get(`ordinary-${index}`)).state === "reminded") reminded += 1;
    }
    assert.equal(reminded, ctx.sent.length, `tick ${ticks} stranded a reminder (${reminded} reminded vs ${ctx.sent.length} sent)`);
    const nextSkipped = await keptRows(ctx, TEST_COUNT, row => row.key === key);
    if (skipped < TEST_COUNT) assert.ok(nextSkipped > skipped, `tick ${ticks} made no TEST cleanup progress (${nextSkipped} vs ${skipped})`);
    skipped = nextSkipped;
  }
  assert.equal(skipped, TEST_COUNT);
  assert.deepEqual(ctx.sent.map(message => message.to), Array.from({ length: BUYER_COUNT }, (_, index) => `buyer-${index}@example.test`));
});
