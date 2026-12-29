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
    // First submission bootstraps the missing (`null`) ratings row via recount (1 query, 8 calls total);
    // every subsequent submission updates the initialized row incrementally in O(1) (0 queries, 8 calls incl. dirty check).
    assert.equal(meter.total, 8);
    assert.equal(meter.calls.filter(c => c === "storage.reviews.query").length, i === 0 ? 1 : 0);
    assert.equal(meter.calls.filter(c => c === "storage.ratings.getVersioned").length, 1);
    assert.equal(meter.calls.filter(c => c === "storage.ratings.compareAndSet").length, 1);
    const kept = await ctx.storage.ratings.get("mug");
    assert.deepEqual(kept.counts, expectedCounts[i]);
  }
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 3.7, count: 3, sum: 11, counts: [0, 1, 0, 1, 1], turn: 3, epoch: 1,
  });

  // Hide the 2-star review: 5 bridge calls total (incl. dirty check), 0 review queries.
  const twoId = [...ctx.storage.reviews.rows.entries()].find(([, row]) => row.data.stars === 2)[0];
  const hideMeter = bridgeMeter(ctx);
  assert.equal((await press(hideMeter.ctx, `hide:${twoId}`)).toast.type, "success");
  assert.equal(hideMeter.total, 5);
  assert.equal(hideMeter.calls.filter(c => c === "storage.reviews.query").length, 0);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 4, epoch: 1,
  });

  // Transition between two non-published statuses (hidden -> spam) makes 0 rating calls.
  const spamMeter = bridgeMeter(ctx);
  assert.equal((await press(spamMeter.ctx, `spam:${twoId}`)).toast.type, "success");
  assert.equal(spamMeter.total, 2);
  assert.equal(spamMeter.calls.filter(c => c.startsWith("storage.ratings.")).length, 0);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 4, epoch: 1,
  });

  // Re-publish the 2-star review incrementally in 5 calls (incl. dirty check).
  const pubMeter = bridgeMeter(ctx);
  assert.equal((await press(pubMeter.ctx, `publish:${twoId}`)).toast.type, "success");
  assert.equal(pubMeter.total, 5);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 3.7, count: 3, sum: 11, counts: [0, 1, 0, 1, 1], turn: 5, epoch: 1,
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

test("pre-upgrade legacy Kept rows remain readable, bootstrap exact counts on delta without drift, and upgrade via cron", async () => {
  const ctx = store();
  // Exact counterexample: 11x4★ + 9x5★ = 89/20 -> rounded 4.5 stored without `counts`/`sum`/`epoch`.
  for (let i = 1; i <= 11; i++) {
    await ctx.storage.reviews.put(`four-${i}`, review({ productId: "mug", stars: 4, status: "published", orderId: `f-${i}` }));
  }
  for (let i = 1; i <= 9; i++) {
    await ctx.storage.reviews.put(`five-${i}`, review({ productId: "mug", stars: 5, status: "published", orderId: `v-${i}` }));
  }
  await ctx.storage.ratings.put("mug", { value: 4.5, count: 20, turn: 1 });

  // Also seed a legacy row wrapped in `{ rating, turn }` and an unmutated UCP-shaped legacy row.
  for (let i = 1; i <= 11; i++) {
    await ctx.storage.reviews.put(`w-four-${i}`, review({ productId: "kettle", stars: 4, status: "published", orderId: `wf-${i}` }));
  }
  for (let i = 1; i <= 9; i++) {
    await ctx.storage.reviews.put(`w-five-${i}`, review({ productId: "kettle", stars: 5, status: "published", orderId: `wv-${i}` }));
  }
  await ctx.storage.ratings.put("kettle", { rating: { value: 4.5, scale_min: 1, scale_max: 5, count: 20 }, turn: 1 });

  await ctx.storage.reviews.put("t1", review({ productId: "tent", stars: 5, status: "published" }));
  await ctx.storage.ratings.put("tent", { value: 5, scale_min: 1, scale_max: 5, count: 1 });

  // Public read responses stay 100% backwards-compatible before any mutation.
  assert.deepEqual(await publicRating(ctx, "mug"), {
    productId: "mug",
    rating: { value: 4.5, scale_min: 1, scale_max: 5, count: 20 },
  });
  assert.deepEqual((await publicList(ctx, "tent")).rating, {
    value: 5, scale_min: 1, scale_max: 5, count: 1,
  });

  // Hiding one 5★ review from a legacy row must rebuild exact counts (84/19 = 4.4), never approximate (90-5)/19 = 4.5.
  const hideMeter = bridgeMeter(ctx);
  assert.equal((await press(hideMeter.ctx, "hide:five-9")).toast.type, "success");
  assert.ok(hideMeter.total <= BRIDGE_LIMIT, `legacy hide used ${hideMeter.total} calls`);
  const mugKept = await ctx.storage.ratings.get("mug");
  assert.equal(Object.getPrototypeOf(mugKept), Object.prototype);
  assert.deepEqual(mugKept, {
    value: 4.4, count: 19, sum: 84, counts: [0, 0, 0, 11, 8], turn: 2, epoch: 1,
  });
  assert.deepEqual(await publicRating(ctx, "mug"), {
    productId: "mug",
    rating: { value: 4.4, scale_min: 1, scale_max: 5, count: 19 },
  });

  // Same exact rebuild when legacy row is wrapped in `{ rating, turn }`.
  const wrappedMeter = bridgeMeter(ctx);
  assert.equal((await press(wrappedMeter.ctx, "hide:w-five-9")).toast.type, "success");
  assert.ok(wrappedMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("kettle"), {
    value: 4.4, count: 19, sum: 84, counts: [0, 0, 0, 11, 8], turn: 1, epoch: 1,
  });

  // Cron reconciliation upgrades remaining unmutated legacy rows with exact 5-star counts.
  const cronMeter = bridgeMeter(ctx);
  await run(cronMeter.ctx);
  assert.ok(cronMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("tent"), {
    value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 1, epoch: 1,
  });
});

test("2,600-review legacy hide succeeds within 30 calls and >2,700 legacy hide heals in cron without drifted average", async () => {
  // Exact main parity: 1,430x4★ + 1,170x5★ = 11,570 / 2,600 (4.5); hiding one 5★ fits in 30 calls -> exact 4.4.
  const parityCtx = store();
  for (let n = 1; n <= 1430; n++) {
    await parityCtx.storage.reviews.put(`pf-${n}`, review({ productId: "legacy-2600", stars: 4, status: "published", orderId: `pf-${n}` }));
  }
  for (let n = 1; n <= 1170; n++) {
    await parityCtx.storage.reviews.put(`pv-${n}`, review({ productId: "legacy-2600", stars: 5, status: "published", orderId: `pv-${n}` }));
  }
  await parityCtx.storage.ratings.put("legacy-2600", { value: 4.5, count: 2600, turn: 1 });
  const parityMeter = bridgeMeter(parityCtx);
  assert.equal((await press(parityMeter.ctx, "hide:pv-1170")).toast.type, "success");
  assert.ok(parityMeter.total <= BRIDGE_LIMIT, `2,600 legacy hide used ${parityMeter.total} calls`);
  assert.deepEqual(await parityCtx.storage.ratings.get("legacy-2600"), {
    value: 4.4, count: 2599, sum: 11565, counts: [0, 0, 0, 1430, 1169], turn: 2, epoch: 1,
  });

  // Above 30-call recount capacity (2,702 published reviews -> 2,701 after hide): fails closed without
  // writing a drifted average and heals cleanly across cron ticks within 30 calls per tick.
  const ctx = store();
  for (let n = 1; n <= 1486; n++) {
    await ctx.storage.reviews.put(`f-${n}`, review({ productId: "legacy-big", stars: 4, status: "published", orderId: `lf-${n}` }));
  }
  for (let n = 1; n <= 1216; n++) {
    await ctx.storage.reviews.put(`v-${n}`, review({ productId: "legacy-big", stars: 5, status: "published", orderId: `lv-${n}` }));
  }
  const legacyRow = { value: 4.5, count: 2702, turn: 1 };
  await ctx.storage.ratings.put("legacy-big", legacyRow);

  const hideMeter = bridgeMeter(ctx);
  await assert.rejects(press(hideMeter.ctx, "hide:v-1216"), /could not be brought up to date/);
  assert.ok(hideMeter.total <= BRIDGE_LIMIT, `oversized legacy hide used ${hideMeter.total} calls`);
  assert.equal(hideMeter.calls.filter(c => c === "storage.ratings.compareAndSet").length, 0);
  assert.deepEqual(await ctx.storage.ratings.get("legacy-big"), legacyRow);

  for (let tick = 1; tick <= 6; tick++) {
    const tMeter = bridgeMeter(ctx);
    await run(tMeter.ctx);
    assert.ok(tMeter.total <= BRIDGE_LIMIT, `tick ${tick} used ${tMeter.total} calls`);
    if ((await ctx.storage.ratings.get("legacy-big"))?.counts) break;
  }
  assert.deepEqual(await ctx.storage.ratings.get("legacy-big"), {
    value: 4.4, count: 2701, sum: 12019, counts: [0, 0, 0, 1486, 1215], turn: 2, epoch: 1,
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
  await ctx.storage.ratings.put("mug", { value: 5, count: 2499, sum: 12495, counts: [0, 0, 0, 0, 2499], turn: 1, epoch: 0 });

  // Tick 1 scans partial pages and saves cursor progress.
  const tick1 = bridgeMeter(ctx);
  await run(tick1.ctx);
  assert.ok(tick1.total <= BRIDGE_LIMIT);
  assert.equal((await ctx.storage.ratings.get("mug")).epoch, 0);

  // Between Tick 1 and Tick 2, a new 1-star review is published via moderation in O(1).
  await ctx.storage.reviews.put("r2501", review({ stars: 1, status: "pending", orderId: "o-2501" }));
  await press(ctx, "publish:r2501");
  assert.equal((await ctx.storage.ratings.get("mug")).count, 2500);
  assert.equal((await ctx.storage.ratings.get("mug")).turn, 2);

  // Tick 2 finishes the stale scan, detects revision change on CAS, and does NOT clobber turn 2.
  const tick2 = bridgeMeter(ctx);
  await run(tick2.ctx);
  assert.ok(tick2.total <= BRIDGE_LIMIT);
  assert.equal((await ctx.storage.ratings.get("mug")).turn, 2);

  // Subsequent ticks re-scan cleanly and produce exact counts including r2501.
  for (let tick = 3; tick <= 6; tick++) {
    const meter = bridgeMeter(ctx);
    await run(meter.ctx);
    assert.ok(meter.total <= BRIDGE_LIMIT);
    if ((await ctx.storage.ratings.get("mug")).epoch === 1) break;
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
  await ctx.storage.ratings.put("hot", { value: 5, count: 2499, sum: 12495, counts: [0, 0, 0, 0, 2499], turn: 1, epoch: 0 });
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

  const origCas = large.storage.ratings.compareAndSet;
  let injected = false;
  large.storage.ratings.compareAndSet = async (id, expected, data) => {
    if (!injected && id === "mug") {
      injected = true;
      assert.equal((await press(large, "hide:target")).toast.type, "success");
    }
    return origCas(id, expected, data);
  };
  // `target` starts pending, so publish:target commits `published` (+1), gets intercepted before
  // ratings.compareAndSet, and `hide:target` runs in between (-1) -> publish:target retries +1 in O(1).
  const pubMeter = bridgeMeter(large);
  assert.equal((await press(pubMeter.ctx, "publish:target")).toast.type, "success");
  large.storage.ratings.compareAndSet = origCas;
  assert.equal(injected, true);
  assert.ok(pubMeter.total <= 10, `2,600-review concurrent publish+hide used ${pubMeter.total} calls`);
  assert.deepEqual(await large.storage.ratings.get("mug"), {
    value: 5, count: 2600, sum: 13000, counts: [0, 0, 0, 0, 2600], turn: 3, epoch: 0,
  });

  // 3B: On an initialized 0-review row, concurrent publish interleaved with hide (underflow full recount)
  // + re-publish must detect epoch bump and never double-apply to count: 2.
  const aba = store();
  await aba.storage.reviews.put("five", review({ stars: 5, status: "pending", orderId: "aba-5" }));
  await aba.storage.ratings.put("mug", { value: 0, count: 0, sum: 0, counts: [0, 0, 0, 0, 0], turn: 1, epoch: 0 });
  const abaCas = aba.storage.ratings.compareAndSet;
  let abaStep = 0;
  aba.storage.ratings.compareAndSet = async (id, expected, data) => {
    if (abaStep === 0 && id === "mug") {
      abaStep = 1;
      assert.equal((await press(aba, "hide:five")).toast.type, "success");
      assert.equal((await press(aba, "publish:five")).toast.type, "success");
    }
    return abaCas(id, expected, data);
  };
  const abaMeter = bridgeMeter(aba);
  assert.equal((await press(abaMeter.ctx, "publish:five")).toast.type, "success");
  aba.storage.ratings.compareAndSet = abaCas;
  assert.equal(abaStep, 1);
  assert.ok(abaMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await aba.storage.ratings.get("mug"), {
    value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 4, epoch: 2,
  });
});

test("pre-commit recount boundary prevents double-counting after reviews.compareAndSet while preserving O(1) concurrent deltas", async () => {
  // Case A: Starting from absent (null) ratings row, pause publish right after reviews.compareAndSet,
  // run concurrent repeated publish (which recounts count: 1, epoch: 1), then resume original publish.
  const absentCtx = store();
  await absentCtx.storage.reviews.put("r1", review({ stars: 5, status: "pending", orderId: "pc-1" }));
  const origAbsentReviewsCas = absentCtx.storage.reviews.compareAndSet;
  let absentInjected = false;
  absentCtx.storage.reviews.compareAndSet = async (id, expected, data) => {
    const res = await origAbsentReviewsCas(id, expected, data);
    if (!absentInjected && id === "r1" && res.applied) {
      absentInjected = true;
      assert.equal((await press(absentCtx, "publish:r1")).toast.type, "success");
      assert.deepEqual(await absentCtx.storage.ratings.get("mug"), {
        value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 1, epoch: 1,
      });
    }
    return res;
  };
  const absentMeter = bridgeMeter(absentCtx);
  assert.equal((await press(absentMeter.ctx, "publish:r1")).toast.type, "success");
  absentCtx.storage.reviews.compareAndSet = origAbsentReviewsCas;
  assert.equal(absentInjected, true);
  assert.ok(absentMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await absentCtx.storage.ratings.get("mug"), {
    value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 2, epoch: 2,
  });

  // Case B: Starting from existing epoch: 0 row, pause publish right after reviews.compareAndSet,
  // run concurrent explicit refresh (which recounts count: 2, epoch: 1), then resume original publish.
  const existingCtx = store();
  await existingCtx.storage.reviews.put("r0", review({ stars: 4, status: "published", orderId: "pe-0" }));
  await existingCtx.storage.reviews.put("r1", review({ stars: 5, status: "pending", orderId: "pe-1" }));
  await existingCtx.storage.ratings.put("mug", { value: 4, count: 1, sum: 4, counts: [0, 0, 0, 1, 0], turn: 1, epoch: 0 });
  const origExistingReviewsCas = existingCtx.storage.reviews.compareAndSet;
  let existingInjected = false;
  existingCtx.storage.reviews.compareAndSet = async (id, expected, data) => {
    const res = await origExistingReviewsCas(id, expected, data);
    if (!existingInjected && id === "r1" && res.applied) {
      existingInjected = true;
      assert.equal((await press(existingCtx, "refresh:r1")).toast.type, "success");
      assert.deepEqual(await existingCtx.storage.ratings.get("mug"), {
        value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 2, epoch: 1,
      });
    }
    return res;
  };
  const existingMeter = bridgeMeter(existingCtx);
  assert.equal((await press(existingMeter.ctx, "publish:r1")).toast.type, "success");
  existingCtx.storage.reviews.compareAndSet = origExistingReviewsCas;
  assert.equal(existingInjected, true);
  assert.ok(existingMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await existingCtx.storage.ratings.get("mug"), {
    value: 4.5, count: 2, sum: 9, counts: [0, 0, 0, 1, 1], turn: 3, epoch: 2,
  });

  // Case C: Concurrent addReview (send) paused right after reviews.compareAndSet with explicit refresh
  // recounting count: 1, epoch: 1 must converge to count: 1 (NOT 2).
  const sendRecountCtx = store();
  const shippedAt = new Date(Date.now() - 15 * DAY).toISOString();
  await sendRecountCtx.storage.shipped.put("order-sr", {
    orderId: "order-sr", shippedAt, email: "sr@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
  });
  await run(sendRecountCtx);
  const [srLink] = reviewLinks(sendRecountCtx.sent[0]);
  const origSrReviewsCas = sendRecountCtx.storage.reviews.compareAndSet;
  let srInjected = false;
  sendRecountCtx.storage.reviews.compareAndSet = async (id, expected, data) => {
    const res = await origSrReviewsCas(id, expected, data);
    if (!srInjected && res.applied) {
      srInjected = true;
      assert.equal((await press(sendRecountCtx, `refresh:${id}`)).toast.type, "success");
    }
    return res;
  };
  const srMeter = bridgeMeter(sendRecountCtx);
  assert.deepEqual(await send(srMeter.ctx, fieldsOf(srLink, { stars: "5", name: "Sam T." })), { ok: true, result: "sent" });
  sendRecountCtx.storage.reviews.compareAndSet = origSrReviewsCas;
  assert.equal(srInjected, true);
  assert.ok(srMeter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await sendRecountCtx.storage.ratings.get("mug"), {
    value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 2, epoch: 2,
  });

  // Case D: Concurrent addReview + addReview on an initialized row (pure incremental deltas, epoch: 0)
  // still converge in O(1) with zero review queries.
  const pairCtx = store();
  await pairCtx.storage.reviews.put("seed-3", review({ productId: "mug", stars: 3, status: "published", orderId: "seed-3" }));
  await pairCtx.storage.ratings.put("mug", { value: 3, count: 1, sum: 3, counts: [0, 0, 1, 0, 0], turn: 1, epoch: 0 });
  for (let i = 1; i <= 2; i++) {
    await pairCtx.storage.shipped.put(`order-p${i}`, {
      orderId: `order-p${i}`, shippedAt, email: `p${i}@example.test`, name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
    });
  }
  await run(pairCtx);
  const [link1] = reviewLinks(pairCtx.sent[0]);
  const [link2] = reviewLinks(pairCtx.sent[1]);
  const origPairReviewsCas = pairCtx.storage.reviews.compareAndSet;
  let pairInjected = false;
  let secondMeter;
  pairCtx.storage.reviews.compareAndSet = async (id, expected, data) => {
    const res = await origPairReviewsCas(id, expected, data);
    if (!pairInjected && res.applied) {
      pairInjected = true;
      secondMeter = bridgeMeter(pairCtx);
      assert.deepEqual(await send(secondMeter.ctx, fieldsOf(link2, { stars: "4", name: "Buyer 2" })), { ok: true, result: "sent" });
    }
    return res;
  };
  const firstMeter = bridgeMeter(pairCtx);
  assert.deepEqual(await send(firstMeter.ctx, fieldsOf(link1, { stars: "5", name: "Buyer 1" })), { ok: true, result: "sent" });
  pairCtx.storage.reviews.compareAndSet = origPairReviewsCas;
  assert.equal(pairInjected, true);
  assert.equal(firstMeter.calls.filter(c => c === "storage.reviews.query").length, 0);
  assert.equal(secondMeter.calls.filter(c => c === "storage.reviews.query").length, 0);
  assert.ok(firstMeter.total <= 10, `first concurrent send used ${firstMeter.total} calls`);
  assert.equal(secondMeter.total, 8);
  assert.deepEqual(await pairCtx.storage.ratings.get("mug"), {
    value: 4, count: 3, sum: 12, counts: [0, 0, 1, 1, 1], turn: 3, epoch: 0,
  });

  // Case E: Missing ratings row (`null`) after Buyer 1's rating CAS failed does NOT drop Buyer 1's
  // committed 1★ review when Buyer 2 submits 5★ before cron runs.
  const orphanCtx = store();
  for (let i = 1; i <= 2; i++) {
    await orphanCtx.storage.shipped.put(`order-o${i}`, {
      orderId: `order-o${i}`, shippedAt, email: `o${i}@example.test`, name: "Sam Taylor",
      lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
    });
  }
  await run(orphanCtx);
  const [orphanLink1] = reviewLinks(orphanCtx.sent[0]);
  const [orphanLink2] = reviewLinks(orphanCtx.sent[1]);
  const origOrphanCas = orphanCtx.storage.ratings.compareAndSet;
  orphanCtx.storage.ratings.compareAndSet = async () => ({ applied: false });
  const buyer1Meter = bridgeMeter(orphanCtx);
  await assert.rejects(
    send(buyer1Meter.ctx, fieldsOf(orphanLink1, { stars: "1", name: "Buyer 1" })),
    /could not be brought up to date/,
  );
  orphanCtx.storage.ratings.compareAndSet = origOrphanCas;
  assert.ok(buyer1Meter.total <= BRIDGE_LIMIT, `failed Buyer 1 send used ${buyer1Meter.total} calls`);
  assert.equal(await orphanCtx.storage.ratings.get("mug"), null);
  assert.equal(orphanCtx.storage.reviews.rows.size, 1);

  const buyer2Meter = bridgeMeter(orphanCtx);
  assert.deepEqual(
    await send(buyer2Meter.ctx, fieldsOf(orphanLink2, { stars: "5", name: "Buyer 2" })),
    { ok: true, result: "sent" },
  );
  assert.equal(buyer2Meter.total, 8);
  assert.equal(buyer2Meter.calls.filter(c => c === "storage.reviews.query").length, 1);
  assert.equal(buyer2Meter.calls.filter(c => c === "storage.ratings.getVersioned").length, 1);
  assert.equal(buyer2Meter.calls.filter(c => c === "storage.ratings.compareAndSet").length, 1);
  const orphanKept = await orphanCtx.storage.ratings.get("mug");
  assert.equal(Object.getPrototypeOf(orphanKept), Object.prototype);
  assert.deepEqual(orphanKept, {
    value: 3, count: 2, sum: 6, counts: [1, 0, 0, 0, 1], turn: 1, epoch: 1,
  });
  assert.deepEqual(await publicRating(orphanCtx, "mug"), {
    productId: "mug",
    rating: { value: 3, scale_min: 1, scale_max: 5, count: 2 },
  });
});

test("2,201-review legacy submission preserves full 30-call allowance and 2,301-review overflow heals in cron", async () => {
  // Exact main parity: 1,210x4★ + 990x5★ = 9,790 / 2,200 (4.5); submitting 1★ needs 23 pages = 30 calls -> exact 4.4.
  const ctx = store();
  for (let n = 1; n <= 1210; n++) {
    await ctx.storage.reviews.put(`f-${n}`, review({ productId: "mug", stars: 4, status: "published", orderId: `of-${n}` }));
  }
  for (let n = 1; n <= 990; n++) {
    await ctx.storage.reviews.put(`v-${n}`, review({ productId: "mug", stars: 5, status: "published", orderId: `ov-${n}` }));
  }
  await ctx.storage.ratings.put("mug", { value: 4.5, count: 2200, turn: 1 });

  const shippedAt = new Date(Date.now() - 15 * DAY).toISOString();
  await ctx.storage.shipped.put("order-2201", {
    orderId: "order-2201", shippedAt, email: "buyer2201@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
  });
  await run(ctx);
  const [link2201] = reviewLinks(ctx.sent[0]);

  const sendMeter = bridgeMeter(ctx);
  assert.deepEqual(
    await send(sendMeter.ctx, fieldsOf(link2201, { stars: "1", name: "Sam T." })),
    { ok: true, result: "sent" },
  );
  assert.equal(sendMeter.total, 30);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 4.4, count: 2201, sum: 9791, counts: [1, 0, 0, 1210, 990], turn: 2, epoch: 1,
  });

  // Beyond 30-call legacy allowance (2,301 reviews = 24 pages): overflows cleanly without drifted write and heals in cron.
  const bigCtx = store();
  for (let n = 1; n <= 2300; n++) {
    await bigCtx.storage.reviews.put(`r${n}`, review({ productId: "mug", stars: n <= 1265 ? 4 : 5, status: "published", orderId: `ob-${n}` }));
  }
  const legacyRow = { value: 4.5, count: 2300, turn: 1 };
  await bigCtx.storage.ratings.put("mug", legacyRow);
  await bigCtx.storage.shipped.put("order-2301", {
    orderId: "order-2301", shippedAt, email: "buyer2301@example.test", name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }], state: "waiting", receivedAt: shippedAt,
  });
  await run(bigCtx);
  const [link2301] = reviewLinks(bigCtx.sent[0]);
  const overflowMeter = bridgeMeter(bigCtx);
  await assert.rejects(
    send(overflowMeter.ctx, fieldsOf(link2301, { stars: "1", name: "Sam T." })),
    /could not be brought up to date/,
  );
  assert.ok(overflowMeter.total <= BRIDGE_LIMIT, `2,301-review legacy overflow used ${overflowMeter.total} calls`);
  assert.equal(overflowMeter.calls.filter(c => c === "storage.ratings.compareAndSet").length, 0);
  assert.deepEqual(await bigCtx.storage.ratings.get("mug"), legacyRow);

  for (let tick = 1; tick <= 6; tick++) {
    const tMeter = bridgeMeter(bigCtx);
    await run(tMeter.ctx);
    assert.ok(tMeter.total <= BRIDGE_LIMIT, `tick ${tick} used ${tMeter.total} calls`);
    if ((await bigCtx.storage.ratings.get("mug"))?.counts) break;
  }
  assert.deepEqual(await bigCtx.storage.ratings.get("mug"), {
    value: 4.4, count: 2301, sum: 10236, counts: [1, 0, 0, 1265, 1035], turn: 2, epoch: 1,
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

test("corrupt ratings row on 2,800-review product fails closed within 30 calls and heals across cron ticks", async () => {
  const ctx = store();
  for (let n = 1; n <= 2800; n++) {
    await ctx.storage.reviews.put(`h-${n}`, review({ productId: "huge", stars: 5, status: "published", orderId: `h-${n}` }));
  }
  await ctx.storage.ratings.put("huge", { broken: true, count: -1 });
  await ctx.storage.reviews.put("new-1", review({ productId: "huge", stars: 1, status: "pending", orderId: "h-new" }));

  const meter = bridgeMeter(ctx);
  await assert.rejects(press(meter.ctx, "publish:new-1"), /could not be brought up to date/);
  assert.ok(meter.total <= BRIDGE_LIMIT, `used ${meter.total} calls`);
  assert.equal(meter.calls.filter(c => c === "storage.ratings.compareAndSet").length, 0);

  // Subsequent cron ticks rebuild all 2,801 published reviews cleanly within 30 calls per tick.
  for (let tick = 1; tick <= 6; tick++) {
    const tMeter = bridgeMeter(ctx);
    await run(tMeter.ctx);
    assert.ok(tMeter.total <= BRIDGE_LIMIT, `tick ${tick} used ${tMeter.total} calls`);
    if ((await ctx.storage.ratings.get("huge"))?.counts) break;
  }
  assert.deepEqual(await ctx.storage.ratings.get("huge"), {
    value: 5, count: 2801, sum: 14001, counts: [1, 0, 0, 0, 2800], turn: 1, epoch: 1,
  });
});

test("known-dirty product recounts before applying another delta after failed Hide CAS (no double-count)", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("r1", review({ productId: "mug", stars: 5, status: "published", orderId: "dirty-1" }));
  await ctx.storage.ratings.put("mug", { value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 1, epoch: 0 });

  // Hide commits the review as hidden, but all rating CAS attempts fail -> mug enters dirty queue at count: 1.
  const origCas = ctx.storage.ratings.compareAndSet;
  ctx.storage.ratings.compareAndSet = async () => ({ applied: false });
  const hideFailMeter = bridgeMeter(ctx);
  await assert.rejects(press(hideFailMeter.ctx, "hide:r1"), /could not be brought up to date/);
  ctx.storage.ratings.compareAndSet = origCas;
  assert.ok(hideFailMeter.total <= BRIDGE_LIMIT);
  assert.equal((await ctx.storage.reviews.get("r1")).status, "hidden");
  assert.deepEqual((await ctx.kv.get("state:rating-reconcile"))?.dirty, ["mug"]);

  // Restore CAS and press Publish before cron: must detect mug is dirty, recount to exact count: 1 (NOT 2),
  // and clear mug from dirty so the next Hide returns to O(1) incremental CAS.
  const publishMeter = bridgeMeter(ctx);
  assert.equal((await press(publishMeter.ctx, "publish:r1")).toast.type, "success");
  assert.ok(publishMeter.total <= BRIDGE_LIMIT);
  assert.equal(publishMeter.calls.filter(c => c === "storage.reviews.query").length, 1);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 5, count: 1, sum: 5, counts: [0, 0, 0, 0, 1], turn: 2, epoch: 1,
  });
  assert.equal((await ctx.kv.get("state:rating-reconcile"))?.dirty, undefined);

  const nextHideMeter = bridgeMeter(ctx);
  assert.equal((await press(nextHideMeter.ctx, "hide:r1")).toast.type, "success");
  assert.equal(nextHideMeter.calls.filter(c => c === "storage.reviews.query").length, 0);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), {
    value: 0, count: 0, sum: 0, counts: [0, 0, 0, 0, 0], turn: 3, epoch: 1,
  });
});
