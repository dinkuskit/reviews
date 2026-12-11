import assert from "node:assert/strict";

export const BRIDGE_LIMIT = 30;

/** Models the default bridge cap, counting attempted calls even when the mock sender refuses. */
export function bridgeMeter(ctx) {
  const calls = [];
  const wrap = (target, kind) => Object.fromEntries(Object.entries(target).map(([key, value]) => [key,
    typeof value !== "function" ? value : (...args) => {
      calls.push(`${kind}.${key}`);
      assert.ok(calls.length <= BRIDGE_LIMIT, `bridge call ${calls.length} refused: ${kind}.${key}`);
      return value.apply(target, args);
    },
  ]));
  return {
    calls,
    ctx: {
      ...ctx, kv: wrap(ctx.kv, "kv"), email: ctx.email && wrap(ctx.email, "email"), log: wrap(ctx.log, "log"),
      storage: Object.fromEntries(Object.entries(ctx.storage).map(([name, col]) => [name, wrap(col, `storage.${name}`)])),
    },
    get total() { return calls.length; },
    get storage() { return calls.filter(call => call.startsWith("storage.")).length; },
    reset() { calls.length = 0; },
  };
}
