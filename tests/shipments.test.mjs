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
const keptTest = async (ctx) => {
  let kept = 0;
  for (let index = 0; index < AHEAD; index++) {
    const row = await ctx.storage.shipped.get(`test-${index}`);
    if (row?.test === true && row.state === "skipped" && row.email === `test-${index}@example.test` && row.orderId === `order-test-${index}`) kept++;
  }
  return kept;
};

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

/** One hourly read is 8 pages of 25. A buyer past that stays unseen for the whole hour. */
const PAST_CAP = 205;
const keptRows = async (ctx, count, check = () => true) => {
  let kept = 0;
  for (let index = 0; index < count; index++) {
    const row = await ctx.storage.shipped.get(`test-${index}`);
    if (row?.test === true && row.state === "skipped" && row.email === `test-${index}@example.test` && row.orderId === `order-test-${index}` && row.name === "Test Buyer" && row.lines?.[0]?.productId === "mug" && check(row)) kept++;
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
const putTest = (ctx, index, at, over = {}) => ctx.storage.shipped.put(`test-${index}`, {
  orderId: `order-test-${index}`, shippedAt: at, email: `test-${index}@example.test`, name: "Test Buyer",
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
    retained: await keptRows(ctx, PAST_CAP, row => row.shippedAt < at),
  }, {
    ticks: [[], [{ to: "buyer@example.test", subject: "How was your order from Camp Store?" }], []],
    stored: PAST_CAP + 1, ordinary: "asked", retained: PAST_CAP,
  });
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
    retained: await keptRows(ctx, PAST_CAP, row => row.askedAt < at && row.key === key),
  }, {
    ticks: [[], [{ to: "buyer@example.test", subject: "A reminder: how was your order from Camp Store?" }], []],
    stored: PAST_CAP + 1, ordinary: "reminded", reviews: 0, retained: PAST_CAP,
  });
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
    retained: await keptRows(ctx, PAST_CAP), stored: await ctx.storage.shipped.count(),
  }, {
    ticks: [[], [], []], ordinary: "waiting", retained: PAST_CAP, stored: PAST_CAP + 1,
  });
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
    retained: await keptRows(ctx, PAST_CAP),
  }, {
    ticks: [[{ to: "buyer@example.test", subject: "How was your order from Camp Store?" }], []],
    stored: PAST_CAP + 1, ordinary: "asked", retained: PAST_CAP,
  });
});
