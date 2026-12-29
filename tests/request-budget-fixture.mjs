export const BRIDGE_LIMIT = 30;

/** Models EmDash's default 30-call sandbox bridge cap per route/hook invocation. */
export function bridgeMeter(ctx, limit = BRIDGE_LIMIT) {
  const calls = [];
  const wrap = (target, kind) => target && typeof target === "object"
    ? new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver);
        if (typeof value !== "function") return value;
        if (kind === "log") {
          return (...args) => {
            calls.push(`${kind}.${String(key)}`);
            if (calls.length > limit) {
              throw new Error(`bridge call ${calls.length} exceeded ${limit}: ${kind}.${String(key)}`);
            }
            return value.apply(object, args);
          };
        }
        return async (...args) => {
          calls.push(`${kind}.${String(key)}`);
          if (calls.length > limit) {
            throw new Error(`bridge call ${calls.length} exceeded ${limit}: ${kind}.${String(key)}`);
          }
          return await value.apply(object, args);
        };
      },
    })
    : target;
  const storage = ctx.storage && typeof ctx.storage === "object"
    ? Object.fromEntries(Object.entries(ctx.storage).map(([name, col]) => [name, wrap(col, `storage.${name}`)]))
    : ctx.storage;
  return {
    calls,
    ctx: {
      ...ctx,
      kv: wrap(ctx.kv, "kv"),
      email: wrap(ctx.email, "email"),
      log: wrap(ctx.log, "log"),
      cron: wrap(ctx.cron, "cron"),
      settings: wrap(ctx.settings, "settings"),
      http: wrap(ctx.http, "http"),
      media: wrap(ctx.media, "media"),
      users: wrap(ctx.users, "users"),
      content: wrap(ctx.content, "content"),
      storage,
    },
    get total() { return calls.length; },
    get storage() { return calls.filter(call => call.startsWith("storage.")).length; },
    reset() { calls.length = 0; },
  };
}

/** Wraps every route and hook handler so each invocation gets a fresh 30-call bridge budget and fails in `finally` on overflow. */
export function meterPlugin(rawPlugin, limit = BRIDGE_LIMIT) {
  const invoke = async (fn, ctx, ...args) => {
    const meter = bridgeMeter(ctx, limit);
    try {
      return await fn(meter.ctx, ...args);
    } finally {
      if (meter.total > limit) {
        throw new Error(`bridge call ${meter.total} exceeded ${limit}: ${meter.calls[limit]}`);
      }
    }
  };
  return {
    ...rawPlugin,
    routes: Object.fromEntries(Object.entries(rawPlugin.routes ?? {}).map(([name, route]) => [
      name,
      { ...route, handler: (routeCtx, ctx, ...rest) => invoke(mCtx => route.handler(routeCtx, mCtx, ...rest), ctx) },
    ])),
    hooks: Object.fromEntries(Object.entries(rawPlugin.hooks ?? {}).map(([name, hook]) => [
      name,
      typeof hook === "function"
        ? (event, ctx, ...rest) => invoke(mCtx => hook(event, mCtx, ...rest), ctx)
        : { ...hook, handler: (event, ctx, ...rest) => invoke(mCtx => hook.handler(event, mCtx, ...rest), ctx) },
    ])),
  };
}
