import assert from "node:assert/strict";
import test from "node:test";
import { BRIDGE_LIMIT, bridgeMeter, courier, meterPlugin, plugin, store } from "./store.mjs";

const DAY = 86_400_000;
const run = ctx => plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: new Date().toISOString() }, ctx);
const inbox = (ctx, input) => plugin.routes["courier/inbox"].handler(courier(input), ctx);
const item = (id, shipped, email = `${id}@example.test`) => ({
  id, at: new Date(shipped).toISOString(),
  data: { orderId: id, shippedAt: new Date(shipped).toISOString(), email, name: "Sample Shopper",
    lines: [{ productId: "mug", productName: "Camp Mug" }] },
});

async function deliver(ctx, items, next) {
  const { wants: [{ from, topic, after }] } = await inbox(ctx, { op: "wants" });
  assert.deepEqual(await inbox(ctx, { op: "deliver", from, topic, after, next, items }), {
    courier: 1, saved: items.length, moved: true,
  });
}

function fields(message, filter) {
  const url = [...message.text.matchAll(/https:\/\/\S+/g)].map(([href]) => new URL(href)).find(filter);
  return Object.fromEntries(url.searchParams);
}

async function scenario() {
  const ctx = store();
  const now = Date.now();
  await deliver(ctx, [item("stopped-one", now - 16 * DAY), item("stopped-two", now - 16 * DAY + 60_000), item("reminder", now - 15 * DAY)], "sent-first");
  await run(ctx);
  assert.equal(ctx.sent.length, 3);
  for (const message of ctx.sent.slice(0, 2)) {
    const input = fields(message, url => url.searchParams.has("stop"));
    assert.deepEqual(await plugin.routes.send.handler({ input, request: { method: "POST", headers: {} } }, ctx), { ok: true, result: "stopped", store: "Camp Store" });
  }
  const reminder = (await ctx.storage.shipped.query()).items.find(row => row.data.orderId === "reminder");
  await ctx.storage.shipped.put(reminder.id, { ...reminder.data, askedAt: new Date(now - 8 * DAY).toISOString() });
  const buyers = Array.from({ length: 8 }, (_, i) => item(`buyer-${i}`, now - 15 * DAY + i * 60_000));
  await deliver(ctx, [item("stopped-new-one", now - 16 * DAY, "stopped-one@example.test"),
    item("stopped-new-two", now - 16 * DAY + 60_000, "stopped-two@example.test"), ...buyers], "due-next");
  return { ctx, buyers };
}

test("a full review-mail tick defers before claiming an email it cannot hand to the sender", async t => {
  const { ctx, buyers } = await scenario();
  for (let tick = 1; tick <= 8; tick++) {
    const budget = bridgeMeter(ctx);
    let refused;
    try { await run(budget.ctx); } catch (error) { refused = error; }
    const shipments = (await ctx.storage.shipped.query()).items.map(row => row.data);
    const sent = ctx.sent.slice(3);
    const claimedWithoutMail = shipments.filter(row => row.orderId.startsWith("buyer-") && row.state === "asked"
      && !sent.some(mail => mail.to === row.email)).length;
    t.diagnostic(JSON.stringify({ tick, calls: budget.calls.length, emailCalls: budget.calls.filter(call => call === "email.send").length,
      refused: refused?.message ?? null, declinedCalls: budget.calls.slice(30), claimedWithoutMail }));
    assert.equal(claimedWithoutMail, 0, "a request claim must have a matching message in the sink");
    assert.ifError(refused);
  }
  const sent = ctx.sent.slice(3);
  assert.deepEqual(sent.filter(message => !message.subject.startsWith("A reminder")).map(message => message.to), buyers.map(i => i.data.email));
  assert.deepEqual(sent.filter(message => message.subject.startsWith("A reminder")).map(message => message.to), ["reminder@example.test"]);
  const shipments = (await ctx.storage.shipped.query()).items.map(row => row.data);
  assert.deepEqual(shipments.filter(row => row.orderId.startsWith("stopped-new")).map(row => row.state), ["stopped", "stopped"]);
});

test("a sender refusal has room for rollback and retries under the same bridge limit", async () => {
  const { ctx, buyers } = await scenario();
  const email = buyers[0].data.email;
  const send = ctx.email.send;
  let declined = false;
  ctx.email.send = async message => {
    if (message.to === email && !declined) {
      declined = true;
      throw new Error("SMTP refused the message");
    }
    await send(message);
  };
  // Tick 1 prioritizes the due reminder without starving it behind the page-0 request backlog.
  await run(bridgeMeter(ctx).ctx);
  assert.equal(declined, false);
  assert.equal(ctx.sent.filter(message => message.subject.startsWith("A reminder:")).length, 1);
  // Tick 2 reaches buyer-0, refuses once, and rolls back cleanly inside the 30-call budget.
  await run(bridgeMeter(ctx).ctx);
  const waiting = await ctx.storage.shipped.get("buyer-0");
  assert.equal(declined, true);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.tries, 1);
  assert.equal(waiting.key, undefined);
  assert.equal(ctx.sent.some(message => message.to === email), false);
  // Tick 3 retries buyer-0 and sends its request email.
  await run(bridgeMeter(ctx).ctx);
  const asked = await ctx.storage.shipped.get("buyer-0");
  assert.equal(asked.state, "asked");
  assert.equal(asked.tries, 2);
  assert.equal(ctx.sent.filter(message => message.to === email).length, 1);
});

test("bridge budget meter rejects the 31st bridge call in one invocation and resets between invocations", async () => {
  const ctx = store();
  const synthetic = meterPlugin({
    routes: {
      probe: {
        public: false,
        methods: ["POST"],
        handler: async ({ input }, mCtx) => {
          for (let i = 0; i < input.count; i++) await mCtx.kv.get(`k-${i}`);
          return { ok: true, count: input.count };
        },
      },
    },
    hooks: {},
  });

  // 30 calls in one invocation succeeds.
  assert.deepEqual(await synthetic.routes.probe.handler({ input: { count: BRIDGE_LIMIT } }, ctx), { ok: true, count: BRIDGE_LIMIT });

  // 31st call in a single invocation is rejected.
  await assert.rejects(
    synthetic.routes.probe.handler({ input: { count: BRIDGE_LIMIT + 1 } }, ctx),
    /bridge call 31 exceeded 30: kv\.get/,
  );

  // Next invocation on the same store resets cleanly to 0 and succeeds with another 30 calls.
  assert.deepEqual(await synthetic.routes.probe.handler({ input: { count: BRIDGE_LIMIT } }, ctx), { ok: true, count: BRIDGE_LIMIT });
});

test("outer finally bridge meter fails even when the handler catches the inner overflow error", async () => {
  const ctx = { ...store(), content: { async list() { return []; } } };
  const synthetic = meterPlugin({
    routes: {
      swallow: {
        public: false,
        methods: ["POST"],
        handler: async (_route, mCtx) => {
          try {
            for (let i = 0; i < BRIDGE_LIMIT + 1; i++) await mCtx.content.list();
          } catch {
            // Deliberately swallowed inside the handler.
          }
          return { ok: true };
        },
      },
    },
    hooks: {},
  });

  await assert.rejects(
    synthetic.routes.swallow.handler({ input: {} }, ctx),
    /bridge call 31 exceeded 30: content\.list/,
  );
});
