import test from "node:test";
import assert from "node:assert/strict";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { bridgeMeter, courier, plugin, staff, store } from "./store.mjs";

const door = plugin.routes["courier/inbox"];
const call = (ctx, input) => door.handler(courier(input), ctx);
const refused = async (promise, code, status) => {
  await assert.rejects(promise, error => error.name === "PluginRouteError" && error.code === code && error.status === status, code);
};
let n = 0;
const shipped = (over = {}, data = {}) => {
  n++;
  return { id: `order-${n}:shipment-1`, at: "2026-11-22T15:01:09Z", data: {
    orderId: `order-${n}`, shippedAt: "2026-11-22T15:01:09Z", email: `buyer${n}@example.test`, name: "Sam Taylor",
    lines: [{ productId: "mug", productName: "Camp Mug" }, { productId: "tent", productName: "Trail Tent" }], ...data }, ...over };
};
const deliver = (ctx, items, after, next) => call(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.shipped", items, after, next });

test("the inbox is private, for the courier alone", async () => {
  assert.equal(door.public, false);
  assert.equal(door.permission, "plugins:manage");
  assert.deepEqual(door.methods, ["POST"]);
  const ctx = store();
  // Even the store's Administrator is refused: over HTTP a private route always carries a person.
  for (const role of [50, 40]) {
    for (const input of [{ op: "wants" }, { op: "deliver", from: "dinkus-commerce", topic: "order.shipped", items: [shipped()], after: null, next: "1" }]) {
      await refused(door.handler({ ...staff({ courier: 1, ...input }, role) }, ctx), "COURIER_ONLY", 403);
    }
  }
  assert.equal(await ctx.storage.shipped.count(), 0);
  assert.equal(await ctx.kv.get("courier:last-visit"), null);
  for (const input of [undefined, null, [], {}, { courier: 2, op: "wants" }, { courier: 1 }, { courier: 1, op: "since" }]) {
    await refused(door.handler({ input, request: { url: "", method: "POST", headers: {} } }, ctx), "BAD_COURIER_REQUEST", 400);
  }
});

test("wants names shipped and refunded orders from Commerce, from their bookmarks, 25 at a time", async () => {
  const ctx = store();
  assert.deepEqual(await call(ctx, { op: "wants" }), {
    courier: 1,
    wants: [
      { from: "dinkus-commerce", topic: "order.shipped", after: null, limit: 25 },
      { from: "dinkus-commerce", topic: "order.refunded", after: null, limit: 25 },
    ],
  });
  assert.deepEqual(await deliver(ctx, [shipped()], null, "41"), { courier: 1, saved: 1, moved: true });
  assert.equal((await call(ctx, { op: "wants" })).wants[0].after, "41");
  assert.equal((await call(ctx, { op: "wants" })).wants[1].after, null);
});

test("a 60-order backlog drains in batches of at most 25, each inside the sandbox's 30 calls", async () => {
  const ctx = store();
  const backlog = Array.from({ length: 60 }, () => shipped());
  const batches = [];
  // The store's courier: ask what is wanted, take that many from the sender, hand them over; each call is one invocation.
  for (let turn = 0; turn < 10; turn++) {
    const asked = bridgeMeter(ctx);
    const { wants: [{ after, limit }] } = await call(asked.ctx, { op: "wants" });
    const start = Number(after ?? 0), items = backlog.slice(start, start + limit);
    if (items.length === 0) break;
    const handoff = bridgeMeter(ctx);
    assert.deepEqual(await deliver(handoff.ctx, items, after, String(start + items.length)), { courier: 1, saved: items.length, moved: true });
    batches.push({ items: items.length, calls: handoff.total });
  }
  assert.deepEqual(batches, [{ items: 25, calls: 27 }, { items: 25, calls: 27 }, { items: 10, calls: 12 }]);
  assert.deepEqual([...ctx.storage.shipped.rows.keys()], backlog.map(item => item.id));
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), "60");
});

test("a shipped order is kept once, with only what the request needs", async () => {
  const ctx = store();
  const item = shipped({}, { total: 4200, address: { line1: "1 Private Road" }, lines: [{ productId: "mug", productName: "Camp Mug", quantity: 2 }, { productId: "mug", productName: "Camp Mug" }, { productId: "tent" }] });
  assert.deepEqual(await deliver(ctx, [item], null, "1"), { courier: 1, saved: 1, moved: true });
  const kept = await ctx.storage.shipped.get(item.id);
  assert.deepEqual(Object.keys(kept).sort(), ["email", "lines", "name", "orderId", "receivedAt", "shippedAt", "state"]);
  assert.deepEqual(kept.lines, [{ productId: "mug", productName: "Camp Mug" }, { productId: "tent", productName: "" }]);
  assert.equal(kept.state, "waiting");
  assert.equal(kept.shippedAt, "2026-11-22T15:01:09.000Z");
  assert.doesNotMatch(JSON.stringify(kept), /Private Road|4200|quantity/);

  // The same item again, even with other words in it, changes nothing; a second label is a new item.
  const again = { ...item, data: { ...item.data, name: "Someone Else" } };
  const second = { ...item, id: item.id.replace("shipment-1", "shipment-2") };
  assert.deepEqual(await deliver(ctx, [again, second], "1", "2"), { courier: 1, saved: 1, moved: true });
  assert.equal((await ctx.storage.shipped.get(item.id)).name, "Sam Taylor");
  assert.equal(await ctx.storage.shipped.count(), 2);
});

test("an item that is not a shipped order is never kept", async () => {
  const ctx = store();
  const bad = [
    null, "order", { id: "x" }, shipped({ id: "" }), shipped({ id: "i".repeat(201) }),
    shipped({}, { orderId: "" }), shipped({}, { email: "not-an-email" }), shipped({}, { email: undefined }), shipped({}, { name: "" }),
    shipped({}, { lines: [] }), shipped({}, { lines: "mug" }), shipped({}, { lines: [{ productName: "No id" }] }),
    shipped({ at: "never" }, { shippedAt: "never" }), shipped({}, { name: "Sam\u0000" }),
    shipped({}, { lines: Array.from({ length: 101 }, (_, index) => ({ productId: `p${index}` })) }),
  ];
  const good = shipped();
  assert.deepEqual(await deliver(ctx, [...bad, good], null, "9"), { courier: 1, saved: 1, moved: true });
  assert.deepEqual([...ctx.storage.shipped.rows.keys()], [good.id]);
});

test("the bookmark only moves forward from where the batch was asked", async () => {
  const ctx = store();
  await deliver(ctx, [shipped()], null, "5");
  // A slower, older run that asked from the start: its orders are still saved once, its bookmark is ignored.
  assert.deepEqual(await deliver(ctx, [shipped()], null, "3"), { courier: 1, saved: 1, moved: false });
  assert.deepEqual(await deliver(ctx, [shipped()], "4", "9"), { courier: 1, saved: 1, moved: false });
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), "5");
  assert.deepEqual(await deliver(ctx, [], "5", "5"), { courier: 1, saved: 0, moved: false });
  assert.deepEqual(await deliver(ctx, [], "5", "6"), { courier: 1, saved: 0, moved: true });
  // Another run moved it between this run's read and its write.
  const racing = ctx.kv.compareAndSet;
  ctx.kv.compareAndSet = async () => ({ applied: false });
  assert.deepEqual(await deliver(ctx, [shipped()], "6", "7"), { courier: 1, saved: 1, moved: false });
  ctx.kv.compareAndSet = racing;
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), "6");
});

test("news Reviews did not ask for is refused whole", async () => {
  const ctx = store();
  await refused(call(ctx, { op: "deliver", from: "some-other-plugin", topic: "order.shipped", items: [shipped()], after: null, next: "1" }), "UNWANTED_TOPIC", 400);
  await refused(call(ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.paid", items: [shipped()], after: null, next: "1" }), "UNWANTED_TOPIC", 400);
  await refused(deliver(ctx, "nope", null, "1"), "BAD_COURIER_REQUEST", 400);
  await refused(deliver(ctx, Array.from({ length: 101 }, () => shipped()), null, "1"), "BAD_COURIER_REQUEST", 400);
  assert.equal(await ctx.storage.shipped.count(), 0);
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), null);
});

test("the Reviews page says plainly whether the courier is coming by", async () => {
  const admin = plugin.routes.admin.handler;
  const page = async ctx => {
    const response = await admin(staff({ type: "page_load" }), ctx);
    assert.equal(validateBlockResponse(response).valid, true);
    return JSON.stringify(response);
  };
  const ctx = store();
  const missing = await page(ctx);
  assert.match(missing, /Waiting for the courier to reach Reviews/);
  assert.match(missing, /shipped orders about once a minute/);
  // A missing visit says nothing about which version the store runs.
  assert.doesNotMatch(missing, /not part of this version|nothing for you to do|install|add the|template includes/i);
  await call(ctx, { op: "wants" });
  await deliver(ctx, [shipped(), shipped()], null, "2");
  const visiting = await page(ctx);
  assert.match(visiting, /Your store's courier last came by .* UTC\. 2 shipped orders are waiting for a review request\./);
  assert.doesNotMatch(visiting, /Waiting for the courier|is late|@example\.test|Sam Taylor/);
  await ctx.kv.set("courier:last-visit", new Date(Date.now() - 6 * 60_000).toISOString());
  assert.match(await page(ctx), /Your store's courier is late/);
});

test("inbox enforces 28-item contended boundary+1 and validates envelopes before reading or advancing the bookmark", async () => {
  const ctx = store();
  const existing = shipped();
  await deliver(ctx, [existing], null, "1");

  // 28 contended (already-stored) items stay <= 30 bridge calls (1 + 28 + 1) and advance the bookmark once all finish.
  const dupes = Array.from({ length: 28 }, () => ({ ...existing, data: { ...existing.data, name: "Changed" } }));
  const contendedMeter = bridgeMeter(ctx);
  assert.deepEqual(await deliver(contendedMeter.ctx, dupes, "1", "29"), { courier: 1, saved: 0, moved: true });
  assert.equal(contendedMeter.total, 30);
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), "29");

  // Boundary+1 (29 items) is refused before reading/writing bookmark or storage.
  const over = Array.from({ length: 29 }, () => shipped());
  const overMeter = bridgeMeter(ctx);
  await refused(deliver(overMeter.ctx, over, "29", "58"), "BAD_COURIER_REQUEST", 400);
  assert.equal(overMeter.total, 0);
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), "29");
  assert.equal(await ctx.storage.shipped.count(), 1);

  // Refunded boundary+1 (29 items) is likewise refused with 0 bridge calls.
  const refundMeter = bridgeMeter(ctx);
  const refunds29 = Array.from({ length: 29 }, (_, i) => ({
    id: `ref-${i}`,
    at: "2026-11-22T15:01:09Z",
    data: { orderId: `ref-${i}`, refundedAt: "2026-11-22T15:01:09Z", refunded: { minor: "100" } },
  }));
  await refused(
    call(refundMeter.ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.refunded", items: refunds29, after: null, next: "29" }),
    "BAD_COURIER_REQUEST",
    400,
  );
  assert.equal(refundMeter.total, 0);

  // Malformed `after` or `next` envelope fields fail before reading the bookmark.
  for (const badEnvelope of [{ after: 123, next: "30" }, { after: "29", next: { bad: true } }]) {
    const badMeter = bridgeMeter(ctx);
    await refused(
      call(badMeter.ctx, { op: "deliver", from: "dinkus-commerce", topic: "order.shipped", items: [shipped()], ...badEnvelope }),
      "BAD_COURIER_REQUEST",
      400,
    );
    assert.equal(badMeter.total, 0);
  }

  // A mid-batch storage failure leaves the bookmark unadvanced at "29".
  const failItem1 = shipped();
  const failItem2 = shipped();
  const origCas = ctx.storage.shipped.compareAndSet;
  let writes = 0;
  ctx.storage.shipped.compareAndSet = async (id, expected, data) => {
    writes += 1;
    if (writes === 2) throw new Error("transient storage failure");
    return origCas(id, expected, data);
  };
  await assert.rejects(deliver(ctx, [failItem1, failItem2], "29", "31"), /transient storage failure/);
  ctx.storage.shipped.compareAndSet = origCas;
  assert.equal(await ctx.kv.get("courier:after:dinkus-commerce:order.shipped"), "29");
});
