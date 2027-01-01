import type { PluginContext } from "emdash/plugin";
import { emptyStarCounts, ratingFromCounts, SCALE_MAX, SCALE_MIN, stars, type Rating, type StarCounts } from "./rating.js";

/**
 * Review records, kept in the store's own database in this plugin's storage
 * (decision reviews-records-in-store-20261122). Nothing here leaves the store.
 */
export const BODY_MAX = 2000;
export const NAME_MAX = 60;
export const REPLY_MAX = 2000;
/** Reviews per page of the public list and of the owner's table. */
export const PAGE = 20;

/**
 * published: shoppers see it and it counts in the rating. pending: held by the approve-first setting.
 * hidden and spam: the owner took it down. Stars never decide a status (reviews-publish-default-20261122).
 */
export type Status = "published" | "pending" | "hidden" | "spam";
export const STATUSES: readonly Status[] = ["published", "pending", "hidden", "spam"];

export interface Review {
  productId: string;
  /** The product's name when the review was written, for the owner's table. */
  productName: string;
  stars: number;
  /** The buyer's words; may be empty, a star rating alone is a review. */
  body: string;
  /** The name shown beside the review, as the buyer chose it. */
  name: string;
  status: Status;
  createdAt: string;
  /** The order the buyer reviewed from; never shown to shoppers. */
  orderId: string;
  /** Private suggestion, never a public reply. */
  draftReply?: string;
  /** Per-review command digests. A pending digest still needs a rating check. */
  moderationReceipts?: Record<string, string>;
  /** The owner's one public reply. */
  reply?: { body: string; at: string };
}

interface Collection<T> {
  get(id: string): Promise<T | null>;
  /** Every id in one read. A missing id is absent. */
  getMany(ids: string[]): Promise<Map<string, T>>;
  put(id: string, data: T): Promise<void>;
  delete(id: string): Promise<boolean>;
  count(where?: Record<string, unknown>): Promise<number>;
  query(options?: { where?: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc">; limit?: number; cursor?: string }):
    Promise<{ items: { id: string; data: T }[]; cursor?: string; hasMore: boolean }>;
  getVersioned(id: string): Promise<{ value: T; revision: string } | null>;
  compareAndSet(id: string, expectedRevision: string | null, data: T): Promise<{ applied: true; revision: string } | { applied: false }>;
}

const reviews = (ctx: PluginContext) => (ctx.storage as unknown as { reviews: Collection<unknown> }).reviews;
const ratings = (ctx: PluginContext) => (ctx.storage as unknown as { ratings: Collection<unknown> }).ratings;

const clean = (value: unknown, max: number) =>
  typeof value === "string" && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value) ? value : null;

/** A stored record as a review, or null for anything that is not one; a bad row is never shown. */
export function review(value: unknown): Review | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const body = clean(row.body, BODY_MAX), name = clean(row.name, NAME_MAX);
  const productId = clean(row.productId, 200), productName = clean(row.productName, 300), orderId = clean(row.orderId, 200);
  const createdAt = typeof row.createdAt === "string" && !Number.isNaN(Date.parse(row.createdAt)) ? row.createdAt : null;
  if (stars(row.stars) === null || body === null || !name || !productId || productName === null || !orderId || !createdAt) return null;
  if (!STATUSES.includes(row.status as Status)) return null;
  const reply = typeof row.reply === "object" && row.reply !== null ? row.reply as Record<string, unknown> : null;
  const replyBody = reply ? clean(reply.body, REPLY_MAX) : null;
  const draftReply = clean(row.draftReply, REPLY_MAX);
  const receipts = row.moderationReceipts;
  const moderationReceipts = receipts && typeof receipts === "object" ? Object.fromEntries(
    Object.entries(receipts).filter(([key, value]) => /^[a-f0-9]{32}$/.test(key) && typeof value === "string" && /^(pending:)?[a-f0-9]{64}$/.test(value)),
  ) : undefined;
  return {
    productId, productName, stars: row.stars as number, body, name, status: row.status as Status, createdAt, orderId,
    ...(draftReply ? { draftReply } : {}),
    ...(moderationReceipts ? { moderationReceipts } : {}),
    ...(replyBody && typeof reply?.at === "string" ? { reply: { body: replyBody, at: reply.at } } : {}),
  };
}

export async function readVersionedReview(ctx: PluginContext, id: string) {
  const stored = await reviews(ctx).getVersioned(id);
  const value = stored && review(stored.value);
  return value ? { value, revision: stored.revision } : null;
}

export async function readReview(ctx: PluginContext, id: string): Promise<Review | null> {
  return review(await reviews(ctx).get(id));
}

/**
 * The reviews stored under these ids, in one read. A missing row, or a row that is not a review,
 * is left out, the same as reading each id on its own.
 */
export async function readReviews(ctx: PluginContext, ids: string[]): Promise<Map<string, Review>> {
  const found = new Map<string, Review>();
  if (ids.length === 0) return found;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) if (!seen.has(id)) { seen.add(id); unique.push(id); }
  for (const [id, value] of await reviews(ctx).getMany(unique)) {
    const row = review(value);
    if (row) found.set(id, row);
  }
  return found;
}

export interface Listed { id: string; review: Review }

/** Reviews newest first, a page at a time, for one product and/or status. */
export async function listReviews(ctx: PluginContext, where: { productId?: string; status?: Status; stars?: number }, cursor?: string, limit = PAGE):
  Promise<{ items: Listed[]; cursor?: string }> {
  let page: Awaited<ReturnType<Collection<unknown>["query"]>>;
  try {
    page = await reviews(ctx).query({ where, orderBy: { createdAt: "desc" }, limit, ...(cursor ? { cursor } : {}) });
  } catch (error) {
    if (cursorRejected(error)) throw new ReviewCursorError();
    throw error;
  }
  const items: Listed[] = [];
  for (const { id, data } of page.items) {
    const found = review(data);
    if (found) items.push({ id, review: found });
  }
  return { items, ...(page.hasMore && page.cursor ? { cursor: page.cursor } : {}) };
}

export async function countReviews(ctx: PluginContext, status: Status): Promise<number> {
  return reviews(ctx).count({ status });
}

/**
 * The kept answer for one product. `count` 0 means no published review; the record stays so that
 * every refresh is a conditional write on the one before it. `turn` goes up by one each time,
 * so two answers are never the same bytes. `counts` holds `[1★..5★]` and `sum` holds the exact
 * star total; `epoch` increments only on full-scan recounts (`refreshRating` / `reconcileRatings`)
 * so incremental CAS retries know whether a full recount ran concurrently. Legacy pre-upgrade
 * rows lack `counts`/`sum`/`epoch` until updated or reconciled.
 */
interface Kept { value: number; count: number; sum?: number; counts?: StarCounts; turn: number; epoch?: number }

function validCounts(value: unknown, count: number): StarCounts | undefined {
  if (!Array.isArray(value) || value.length !== SCALE_MAX) return undefined;
  let total = 0;
  const out: number[] = [];
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0) return undefined;
    total += entry;
    out.push(entry);
  }
  return total === count ? (out as StarCounts) : undefined;
}

function kept(value: unknown): Kept | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { value: average, count, sum, counts: rawCounts, turn, epoch } = value as Record<string, unknown>;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0) return null;
  if (count > 0 && !(typeof average === "number" && Number.isFinite(average) && average >= SCALE_MIN && average <= SCALE_MAX)) return null;
  const parsedTurn = typeof turn === "number" && Number.isInteger(turn) && turn >= 0 ? turn : 0;
  const parsedEpoch = typeof epoch === "number" && Number.isInteger(epoch) && epoch >= 0 ? epoch : 0;
  const parsedCounts = validCounts(rawCounts, count);
  if (parsedCounts) {
    const expectedSum = ratingFromCounts(parsedCounts).sum;
    if (sum === undefined || (typeof sum === "number" && Number.isInteger(sum) && sum === expectedSum)) {
      return { value: count > 0 ? average as number : 0, count, sum: expectedSum, counts: parsedCounts, turn: parsedTurn, epoch: parsedEpoch };
    }
  }
  return { value: count > 0 ? average as number : 0, count, turn: parsedTurn, epoch: parsedEpoch };
}

/** A product's rating as last worked out, or null when it has no published review. */
export async function readRating(ctx: PluginContext, productId: string): Promise<Rating | null> {
  const found = kept(await ratings(ctx).get(productId));
  return found && found.count > 0 ? { value: found.value, scale_min: SCALE_MIN, scale_max: SCALE_MAX, count: found.count } : null;
}

/** Read only. Legacy nonempty ratings have no histogram until reconciliation. */
export async function ratingSummary(ctx: PluginContext, productId: string) {
  const found = kept(await ratings(ctx).get(productId));
  const pending = await reviews(ctx).count({ productId, status: "pending" });
  return {
    productId, pending, count: found?.count ?? 0,
    average: found?.count ? found.value : null,
    counts: found?.count ? found.counts ?? null : emptyStarCounts(),
  };
}

/** How often a refresh starts again when another one finished first. Bounded to stay inside the 30-call bridge budget. */
const REFRESH_TRIES = 3;
const REFRESH_PAGE = 100;
const RATING_NOT_SAVED = "The product's rating could not be brought up to date; try again.";

export interface RatingBudget { used: number; limit: number; dirtyLimit?: number }

/** The page token could not be read. The public routes answer 400; the owner's page shows the newest reviews. */
export class ReviewCursorError extends Error {
  constructor() {
    super("That page of reviews is not valid.");
    this.name = "ReviewCursorError";
  }
}

function cursorRejected(error: unknown): boolean {
  return error instanceof Error && error.message.includes("Invalid pagination cursor");
}

function ratingRecord(counts: StarCounts, turn: number, epoch: number): { rating: Rating | null; next: Kept } {
  const { value, count, sum } = ratingFromCounts(counts);
  return {
    rating: count > 0 ? { value, scale_min: SCALE_MIN, scale_max: SCALE_MAX, count } : null,
    next: { value, count, sum, counts: [...counts], turn, epoch },
  };
}

export type VersionedRating = { value: unknown; revision: string } | null;

/**
 * Incrementally updates a product's rating row (`getVersioned` + `compareAndSet`, 2 bridge calls)
 * when a review transitions into or out of `published`. Callers pass `initial` read before the
 * review write commits so `baseEpoch` captures any full-scan recount (`refreshRating` /
 * `reconcileRatings`) that ran after the pre-commit boundary while reusing that snapshot on
 * attempt 0 (0 extra calls on the happy path). Falls back to `refreshRating` (reusing the already
 * read `current` snapshot on attempt 0) when the stored row is missing, corrupt, a pre-upgrade
 * legacy row lacking exact `counts`, underflows a star bucket, or sees an incremented `epoch`.
 */
async function applyRatingDelta(
  ctx: PluginContext,
  productId: string,
  starValue: number,
  delta: 1 | -1,
  budget: RatingBudget = { used: 0, limit: 30 },
  initial?: VersionedRating,
): Promise<Rating | null> {
  if (stars(starValue) === null) throw new TypeError("a published review must hold 1 to 5 whole stars");
  let baseEpoch: number | undefined;
  let before = initial;
  for (let attempt = 0; attempt < REFRESH_TRIES; attempt++) {
    if (before === undefined) {
      if (budget.used + 2 > budget.limit) break;
      budget.used += 1;
      before = await ratings(ctx).getVersioned(productId);
    } else if (budget.used + 1 > budget.limit) {
      break;
    }
    const current = before;
    before = undefined;
    if (!current) return refreshRating(ctx, productId, budget, current);
    const parsed = kept(current.value);
    if (!parsed || !parsed.counts) return refreshRating(ctx, productId, budget, current);
    if (attempt === 0) {
      if (budget.used + 2 > budget.limit) break;
      budget.used += 1;
      const storedRec = await ctx.kv.getVersioned<unknown>(RATING_RECONCILE);
      const rec = parseReconcileState(storedRec?.value ?? null);
      if (isProductDirty(rec, productId)) {
        const rebuilt = await refreshRating(ctx, productId, budget, current);
        if (storedRec && budget.used + 1 <= budget.limit) {
          const nextDirty = rec.dirty?.filter(id => id !== productId);
          const nextDirtyDeferred = rec.dirtyDeferred?.filter(id => id !== productId);
          const nextState: ReconcileState = { ...rec };
          if (nextDirty?.length) nextState.dirty = nextDirty; else delete nextState.dirty;
          if (nextDirtyDeferred?.length) nextState.dirtyDeferred = nextDirtyDeferred; else delete nextState.dirtyDeferred;
          if (nextState.active?.productId === productId && (nextState.active.source === "dirty" || nextState.active.source === "dirty-deferred")) {
            delete nextState.active;
          }
          budget.used += 1;
          await ctx.kv.compareAndSet(RATING_RECONCILE, storedRec.revision, nextState).catch(() => undefined);
        }
        return rebuilt;
      }
    }
    const currentEpoch = parsed.epoch ?? 0;
    if (baseEpoch === undefined) {
      baseEpoch = currentEpoch;
    } else if (currentEpoch > baseEpoch) {
      return refreshRating(ctx, productId, budget, current);
    }
    const counts: StarCounts = [...parsed.counts];
    const updated = counts[starValue - 1]! + delta;
    if (updated < 0) return refreshRating(ctx, productId, budget, current);
    counts[starValue - 1] = updated;
    const { rating, next } = ratingRecord(counts, parsed.turn + 1, currentEpoch);
    budget.used += 1;
    if ((await ratings(ctx).compareAndSet(productId, current.revision, next)).applied) return rating;
  }
  throw new Error(RATING_NOT_SAVED);
}

/**
 * Works a product's rating out again from every published review of it and keeps the answer,
 * so the storefront reads one small record. Safe to repeat: it always starts from the reviews.
 *
 * Two owners can moderate the same product at once. The kept answer's revision is read before the
 * reviews are, and the write only lands on that revision; a refresh that read the reviews before
 * another one's change loses the write and starts again, so an older answer never replaces a newer one.
 * Callers that already read `ratings.getVersioned(productId)` may pass `initial` to reuse that
 * snapshot on attempt 0 without a second read.
 */
export async function refreshRating(
  ctx: PluginContext,
  productId: string,
  budget: RatingBudget = { used: 0, limit: 30 },
  initial?: VersionedRating,
): Promise<Rating | null> {
  let pages = 1;
  let prefetched = initial;
  for (let attempt = 0; attempt < REFRESH_TRIES; attempt++) {
    const readCost = prefetched === undefined ? 1 : 0;
    if (budget.used + readCost + 1 + pages > budget.limit) break;
    let before: VersionedRating;
    if (prefetched !== undefined) {
      before = prefetched;
      prefetched = undefined;
    } else {
      budget.used += 1;
      before = await ratings(ctx).getVersioned(productId);
    }
    const counts = emptyStarCounts();
    let cursor: string | undefined;
    const seen = new Set<string>();
    let scanned = 0;
    do {
      // A cursor that comes back, or a further page with no cursor, is not the end of the list.
      // Saving here would store a partial average, and following the same cursor never finishes.
      if (cursor) {
        if (seen.has(cursor)) throw new Error(RATING_NOT_SAVED);
        seen.add(cursor);
      }
      if (budget.used + 2 > budget.limit) throw new Error(RATING_NOT_SAVED);
      budget.used += 1;
      scanned += 1;
      let page: Awaited<ReturnType<Collection<unknown>["query"]>>;
      try {
        page = await reviews(ctx).query({ where: { productId, status: "published" }, limit: REFRESH_PAGE, ...(cursor ? { cursor } : {}) });
      } catch (error) {
        if (cursorRejected(error)) throw new Error(RATING_NOT_SAVED);
        throw error;
      }
      for (const { data } of page.items) {
        const found = review(data);
        if (found) counts[found.stars - 1]! += 1;
      }
      if (page.hasMore && !page.cursor) throw new Error(RATING_NOT_SAVED);
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    pages = Math.max(1, scanned);
    const beforeKept = kept(before?.value);
    const { rating, next } = ratingRecord(counts, (beforeKept?.turn ?? 0) + 1, (beforeKept?.epoch ?? 0) + 1);
    budget.used += 1;
    if ((await ratings(ctx).compareAndSet(productId, before?.revision ?? null, next)).applied) return rating;
  }
  throw new Error(RATING_NOT_SAVED);
}

const RATING_RECONCILE = "state:rating-reconcile";
const RECONCILE_RATINGS_PAGE = 20;
const RECONCILE_REVIEWS_PAGE = 100;
const RECONCILE_DIRTY_MAX = 50;

type ReconcileSource = "dirty" | "dirty-deferred" | "sweep" | "deferred";

interface ReconcileActive {
  productId: string;
  source: ReconcileSource;
  reviewCursor?: string;
  counts: StarCounts;
  startRevision: string | null;
  startTurn: number;
  startEpoch: number;
  expected?: Kept;
}

interface ReconcileState {
  phase: "ratings" | "reviews";
  ratingsCursor?: string;
  ratingsDone?: boolean;
  reviewsCursor?: string;
  reviewsDone?: boolean;
  dirty?: string[];
  dirtyDeferred?: string[];
  deferred?: string[];
  queue: string[];
  active?: ReconcileActive;
}

function parseIdList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
      if (out.length >= max) break;
    }
  }
  return out;
}

function parseReconcileActive(value: unknown): ReconcileActive | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.productId !== "string" || !row.productId) return undefined;
  if (!Array.isArray(row.counts) || row.counts.length !== SCALE_MAX) return undefined;
  const counts: number[] = [];
  for (const entry of row.counts) {
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0) return undefined;
    counts.push(entry);
  }
  const startRevision = typeof row.startRevision === "string" ? row.startRevision : row.startRevision === null ? null : undefined;
  if (startRevision === undefined) return undefined;
  const startTurn = typeof row.startTurn === "number" && Number.isInteger(row.startTurn) && row.startTurn >= 0 ? row.startTurn : 0;
  const startEpoch = typeof row.startEpoch === "number" && Number.isInteger(row.startEpoch) && row.startEpoch >= 0 ? row.startEpoch : 0;
  const source: ReconcileSource =
    row.source === "dirty" || row.source === "dirty-deferred" || row.source === "deferred" ? row.source : "sweep";
  const expected = row.expected !== undefined ? kept(row.expected) ?? undefined : undefined;
  return {
    productId: row.productId,
    source,
    ...(typeof row.reviewCursor === "string" && row.reviewCursor ? { reviewCursor: row.reviewCursor } : {}),
    counts: counts as StarCounts,
    startRevision,
    startTurn,
    startEpoch,
    ...(expected ? { expected } : {}),
  };
}

function parseReconcileState(value: unknown): ReconcileState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { phase: "ratings", queue: [] };
  const row = value as Record<string, unknown>;
  const phase = row.phase === "reviews" ? "reviews" : "ratings";
  const dirty = parseIdList(row.dirty, RECONCILE_DIRTY_MAX);
  const dirtyDeferred = parseIdList(row.dirtyDeferred, RECONCILE_DIRTY_MAX);
  const deferred = parseIdList(row.deferred, RECONCILE_DIRTY_MAX);
  const queue = parseIdList(row.queue, RECONCILE_REVIEWS_PAGE);
  const active = parseReconcileActive(row.active);
  return {
    phase,
    ...(typeof row.ratingsCursor === "string" && row.ratingsCursor ? { ratingsCursor: row.ratingsCursor } : {}),
    ...(row.ratingsDone === true ? { ratingsDone: true } : {}),
    ...(typeof row.reviewsCursor === "string" && row.reviewsCursor ? { reviewsCursor: row.reviewsCursor } : {}),
    ...(row.reviewsDone === true ? { reviewsDone: true } : {}),
    ...(dirty.length > 0 ? { dirty } : {}),
    ...(dirtyDeferred.length > 0 ? { dirtyDeferred } : {}),
    ...(deferred.length > 0 ? { deferred } : {}),
    queue,
    ...(active ? { active } : {}),
  };
}

function pushBounded(list: string[] | undefined, id: string): string[] {
  const next = list ? [...list] : [];
  if (!next.includes(id) && next.length < RECONCILE_DIRTY_MAX) next.push(id);
  return next;
}

function isProductDirty(state: ReconcileState, productId: string): boolean {
  if (state.dirty?.includes(productId) || state.dirtyDeferred?.includes(productId)) return true;
  return state.active?.productId === productId && (state.active.source === "dirty" || state.active.source === "dirty-deferred");
}

/**
 * Best-effort records a product in the bounded priority dirty queue when a rating write fails
 * after a review write committed, strictly respecting the 30-call bridge budget.
 */
async function markRatingDirty(ctx: PluginContext, productId: string, budget: RatingBudget): Promise<void> {
  if (!productId) return;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (budget.used + 2 > budget.limit) return;
      budget.used += 1;
      const stored = await ctx.kv.getVersioned<unknown>(RATING_RECONCILE);
      const state = parseReconcileState(stored?.value ?? null);
      const dirty = state.dirty ?? [];
      if (dirty.includes(productId) || dirty.length >= RECONCILE_DIRTY_MAX) return;
      state.dirty = [...dirty, productId];
      budget.used += 1;
      if ((await ctx.kv.compareAndSet(RATING_RECONCILE, stored?.revision ?? null, state)).applied) return;
    }
  } catch {
    // Best-effort only; never mask the primary rating error.
  }
}

function matchesExpected(expected: Kept | undefined, counts: StarCounts, value: number, count: number, sum: number): boolean {
  if (!expected || !expected.counts) return false;
  if (expected.count !== count || expected.sum !== sum || expected.value !== value) return false;
  return expected.counts.every((entry, index) => entry === counts[index]);
}

/**
 * Resumable, cursor-based background reconciliation of `ratings` rows (including pre-upgrade
 * legacy rows lacking 5-star counts and any drifted, corrupt, or missing rows) bounded by `budget`.
 */
export async function reconcileRatings(ctx: PluginContext, budget: RatingBudget): Promise<void> {
  if (budget.used + 3 > budget.limit) return;
  budget.used += 1;
  const storedState = await ctx.kv.getVersioned<unknown>(RATING_RECONCILE);
  const raw = storedState?.value ?? null;
  let state = parseReconcileState(raw);
  const expectedRevision = storedState?.revision ?? null;
  let dirty = false;
  const seenThisTick = new Set<string>();
  const drainedDirty = new Set<string>();

  const beginProduct = async (productId: string, source: ReconcileSource): Promise<boolean> => {
    budget.used += 1;
    const stored = await ratings(ctx).getVersioned(productId);
    const current = stored ? kept(stored.value) : null;
    if (source === "sweep" && state.phase === "reviews" && stored !== null && current?.counts !== undefined) {
      return false;
    }
    state.active = {
      productId,
      source,
      counts: emptyStarCounts(),
      startRevision: stored?.revision ?? null,
      startTurn: current?.turn ?? 0,
      startEpoch: current?.epoch ?? 0,
      ...(current ? { expected: current } : {}),
    };
    return true;
  };

  const deferProduct = (active: ReconcileActive): void => {
    if (active.source === "dirty") state.dirtyDeferred = pushBounded(state.dirtyDeferred, active.productId);
    else if (active.source === "dirty-deferred") state.dirty = pushBounded(state.dirty, active.productId);
    else if (active.source === "sweep") state.deferred = pushBounded(state.deferred, active.productId);
  };

  while (true) {
    if (state.active) {
      if (budget.used + 3 > budget.limit) break;
      const active = state.active;
      const isDeferredPhase = active.source === "deferred" || active.source === "dirty-deferred";
      budget.used += 1;
      let page: Awaited<ReturnType<Collection<unknown>["query"]>>;
      try {
        page = await reviews(ctx).query({
          where: { productId: active.productId, status: "published" },
          limit: RECONCILE_REVIEWS_PAGE,
          ...(active.reviewCursor ? { cursor: active.reviewCursor } : {}),
        });
      } catch (error) {
        if (!cursorRejected(error)) throw error;
        deferProduct(active);
        delete state.active;
        dirty = true;
        if (isDeferredPhase) break;
        continue;
      }
      for (const { data } of page.items) {
        const found = review(data);
        if (found) active.counts[found.stars - 1]! += 1;
      }
      if (page.hasMore && (!page.cursor || page.cursor === active.reviewCursor)) {
        deferProduct(active);
        delete state.active;
        dirty = true;
        if (isDeferredPhase) break;
        continue;
      }
      if (page.hasMore && page.cursor) {
        active.reviewCursor = page.cursor;
        dirty = true;
        continue;
      }
      const { value, count, sum } = ratingFromCounts(active.counts);
      let conflicted = false;
      if (!matchesExpected(active.expected, active.counts, value, count, sum) && (active.startRevision !== null || count > 0)) {
        const next: Kept = {
          value,
          count,
          sum,
          counts: [...active.counts],
          turn: active.startTurn + 1,
          epoch: active.startEpoch + 1,
        };
        budget.used += 1;
        if (!(await ratings(ctx).compareAndSet(active.productId, active.startRevision, next)).applied) {
          conflicted = true;
          deferProduct(active);
        }
      }
      delete state.active;
      dirty = true;
      if (conflicted && isDeferredPhase) break;
      continue;
    }

    if (state.dirty && state.dirty.length > 0) {
      if (budget.used + 4 > budget.limit) break;
      const productId = state.dirty.shift()!;
      if (state.dirty.length === 0) delete state.dirty;
      seenThisTick.add(productId);
      drainedDirty.add(productId);
      await beginProduct(productId, "dirty");
      dirty = true;
      continue;
    }

    if (state.queue.length > 0) {
      if (budget.used + 4 > budget.limit) break;
      const productId = state.queue.shift()!;
      seenThisTick.add(productId);
      await beginProduct(productId, "sweep");
      dirty = true;
      continue;
    }

    if (state.phase === "ratings") {
      if (state.ratingsDone) {
        state.phase = "reviews";
        delete state.ratingsDone;
        dirty = true;
        continue;
      }
      if (budget.used + 3 > budget.limit) break;
      budget.used += 1;
      let page: Awaited<ReturnType<Collection<unknown>["query"]>>;
      try {
        page = await ratings(ctx).query({
          limit: RECONCILE_RATINGS_PAGE,
          ...(state.ratingsCursor ? { cursor: state.ratingsCursor } : {}),
        });
      } catch (error) {
        if (!cursorRejected(error)) throw error;
        delete state.ratingsCursor;
        dirty = true;
        break;
      }
      for (const { id } of page.items) {
        if (id && !seenThisTick.has(id)) {
          seenThisTick.add(id);
          state.queue.push(id);
        }
      }
      if (page.hasMore && page.cursor && page.cursor !== state.ratingsCursor) {
        state.ratingsCursor = page.cursor;
      } else {
        delete state.ratingsCursor;
        state.ratingsDone = true;
      }
      dirty = true;
      continue;
    }

    if (state.reviewsDone) {
      if (state.dirtyDeferred && state.dirtyDeferred.length > 0) {
        if (budget.used + 4 > budget.limit) break;
        const productId = state.dirtyDeferred.shift()!;
        if (state.dirtyDeferred.length === 0) delete state.dirtyDeferred;
        await beginProduct(productId, "dirty-deferred");
        dirty = true;
        continue;
      }
      if (state.deferred && state.deferred.length > 0) {
        if (budget.used + 4 > budget.limit) break;
        const productId = state.deferred.shift()!;
        if (state.deferred.length === 0) delete state.deferred;
        await beginProduct(productId, "deferred");
        dirty = true;
        continue;
      }
      state = { phase: "ratings", queue: [], ...(state.dirty?.length ? { dirty: state.dirty } : {}) };
      if (raw !== null) dirty = true;
      break;
    }
    if (budget.used + 3 > budget.limit) break;
    budget.used += 1;
    let page: Awaited<ReturnType<Collection<unknown>["query"]>>;
    try {
      page = await reviews(ctx).query({
        where: { status: "published" },
        limit: RECONCILE_REVIEWS_PAGE,
        ...(state.reviewsCursor ? { cursor: state.reviewsCursor } : {}),
      });
    } catch (error) {
      if (!cursorRejected(error)) throw error;
      delete state.reviewsCursor;
      dirty = true;
      break;
    }
    for (const { data } of page.items) {
      const found = review(data);
      if (found && !seenThisTick.has(found.productId)) {
        seenThisTick.add(found.productId);
        state.queue.push(found.productId);
      }
    }
    if (page.hasMore && page.cursor && page.cursor !== state.reviewsCursor) {
      state.reviewsCursor = page.cursor;
      dirty = true;
    } else {
      delete state.reviewsCursor;
      if (state.queue.length === 0 && (!state.deferred || state.deferred.length === 0)) {
        state = { phase: "ratings", queue: [], ...(state.dirty?.length ? { dirty: state.dirty } : {}) };
        if (raw !== null) dirty = true;
        break;
      }
      state.reviewsDone = true;
      dirty = true;
    }
  }

  const isCleanDefault = state.phase === "ratings" && !state.ratingsDone && !state.ratingsCursor && !state.reviewsDone && !state.reviewsCursor && state.queue.length === 0 && !state.dirty?.length && !state.deferred?.length && !state.active;
  if (dirty && !(raw === null && isCleanDefault) && budget.used + 1 <= budget.limit) {
    budget.used += 1;
    if (!(await ctx.kv.compareAndSet(RATING_RECONCILE, expectedRevision, state)).applied && budget.used + 2 <= budget.limit) {
      budget.used += 1;
      const fresh = await ctx.kv.getVersioned<unknown>(RATING_RECONCILE);
      const freshState = parseReconcileState(fresh?.value ?? null);
      for (const id of freshState.dirty ?? []) {
        if (!drainedDirty.has(id)) state.dirty = pushBounded(state.dirty, id);
      }
      budget.used += 1;
      await ctx.kv.compareAndSet(RATING_RECONCILE, fresh?.revision ?? null, state);
    }
  }
}

async function updateWithDirtyFallback(
  ctx: PluginContext,
  productId: string,
  budget: RatingBudget,
  run: (budget: RatingBudget) => Promise<void>,
): Promise<void> {
  try {
    await run(budget);
  } catch (error) {
    if (budget.dirtyLimit) budget.limit = budget.dirtyLimit;
    await markRatingDirty(ctx, productId, budget);
    throw error;
  }
}

/** Defer signed moderation before the review CAS if a known rebuild cannot fit. */
async function checkRatingBudget(ctx: PluginContext, current: Review, publishing: boolean, before: VersionedRating, budget: RatingBudget) {
  const { productId } = current;
  const parsed = kept(before?.value);
  const delta = publishing ? 1 : -1;
  // Reserve one preflight read, review CAS, dirty-state lookup and rating CAS.
  const capacity = (budget.limit - budget.used - 4) * REFRESH_PAGE;
  if (!parsed?.counts || (!publishing && !parsed.counts[current.stars - 1])) {
    budget.used++;
    const count = await reviews(ctx).count({ productId, status: "published" });
    if (count + delta > capacity) {
      await markRatingDirty(ctx, productId, budget);
      throw new Error(RATING_NOT_SAVED);
    }
  } else if (parsed.count + delta > capacity) {
    budget.used++;
    const state = parseReconcileState(await ctx.kv.get(RATING_RECONCILE));
    if (isProductDirty(state, productId)) throw new Error(RATING_NOT_SAVED);
  }
}

/** Take the rating snapshot before the review CAS, then apply a delta only for its winner. */
async function commitReview(ctx: PluginContext, id: string, revision: string, current: Review, next: Review,
  budget: RatingBudget, preflight = false) {
  const wasPublished = current.status === "published";
  const nowPublished = next.status === "published";
  const ratingChanges = wasPublished !== nowPublished;
  let beforeRating: VersionedRating | undefined;
  if (ratingChanges) {
    budget.used += 1;
    beforeRating = await ratings(ctx).getVersioned(current.productId);
    if (preflight) await checkRatingBudget(ctx, current, nowPublished, beforeRating, budget);
  }
  budget.used += 1;
  const saved = await reviews(ctx).compareAndSet(id, revision, next);
  if (!saved.applied) return null;
  if (ratingChanges) {
    await updateWithDirtyFallback(ctx, next.productId, budget, reserved =>
      applyRatingDelta(ctx, next.productId, current.stars, nowPublished ? 1 : -1, reserved, beforeRating).then(() => undefined));
  }
  return saved.revision;
}

/** The owner's page can repeat a status action to repair an interrupted rating write. */
async function change(ctx: PluginContext, id: string, edit: (current: Review) => Review, bringRatingUpToDate = false): Promise<Review | null> {
  const budget: RatingBudget = { used: 1, limit: 30 };
  const stored = await readVersionedReview(ctx, id);
  if (!stored) return null;
  const current = stored.value, next = edit(current);
  if (!await commitReview(ctx, id, stored.revision, current, next, budget)) {
    if (!bringRatingUpToDate) return null;
    budget.used += 1;
    const latest = await readReview(ctx, id);
    if (!latest || latest.status !== next.status) return null;
    await updateWithDirtyFallback(ctx, latest.productId, budget, reserved =>
      refreshRating(ctx, latest.productId, reserved).then(() => undefined));
    return latest;
  }
  if (bringRatingUpToDate && next.status === current.status) {
    await updateWithDirtyFallback(ctx, next.productId, budget, reserved =>
      refreshRating(ctx, next.productId, reserved).then(() => undefined));
  }
  return next;
}

/**
 * The owner's whole power over a review's visibility: publish it, hide it, or mark it as spam.
 * The stars, the words, the name and the date are copied over untouched; no owner action can change them.
 * A repeat of the same action still brings the product's rating into line with the published reviews.
 */
export function setStatus(ctx: PluginContext, id: string, status: Exclude<Status, "pending">): Promise<Review | null> {
  if (status !== "published" && status !== "hidden" && status !== "spam") throw new TypeError("a review can be published, hidden or marked as spam");
  // The rating is brought up to date even when the review is already published, hidden or spam.
  return change(ctx, id, current => ({ ...current, status }), true);
}

/** The owner's one public reply; saving again replaces it, and empty text takes it away. */
export function setReply(ctx: PluginContext, id: string, text: string, now: string): Promise<Review | null> {
  const body = clean(text.trim(), REPLY_MAX);
  if (body === null) return Promise.resolve(null);
  return change(ctx, id, current => {
    const { reply: _old, draftReply: _draft, ...rest } = current;
    return body ? { ...rest, reply: { body, at: now } } : rest;
  });
}

/** A suggestion cannot replace the live reply or change visibility. */
export async function saveDraft(ctx: PluginContext, id: string, revision: string, text: string) {
  const draftReply = clean(text.trim(), REPLY_MAX);
  if (!draftReply) return null;
  const stored = await readVersionedReview(ctx, id);
  if (!stored || stored.revision !== revision) return false;
  return (await reviews(ctx).compareAndSet(id, revision, { ...stored.value, draftReply })).applied;
}

/**
 * The signed revision, status and receipt are one CAS, not a check followed by setStatus.
 * A lost CAS may only replay the identical command. A retry after an interrupted delta
 * recounts current published reviews, never reapplies a delta or restores an old status.
 */
export async function moderateReview(ctx: PluginContext, id: string, expectedRevision: string,
  status: "published" | "hidden", key: string, digest: string): Promise<boolean> {
  // One settings read before entry. Reserve a receipt completion CAS or a dirty queue write.
  const budget = { used: 2, limit: 27, dirtyLimit: 30 };
  let stored = await readVersionedReview(ctx, id);
  if (!stored) return false;
  const pending = `pending:${digest}`;
  const receipt = (row: Review, value: string) => ({ ...row, moderationReceipts: { ...row.moderationReceipts, [key]: value } });
  if (stored.revision === expectedRevision && !stored.value.moderationReceipts?.[key]) {
    const changesRating = (stored.value.status === "published") !== (status === "published");
    const next = receipt({ ...stored.value, status }, changesRating ? pending : digest);
    const revision = await commitReview(ctx, id, expectedRevision, stored.value, next, budget, true);
    if (revision) {
      if (changesRating) await reviews(ctx).compareAndSet(id, revision, receipt(next, digest));
      return true;
    }
    budget.used++;
    stored = await readVersionedReview(ctx, id);
    if (!stored) return false;
  }
  const prior = stored.value.moderationReceipts?.[key];
  if (prior !== pending) return prior === digest;
  const { productId } = stored.value;
  await updateWithDirtyFallback(ctx, productId, budget, reserved =>
    refreshRating(ctx, productId, reserved).then(() => undefined));
  // If another edit won this CAS, leave pending in place rather than overwrite it.
  await reviews(ctx).compareAndSet(id, stored.revision, receipt(stored.value, digest));
  return true;
}

/**
 * Keeps a buyer's new review, once: the write only lands when no review has this id yet.
 * Returns false when one is already there. A published review counts in the rating at once.
 */
export async function addReview(ctx: PluginContext, id: string, next: Review, budget: RatingBudget = { used: 1, limit: 30 }): Promise<boolean> {
  if (!review(next)) throw new TypeError("not a review");
  let beforeRating: VersionedRating | undefined;
  if (next.status === "published" && budget.used + 1 <= budget.limit) {
    budget.used += 1;
    beforeRating = await ratings(ctx).getVersioned(next.productId);
  }
  if (!(await reviews(ctx).compareAndSet(id, null, next)).applied) return false;
  if (next.status === "published") {
    await updateWithDirtyFallback(ctx, next.productId, budget, reserved =>
      applyRatingDelta(ctx, next.productId, next.stars, 1, reserved, beforeRating).then(() => undefined));
  }
  return true;
}

const APPROVE_FIRST = "state:approve-first";

/** Whether every new review waits for the owner's approval. Off unless the owner turned it on. */
export async function approveFirst(ctx: PluginContext): Promise<boolean> {
  return (await ctx.kv.get<unknown>(APPROVE_FIRST)) === true;
}

export async function setApproveFirst(ctx: PluginContext, on: boolean): Promise<void> {
  await ctx.kv.set(APPROVE_FIRST, on);
}
