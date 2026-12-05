import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../dist/plugin.mjs";
import { courier, store } from "./store.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 10, 1, 12);
const iso = value => new Date(value).toISOString();
const lines = [{ productId: "mug", productName: "Camp Mug" }, { productId: "tent", productName: "Trail Tent" }];
const buyer = id => `${id}@example.test`;
const inbox = (ctx, input) => plugin.routes["courier/inbox"].handler(courier(input), ctx);
const item = (id, shippedAt) => ({ id, at: iso(shippedAt), data: { orderId: id, shippedAt: iso(shippedAt), email: buyer(id), name: "Sam Taylor", lines } });

async function deliver(ctx, items, next) {
  const { wants: [{ from, topic, after }] } = await inbox(ctx, { op: "wants" });
  assert.deepEqual(await inbox(ctx, { op: "deliver", from, topic, after, next, items }), { courier: 1, saved: items.length, moved: true });
}

async function run(ctx) {
  const calls = { storage: 0, kv: 0 };
  const meter = (target, kind) => Object.fromEntries(Object.entries(target).map(([key, value]) => [key, typeof value === "function" ? (...args) => {
    calls[kind]++;
    assert.ok(calls.storage + calls.kv <= 50, "fixture storage and KV allowance");
    return value(...args);
  } : value]));
  await plugin.hooks.cron.handler({ name: "review-requests", scheduledAt: iso(Date.now()) }, {
    ...ctx, kv: meter(ctx.kv, "kv"), storage: Object.fromEntries(Object.entries(ctx.storage).map(([key, value]) => [key, meter(value, "storage")])),
  });
  assert.ok(calls.storage <= 40, "scheduler storage allowance");
  return calls;
}

const links = message => [...message.text.matchAll(/https:\/\/\S+/g)].map(([url]) => new URL(url)).filter(url => url.searchParams.has("p"));
const form = url => ({ input: Object.fromEntries(url.searchParams), request: { url: "", method: "POST", headers: {} } });
const report = (note, data) => { if (process.env.REVIEWS_EXPIRY_PROOF === "1") console.log(note, JSON.stringify(data)); };

test("expired review mail does not crowd out a first request or a reminder in their final eligible hour", async t => {
  // The first invitation goes out just under 37 days before the hour we inspect (7-day wait + 30-day grace).
  const firstAskedAt = NOW - 37 * DAY + HOUR / 2;
  t.mock.timers.enable({ apis: ["Date"], now: firstAskedAt });
  const ctx = store();
  const shipped = ctx.storage.shipped;
  await deliver(ctx, [item("eligible-reminder", firstAskedAt - 15 * DAY)], "original");
  await run(ctx);
  assert.deepEqual(ctx.sent.map(message => message.to), [buyer("eligible-reminder")]);
  const [reviewed, outstanding] = links(ctx.sent.shift());
  const sentReview = form(reviewed);
  assert.deepEqual(await plugin.routes.send.handler({ ...sentReview, input: { ...sentReview.input, stars: "5", body: "Good mug", name: "" } }, ctx), { ok: true, result: "sent" });

  t.mock.timers.setTime(NOW);
  const expiredWaiting = Array.from({ length: 26 }, (_, index) => item(`expired-request-${index}`, NOW - 45 * DAY + index * 60_000));
  await deliver(ctx, [...expiredWaiting, item("eligible-request", NOW - 44 * DAY + HOUR / 2), item("later-request", NOW - 13 * DAY)], "return");
  // Old rows keep the same shape as saved invitations. Marked TEST rows model retained state, not new Courier input.
  const oldAsked = await shipped.get("eligible-reminder");
  const expiredAsked = Array.from({ length: 26 }, (_, index) => `expired-reminder-${index}`);
  for (const [index, id] of expiredAsked.entries()) {
    await shipped.put(id, { ...oldAsked, orderId: id, email: buyer(id), askedAt: iso(NOW - 38 * DAY + index * 60_000) });
  }
  const waitingTest = await shipped.get(expiredWaiting[0].id);
  await shipped.put("retained-waiting-test", { ...waitingTest, orderId: "retained-waiting-test", email: buyer("retained-waiting-test"), test: true });
  await shipped.put("retained-asked-test", { ...oldAsked, orderId: "retained-asked-test", email: buyer("retained-asked-test"), test: true });

  const buyers = ["eligible-request", "eligible-reminder"];
  const expiredIds = [...expiredWaiting.map(entry => entry.id), ...expiredAsked];
  const testIds = ["retained-waiting-test", "retained-asked-test"];
  const snapshot = async () => ({
    mail: ctx.sent.map(message => ({ lane: message.subject.startsWith("A reminder:") ? "reminder" : "request", buyer: message.to.split("@")[0] })),
    eligible: await Promise.all(buyers.map(async id => (await shipped.get(id)).state)),
    test: await Promise.all(testIds.map(async id => (await shipped.get(id)).state)),
    expiredClosed: (await Promise.all(expiredIds.map(id => shipped.get(id)))).filter(row => row.state === "missed" || row.state === "settled").length,
  });
  const firstCalls = await run(ctx);
  const first = await snapshot();
  report("final eligible hour", { ...firstCalls, ...first });
  t.mock.timers.setTime(NOW + HOUR);
  const secondCalls = await run(ctx);
  report("next hour", { ...secondCalls, ...await snapshot() });
  assert.deepEqual(first.eligible, ["asked", "reminded"]);
  assert.deepEqual(first.mail, [{ lane: "request", buyer: buyers[0] }, { lane: "reminder", buyer: buyers[1] }]);
  assert.deepEqual(links(ctx.sent[1]).map(url => url.searchParams.get("p")), ["tent"]);
  assert.equal((await plugin.routes.write.handler(form(outstanding), ctx)).state, "open");
  assert.equal((await plugin.routes.write.handler(form(links(ctx.sent[1])[0]), ctx)).state, "open");
  for (let hour = 2; hour < 6; hour++) {
    t.mock.timers.setTime(NOW + hour * HOUR);
    await run(ctx);
  }
  const end = await snapshot();
  report("quiet follow-up", end);
  assert.deepEqual(end, { mail: first.mail, eligible: first.eligible, test: ["skipped", "skipped"], expiredClosed: expiredIds.length });
  assert.equal((await shipped.get("later-request")).state, "waiting");
  for (const id of testIds) assert.equal((await shipped.get(id)).test, true);
});
