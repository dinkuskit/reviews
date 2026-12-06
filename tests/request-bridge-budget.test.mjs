import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../dist/plugin.mjs";
import { courier, store } from "./store.mjs";
import { bridgeMeter } from "./request-budget-fixture.mjs";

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
  const email = buyers[1].data.email;
  const send = ctx.email.send;
  let declined = false;
  ctx.email.send = async message => {
    if (message.to === email && !declined) {
      declined = true;
      throw new Error("SMTP refused the message");
    }
    await send(message);
  };
  await run(bridgeMeter(ctx).ctx);
  const waiting = await ctx.storage.shipped.get("buyer-1");
  assert.equal(declined, true);
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.tries, 1);
  assert.equal(waiting.key, undefined);
  assert.equal(ctx.sent.some(message => message.to === email), false);
  await run(bridgeMeter(ctx).ctx);
  const asked = await ctx.storage.shipped.get("buyer-1");
  assert.equal(asked.state, "asked");
  assert.equal(asked.tries, 2);
  assert.equal(ctx.sent.filter(message => message.to === email).length, 1);
});
