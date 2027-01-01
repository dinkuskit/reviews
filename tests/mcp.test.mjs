import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { registerHooks } from "node:module";
import descriptor from "../dist/index.mjs";
import backend from "../.tmp/registry-bundle/extracted/backend.js";
import manifest from "../.tmp/registry-bundle/extracted/manifest.json" with { type: "json" };
import { BRIDGE_LIMIT, bridgeMeter, meterPlugin, review, shopper, staff, store } from "./store.mjs";

// Stand in for Astro's build-time modules only. Run EmDash 1.8's own discovery,
// JSON Schema conversion and HTTP permission guard against the packaged routes.
const hooks = registerHooks({ resolve(name, context, next) {
  if (name === "virtual:emdash/build") return { shortCircuit: true, url: "data:text/javascript,export const devServer=false" };
  if (name === "virtual:emdash/config") return { shortCircuit: true, url: "data:text/javascript,export default {}" };
  return next(name, context);
} });
const { EmDashRuntime, dispatchPluginApiRequest } = await import("emdash/internal/plugin-test-runtime").finally(() => hooks.deregister());
const runtime = {
  configuredPlugins: [], sandboxedPluginEntries: [manifest],
  getPluginRouteMeta: (id, name) => id === manifest.id && manifest.routes.find(route => route.name === name),
  handlePluginApiRoute: () => assert.fail("Denied HTTP request reached the plugin"),
};
const discovered = await EmDashRuntime.prototype.getPluginMcpTools.call(runtime, manifest.id);
const plugin = meterPlugin(backend);
const tools = Object.fromEntries(manifest.mcp.tools.map(tool => [tool.name, tool]));
const { reviews_list: list, reviews_summary: summary, reviews_draft_reply: draft, reviews_moderate: moderate } = tools;
const editor = { id: "editor", role: 40 }, admin = { id: "owner", role: 50 };
const denied = { status: 403, code: "FORBIDDEN", message: "FORBIDDEN: Not authorized" };
const conflict = { status: 409, code: "COMMAND_CONFLICT" };
const call = (tool, ctx, input, user) => plugin.routes[tool.route].handler({ user, input }, ctx);
// The host converts both schemas from the manifest before dispatch to a private route.
async function dispatch(tool, ctx, input, user = editor) {
  const registration = discovered.find(entry => entry.name === tool.name);
  const result = await call(registration, ctx, registration.inputSchema.parse(input), user);
  assert.deepEqual(registration.outputSchema.parse(result), result);
  return result;
}

const now = 1_800_000_000;
const key = Buffer.alloc(32, 7);
function setup(t) {
  t.mock.method(Date, "now", () => now * 1000);
  const ctx = store();
  ctx.settings = { get: async name => name === "reviews_moderation_key" ? key.toString("hex") : null };
  return ctx;
}
function signed(ctx, patch = {}) {
  const input = { id: "one", action: "approve", expectedRevision: "1", expires: now + 60, idempotencyKey: "a".repeat(32), ...patch };
  const { id, action, expectedRevision, expires, idempotencyKey } = input;
  const message = ["reviews_moderate", ctx.site.url, admin.id, id, action, expectedRevision, expires, idempotencyKey];
  return { ...input, approval: createHmac("sha256", key).update(JSON.stringify(message)).digest("hex") };
}
const rating = { value: 4, count: 1, sum: 4, counts: [0, 0, 0, 1, 0], turn: 7, epoch: 3 };
const pending = () => review({ stars: 2, status: "pending" });
const row = ctx => ctx.storage.reviews.getVersioned("one");
const run = (ctx, input) => dispatch(moderate, ctx, input, admin);

test("Registry discovers exactly four tools with distinct private POST routes, least privilege and bounded backend", async () => {
  assert.equal(backend.mcp, undefined);
  assert.deepEqual(descriptor.mcp, manifest.mcp);
  assert.deepEqual(discovered.map(t => t.mcpName).sort(), Object.keys(tools).map(name => `dinkus-reviews__${name}`).sort());
  assert.deepEqual(Object.keys(tools).sort(), ["reviews_draft_reply", "reviews_list", "reviews_moderate", "reviews_summary"]);
  assert.equal(new Set(manifest.mcp.tools.map(t => t.route)).size, 4);
  for (const tool of Object.values(tools)) {
    const route = manifest.routes.find(r => r.name === tool.route);
    assert.equal(route.public, false);
    assert.deepEqual(route.methods, ["POST"]);
    assert.equal(route.permission, tool === moderate ? "plugins:manage" : "content:edit_any");
    assert.equal(tool.permission, route.permission);
    assert.equal(tool.destructive, tool === moderate);
    assert.equal(typeof backend.routes[tool.route].handler, "function");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.outputSchema.additionalProperties, false);
  }
  assert.ok(manifest.storage.reviews.indexes.includes("stars"));
  assert.equal(manifest.admin.settingsSchema.reviews_moderation_key.type, "secret");
  const worker = await readFile(new URL("../.tmp/registry-bundle/extracted/backend.js", import.meta.url));
  assert.ok(worker.byteLength < 120 * 1024);
  assert.doesNotMatch(worker.toString(), /\breact\b|\bkumo\b|\bzod\b/i);
});

test("route handlers reject unauthenticated, unbound, wrong-role and caller-supplied authority before any bridge call", async t => {
  const meter = bridgeMeter(setup(t));
  for (const tool of Object.values(tools)) {
    for (const user of [null, undefined, { id: "", role: 50 }, { id: "x", role: 30 }, { id: "x", role: "50" }, { id: "x", role: 51 }]) {
      await assert.rejects(call(tool, meter.ctx, { user: admin }, user), denied);
    }
    await assert.rejects(call(tool, meter.ctx, { role: 50, operation: "publish" }, admin), { status: 400 });
  }
  const response = await dispatchPluginApiRequest({ runtime, pluginId: manifest.id, path: moderate.route, user: editor,
    request: new Request(`https://store.example.test/${moderate.route}`, { method: "POST", headers: { "X-EmDash-Request": "1" } }) });
  assert.equal(response.status, 403);
  await assert.rejects(call(moderate, meter.ctx, signed(meter.ctx), editor), denied);
  assert.equal(meter.total, 0);
});

test("list filters before pagination, limits the page to 21 reads and returns only revision-bound metadata", async () => {
  const ctx = store();
  const contact = "buyer@example.test";
  for (let i = 0; i < 21; i++) {
    await ctx.storage.reviews.put(`r${i}`, review({ name: contact, productName: contact, body: contact, email: contact,
      orderId: `private-${i}`, draftReply: contact, reply: { body: contact, at: contact }, status: "pending", stars: 2 }));
  }
  await ctx.storage.reviews.put("other", review({ productId: "shoe", status: "pending", stars: 2 }));
  await ctx.storage.reviews.put("hidden", review({ status: "hidden", stars: 2 }));
  await ctx.storage.reviews.put("five", review({ status: "pending", stars: 5 }));
  const meter = bridgeMeter(ctx);
  const filter = { productId: "mug", status: "pending", rating: 2 };
  const first = await dispatch(list, meter.ctx, { ...filter, limit: 20 });
  assert.deepEqual(first.reviews, Array.from({ length: 20 }, (_, i) => ({
    id: `r${20 - i}`, productId: "mug", status: "pending", stars: 2, revision: String(21 - i),
  })));
  assert.doesNotMatch(JSON.stringify(first), /@|private-|name|body|email|reply|orderId/i);
  assert.deepEqual(meter.calls, ["storage.reviews.query", ...Array(20).fill("storage.reviews.getVersioned")]);
  const last = await dispatch(list, ctx, { ...filter, cursor: first.nextCursor }, admin);
  assert.deepEqual(last, { reviews: [{ id: "r0", productId: "mug", status: "pending", stars: 2, revision: "1" }], nextCursor: null });
  await ctx.storage.reviews.put("unsafe", review({ productId: contact }));
  assert.deepEqual((await dispatch(list, ctx, { limit: 1 })).reviews, []);
  const read = ctx.storage.reviews.getVersioned;
  ctx.storage.reviews.getVersioned = async id => {
    const current = await read(id);
    current.value.status = "hidden";
    return current;
  };
  assert.deepEqual((await dispatch(list, ctx, { ...filter, limit: 2 })).reviews, []);
});

test("invalid filters, ambiguous writes, bad cursors and raw storage errors cannot disclose data", async () => {
  const ctx = store();
  for (const input of [null, [], { productId: "x@example.test" }, { productId: { in: [] } }, { status: "all" }, { limit: 0 },
    { limit: 21 }, { limit: 2.1 }, { rating: 0 }, { rating: 6 }, { rating: "3" }, { cursor: "x".repeat(4097) }, { reply: "x" }]) {
    await assert.rejects(call(list, ctx, input, editor), { status: 400 });
  }
  for (const input of [{}, { productId: "" }, { productId: "mug", status: "hidden" }]) {
    await assert.rejects(call(summary, ctx, input, editor), { status: 400 });
  }
  ctx.storage.reviews.query = async () => { throw new Error("Invalid pagination cursor: buyer@example.test"); };
  await assert.rejects(call(list, ctx, { cursor: "broken" }, editor), { status: 400, message: "INVALID_INPUT: Invalid review request" });
  ctx.storage.ratings.get = async () => { throw new Error("buyer@example.test"); };
  await assert.rejects(call(summary, ctx, { productId: "mug" }, admin), e => e.status === 503 && !e.message.includes("@"));
});

test("summary reads only the incremental rating and product-specific pending count; no legacy backfill", async () => {
  const ctx = store();
  await ctx.storage.reviews.put("one", pending());
  await ctx.storage.reviews.put("two", review({ productId: "shoe", status: "pending" }));
  await ctx.storage.reviews.put("three", review({ status: "spam" }));
  await ctx.storage.ratings.put("mug", { ...rating, internal: "buyer@example.test" });
  await ctx.storage.ratings.put("shoe", { value: 2.5, count: 2, turn: 1 });
  const meter = bridgeMeter(ctx);
  assert.deepEqual(await dispatch(summary, meter.ctx, { productId: "mug" }), {
    productId: "mug", average: 4, count: 1, counts: rating.counts, pending: 1,
  });
  assert.deepEqual(await dispatch(summary, meter.ctx, { productId: "shoe" }, admin), {
    productId: "shoe", average: 2.5, count: 2, counts: null, pending: 1,
  });
  assert.deepEqual(await dispatch(summary, meter.ctx, { productId: "empty" }), {
    productId: "empty", average: null, count: 0, counts: [0, 0, 0, 0, 0], pending: 0,
  });
  assert.deepEqual(meter.calls, Array(3).fill(["storage.ratings.get", "storage.reviews.count"]).flat());
});

test("a suggestion is private, revision-checked and visible to staff without pre-filling the public reply", async () => {
  const ctx = store();
  const original = review({ stars: 4, reply: { body: "Live", at: "2026-11-01T00:00:00Z" } });
  await ctx.storage.reviews.put("one", original);
  await ctx.storage.ratings.put("mug", rating);
  const input = { id: "one", expectedRevision: "1", body: "  Private idea  " };
  for (const body of ["  ", "x".repeat(2001), "a\0b", {}, null]) {
    await assert.rejects(call(draft, ctx, { ...input, body }, editor), { status: 400 });
  }
  const meter = bridgeMeter(ctx);
  assert.deepEqual(await dispatch(draft, meter.ctx, input), { id: "one", drafted: true });
  assert.deepEqual(meter.calls, ["storage.reviews.getVersioned", "storage.reviews.compareAndSet"]);
  await assert.rejects(dispatch(draft, ctx, input, admin), conflict);
  assert.deepEqual((await row(ctx)).value, { ...original, draftReply: "Private idea" });
  const page = await plugin.routes.admin.handler(staff({ type: "block_action", action_id: "open", value: "one" }), ctx);
  assert.equal(validateBlockResponse(page).valid, true);
  assert.match(JSON.stringify(page), /Private idea/);
  assert.equal(page.blocks.find(b => b.type === "form").fields[0].initial_value, "Live");
  const publicPage = await plugin.routes.list.handler(shopper("/list?product=mug"), ctx);
  assert.doesNotMatch(publicPage.body.value, /Private idea|draftReply/);
  assert.equal(JSON.parse(publicPage.body.value).reviews[0].reply.body, "Live");
  await plugin.routes.admin.handler(staff({ type: "form_submit", action_id: "reply:one", values: { reply: "Reviewed" } }), ctx);
  assert.equal((await row(ctx)).value.draftReply, undefined);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), rating);
});

test("expiry guidance follows signature verification only; site, actor and every command field are bound", async t => {
  const ctx = setup(t);
  await ctx.storage.reviews.put("one", pending());
  const expired = signed(ctx, { expires: now - 1 });
  await assert.rejects(run(ctx, expired), { ...denied, message: "FORBIDDEN: Approval expired; review and reapprove." });
  for (const patch of [{ id: "other" }, { action: "hide" }, { expires: now }, { expectedRevision: "2" },
    { idempotencyKey: "b".repeat(32) }, { approval: "0".repeat(64) }, { approval: undefined }]) {
    await assert.rejects(call(moderate, ctx, { ...expired, ...patch }, admin), denied);
  }
  for (const user of [editor, { ...admin, role: 40 }, { ...admin, id: "another" }]) {
    await assert.rejects(call(moderate, ctx, expired, user), denied);
  }
  for (const settings of [undefined, { get: async () => null }, { get: async () => "invalid" }, { get: async () => { throw Error("secret"); } }]) {
    await assert.rejects(run({ ...ctx, settings }, expired), denied);
  }
  await assert.rejects(run({ ...ctx, site: { url: "https://another.example.test" } }, expired), denied);
  await assert.rejects(run(ctx, signed(ctx, { expires: now + 301 })), denied);
  for (const patch of [{ action: "spam" }, { idempotencyKey: "__proto__" }, { expectedRevision: "" }, { stars: 5 }]) {
    await assert.rejects(call(moderate, ctx, signed(ctx, patch), admin), { status: 400 });
  }
  assert.equal((await row(ctx)).revision, "1");
  assert.deepEqual(await run(ctx, signed(ctx, { expires: now })), { id: "one", status: "published" });
});

test("moderation uses incremental CAS; later drafts, hides and public replies survive delayed retries", async t => {
  const ctx = setup(t);
  const original = pending();
  await ctx.storage.reviews.put("one", original);
  await ctx.storage.reviews.put("other", review({ stars: 4 }));
  await ctx.storage.ratings.put("mug", rating);
  const command = signed(ctx);
  const meter = bridgeMeter(ctx);
  const result = await run(meter.ctx, command);
  assert.deepEqual(result, { id: "one", status: "published" });
  assert.equal(meter.total, 7);
  assert.ok(!meter.calls.includes("storage.reviews.query"));
  assert.deepEqual(await ctx.storage.ratings.get("mug"), { value: 3, count: 2, sum: 6, counts: [0, 1, 0, 1, 0], turn: 8, epoch: 3 });
  const saved = await row(ctx);
  assert.ok(!JSON.stringify(saved).includes(command.approval));
  assert.ok(!JSON.stringify(saved).includes(key.toString("hex")));
  assert.deepEqual(await run(ctx, command), result);
  assert.deepEqual(await row(ctx), saved);
  await assert.rejects(run(ctx, signed(ctx, { idempotencyKey: "b".repeat(32) })), conflict);
  await assert.rejects(run(ctx, signed(ctx, { action: "hide", expectedRevision: saved.revision })), conflict);
  await dispatch(draft, ctx, { id: "one", body: "Idea", expectedRevision: saved.revision });
  const hide = signed(ctx, { expectedRevision: (await row(ctx)).revision, action: "hide", idempotencyKey: "c".repeat(32) });
  assert.deepEqual(await run(ctx, hide), { id: "one", status: "hidden" });
  assert.equal((await row(ctx)).value.draftReply, "Idea");
  await plugin.routes.admin.handler(staff({ type: "form_submit", action_id: "reply:one", values: { reply: "Reviewed" } }), ctx);
  const later = await row(ctx);
  assert.deepEqual(await run(ctx, command), result);
  assert.deepEqual(await row(ctx), later);
  const { moderationReceipts, reply, ...rest } = later.value;
  assert.equal(reply.body, "Reviewed");
  assert.equal(Object.keys(moderationReceipts).length, 2);
  assert.deepEqual(rest, { ...original, status: "hidden" });
  assert.deepEqual(await ctx.storage.ratings.get("mug"), { ...rating, turn: 9 });
});

test("a racing non-identical CAS winner is a conflict, even if it chose the same status", async t => {
  const ctx = setup(t);
  const rows = ctx.storage.reviews;
  await rows.put("one", pending());
  let attempts = 0;
  const cas = rows.compareAndSet;
  rows.compareAndSet = async (id, revision, data) => {
    attempts++;
    assert.equal(revision, "1");
    await rows.put(id, { ...await rows.get(id), status: "published" });
    return cas(id, revision, data);
  };
  await assert.rejects(run(ctx, signed(ctx)), conflict);
  assert.equal(attempts, 1);
  assert.equal((await row(ctx)).value.moderationReceipts, undefined);
  assert.equal(ctx.storage.ratings.rows.size, 0);
});

test("simultaneous identical approvals count once; a no-op still durably consumes its key", async t => {
  const ctx = setup(t);
  await ctx.storage.reviews.put("one", pending());
  const input = signed(ctx);
  const [a, b] = await Promise.all([run(ctx, input), run(ctx, input)]);
  assert.deepEqual(a, b);
  assert.deepEqual(await dispatch(summary, ctx, { productId: "mug" }), { productId: "mug", average: 2, count: 1, counts: [0, 1, 0, 0, 0], pending: 0 });
  const before = await ctx.storage.ratings.getVersioned("mug");
  const repeat = signed(ctx, { expectedRevision: (await row(ctx)).revision, idempotencyKey: "b".repeat(32) });
  assert.deepEqual(await run(ctx, repeat), a);
  const after = await row(ctx);
  assert.equal(Object.keys(after.value.moderationReceipts).length, 2);
  assert.deepEqual(await run(ctx, repeat), a);
  assert.deepEqual(await row(ctx), after);
  assert.deepEqual(await ctx.storage.ratings.getVersioned("mug"), before);
});

test("an interrupted rating write leaves a recoverable receipt and retry recounts instead of adding twice", async t => {
  const ctx = setup(t);
  await ctx.storage.reviews.put("one", pending());
  await ctx.storage.reviews.put("other", review({ stars: 4 }));
  await ctx.storage.ratings.put("mug", rating);
  const command = signed(ctx);
  const cas = ctx.storage.ratings.compareAndSet;
  ctx.storage.ratings.compareAndSet = async (...args) => {
    await cas(...args);
    throw new Error("lost response");
  };
  await assert.rejects(run(ctx, command), { status: 503 });
  assert.deepEqual((await ctx.kv.get("state:rating-reconcile")).dirty, ["mug"]);
  assert.equal((await row(ctx)).value.status, "published");
  ctx.storage.ratings.compareAndSet = cas;
  await run(ctx, command);
  const saved = await ctx.storage.ratings.getVersioned("mug");
  assert.deepEqual(saved.value.counts, [0, 1, 0, 1, 0]);
  await run(ctx, command);
  assert.deepEqual(await ctx.storage.ratings.getVersioned("mug"), saved);
});

test("a known oversized legacy rebuild defers moderation before changing the review", async t => {
  const ctx = setup(t);
  await ctx.storage.reviews.put("one", pending());
  await ctx.storage.ratings.put("mug", { value: 4, count: 3000, turn: 1 });
  ctx.storage.reviews.count = async () => 3000;
  const before = await row(ctx);
  await assert.rejects(run(ctx, signed(ctx)), { status: 503 });
  assert.deepEqual(await row(ctx), before);
  assert.deepEqual((await ctx.kv.get("state:rating-reconcile")).dirty, ["mug"]);
  // Once reconciled, even this large product takes the incremental path.
  await ctx.storage.ratings.put("mug", { value: 4, count: 3000, sum: 12000, counts: [0, 0, 0, 3000, 0], turn: 2, epoch: 1 });
  await assert.rejects(run(ctx, signed(ctx)), { status: 503 });
  assert.deepEqual(await row(ctx), before);
  await ctx.kv.delete("state:rating-reconcile");
  const meter = bridgeMeter(ctx);
  await run(meter.ctx, signed(ctx));
  assert.ok(!meter.calls.includes("storage.reviews.query"));
  assert.deepEqual((await ctx.storage.ratings.get("mug")).counts, [0, 1, 0, 3000, 0]);
});

test("an unexpectedly long recount never saves a partial rating and reserves dirty-queue calls under the bridge ceiling", async t => {
  const ctx = setup(t);
  await ctx.storage.reviews.put("one", pending());
  const legacy = { value: 4, count: 3000, turn: 1 };
  await ctx.storage.ratings.put("mug", legacy);
  const page = Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, data: review({ stars: 4 }) }));
  let pages = 0;
  ctx.storage.reviews.query = async () => ({ items: page, hasMore: true, cursor: String(++pages) });
  const meter = bridgeMeter(ctx);
  await assert.rejects(run(meter.ctx, signed(ctx)), { status: 503 });
  assert.ok(pages > 20 && meter.total <= BRIDGE_LIMIT);
  assert.deepEqual(await ctx.storage.ratings.get("mug"), legacy);
  assert.deepEqual((await ctx.kv.get("state:rating-reconcile")).dirty, ["mug"]);
});
