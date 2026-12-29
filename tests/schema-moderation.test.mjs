import test from "node:test";
import assert from "node:assert/strict";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { bridgeMeter, plugin, review, shopper, staff, store } from "./store.mjs";

const admin = plugin.routes.admin.handler;
const press = (ctx, action_id, value) => admin(staff({ type: "block_action", action_id, value }), ctx);
const ratingOf = async (ctx, product = "mug") => JSON.parse((await plugin.routes.rating.handler(shopper(`/rating?product=${product}`), ctx)).body.value).rating;
const listOf = async (ctx, url) => plugin.routes.list.handler(shopper(url), ctx);
const run = ctx => plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: new Date().toISOString() }, ctx);
const links = message => [...message.text.matchAll(/https:\/\/\S+/g)].map(found => found[0]).filter(url => !url.endsWith("&stop=1"));
const fieldsOf = url => {
  const query = new URL(url).searchParams;
  return { o: query.get("o"), p: query.get("p"), k: query.get("k") };
};
const open = (ctx, url) => plugin.routes.write.handler({ input: fieldsOf(url), request: { url: "", method: "POST", headers: {} } }, ctx);
const send = (ctx, fields) => plugin.routes.send.handler({ input: fields, request: { url: "", method: "POST", headers: {} } }, ctx);

const published = (stars, id) => review({ stars, status: "published", orderId: id });

test("a rating scan that cannot turn the page does not store a partial average", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("one", published(1, "one"));
  await ctx.storage.reviews.put("five", published(5, "five"));
  const query = ctx.storage.reviews.query;
  ctx.storage.reviews.query = async options => {
    if (options?.limit === 100) return { items: [{ id: "one", data: await ctx.storage.reviews.get("one") }], hasMore: true };
    return query(options);
  };
  await assert.rejects(press(ctx, "refresh:one"), /could not be brought up to date/);
  assert.equal(await ratingOf(ctx), null);
  assert.equal((await ctx.storage.reviews.get("one")).status, "published");
  assert.equal((await ctx.storage.reviews.get("five")).status, "published");
});

test("a rating scan that sees the same page twice stops instead of counting that page without end", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("one", published(1, "one"));
  await ctx.storage.reviews.put("five", published(5, "five"));
  let calls = 0;
  ctx.storage.reviews.query = async options => {
    if (options?.limit !== 100) return { items: [], hasMore: false };
    calls += 1;
    assert.ok(calls < 5, "the same cursor must not be followed without end");
    return { items: [{ id: "one", data: await ctx.storage.reviews.get("one") }], hasMore: true, cursor: "same" };
  };
  await assert.rejects(press(ctx, "refresh:five"), /could not be brought up to date/);
  assert.equal(calls, 2);
  assert.equal(await ctx.storage.ratings.get("mug"), null);
  assert.equal((await ctx.storage.reviews.get("five")).stars, 5);
});

test("one hundred and one published reviews all count in the rating", async () => {
  const ctx = store();
  for (let n = 1; n <= 100; n++) await ctx.storage.reviews.put(`r${n}`, published(1, `r${n}`));
  await ctx.storage.reviews.put("last", published(5, "last"));
  assert.equal((await press(ctx, "refresh:last")).toast.type, "success");
  assert.deepEqual(await ratingOf(ctx), { value: 1, scale_min: 1, scale_max: 5, count: 101 });
});

test("a public list cursor the store cannot read is refused, and the first page is left intact", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("kept", review({ body: "Still here." }));
  const query = ctx.storage.reviews.query;
  ctx.storage.reviews.query = async options => {
    if (options?.cursor) throw new Error(`Bridge call storage/query failed: {"error":"Invalid pagination cursor: ${options.cursor}"}`);
    return query(options);
  };
  const refused = await listOf(ctx, "/list?product=mug&cursor=not-a-page");
  assert.equal(refused.status, 400);
  assert.deepEqual(JSON.parse(refused.body.value), { error: { code: "INVALID_REQUEST", message: "Invalid cursor" } });
  const first = JSON.parse((await listOf(ctx, "/list?product=mug")).body.value);
  assert.deepEqual(first.reviews.map(item => item.body), ["Still here."]);
  assert.equal((await ctx.storage.reviews.get("kept")).status, "published");
});

test("an owner's page that cannot be read shows the newest reviews of the same filter", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("held", review({ status: "pending", body: "Waiting." }));
  await ctx.storage.reviews.put("live", review({ body: "Published." }));
  const query = ctx.storage.reviews.query;
  ctx.storage.reviews.query = async options => {
    if (options?.cursor) throw new Error("Invalid pagination cursor: stale");
    return query(options);
  };
  const response = await press(ctx, "more:pending", { cursor: "stale" });
  assert.equal(validateBlockResponse(response).valid, true);
  assert.equal(response.toast.message, "That page of reviews is not valid.");
  const table = response.blocks.find(block => block.type === "table");
  assert.equal(table.page_action_id, "more:pending");
  assert.deepEqual(table.rows.map(row => row.review.value), ["held"]);
  assert.equal((await ctx.storage.reviews.get("live")).status, "published");
});

test("a suggested name is cut on a character boundary and can still be submitted", async () => {
  const ctx = store();
  const shippedAt = new Date(Date.now() - 15 * 86_400_000).toISOString();
  await ctx.storage.shipped.put("order-1", {
    orderId: "order-1", shippedAt, email: "sam@example.test", name: `${"a".repeat(59)}😀`,
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
  });
  await run(ctx);
  const [link] = links(ctx.sent[0]);
  const opened = await open(ctx, link);
  assert.equal(opened.state, "open");
  assert.equal(opened.name, "a".repeat(59));
  assert.equal(opened.name.length <= opened.nameMax, true);
  assert.doesNotMatch(opened.name, /[\uD800-\uDBFF](?:[^\uDC00-\uDFFF]|$)/u);
  assert.equal((await send(ctx, { ...fieldsOf(link), stars: "5", name: opened.name })).result, "sent");
  assert.equal([...ctx.storage.reviews.rows.values()][0].data.name, "a".repeat(59));
});

test("admin page load, save settings, invalid cursor, and contended multi-page rating refreshes stay within 27 bridge calls", async () => {
  const ctx = store();
  for (let n = 1; n <= 101; n++) await ctx.storage.reviews.put(`r${n}`, review({ stars: 5, status: "published", orderId: `o-${n}` }));

  const loadMeter = bridgeMeter(ctx);
  await admin(staff({ type: "page_load" }), loadMeter.ctx);
  assert.ok(loadMeter.total <= 22, `page_load used ${loadMeter.total} calls`);

  const saveMeter = bridgeMeter(ctx);
  await admin(staff({
    type: "form_submit",
    action_id: "save_settings",
    values: { approveFirst: false, requestsOn: true, requestDays: 14, remindersOn: true, reminderDays: 7 },
  }), saveMeter.ctx);
  assert.ok(saveMeter.total <= 25, `save_settings used ${saveMeter.total} calls`);

  const query = ctx.storage.reviews.query;
  ctx.storage.reviews.query = async options => {
    if (options?.cursor === "stale") throw new Error("Invalid pagination cursor: stale");
    return query(options);
  };
  const invalidCursorMeter = bridgeMeter(ctx);
  const recovered = await press(invalidCursorMeter.ctx, "more:published", { cursor: "stale" });
  assert.equal(recovered.toast.message, "That page of reviews is not valid.");
  assert.ok(invalidCursorMeter.total <= 21, `invalid cursor used ${invalidCursorMeter.total} calls`);
  ctx.storage.reviews.query = query;

  // Contended rating CAS across 101 published reviews (2 pages) must stay <= 27 calls for both refresh and send.
  const origRatingCas = ctx.storage.ratings.compareAndSet;
  ctx.storage.ratings.compareAndSet = async () => ({ applied: false });
  const refreshMeter = bridgeMeter(ctx);
  await assert.rejects(press(refreshMeter.ctx, "refresh:r1"), /could not be brought up to date/);
  assert.ok(refreshMeter.total <= 27, `contended multi-page refresh used ${refreshMeter.total} calls`);

  const shippedAt = new Date(Date.now() - 15 * 86_400_000).toISOString();
  await ctx.storage.shipped.put("order-send", {
    orderId: "order-send", shippedAt, email: "buyer@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
  });
  await run(ctx);
  const [link] = links(ctx.sent[0]);
  const sendMeter = bridgeMeter(ctx);
  await assert.rejects(send(sendMeter.ctx, { ...fieldsOf(link), stars: "5", name: "Sam T." }), /could not be brought up to date/);
  assert.ok(sendMeter.total <= 27, `contended multi-page send used ${sendMeter.total} calls`);
  ctx.storage.ratings.compareAndSet = origRatingCas;
});

test("a 2,001-review legacy submission upgrades in 28 calls, subsequent 2,301-review submission updates incrementally in 7 calls, and admin refresh enforces the 30-call cap", async () => {
  const ctx = store();
  for (let n = 1; n <= 2000; n++) {
    await ctx.storage.reviews.put(`r${n}`, published(n <= 1100 ? 4 : 5, `o-${n}`));
  }
  // Real pre-upgrade legacy ratings row (no `counts`/`sum`/`epoch`).
  await ctx.storage.ratings.put("mug", { value: 4.5, count: 2000, turn: 1 });

  const shippedAt = new Date(Date.now() - 15 * 86_400_000).toISOString();
  await ctx.storage.shipped.put("order-2001", {
    orderId: "order-2001", shippedAt, email: "buyer2001@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
  });
  await run(ctx);
  const [link2001] = links(ctx.sent[0]);

  const sendMeter = bridgeMeter(ctx);
  assert.deepEqual(await send(sendMeter.ctx, { ...fieldsOf(link2001), stars: "1", name: "Sam T." }), { ok: true, result: "sent" });
  assert.equal(sendMeter.calls.filter(call => call === "storage.reviews.query").length, 21);
  assert.equal(sendMeter.calls.filter(call => call === "storage.ratings.getVersioned").length, 1);
  assert.equal(sendMeter.calls.filter(call => call === "storage.ratings.compareAndSet").length, 1);
  assert.equal(sendMeter.total, 28);
  assert.deepEqual(await ratingOf(ctx), { value: 4.4, scale_min: 1, scale_max: 5, count: 2001 });
  assert.deepEqual(await ctx.storage.ratings.get("mug"), { value: 4.4, count: 2001, sum: 8901, counts: [1, 0, 0, 1100, 900], turn: 2, epoch: 1 });

  // Add 299 more published reviews (2,300 total) and sync counts; now-upgraded row updates in 7 calls without overflow.
  for (let n = 2002; n <= 2300; n++) {
    await ctx.storage.reviews.put(`r${n}`, published(5, `o-${n}`));
  }
  await ctx.storage.ratings.put("mug", { value: 4.5, count: 2300, sum: 10396, counts: [1, 0, 0, 1100, 1199], turn: 3, epoch: 1 });
  await ctx.storage.shipped.put("order-2301", {
    orderId: "order-2301", shippedAt, email: "buyer2301@example.test", name: "Alex Rivera",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
  });
  await run(ctx);
  const [link2301] = links(ctx.sent[1]);

  const send2301Meter = bridgeMeter(ctx);
  assert.deepEqual(await send(send2301Meter.ctx, { ...fieldsOf(link2301), stars: "5", name: "Alex R." }), { ok: true, result: "sent" });
  assert.equal(send2301Meter.total, 7);
  assert.equal(send2301Meter.calls.filter(call => call === "storage.reviews.query").length, 0);
  assert.equal((await ratingOf(ctx)).count, 2301);

  // Admin refresh reserves 1 call for its trailing readReview so 2,600 reviews fit in exactly 30 calls.
  for (let n = 2302; n <= 2600; n++) {
    await ctx.storage.reviews.put(`r${n}`, published(5, `o-${n}`));
  }
  const adminRefreshMeter = bridgeMeter(ctx);
  const refreshed = await press(adminRefreshMeter.ctx, "refresh:r1");
  assert.equal(refreshed.toast.type, "success");
  assert.equal(adminRefreshMeter.total, 30);
  assert.equal((await ratingOf(ctx)).count, 2600);

  // One more review (2,601 -> 27 pages) overflows admin refresh cleanly without exceeding 30 calls or writing a partial average.
  await ctx.storage.reviews.put("r2601", published(1, "o-2601"));
  const beforeAdminOverflow = await ctx.storage.ratings.get("mug");
  const adminOverflowMeter = bridgeMeter(ctx);
  await assert.rejects(press(adminOverflowMeter.ctx, "refresh:r1"), /could not be brought up to date/);
  assert.ok(adminOverflowMeter.total <= 30, `admin refresh overflow used ${adminOverflowMeter.total} calls`);
  assert.equal(adminOverflowMeter.calls.filter(call => call === "storage.ratings.compareAndSet").length, 0);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), beforeAdminOverflow);
});
