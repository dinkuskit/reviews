import test from "node:test";
import assert from "node:assert/strict";
import { BRIDGE_LIMIT, bridgeMeter, plugin, review, shopper, staff, store } from "./store.mjs";

const DAY = 86_400_000;
const admin = plugin.routes.admin.handler;
const press = (ctx, action_id, value) => admin(staff({ type: "block_action", action_id, value }), ctx);
const run = ctx => plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: new Date().toISOString() }, ctx);
const send = (ctx, fields) => plugin.routes.send.handler({ input: fields, request: { url: "", method: "POST", headers: {} } }, ctx);
const publicRating = async (ctx, product = "mug") => {
  const response = await plugin.routes.rating.handler(shopper(`/rating?product=${product}`), ctx);
  assert.equal(response.status, 200);
  return JSON.parse(response.body.value);
};
const publicList = async (ctx, product = "mug") => {
  const response = await plugin.routes.list.handler(shopper(`/list?product=${product}`), ctx);
  assert.equal(response.status, 200);
  return JSON.parse(response.body.value);
};
const reviewLinks = message => [...message.text.matchAll(/https:\/\/\S+/g)].map(([href]) => href).filter(url => !url.endsWith("&stop=1"));
const fieldsOf = (url, over = {}) => {
  const q = new URL(url).searchParams;
  return { o: q.get("o"), p: q.get("p"), k: q.get("k"), ...over };
};

test("incremental create and moderation transitions maintain 5-star counts in O(1) bridge calls", async () => {
  const ctx = store();
  const shippedAt = new Date(Date.now() - 15 * DAY).toISOString();
  for (let i = 1; i <= 3; i++) {
    await ctx.storage.shipped.put(`order-${i}`, {
      orderId: `order-${i}`, shippedAt, email: `b${i}@example.test`, name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
    });
  }
  await run(ctx);
  assert.equal(ctx.sent.length, 3);

  const expectedCounts = [
    [0, 0, 0, 0, 1],
    [0, 1, 0, 0, 1],
    [0, 1, 0, 1, 1],
  ];
  const stars = ["5", "2", "4"];
  for (let i = 0; i < 3; i++) {
    const meter = bridgeMeter(ctx);
    const [link] = reviewLinks(ctx.sent[i]);
    const res = await send(meter.ctx, fieldsOf(link, { stars: stars[i], name: `Buyer ${i + 1}` }));
    assert.deepEqual(res, { ok: true, result: "sent" });
    assert.equal(meter.total, 7);
    assert.equal(meter.calls.filter(c => c === "storage.reviews.query").length, 0);
    assert.equal(meter.calls.filter(c => c === "storage.ratings.getVersioned").length, 1);
    assert.equal(meter.calls.filter(c => c === "storage.ratings.compareAndSet").length, 1);
    const kept = await ctx.storage.ratings.get("mug");
    assert.deepEqual(kept.counts, expectedCounts[i]);
  }
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 3.7, count: 3, sum: 11, counts: [0, 1, 0, 1, 1], turn: 3, epoch: 0,
  });

  // Hide the 2-star review: 4 bridge calls total, 0 review queries.
  const twoId = [...ctx.storage.reviews.rows.entries()].find(([, row]) => row.data.stars === 2)[0];
  const hideMeter = bridgeMeter(ctx);
  assert.equal((await press(hideMeter.ctx, `hide:${twoId}`)).toast.type, "success");
  assert.equal(hideMeter.total, 4);
  assert.equal(hideMeter.calls.filter(c => c === "storage.reviews.query").length, 0);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 4, epoch: 0,
  });

  // Transition between two non-published statuses (hidden -> spam) makes 0 rating calls.
  const spamMeter = bridgeMeter(ctx);
  assert.equal((await press(spamMeter.ctx, `spam:${twoId}`)).toast.type, "success");
  assert.equal(spamMeter.total, 2);
  assert.equal(spamMeter.calls.filter(c => c.startsWith("storage.ratings.")).length, 0);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 4, epoch: 0,
  });

  // Re-publish the 2-star review incrementally in 4 calls.
  const pubMeter = bridgeMeter(ctx);
  assert.equal((await press(pubMeter.ctx, `publish:${twoId}`)).toast.type, "success");
  assert.equal(pubMeter.total, 4);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 3.7, count: 3, sum: 11, counts: [0, 1, 0, 1, 1], turn: 5, epoch: 0,
  });
});

test("incremental CAS retries on conflict within 30 calls and fails cleanly after max retries", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("r0", review({ stars: 4, status: "published" }));
  await ctx.storage.reviews.put("r1", review({ stars: 5, status: "pending" }));
  await ctx.storage.ratings.put("mug", { value: 4, count: 1, sum: 4, counts: [0, 0, 0, 1, 0], turn: 1, epoch: 0 });

  // One transient CAS conflict triggers one retry and succeeds in 6 calls total.
  const origCas = ctx.storage.ratings.compareAndSet;
  let conflicts = 0;
  ctx.storage.ratings.compareAndSet = async (id, expected, data) => {
    if (conflicts === 0) {
      conflicts += 1;
      return { applied: false };
    }
    return origCas(id, expected, data);
  };
  const retryMeter = bridgeMeter(ctx);
  const res = await press(retryMeter.ctx, "publish:r1");
  assert.equal(res.toast.type, "success");
  assert.equal(conflicts, 1);
  assert.ok(retryMeter.total <= 10, `CAS conflict retry used ${retryMeter.total} calls`);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 2, epoch: 0,
  });

  // Persistent CAS conflict rejects cleanly after REFRESH_TRIES without exceeding 30 calls,
  // records the product in the dirty queue, and the next cron tick heals it immediately.
  await ctx.storage.reviews.put("r2", review({ stars: 1, status: "pending" }));
  ctx.storage.ratings.compareAndSet = async () => ({ applied: false });
  const failMeter = bridgeMeter(ctx);
  await assert.rejects(press(failMeter.ctx, "publish:r2"), /could not be brought up to date/);
  assert.ok(failMeter.total <= BRIDGE_LIMIT, `CAS exhaustion used ${failMeter.total} calls`);
  ctx.storage.ratings.compareAndSet = origCas;
  assert.deepEqual((await ctx.kv.get("state:rating-reconcile"))?.dirty, ["mug"]);

  const healMeter = bridgeMeter(ctx);
  await run(healMeter.ctx);
  assert.ok(healMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 3.3, count: 3, sum: 10, counts: [1, 0, 0, 1, 1], turn: 3, epoch: 1,
  });
});

test("pre-upgrade legacy Kept rows remain readable, update in O(1), and upgrade via cron", async () => {
  const ctx = store();
  // Legacy rows without `counts`, `sum`, or `turn` (and one with UCP fields).
  await ctx.storage.reviews.put("m1", review({ productId: "mug", stars: 4, status: "published" }));
  await ctx.storage.reviews.put("m2", review({ productId: "mug", stars: 5, status: "published" }));
  await ctx.storage.reviews.put("m3", review({ productId: "mug", stars: 1, status: "pending" }));
  await ctx.storage.ratings.put("mug", { value: 4.5, count: 2 });
  await ctx.storage.reviews.put("t1", review({ productId: "tent", stars: 5, status: "published" }));
  await ctx.storage.ratings.put("tent", { value: 5, scale_min: 1, scale_max: 5, count: 1 });

  // Public read responses stay 100% backwards-compatible.
  assert.deepEqual(await publicRating(ctx, "mug"), {
    productId: "mug",
    rating: { value: 4.5, scale_min: 1, scale_max: 5, count: 2 },
  });
  assert.deepEqual((await publicList(ctx, "tent")).rating, {
    value: 5, scale_min: 1, scale_max: 5, count: 1,
  });

  // Publishing m3 on a legacy row runs in O(1) without scanning reviews.
  const pubMeter = bridgeMeter(ctx);
  assert.equal((await press(pubMeter.ctx, "publish:m3")).toast.type, "success");
  assert.equal(pubMeter.total, 4);
  assert.equal(pubMeter.calls.filter(c => c === "storage.reviews.query").length, 0);
  const afterDelta = await ctx.storage.ratings.get("mug");
  assert.equal(afterDelta.count, 3);
  assert.equal(afterDelta.counts, undefined, "counts stays absent until cron computes exact buckets");

  // Cron reconciliation upgrades both legacy rows with exact 5-star counts.
  const cronMeter = bridgeMeter(ctx);
  await run(cronMeter.ctx);
  assert.ok(cronMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 3.3, count: 3, sum: 10, counts: [1, 0, 0, 1, 1], turn: 2, epoch: 1,
  });
  assert.deepEqual(await ctx.storage.ratings.get("tent"), {
    value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 1, epoch: 1,
  });
});

test("resumable cron reconciliation rebuilds a 2,601-review legacy product across ticks within 30 calls", async () => {
  const ctx = store();
  for (let n = 1; n <= 2600; n++) {
    await ctx.storage.reviews.put(`r${n}`, review({ stars: n <= 1100 ? 4 : 5, status: "published", orderId: `o-${n}` }));
  }
  await ctx.storage.reviews.put("r2601", review({ stars: 1, status: "published", orderId: "o-2601" }));
  // Legacy row with drifted count/value and no 5-star counts.
  await ctx.storage.ratings.put("mug", { value: 4.5, count: 2000, turn: 1 });

  let ticks = 0;
  while (ticks < 10) {
    const meter = bridgeMeter(ctx);
    await run(meter.ctx);
    ticks += 1;
    assert.ok(meter.total <= BRIDGE_LIMIT, `tick ${ticks} used ${meter.total} calls`);
    const reconcileState = await ctx.kv.get("state:rating-reconcile");
    if (reconcileState !== null) {
      assert.equal(Object.getPrototypeOf(reconcileState), Object.prototype);
    }
    const kept = await ctx.storage.ratings.get("mug");
    if (kept?.counts) break;
  }
  assert.ok(ticks >= 2 && ticks <= 5, `expected multi-tick rebuild, took ${ticks} ticks`);
  const finalKept = await ctx.storage.ratings.get("mug");
  assert.equal(Object.getPrototypeOf(finalKept), Object.prototype);
  assert.deepEqual(finalKept, {
    value: 4.6, count: 2601, sum: 11901, counts: [1, 0, 0, 1100, 1500], turn: 2, epoch: 1,
  });
});

test("concurrent review submission during a multi-tick cron rebuild is never clobbered", async () => {
  const ctx = store();
  // 2,500 published reviews => requires 2 cron ticks to scan all 25 pages.
  for (let n = 1; n <= 2500; n++) {
    await ctx.storage.reviews.put(`r${n}`, review({ stars: 5, status: "published", orderId: `o-${n}` }));
  }
  await ctx.storage.ratings.put("mug", { value: 5, count: 2500, turn: 1 });

  // Tick 1 scans partial pages and saves cursor progress.
  const tick1 = bridgeMeter(ctx);
  await run(tick1.ctx);
  assert.ok(tick1.total <= BRIDGE_LIMIT);
  assert.equal((await ctx.storage.ratings.get("mug")).counts, undefined);

  // Between Tick 1 and Tick 2, a new 1-star review is published via moderation.
  await ctx.storage.reviews.put("r2501", review({ stars: 1, status: "pending", orderId: "o-2501" }));
  await press(ctx, "publish:r2501");
  assert.equal((await ctx.storage.ratings.get("mug")).count, 2501);
  assert.equal((await ctx.storage.ratings.get("mug")).turn, 2);

  // Tick 2 finishes the stale scan, detects revision change on CAS, and does NOT clobber turn 2.
  const tick2 = bridgeMeter(ctx);
  await run(tick2.ctx);
  assert.ok(tick2.total <= BRIDGE_LIMIT);
  assert.equal((await ctx.storage.ratings.get("mug")).count, 2501);

  // Subsequent ticks re-scan cleanly and produce exact counts including r2501.
  for (let tick = 3; tick <= 6; tick++) {
    const meter = bridgeMeter(ctx);
    await run(meter.ctx);
    assert.ok(meter.total <= BRIDGE_LIMIT);
    if ((await ctx.storage.ratings.get("mug")).counts) break;
  }
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 5, count: 2501, sum: 12501, counts: [1, 0, 0, 0, 2500], turn: 3, epoch: 1,
  });
});

test("cron reconciliation recovers missing ratings rows and still runs when requests are off", async () => {
  const ctx = store();
  await ctx.kv.set("state:requests-on", false);
  await ctx.storage.reviews.put("r1", review({ productId: "tent", stars: 4, status: "published" }));
  await ctx.storage.reviews.put("r2", review({ productId: "tent", stars: 5, status: "published" }));

  const meter = bridgeMeter(ctx);
  await run(meter.ctx);
  assert.ok(meter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("tent"), {
    value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 1, epoch: 1,
  });
});

test("cron reconciliation preserves REMIND_QUERY_RESERVE and never starves due reminders", async () => {
  const ctx = store();
  const now = Date.now();
  // Seed 20 due waiting orders + 2 due reminders + 5 legacy ratings rows to reconcile.
  for (let i = 0; i < 20; i++) {
    const at = new Date(now - (20 - i) * 60_000 - 15 * DAY).toISOString();
    await ctx.storage.shipped.put(`w-${i}`, {
      orderId: `order-w-${i}`, shippedAt: at, email: `w${i}@example.test`, name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: at,
    });
  }
  for (let i = 0; i < 2; i++) {
    const askedAt = new Date(now - (2 - i) * 60_000 - 8 * DAY).toISOString();
    const shippedAt = new Date(Date.parse(askedAt) - 14 * DAY).toISOString();
    await ctx.storage.shipped.put(`a-${i}`, {
      orderId: `order-a-${i}`, shippedAt, email: `a${i}@example.test`, name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "asked", receivedAt: shippedAt,
      askedAt, key: "ab".repeat(32), tries: 1,
    });
  }
  for (let p = 1; p <= 5; p++) {
    await ctx.storage.reviews.put(`rev-p${p}`, review({ productId: `p-${p}`, stars: 5, status: "published" }));
    await ctx.storage.ratings.put(`p-${p}`, { value: 5, count: 1 });
  }

  for (let tick = 1; tick <= 2; tick++) {
    const meter = bridgeMeter(ctx);
    await run(meter.ctx);
    assert.ok(meter.total <= BRIDGE_LIMIT, `tick ${tick} used ${meter.total} calls`);
    const reminders = ctx.sent.filter(m => m.subject.startsWith("A reminder:")).length;
    assert.equal(reminders, tick, `tick ${tick} sent due reminder without starvation`);
  }

  for (let tick = 3; tick <= 12; tick++) {
    const meter = bridgeMeter(ctx);
    await run(meter.ctx);
    assert.ok(meter.total <= BRIDGE_LIMIT, `tick ${tick} used ${meter.total} calls`);
  }
  for (let p = 1; p <= 5; p++) {
    assert.deepEqual((await ctx.storage.ratings.get(`p-${p}`)).counts, [0, 0, 0, 0, 1]);
  }
});

test("hot busy product CAS conflicts never starve other drifted or missing products", async () => {
  const ctx = store();
  for (let n = 1; n <= 2500; n++) {
    await ctx.storage.reviews.put(`hot-${n}`, review({ productId: "hot", stars: 5, status: "published", orderId: `h-${n}` }));
  }
  await ctx.storage.ratings.put("hot", { value: 5, count: 2500, turn: 1 });
  await ctx.storage.reviews.put("cold-1", review({ productId: "cold", stars: 4, status: "published", orderId: "c-1" }));
  await ctx.storage.ratings.put("cold", { value: 1, count: 99 });
  await ctx.storage.reviews.put("missing-1", review({ productId: "missing", stars: 3, status: "published", orderId: "m-1" }));

  // Keep mutating `hot` every 2 ticks so `hot` conflicts on `compareAndSet`, simulating a busy product.
  for (let tick = 1; tick <= 10; tick++) {
    const meter = bridgeMeter(ctx);
    await run(meter.ctx);
    assert.ok(meter.total <= BRIDGE_LIMIT, `tick ${tick} used ${meter.total} calls`);
    if (tick % 2 === 1) {
      const id = `hot-extra-${tick}`;
      await ctx.storage.reviews.put(id, review({ productId: "hot", stars: 5, status: "pending", orderId: `he-${tick}` }));
      await press(ctx, `publish:${id}`);
    }
  }

  // `cold` and `missing` must both be fully reconciled instead of starving behind `hot`.
  assert.deepEqual(await ctx.storage.ratings.get("cold"), {
    value: 4, count: 1, sum: 4, counts: [0, 0, 0, 1, 0], turn: 1, epoch: 1,
  });
  assert.deepEqual(await ctx.storage.ratings.get("missing"), {
    value: 3, count: 1, sum: 3, counts: [0, 0, 1, 0, 0], turn: 1, epoch: 1,
  });
});

test("corrupt ratings row with zero published reviews is repaired while absent products stay absent", async () => {
  const ctx = store();
  await ctx.storage.ratings.put("corrupt-empty", { broken: true, count: -5 });

  await run(bridgeMeter(ctx).ctx);
  await run(bridgeMeter(ctx).ctx);

  assert.deepEqual(await ctx.storage.ratings.get("corrupt-empty"), {
    value: 0, count: 0, sum: 0, counts: [0, 0, 0, 0, 0], turn: 1, epoch: 1,
  });
  assert.equal(await publicRating(ctx, "corrupt-empty").then(r => r.rating), null);
  assert.equal(await ctx.storage.ratings.get("never-existed"), null);
});

test("epoch prevents 2,600-review concurrent overflow and 0-review ABA double-apply", async () => {
  // 3A: On a 2,600-review product, concurrent publish + hide converges in O(1) without 30-call overflow.
  const large = store();
  for (let n = 1; n <= 2600; n++) {
    await large.storage.reviews.put(`r${n}`, review({ stars: 5, status: "published", orderId: `l-${n}` }));
  }
  await large.storage.reviews.put("target", review({ stars: 5, status: "pending", orderId: "l-target" }));
  await large.storage.ratings.put("mug", { value: 5, count: 2600, sum: 13000, counts: [0, 0, 0, 0, 2600], turn: 1, epoch: 0 });

  const origGetVersioned = large.storage.ratings.getVersioned;
  let injected = false;
  large.storage.ratings.getVersioned = async id => {
    const stored = await origGetVersioned(id);
    if (!injected && id === "mug") {
      injected = true;
      assert.equal((await press(large, "hide:target")).toast.type, "success");
    }
    return stored;
  };
  // Wait: `target` starts pending, so publish:target runs first (+1), gets intercepted at ratings.getVersioned,
  // and `hide:target` runs in between (-1) -> publish:target retries +1 in O(1) and converges to 2600.
  const pubMeter = bridgeMeter(large);
  assert.equal((await press(pubMeter.ctx, "publish:target")).toast.type, "success");
  large.storage.ratings.getVersioned = origGetVersioned;
  assert.equal(injected, true);
  assert.ok(pubMeter.total <= 10, `2,600-review concurrent publish+hide used ${pubMeter.total} calls`);
  assert.deepEqual(await large.storage.ratings.get("mug"), {
    value: 5, count: 2600, sum: 13000, counts: [0, 0, 0, 0, 2600], turn: 3, epoch: 0,
  });

  // 3B: On 0 reviews, concurrent publish interleaved with hide (underflow full recount) + re-publish
  // must detect epoch bump and never double-apply to count: 2.
  const aba = store();
  await aba.storage.reviews.put("five", review({ stars: 5, status: "pending", orderId: "aba-5" }));
  const abaGetVersioned = aba.storage.ratings.getVersioned;
  let abaStep = 0;
  aba.storage.ratings.getVersioned = async id => {
    const stored = await abaGetVersioned(id);
    if (abaStep === 0 && id === "mug") {
      abaStep = 1;
      assert.equal((await press(aba, "hide:five")).toast.type, "success");
      assert.equal((await press(aba, "publish:five")).toast.type, "success");
    }
    return stored;
  };
  const abaMeter = bridgeMeter(aba);
  assert.equal((await press(abaMeter.ctx, "publish:five")).toast.type, "success");
  aba.storage.ratings.getVersioned = abaGetVersioned;
  assert.equal(abaStep, 1);
  assert.ok(abaMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await aba.storage.ratings.get("mug"), {
    value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 3, epoch: 2,
  });
});

test("dirty queue heals failed rating write ahead of sequential sweep within 30 calls", async () => {
  const ctx = store();
  for (let p = 1; p <= 25; p++) {
    await ctx.storage.reviews.put(`r-${p}`, review({ productId: `p-${p}`, stars: 5, status: "published" }));
    await ctx.storage.ratings.put(`p-${p}`, { value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 1, epoch: 0 });
  }
  await ctx.storage.reviews.put("late-rev", review({ productId: "z-late", stars: 2, status: "pending" }));
  const origCas = ctx.storage.ratings.compareAndSet;
  ctx.storage.ratings.compareAndSet = async () => ({ applied: false });
  const failMeter = bridgeMeter(ctx);
  await assert.rejects(press(failMeter.ctx, "publish:late-rev"), /could not be brought up to date/);
  assert.ok(failMeter.total <= BRIDGE_LIMIT);
  ctx.storage.ratings.compareAndSet = origCas;

  // Single cron tick heals `z-late` immediately via priority `dirty` queue despite 25 products ahead of it.
  const tick1 = bridgeMeter(ctx);
  await run(tick1.ctx);
  assert.ok(tick1.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("z-late"), {
    value: 2, count: 1, sum: 2, counts: [0, 1, 0, 0, 0], turn: 1, epoch: 1,
  });
});

test("concurrent markRatingDirty during multi-page reconcileRatings is preserved via KV CAS", async () => {
  const ctx = store();
  for (let n = 1; n <= 2500; n++) {
    await ctx.storage.reviews.put(`big-${n}`, review({ productId: "big", stars: 5, status: "published", orderId: `b-${n}` }));
  }
  await ctx.storage.ratings.put("big", { value: 5, count: 2500, turn: 1 });
  await ctx.storage.reviews.put("urg-1", review({ productId: "urgent", stars: 1, status: "pending", orderId: "u-1" }));

  // While cron is scanning `big`, an admin publish on `urgent` fails ratings CAS and calls markRatingDirty.
  const origReviewsQuery = ctx.storage.reviews.query;
  const origRatingCas = ctx.storage.ratings.compareAndSet;
  let injected = false;
  ctx.storage.reviews.query = async options => {
    const res = await origReviewsQuery(options);
    if (!injected && options?.where?.productId === "big") {
      injected = true;
      ctx.storage.ratings.compareAndSet = async () => ({ applied: false });
      try {
        await assert.rejects(press(ctx, "publish:urg-1"), /could not be brought up to date/);
      } finally {
        ctx.storage.ratings.compareAndSet = origRatingCas;
      }
    }
    return res;
  };

  const tick1 = bridgeMeter(ctx);
  await run(tick1.ctx);
  ctx.storage.reviews.query = origReviewsQuery;
  assert.equal(injected, true);
  assert.ok(tick1.total <= BRIDGE_LIMIT);
  assert.equal((await ctx.kv.get("state:rating-reconcile"))?.dirty?.includes("urgent"), true);

  // Next cron tick immediately repairs `urgent` from the preserved dirty queue.
  const tick2 = bridgeMeter(ctx);
  await run(tick2.ctx);
  assert.ok(tick2.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("urgent"), {
    value: 1, count: 1, sum: 1, counts: [1, 0, 0, 0, 0], turn: 1, epoch: 1,
  });
});

test("corrupt ratings row on 2,800-review product reserves 2 calls to mark dirty within 30-call cap", async () => {
  const ctx = store();
  for (let n = 1; n <= 2800; n++) {
    await ctx.storage.reviews.put(`h-${n}`, review({ productId: "huge", stars: 5, status: "published", orderId: `h-${n}` }));
  }
  await ctx.storage.ratings.put("huge", { broken: true, count: -1 });
  await ctx.storage.reviews.put("new-1", review({ productId: "huge", stars: 1, status: "pending", orderId: "h-new" }));

  const meter = bridgeMeter(ctx);
  await assert.rejects(press(meter.ctx, "publish:new-1"), /could not be brought up to date/);
  assert.ok(meter.total <= BRIDGE_LIMIT, `used ${meter.total} calls`);
  assert.deepEqual((await ctx.kv.get("state:rating-reconcile"))?.dirty, ["huge"]);

  // Subsequent cron ticks rebuild all 2,801 published reviews cleanly within 30 calls per tick.
  for (let tick = 1; tick <= 5; tick++) {
    const tMeter = bridgeMeter(ctx);
    await run(tMeter.ctx);
    assert.ok(tMeter.total <= BRIDGE_LIMIT, `tick ${tick} used ${tMeter.total} calls`);
    if ((await ctx.storage.ratings.get("huge"))?.counts) break;
  }
  assert.deepEqual(await ctx.storage.ratings.get("huge"), {
    value: 5, count: 2801, sum: 14001, counts: [1, 0, 0, 0, 2800], turn: 1, epoch: 1,
  });
});
