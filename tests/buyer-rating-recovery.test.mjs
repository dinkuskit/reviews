import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { BRIDGE_LIMIT, bridgeMeter } from "./request-budget-fixture.mjs";
import { review, shopper, staff, store } from "./store.mjs";

const rating = (value, count) => ({ value, count, scale_min: 1, scale_max: 5 });
const post = (ctx, path, input) => plugin.routes[path].handler({ input, request: { url: "", method: "POST", headers: {} } }, ctx);
const read = async (ctx, path, productId = "mug") => JSON.parse((await plugin.routes[path].handler(shopper(`/${path}?product=${productId}`), ctx)).body.value);
const done = { ok: true, state: "done" };
const already = { ok: true, result: "done" };

async function fixture(priorCount = 1) {
  const ctx = store();
  const shippedAt = new Date(Date.now() - 15 * 86_400_000).toISOString();
  for (let index = 0; index < priorCount; index++) {
    await ctx.storage.reviews.put(`earlier-${index}`, review({ stars: 5 }));
  }
  await ctx.storage.ratings.put("mug", { value: 5, count: priorCount, turn: 1 });
  await ctx.storage.reviews.put("sibling", review({ productId: "tent", stars: 4 }));
  await ctx.storage.ratings.put("tent", { value: 4, count: 1, turn: 1 });
  await ctx.storage.shipped.put("order-1", {
    orderId: "order-1", shippedAt, receivedAt: shippedAt, email: "shopper@example.test", name: "Sample Shopper", state: "waiting",
    lines: [{ productId: "mug", productName: "Camp Mug" }],
  });
  await plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: new Date().toISOString() }, ctx);
  assert.equal(ctx.sent.length, 1);
  const url = new URL(ctx.sent[0].text.match(/https:\/\/\S+/u)[0]);
  const link = Object.fromEntries(url.searchParams);
  const input = { ...link, stars: "3", body: "Fits a small stove.", name: "Sample S." };
  return { ctx, link, input };
}

const changed = input => ({ ...input, stars: "1", body: "Changed review", name: "Different name" });

for (const retry of ["write", "send"]) {
  test(`a saved review repairs its rating when the buyer retries ${retry === "write" ? "opening the link" : "sending the form"}`, async () => {
    const { ctx, link, input } = await fixture();
    const commitRating = ctx.storage.ratings.compareAndSet;
    ctx.storage.ratings.compareAndSet = async () => { throw new Error("Rating write refused"); };
    await assert.rejects(post(ctx, "send", input), /Rating write refused/u);
    const initial = await read(ctx, "list");
    assert.deepEqual(initial.rating, rating(5, 1));
    assert.equal(initial.reviews.length, 2);
    const buyer = initial.reviews[0];
    assert.equal(buyer.body, input.body);
    assert.equal(buyer.name, input.name);
    assert.equal(buyer.stars, 3);
    assert.equal("ratingPending" in buyer, false);
    // The original review is accepted even while its derived rating cannot be saved.
    assert.deepEqual(await post(ctx, "write", link), done);
    assert.deepEqual((await read(ctx, "rating")).rating, rating(5, 1));
    ctx.storage.ratings.compareAndSet = commitRating;
    assert.deepEqual(await post(ctx, retry, retry === "write" ? link : changed(input)), retry === "write" ? done : already);
    assert.deepEqual((await read(ctx, "rating")).rating, rating(4, 2));
    assert.deepEqual((await read(ctx, "list")).reviews, initial.reviews);
    assert.deepEqual((await read(ctx, "rating", "tent")).rating, rating(4, 1));
    const published = await ctx.storage.reviews.getVersioned(buyer.id);
    const settled = await ctx.storage.ratings.getVersioned("mug");
    assert.equal(published.value.ratingPending, undefined);
    assert.deepEqual(await post(ctx, "write", link), done);
    assert.deepEqual(await post(ctx, "send", changed(input)), already);
    assert.deepEqual(await ctx.storage.ratings.getVersioned("mug"), settled);
    assert.deepEqual(await ctx.storage.reviews.getVersioned(buyer.id), published);
    assert.equal(ctx.storage.reviews.rows.size, 3);
  });
}

test("a refusal when clearing the recovery marker does not reject a review whose rating was saved", async () => {
  const { ctx, link, input } = await fixture();
  const commitReview = ctx.storage.reviews.compareAndSet;
  ctx.storage.reviews.compareAndSet = async (id, revision, value) => {
    if (revision !== null) throw new Error("Cleanup write refused");
    return commitReview(id, revision, value);
  };
  assert.deepEqual(await post(ctx, "send", input), { ok: true, result: "sent" });
  const before = await read(ctx, "list");
  assert.deepEqual(before.rating, rating(4, 2));
  assert.equal((await ctx.storage.reviews.get(before.reviews[0].id)).ratingPending, true);
  ctx.storage.reviews.compareAndSet = commitReview;
  assert.deepEqual(await post(ctx, "write", link), done);
  assert.deepEqual(await read(ctx, "list"), before);
  assert.equal((await ctx.storage.reviews.get(before.reviews[0].id)).ratingPending, undefined);
});

async function buyerTurn(t, ctx, route, input, expected, refused) {
  const meter = bridgeMeter(ctx);
  let actual, error;
  try { actual = await post(meter.ctx, route, input); } catch (failure) { error = failure; }
  const declined = meter.calls.slice(BRIDGE_LIMIT);
  t.diagnostic(JSON.stringify({ route, actual, error: error?.message, attemptedCalls: meter.total, declined }));
  assert.deepEqual(declined, refused);
  assert.ifError(error);
  assert.deepEqual(actual, expected);
  return meter.calls;
}

test("reopening or resending a saved review still says done when rating repair and its warning run out of calls", async t => {
  // 27 rating pages: the refresh reaches the call limit just before saving the rating.
  const { ctx, link, input } = await fixture(2600);
  const commitRating = ctx.storage.ratings.compareAndSet;
  ctx.storage.ratings.compareAndSet = async () => { throw new Error("Rating write refused"); };
  await assert.rejects(post(ctx, "send", input), /Rating write refused/u);
  ctx.storage.ratings.compareAndSet = commitRating;
  const [buyer] = (await read(ctx, "list")).reviews;
  const original = await ctx.storage.reviews.getVersioned(buyer.id);
  assert.equal(original.value.ratingPending, true);
  const before = await ctx.storage.ratings.getVersioned("mug");
  const refused = ["storage.ratings.compareAndSet", "log.warn"];
  await buyerTurn(t, ctx, "write", link, done, refused);
  await buyerTurn(t, ctx, "send", changed(input), already, refused);
  assert.deepEqual(await ctx.storage.reviews.getVersioned(buyer.id), original);
  assert.deepEqual(await ctx.storage.ratings.getVersioned("mug"), before);
  assert.equal(ctx.storage.reviews.rows.size, 2602); // Includes the sibling product.
});

test("a fresh submission says sent when the rating is saved but no calls remain to clear the marker or warn", async t => {
  // 24 pages let the initial publish save the rating on call 30, but not clear the marker.
  const { ctx, link, input } = await fixture(2300);
  await buyerTurn(t, ctx, "send", input, { ok: true, result: "sent" }, ["storage.reviews.compareAndSet", "log.warn"]);
  const visible = await read(ctx, "list");
  assert.deepEqual(visible.rating, rating(5, 2301));
  const [buyer] = visible.reviews;
  assert.equal(buyer.stars, 3);
  assert.equal(buyer.body, input.body);
  assert.equal((await ctx.storage.reviews.get(buyer.id)).ratingPending, true);

  // Reopening starts a new turn with room for the cleanup, and subsequent replays are read-only.
  await buyerTurn(t, ctx, "write", link, done, []);
  assert.equal((await ctx.storage.reviews.get(buyer.id)).ratingPending, undefined);
  const settled = await ctx.storage.ratings.getVersioned("mug");
  assert.deepEqual(await buyerTurn(t, ctx, "send", changed(input), already, []), ["storage.shipped.get", "storage.reviews.getVersioned"]);
  assert.deepEqual(await ctx.storage.ratings.getVersioned("mug"), settled);
  assert.deepEqual(await read(ctx, "list"), visible);
});

test("a review hidden after a failed rating write stays hidden when the buyer returns", async () => {
  const { ctx, link, input } = await fixture();
  const commitRating = ctx.storage.ratings.compareAndSet;
  ctx.storage.ratings.compareAndSet = async () => { throw new Error("Rating write refused"); };
  await assert.rejects(post(ctx, "send", input), /Rating write refused/u);
  const { reviews: [buyer] } = await read(ctx, "list");
  ctx.storage.ratings.compareAndSet = commitRating;
  await plugin.routes.admin.handler(staff({ type: "block_action", action_id: `hide:${buyer.id}` }), ctx);
  assert.deepEqual(await post(ctx, "write", link), done);
  assert.equal((await ctx.storage.reviews.get(buyer.id)).status, "hidden");
  const visible = await read(ctx, "list");
  assert.equal(visible.reviews.length, 1);
  assert.deepEqual(visible.rating, rating(5, 1));
});
