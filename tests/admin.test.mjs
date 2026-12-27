import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { review, shopper, staff, store } from "./store.mjs";

const admin = plugin.routes.admin.handler;
const text = response => JSON.stringify(response);
const press = (ctx, action_id, value) => admin(staff({ type: "block_action", action_id, value }), ctx);
const submit = (ctx, action_id, values) => admin(staff({ type: "form_submit", action_id, values }), ctx);
const ratingOf = async (ctx, product = "mug") => JSON.parse((await plugin.routes.rating.handler(shopper(`/rating?product=${product}`), ctx)).body.value).rating;
const valid = response => { const checked = validateBlockResponse(response); assert.equal(checked.valid, true, JSON.stringify(checked.errors)); };
/** A public read as the storefront receives it: HTTP 200 and the JSON body. */
const publicGet = async (ctx, name, product) => {
  const response = await plugin.routes[name].handler(shopper(`/${name}?product=${product}`), ctx);
  assert.equal(response.status, 200);
  return JSON.parse(response.body.value);
};
/** The derived rating write is refused, then storage answers again. The review write is left alone. */
const blockRatingWrite = async (ctx, action) => {
  const compareAndSet = ctx.storage.ratings.compareAndSet;
  ctx.storage.ratings.compareAndSet = async () => ({ applied: false });
  try {
    await assert.rejects(action, /could not be brought up to date/);
  } finally {
    ctx.storage.ratings.compareAndSet = compareAndSet;
  }
};
const actionIds = response => response.blocks.find(block => block.type === "actions").elements.map(button => button.action_id);

test("the admin route is private and for Editors and Administrators", async () => {
  assert.equal(plugin.routes.admin.public, false);
  assert.equal(plugin.routes.admin.permission, "content:edit_any");
  const refused = [staff({ type: "page_load" }, 30), { ...staff({ type: "page_load" }), user: undefined }, { ...staff({ type: "page_load" }, 50), ui: { surface: "editor-panel" } }];
  for (const route of refused) {
    const response = await admin(route, store());
    assert.match(text(response), /Editors and Administrators/);
    assert.doesNotMatch(text(response), /No reviews yet/);
  }
});

test("an empty store says plainly how reviews arrive", async () => {
  for (const role of [40, 50]) {
    const response = await admin(staff({ type: "page_load" }, role), store());
    valid(response);
    assert.match(text(response), /No reviews yet/);
    assert.match(text(response), /A buyer is asked by email after their order ships/);
    assert.match(text(response), /Hold every new review until I approve it/);
  }
});

test("the table lists reviews newest first, 20 a page, and filters by status", async () => {
  const ctx = store();
  for (let n = 1; n <= 23; n++) await ctx.storage.reviews.put(`r${n}`, review({ name: `Buyer ${n}`, status: n === 23 ? "pending" : "published" }));
  const first = await admin(staff({ type: "page_load" }), ctx);
  valid(first);
  const table = first.blocks.find(block => block.type === "table");
  assert.equal(table.rows.length, 20);
  assert.match(table.rows[0].from, /^Buyer 23 · /);
  assert.equal(table.rows[0].status, "🟡 Waiting for approval");
  assert.equal(table.rows[0].review.label, "★★★★★ Camp Mug");
  assert.deepEqual(first.blocks.find(block => block.type === "stats").items.map(item => item.value), [22, 1, 0]);

  const pages = response => response.blocks.find(block => block.block_id === "review-pages")?.elements;
  const [older] = pages(first);
  assert.equal(older.label, "Older reviews");
  assert.equal(table.next_cursor, undefined, "the renderer won't show a Load more button");
  const rest = await press(ctx, older.action_id, older.value);
  valid(rest);
  const more = rest.blocks.find(block => block.type === "table");
  assert.deepEqual(more.rows.map(row => row.from.split(" · ")[0]), ["Buyer 3", "Buyer 2", "Buyer 1"]);
  assert.deepEqual(pages(rest).map(button => button.label), ["Newest reviews"]);

  const published = await press(ctx, "list", "published");
  const [olderPublished] = pages(published);
  const publishedRest = await press(ctx, olderPublished.action_id, olderPublished.value);
  const [newestPublished] = pages(publishedRest);
  const restored = await press(ctx, newestPublished.action_id, newestPublished.value);
  valid(restored);
  assert.equal(newestPublished.action_id, olderPublished.action_id, "keep the last-page control focused when it changes label");
  const restoredRows = restored.blocks.find(block => block.type === "table").rows;
  assert.equal(restoredRows.length, 20);
  assert.match(restoredRows[0].from, /^Buyer 22 · /);

  const waiting = (await press(ctx, "list", "pending")).blocks.find(block => block.type === "table");
  assert.deepEqual(waiting.rows.map(row => row.review.value), ["r23"]);
  assert.equal(waiting.page_action_id, "more:pending");
  const none = (await press(ctx, "list", "spam")).blocks.find(block => block.type === "table");
  assert.equal(none.rows.length, 0);
  assert.equal(none.empty_text, "No reviews are spam.");
  assert.equal(pages(await press(ctx, "list", "spam")), undefined);
});

test("an intermediate page offers both older and newest reviews", async () => {
  const ctx = store();
  for (let i = 0; i < 41; i++) await ctx.storage.reviews.put(`pending-${i}`, review({ status: "pending" }));
  const pageButtons = response => response.blocks.find(block => block.block_id === "review-pages").elements;
  const [older] = pageButtons(await press(ctx, "list", "pending"));
  const middle = await press(ctx, older.action_id, older.value);
  const [next, newest] = pageButtons(middle);
  assert.deepEqual([next.label, newest.label], ["Older reviews", "Newest reviews"]);
  assert.notEqual(next.action_id, newest.action_id, "the renderer needs distinct action keys");
  assert.equal(newest.value, "pending");
  assert.equal((await press(ctx, next.action_id, next.value)).blocks.find(block => block.type === "table").rows.length, 1);
});

test("hiding, marking as spam and publishing again move the product's rating with them", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5 }));
  await ctx.storage.reviews.put("two", review({ stars: 2 }));
  await ctx.storage.reviews.put("held", review({ stars: 1, status: "pending" }));

  const opened = await press(ctx, "open", "two");
  valid(opened);
  assert.match(text(opened), /Sam T\./);
  assert.deepEqual(opened.blocks.find(block => block.type === "actions").elements.map(button => button.action_id), ["hide:two", "spam:two", "refresh:two", "list"]);

  const hidden = await press(ctx, "hide:two");
  valid(hidden);
  assert.equal(hidden.toast.type, "success");
  assert.equal((await ctx.storage.reviews.get("two")).status, "hidden");
  assert.deepEqual(await ratingOf(ctx), { value: 5, scale_min: 1, scale_max: 5, count: 1 });

  await press(ctx, "spam:five");
  assert.equal((await ctx.storage.reviews.get("five")).status, "spam");
  assert.equal(await ratingOf(ctx), null, "a product with no published review has no rating");

  const approved = await press(ctx, "publish:held");
  assert.match(text(approved), /Published\. It counts/);
  await press(ctx, "publish:two");
  assert.deepEqual(await ratingOf(ctx), { value: 1.5, scale_min: 1, scale_max: 5, count: 2 });
});

test("two moderation presses at once on one product never leave an older rating behind", async () => {
  // The first press reads the product's published reviews, then a second press lands whole before the
  // first one writes its answer. Each case ends with the rating the reviews themselves give.
  const cases = [
    { start: { five: "published", one: "published" }, first: "hide:one", second: "hide:five", rating: null },
    { start: { five: "published", one: "hidden" }, first: "publish:one", second: "spam:five", rating: { value: 1, scale_min: 1, scale_max: 5, count: 1 } },
    { start: { five: "pending", one: "pending" }, first: "publish:five", second: "publish:one", rating: { value: 3, scale_min: 1, scale_max: 5, count: 2 } },
    { start: { five: "pending", one: "hidden" }, first: "publish:five", second: "hide:five", rating: null },
  ];
  for (const { start, first, second, rating } of cases) {
    const ctx = store();
    await ctx.storage.reviews.put("five", review({ stars: 5, status: "pending" }));
    await ctx.storage.reviews.put("one", review({ stars: 1, status: "pending" }));
    for (const [id, status] of Object.entries(start)) if (status !== "pending") await press(ctx, `${status === "published" ? "publish" : "hide"}:${id}`);
    const query = ctx.storage.reviews.query;
    let between = true;
    ctx.storage.reviews.query = async options => {
      const page = await query(options);
      if (between && options?.where?.status === "published" && options.limit === 100) {
        between = false;
        assert.equal((await press(ctx, second)).toast.type, "success", second);
      }
      return page;
    };
    assert.equal((await press(ctx, first)).toast.type, "success", first);
    assert.equal(between, false);
    assert.deepEqual(await ratingOf(ctx), rating, `${first} with ${second} in between`);
  }
});

test("no owner action changes a buyer's stars, words, name, date or order", async () => {
  const ctx = store();
  const written = review({ stars: 1, body: "Arrived cracked.", name: "Verified buyer" });
  await ctx.storage.reviews.put("r1", written);
  await press(ctx, "hide:r1");
  await press(ctx, "spam:r1");
  await press(ctx, "publish:r1");
  await submit(ctx, "reply:r1", { reply: "Sorry about that. A new one is on its way.", stars: 5, body: "Great!", name: "Owner", status: "hidden" });
  const { reply, ...kept } = await ctx.storage.reviews.get("r1");
  assert.deepEqual(kept, written);
  assert.equal(reply.body, "Sorry about that. A new one is on its way.");
  // Nothing on the route writes a review, and "pending" cannot be chosen by the owner.
  for (const action of ["pending:r1", "delete:r1", "create", "stars:r1"]) assert.deepEqual(await press(ctx, action, 5), { blocks: [] });
  assert.equal(await ctx.storage.reviews.count(), 1);
  assert.equal((await ctx.storage.reviews.get("r1")).status, "published");
});

test("one public reply, replaced by saving again and removed by saving empty", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("r1", review());
  const saved = await submit(ctx, "reply:r1", { reply: "  Thank you!  " });
  valid(saved);
  assert.match(saved.toast.message, /Reply saved/);
  assert.equal((await ctx.storage.reviews.get("r1")).reply.body, "Thank you!");
  await submit(ctx, "reply:r1", { reply: "Thanks, Sam." });
  assert.equal((await ctx.storage.reviews.get("r1")).reply.body, "Thanks, Sam.");

  const long = await submit(ctx, "reply:r1", { reply: "x".repeat(2001) });
  valid(long);
  assert.match(text(long), /up to 2000 characters\. Yours is 2001/);
  assert.equal((await ctx.storage.reviews.get("r1")).reply.body, "Thanks, Sam.");

  const removed = await submit(ctx, "reply:r1", { reply: "   " });
  assert.match(removed.toast.message, /Reply removed/);
  assert.equal("reply" in await ctx.storage.reviews.get("r1"), false);
  assert.equal(await ctx.storage.ratings.count(), 0, "a reply never touches the rating");
});

test("reply feedback agrees with the public list before and after publication", async () => {
  for (const status of ["pending", "hidden", "spam"]) {
    const ctx = store();
    await ctx.storage.reviews.put("r1", review({ status }));
    const opened = await press(ctx, "open", "r1");
    const field = opened.blocks.find(block => block.type === "form").fields[0];
    assert.match(field.placeholder, /only while the review is published/);

    const saved = await submit(ctx, "reply:r1", { reply: "Thanks for the feedback." });
    valid(saved);
    assert.equal(saved.toast.message, "Reply saved. Shoppers won't see it unless you publish the review.");
    assert.equal((await ctx.storage.reviews.get("r1")).status, status);
    assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews, []);

    await press(ctx, "publish:r1");
    assert.equal((await publicGet(ctx, "list", "mug")).reviews[0].reply.body, "Thanks for the feedback.");
    const updated = await submit(ctx, "reply:r1", { reply: "Thanks again." });
    assert.equal(updated.toast.message, "Reply saved. Shoppers see it under the review.");
    assert.equal((await publicGet(ctx, "list", "mug")).reviews[0].reply.body, "Thanks again.");
  }
});

test("a refused reply explains the problem beside the reply form", async () => {
  const ctx = store();
  const original = review({ reply: { body: "Thanks for your review.", at: "2026-11-01T00:00:00.000Z" } });
  await ctx.storage.reviews.put("r1", original);
  const drafts = [["x".repeat(2001), /Yours is 2001/], ["A draft\u0007", /characters that cannot be shown/]];
  for (const [reply, reason] of drafts) {
    const response = await submit(ctx, "reply:r1", { reply });
    valid(response);
    const form = response.blocks.findIndex(block => block.type === "form");
    const error = response.blocks[form - 1];
    assert.equal(error.type, "banner");
    assert.equal(error.title, "Not saved");
    assert.match(error.description, reason);
    assert.equal(response.blocks[form].submit.action_id, "reply:r1");
    assert.deepEqual(await ctx.storage.reviews.get("r1"), original);
    assert.equal((await publicGet(ctx, "list", "mug")).reviews[0].reply.body, original.reply.body);
  }
});

test("a review that is gone or just changed is said plainly", async () => {
  const ctx = store();
  for (const response of [await press(ctx, "open", "nope"), await press(ctx, "hide:nope"), await submit(ctx, "reply:nope", { reply: "hi" })]) {
    valid(response);
    assert.equal(response.toast.message, "That review is no longer here.");
  }
  await ctx.storage.reviews.put("r1", review());
  const racing = ctx.storage.reviews.compareAndSet;
  ctx.storage.reviews.compareAndSet = async () => ({ applied: false });
  const lost = await press(ctx, "hide:r1");
  valid(lost);
  assert.match(lost.blocks[1].description, /The review changed just now/, "moderation still reports the problem at the top of the review");
  ctx.storage.reviews.compareAndSet = racing;
  assert.equal((await ctx.storage.reviews.get("r1")).status, "published");
});

test("the approve-first switch is off until the owner turns it on", async () => {
  const ctx = store();
  const toggle = response => response.blocks.find(block => block.type === "form").fields[0].initial_value;
  assert.equal(toggle(await admin(staff({ type: "page_load" }), ctx)), false);
  const on = await submit(ctx, "save_settings", { approveFirst: true, requestsOn: true, requestDays: 14, remindersOn: true, reminderDays: 7 });
  assert.equal(on.toast.message, "Saved.");
  assert.equal(toggle(await admin(staff({ type: "page_load" }), ctx)), true);
  const off = await submit(ctx, "save_settings", { requestsOn: true, requestDays: 14, remindersOn: true, reminderDays: 7 });
  assert.equal(off.toast.message, "Saved.");
  assert.equal(toggle(off), false);
});

test("a made-up action name never writes a review", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5 }));
  await press(ctx, "hide:two-none");
  const before = JSON.stringify([[...ctx.storage.reviews.rows], [...ctx.storage.ratings.rows]]);
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    assert.deepEqual(await press(ctx, `${name}:five`), { blocks: [] }, name);
    assert.deepEqual(await submit(ctx, `${name}:five`, { reply: "hi" }), { blocks: [] }, name);
    // The same names as a filter fall back to the whole list.
    const listed = await press(ctx, "list", name);
    valid(listed);
    assert.deepEqual(listed.blocks.find(block => block.type === "table").rows.map(row => row.review.value), ["five"], name);
    assert.equal((await press(ctx, `more:${name}`)).blocks.find(block => block.type === "table").page_action_id, "more:all", name);
  }
  assert.equal(JSON.stringify([[...ctx.storage.reviews.rows], [...ctx.storage.ratings.rows]]), before);
  assert.equal((await ctx.storage.reviews.get("five")).status, "published");
});

test("a record that is not a review is never shown", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("bad-stars", review({ stars: 6 }));
  await ctx.storage.reviews.put("bad-status", review({ status: "featured" }));
  await ctx.storage.reviews.put("good", review());
  const table = (await admin(staff({ type: "page_load" }), ctx)).blocks.find(block => block.type === "table");
  assert.deepEqual(table.rows.map(row => row.review.value), ["good"]);
  assert.equal((await press(ctx, "open", "bad-stars")).toast.message, "That review is no longer here.");
});

test("publish and hide with no fault count only the published reviews of that product", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5, status: "pending" }));
  await ctx.storage.reviews.put("four", review({ stars: 4, status: "pending" }));
  await ctx.storage.reviews.put("tent", review({ stars: 1, status: "pending", productId: "tent", productName: "Tent" }));
  await press(ctx, "publish:five");
  await press(ctx, "publish:four");
  await press(ctx, "publish:tent");
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 4.5, scale_min: 1, scale_max: 5, count: 2 });
  assert.deepEqual((await publicGet(ctx, "rating", "tent")).rating, { value: 1, scale_min: 1, scale_max: 5, count: 1 });
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews.map(item => item.id), ["four", "five"]);

  const hidden = await press(ctx, "hide:four");
  valid(hidden);
  assert.equal(hidden.toast.type, "success");
  assert.equal((await ctx.storage.reviews.get("four")).status, "hidden");
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews.map(item => item.id), ["five"]);
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });
  assert.deepEqual((await publicGet(ctx, "rating", "tent")).rating, { value: 1, scale_min: 1, scale_max: 5, count: 1 });
});

test("a retried hide leaves the review hidden and drops it from the product's rating", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5, status: "pending" }));
  const published = await press(ctx, "publish:five");
  assert.equal(published.toast.type, "success");
  assert.deepEqual(await publicGet(ctx, "rating", "mug"), { productId: "mug", rating: { value: 5, scale_min: 1, scale_max: 5, count: 1 } });

  await blockRatingWrite(ctx, press(ctx, "hide:five"));
  assert.equal((await ctx.storage.reviews.get("five")).status, "hidden");
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews, []);
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });

  const before = await ctx.storage.reviews.get("five");
  const retried = await press(ctx, "hide:five");
  valid(retried);
  assert.equal(retried.toast.message, "Hidden. It no longer counts in the product's rating.");
  assert.equal(actionIds(retried).includes("hide:five"), false);
  assert.equal(actionIds(retried).includes("refresh:five"), true);
  assert.deepEqual(await ctx.storage.reviews.get("five"), before);
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews, []);
  assert.equal((await publicGet(ctx, "rating", "mug")).rating, null);
  assert.equal((await ctx.storage.ratings.get("mug")).count, 0);
});

test("a hide retry still reconciles when the review write does not apply", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5, status: "hidden" }));
  await ctx.storage.ratings.put("mug", { value: 5, count: 1, turn: 3 });
  const compareAndSet = ctx.storage.reviews.compareAndSet;
  ctx.storage.reviews.compareAndSet = async () => ({ applied: false });
  try {
    const hidden = await press(ctx, "hide:five");
    valid(hidden);
    assert.equal(hidden.toast.message, "Hidden. It no longer counts in the product's rating.");
    assert.equal((await ctx.storage.reviews.get("five")).status, "hidden");
    assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews, []);
    assert.equal((await publicGet(ctx, "rating", "mug")).rating, null);
  } finally {
    ctx.storage.reviews.compareAndSet = compareAndSet;
  }
});

test("a retried publish and a retried spam mark bring the rating into line", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5, status: "pending" }));
  await ctx.storage.reviews.put("two", review({ stars: 2, status: "pending" }));
  await blockRatingWrite(ctx, press(ctx, "publish:five"));
  assert.equal((await ctx.storage.reviews.get("five")).status, "published");
  assert.equal((await publicGet(ctx, "rating", "mug")).rating, null);
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews.map(item => item.id), ["five"]);

  const again = await press(ctx, "publish:five");
  assert.match(again.toast.message, /Published\. It counts/);
  assert.equal((await ctx.storage.reviews.get("five")).status, "published");
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });

  await press(ctx, "publish:two");
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 3.5, scale_min: 1, scale_max: 5, count: 2 });
  await blockRatingWrite(ctx, press(ctx, "spam:two"));
  assert.equal((await ctx.storage.reviews.get("two")).status, "spam");
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews.map(item => item.id), ["five"]);
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 3.5, scale_min: 1, scale_max: 5, count: 2 });

  const spammed = await press(ctx, "spam:two");
  assert.match(spammed.toast.message, /Marked as spam/);
  assert.equal((await ctx.storage.reviews.get("two")).status, "spam");
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews.map(item => item.id), ["five"]);
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });
});

test("after a failed hide, reloading the review offers a rating update that leaves the review hidden", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5, status: "pending", body: "Still hidden after reload." }));
  await press(ctx, "publish:five");
  await blockRatingWrite(ctx, press(ctx, "hide:five"));

  const reloaded = await admin(staff({ type: "page_load" }), ctx);
  valid(reloaded);
  assert.match(text(reloaded), /⚪ Hidden/);
  const opened = await press(ctx, "open", "five");
  valid(opened);
  assert.match(text(opened), /Still hidden after reload/);
  const actions = actionIds(opened);
  assert.equal(actions.includes("hide:five"), false);
  assert.equal(actions.includes("publish:five"), true);
  const update = opened.blocks.find(block => block.type === "actions").elements.find(button => button.action_id === "refresh:five");
  assert.equal(update.label, "Update the product's rating");
  assert.equal(update.confirm, undefined);
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });

  const before = await ctx.storage.reviews.get("five");
  const updated = await press(ctx, "refresh:five");
  valid(updated);
  assert.equal(updated.toast.message, "The product's rating now counts only published reviews.");
  assert.deepEqual(await ctx.storage.reviews.get("five"), before);
  assert.equal(before.status, "hidden");
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews, []);
  assert.equal((await publicGet(ctx, "rating", "mug")).rating, null);
  assert.equal((await ctx.storage.ratings.get("mug")).count, 0);
});

test("a rating update that cannot be saved leaves the review as it was", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5, status: "hidden" }));
  await ctx.storage.ratings.put("mug", { value: 5, count: 1, turn: 1 });
  const before = await ctx.storage.reviews.get("five");
  await blockRatingWrite(ctx, press(ctx, "refresh:five"));
  assert.deepEqual(await ctx.storage.reviews.get("five"), before);
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 5, scale_min: 1, scale_max: 5, count: 1 });
});

test("updating the rating of a review that is gone is said plainly", async () => {
  const gone = await press(store(), "refresh:missing");
  valid(gone);
  assert.equal(gone.toast.message, "That review is no longer here.");
});

test("a rating saved without a turn still loads for the public routes", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("old", review({ stars: 5, status: "hidden", body: "Old hidden review." }));
  await ctx.storage.reviews.put("kept", review({ stars: 4, status: "published", productId: "tent", productName: "Tent", body: "Old published review." }));
  await ctx.storage.ratings.put("mug", { value: 5, count: 1 });
  await ctx.storage.ratings.put("tent", { value: 4, count: 1, turn: 2 });
  assert.deepEqual(await publicGet(ctx, "rating", "mug"), { productId: "mug", rating: { value: 5, scale_min: 1, scale_max: 5, count: 1 } });
  assert.deepEqual(await publicGet(ctx, "rating", "tent"), { productId: "tent", rating: { value: 4, scale_min: 1, scale_max: 5, count: 1 } });
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews, []);
  const tent = await publicGet(ctx, "list", "tent");
  assert.deepEqual(tent.reviews.map(item => item.id), ["kept"]);
  assert.equal(tent.reviews[0].body, "Old published review.");
  assert.equal("orderId" in tent.reviews[0], false);
  const opened = await press(ctx, "open", "old");
  valid(opened);
  assert.match(text(opened), /Old hidden review/);
  assert.equal((await ctx.storage.reviews.get("old")).status, "hidden");
  assert.deepEqual(await ctx.storage.ratings.get("tent"), { value: 4, count: 1, turn: 2 });
});

test("hiding a review that is already hidden brings a stored rating into line", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("old", review({ stars: 5, status: "hidden" }));
  await ctx.storage.reviews.put("kept", review({ stars: 4, status: "published", productId: "tent", productName: "Tent" }));
  await ctx.storage.ratings.put("mug", { value: 5, count: 1 });
  await ctx.storage.ratings.put("tent", { value: 4, count: 1, turn: 2 });
  const before = await ctx.storage.reviews.get("old");
  const hidden = await press(ctx, "hide:old");
  valid(hidden);
  assert.equal(hidden.toast.message, "Hidden. It no longer counts in the product's rating.");
  assert.deepEqual(await ctx.storage.reviews.get("old"), before);
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews, []);
  assert.equal((await publicGet(ctx, "rating", "mug")).rating, null);
  assert.equal((await ctx.storage.ratings.get("mug")).count, 0);
  assert.deepEqual(await ctx.storage.ratings.get("tent"), { value: 4, count: 1, turn: 2 });
});

test("updating the product's rating recounts every published review already stored", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("five", review({ stars: 5, status: "published" }));
  await ctx.storage.reviews.put("three", review({ stars: 3, status: "published" }));
  await ctx.storage.reviews.put("hidden", review({ stars: 1, status: "hidden" }));
  await ctx.storage.ratings.put("mug", { value: 5, count: 1 });
  const opened = await press(ctx, "open", "hidden");
  valid(opened);
  assert.equal(actionIds(opened).includes("refresh:hidden"), true);
  const before = await ctx.storage.reviews.get("hidden");
  const updated = await press(ctx, "refresh:hidden");
  valid(updated);
  assert.equal(updated.toast.type, "success");
  assert.deepEqual(await ctx.storage.reviews.get("hidden"), before);
  assert.deepEqual((await publicGet(ctx, "list", "mug")).reviews.map(item => item.id), ["three", "five"]);
  assert.deepEqual((await publicGet(ctx, "rating", "mug")).rating, { value: 4, scale_min: 1, scale_max: 5, count: 2 });
});
