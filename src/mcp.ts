import type { PluginContext, RouteHandler, SandboxedPlugin } from "emdash/plugin";
import { stars } from "./rating.js";
import { keyOf } from "./requests.js";
import {
  listReviews, moderateReview, PAGE, ratingSummary, readVersionedReview, REPLY_MAX, ReviewCursorError,
  saveDraft, STATUSES, type Status,
} from "./reviews.js";

// The Registry CLI accepts JSON Schema directly and strips tool definitions from the worker.
// The 1.8 author type still specifies Zod; don't ship a schema library in the sandbox.
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const nullable = (schema: unknown) => ({ anyOf: [schema, { type: "null" }] });
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const idSchema = { ...text(200), pattern: "^[a-zA-Z0-9._:/-]+$" };
const revisionSchema = { ...text(128), pattern: "^[a-zA-Z0-9._:-]+$" };
const cursorSchema = { ...text(4096), pattern: "^[a-zA-Z0-9+/=_-]+$" };
const statusSchema = { type: "string", enum: STATUSES };
const starSchema = { type: "integer", minimum: 1, maximum: 5 };
const count = { type: "integer", minimum: 0 };
const target = { id: idSchema, expectedRevision: revisionSchema };
export const reviewsMcp = { tools: {
  reviews_list: {
    route: "mcp/list", description: "List review metadata only. Filter by productId, status or rating (1–5 stars). Pass nextCursor as cursor until null.",
    input: object({ productId: idSchema, status: statusSchema, rating: starSchema, limit: { type: "integer", minimum: 1, maximum: PAGE }, cursor: cursorSchema }, []),
    output: object({ reviews: { type: "array", maxItems: PAGE, items: object({ id: idSchema, productId: idSchema, status: statusSchema,
      stars: starSchema, revision: revisionSchema }) }, nextCursor: nullable(cursorSchema) }),
  },
  reviews_summary: {
    route: "mcp/summary", description: "Read a product's published average, count, counts by stars (1–5; null for legacy ratings), and pending review count.",
    input: object({ productId: idSchema }),
    output: object({ productId: idSchema, average: nullable({ type: "number", minimum: 1, maximum: 5 }), count,
      counts: nullable({ type: "array", items: count, minItems: 5, maxItems: 5 }), pending: count }),
  },
  reviews_draft_reply: {
    route: "mcp/draft-reply", description: "Save a private reply suggestion for this review revision. Never publishes or replaces a public reply.",
    input: object({ ...target, body: text(REPLY_MAX) }), output: object({ id: idSchema, drafted: { type: "boolean" } }),
  },
  reviews_moderate: {
    route: "mcp/moderate", destructive: true,
    description: "Administrator only: approve or hide a review. Requires the reviewed revision and a separate signed human approval expiring within five minutes.",
    input: object({ ...target, action: { type: "string", enum: ["approve", "hide"] }, expires: count,
      idempotencyKey: { type: "string", pattern: "^[a-f0-9]{32}$" }, approval: { type: "string", pattern: "^[a-f0-9]{64}$" } }),
    output: object({ id: idSchema, status: { type: "string", enum: ["published", "hidden"] } }),
  },
} } as unknown as SandboxedPlugin["mcp"];

class Refusal extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(`${code}: ${message}`);
    this.name = "PluginRouteError";
  }
}
function invalid(): never { throw new Refusal("INVALID_INPUT", "Invalid review request", 400); }
function forbidden(message = "Not authorized"): never { throw new Refusal("FORBIDDEN", message, 403); }
function conflict(): never { throw new Refusal("COMMAND_CONFLICT", "Review changed; reload before saving.", 409); }

// Enforce permissions and input keys here too: the same private routes can be called outside MCP.
function tool(access: "staff" | "admin", keys: string[],
  run: (ctx: PluginContext, input: Record<string, unknown>, actor: string) => Promise<unknown>): RouteHandler {
  return async ({ user, input }, ctx) => {
    if (typeof user?.id !== "string" || !user.id.trim()) forbidden();
    if (user.role !== 50 && !(access === "staff" && user.role === 40)) forbidden();
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !keys.includes(k))) invalid();
    try {
      return await run(ctx, input as Record<string, unknown>, user.id);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      if (error instanceof ReviewCursorError) invalid();
      // A bridge exception can contain row data. Never forward its message to the agent.
      throw new Refusal("STORAGE_ERROR", "Review operation interrupted; retry the same request.", 503);
    }
  };
}

const matches = (value: unknown, schema: typeof idSchema): value is string =>
  typeof value === "string" && value.length <= schema.maxLength && new RegExp(schema.pattern).test(value);

export const listTool = tool("staff", ["productId", "status", "rating", "cursor", "limit"], async (ctx, input) => {
  const { productId, status, rating, cursor, limit = PAGE } = input;
  if (productId !== undefined && !matches(productId, idSchema)) invalid();
  if (status !== undefined && !STATUSES.includes(status as Status)) invalid();
  if (rating !== undefined && stars(rating) === null) invalid();
  if (cursor !== undefined && !matches(cursor, cursorSchema)) invalid();
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PAGE) invalid();
  const where = { ...(productId && { productId }), ...(status !== undefined && { status: status as Status }),
    ...(rating !== undefined && { stars: rating as number }) };
  const page = await listReviews(ctx, where, cursor, limit);
  // Queries don't include CAS revisions. Read at most PAGE versions, rechecking filters
  // so a concurrent edit cannot pair stale metadata with a newer revision.
  const reviews = [];
  for (const { id } of page.items) {
    if (!matches(id, idSchema)) continue;
    const row = await readVersionedReview(ctx, id);
    if (!row || !matches(row.revision, revisionSchema)) continue;
    const value = row.value;
    if (!matches(value.productId, idSchema) || (productId && value.productId !== productId) ||
        (status && value.status !== status) || (rating && value.stars !== rating)) continue;
    reviews.push({ id, productId: value.productId, status: value.status, stars: value.stars, revision: row.revision });
  }
  return { reviews, nextCursor: matches(page.cursor, cursorSchema) ? page.cursor : null };
});

export const summaryTool = tool("staff", ["productId"], async (ctx, { productId }) => {
  if (!matches(productId, idSchema)) invalid();
  return ratingSummary(ctx, productId);
});

export const draftTool = tool("staff", ["id", "expectedRevision", "body"], async (ctx, { id, expectedRevision, body }) => {
  if (!matches(id, idSchema) || !matches(expectedRevision, revisionSchema) || typeof body !== "string" || body.length > REPLY_MAX) invalid();
  const saved = await saveDraft(ctx, id, expectedRevision, body);
  if (saved === null) invalid();
  if (!saved) conflict();
  return { id, drafted: true };
});

const hex32 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));

export const moderateTool = tool("admin", ["id", "expectedRevision", "action", "expires", "idempotencyKey", "approval"], async (ctx, input, actor) => {
  const { id, action, expectedRevision, expires, idempotencyKey, approval } = input;
  if (!hex32(approval)) forbidden();
  if (!matches(id, idSchema) || !matches(expectedRevision, revisionSchema) || (action !== "approve" && action !== "hide") ||
      typeof idempotencyKey !== "string" || !/^[a-f0-9]{32}$/.test(idempotencyKey)) invalid();
  const site = ctx.site?.url;
  if (typeof site !== "string" || !site.trim() || typeof expires !== "number" || !Number.isSafeInteger(expires) || expires < 0) forbidden();
  const message = JSON.stringify(["reviews_moderate", site, actor, id, action, expectedRevision, expires, idempotencyKey]);
  try {
    const secret = await ctx.settings.get("reviews_moderation_key");
    if (!hex32(secret)) forbidden();
    const key = await crypto.subtle.importKey("raw", bytes(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("HMAC", key, bytes(approval), new TextEncoder().encode(message))) forbidden();
  } catch {
    forbidden();
  }
  // No timing guidance for an unverified caller, even if the claimed expiry is in the past.
  const now = Math.floor(Date.now() / 1000);
  if (expires > now + 300) forbidden();
  if (expires < now) forbidden("Approval expired; review and reapprove.");
  const status = action === "approve" ? "published" : "hidden";
  if (!await moderateReview(ctx, id, expectedRevision, status, idempotencyKey, await keyOf(approval))) conflict();
  return { id, status };
});
