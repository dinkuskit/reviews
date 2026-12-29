import type { PluginContext } from "emdash/plugin";
import type { ShippedOrder } from "./inbox.js";
import { readReviews, reconcileRatings } from "./reviews.js";

/** The store's own page where a buyer writes a review; the store template draws it (see write.ts). */
export const REVIEW_PAGE = "/review";

/**
 * The review request: one email per shipped order, sent by the store's own email sender
 * (reviews-request-email-sender-20261122) once the wait after shipping is over
 * (reviews-request-delay-14-days-20261122). The buyer's email goes to that sender and nowhere else.
 */
export const REQUESTS_TASK = "review-requests";
/** Once an hour is plenty for a wait counted in days. */
export const REQUESTS_SCHEDULE = "0 * * * *";
export const DAYS_DEFAULT = 14;
export const DAYS_MAX = 90;
/**
 * The reminder (reviews-request-reminder-20261122): one, this many days after the request email, to a
 * buyer who has not reviewed every product of the order. The owner can turn it off or set 1 to 10 days.
 */
export const REMIND_DAYS_DEFAULT = 7;
export const REMIND_DAYS_MAX = 10;
/** A link in a request or reminder email works this long after that email went out. */
export const LINK_DAYS = 60;
/** Upper limit on hourly emails; the bridge-call budget can defer work earlier. */
const RUN_MAX = 25;
/**
 * Pages of stored rows one run reads while it looks for those emails. A stored TEST shipment is
 * not emailed. During the walk, retained TEST rows are recognized straight from the page items
 * without an extra read. After both walks finish, the run marks seen TEST rows skipped within a
 * shared bridge-call budget without shifting a live cursor.
 */
const SCAN_PAGES = 8;
/** Find eligible rows behind retained TEST rows without spending a call per small page. */
const SCAN_PAGE_SIZE = 50;
/** EmDash's default Cloudflare bridge limit is 30 calls; reserve six for settings and notices. */
const BRIDGE_CAP = 30;
const MAIL_WORK_BUDGET = 24;
/** Calls reserved for the reminder walk before `sendDue` fetches additional pages. */
const REMIND_QUERY_RESERVE = 13;
/** Read, refund check, two stop checks, claim, sender, a warning/notice and two rollback calls. */
const ORDER_REQUEST_CALLS = 9;
/** A reminder also reads the order's existing reviews in one call. */
const ORDER_REMINDER_CALLS = 10;
/** Storage queries needed to close a row (`getVersioned` + `compareAndSet`). */
const CLOSE_ROW_QUERIES = 2;
/** A request that failed to send this many times is given up on, and the owner's page counts it. */
const TRIES_MAX = 3;
/** An order whose turn passed this long ago (requests were off, or no sender) is no longer asked. */
export const LATE_DAYS = 30;
const DAY_MS = 86_400_000;

const ON = "state:requests-on";
const DAYS = "state:request-days";
const REMIND_ON = "state:reminders-on";
const REMIND_DAYS = "state:reminder-days";
const NO_SENDER = "state:no-email-sender";
const NO_ADDRESS = "state:no-site-address";

interface StoredPage { items: { id: string; data: unknown }[]; cursor?: string; hasMore: boolean }
interface Collection {
  get(id: string): Promise<unknown>;
  count(where?: Record<string, unknown>): Promise<number>;
  query(options?: { where?: Record<string, unknown>; orderBy?: Record<string, "asc" | "desc">; limit?: number; cursor?: string }):
    Promise<StoredPage>;
  getVersioned(id: string): Promise<{ value: unknown; revision: string } | null>;
  compareAndSet(id: string, expectedRevision: string | null, data: unknown): Promise<{ applied: true; revision: string } | { applied: false }>;
}
const shipped = (ctx: PluginContext) => (ctx.storage as unknown as { shipped: Collection }).shipped;
const stops = (ctx: PluginContext) => (ctx.storage as unknown as { stops: Collection }).stops;
const refunds = (ctx: PluginContext) => (ctx.storage as unknown as { refunds: Pick<Collection, "get"> }).refunds;

/** Requests are on unless the owner turned them off. */
export async function requestsOn(ctx: PluginContext): Promise<boolean> {
  return (await ctx.kv.get<unknown>(ON)) !== false;
}

/** Days between an order shipping and its request email. */
export async function requestDays(ctx: PluginContext): Promise<number> {
  const days = await ctx.kv.get<unknown>(DAYS);
  return typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= DAYS_MAX ? days : DAYS_DEFAULT;
}

/** The reminder is on unless the owner turned it off. */
export async function remindersOn(ctx: PluginContext): Promise<boolean> {
  return (await ctx.kv.get<unknown>(REMIND_ON)) !== false;
}

/** Days between the request email and its reminder. */
export async function reminderDays(ctx: PluginContext): Promise<number> {
  const days = await ctx.kv.get<unknown>(REMIND_DAYS);
  return typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= REMIND_DAYS_MAX ? days : REMIND_DAYS_DEFAULT;
}

export async function saveRequestSettings(ctx: PluginContext, on: boolean, days: number, remind: boolean, remindDays: number): Promise<void> {
  await ctx.kv.set(ON, on);
  await ctx.kv.set(DAYS, days);
  await ctx.kv.set(REMIND_ON, remind);
  await ctx.kv.set(REMIND_DAYS, remindDays);
}

const STATES = new Set(["waiting", "asked", "failed", "missed", "reminded", "settled", "stopped", "refunded"]);
/** The states of an order whose request email went out. */
const ASKED = new Set(["asked", "reminded", "settled"]);

/** A shipped order as kept, in every state it can be in; null for a row that is not one. */
export function kept(value: unknown): ShippedOrder | null {
  if (typeof value !== "object" || value === null) return null;
  // A row that still carries Commerce's TEST mark is not a buyer's shipment. The request run, the
  // reminder and the review page all load an order through here, so the row is not emailed and its
  // link cannot publish a review. A row stored earlier has no test field and is left as it was.
  if ((value as { test?: unknown }).test === true) return null;
  const row = value as Partial<ShippedOrder>;
  if (typeof row.orderId !== "string" || typeof row.email !== "string" || typeof row.name !== "string" || typeof row.shippedAt !== "string") return null;
  if (!Array.isArray(row.lines) || !STATES.has(row.state as string)) return null;
  return row as ShippedOrder;
}

const hex = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

/** What is kept of a link's secret: its SHA-256. The secret itself exists only in the buyer's email. */
export async function keyOf(secret: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));
}

function newSecret(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}

/** Both are SHA-256 hex of the same length; every character is compared whatever the first difference. */
function same(given: string, key: string): boolean {
  let different = given.length ^ key.length;
  for (let index = 0; index < given.length; index++) different |= given.charCodeAt(index) ^ key.charCodeAt(index);
  return different === 0;
}

/**
 * Whether a link's secret opens this order: asked, and the secret is the request email's or the
 * reminder's, inside that email's own lifetime.
 */
export async function opens(order: ShippedOrder, secret: string, now: number): Promise<boolean> {
  if (!ASKED.has(order.state) || !/^[0-9a-f]{64}$/.test(secret)) return false;
  const given = await keyOf(secret);
  const live = (key?: string, sentAt?: string) => Boolean(key && sentAt) && now - Date.parse(sentAt!) <= LINK_DAYS * DAY_MS && same(given, key!);
  // Both are checked every time, so the answer takes as long for either email's link.
  const request = live(order.key, order.askedAt), reminder = live(order.remindKey, order.remindedAt);
  return request || reminder;
}

/**
 * Whether a secret is the one from this order's request email or its reminder, however old. The
 * stop link uses it (review-email-stop-link-20261122): it works as long as the order's request is kept.
 */
export async function holds(order: ShippedOrder, secret: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(secret)) return false;
  const given = await keyOf(secret);
  const request = Boolean(order.key) && same(given, order.key!), reminder = Boolean(order.remindKey) && same(given, order.remindKey!);
  return request || reminder;
}

/**
 * What is kept of a buyer who stopped review emails: the SHA-256 of their address in lower case,
 * never the address. It is the record's id, so one address is one record.
 */
export const stopIdOf = (address: string) => keyOf(address.trim().toLowerCase());

/** Whether this address stopped review emails from this store. */
export async function stopped(ctx: PluginContext, address: string): Promise<boolean> {
  return (await stops(ctx).get(await stopIdOf(address))) !== null;
}

/** Keeps the stop for this address. Pressing twice keeps one record. */
export async function stop(ctx: PluginContext, address: string, now = Date.now()): Promise<void> {
  await stops(ctx).compareAndSet(await stopIdOf(address), null, { at: new Date(now).toISOString() });
}

/** Whether Commerce reported a refund for this order. */
export async function refunded(ctx: PluginContext, orderId: string): Promise<boolean> {
  return (await refunds(ctx).get(orderId)) !== null;
}

/**
 * The id of the one review a product can get from an order (reviews-review-content-20261122). It is
 * a hash because shoppers see a review's id, and they must not see the order's.
 */
export async function reviewIdOf(orderId: string, productId: string): Promise<string> {
  return (await keyOf(JSON.stringify([orderId, productId]))).slice(0, 32);
}

const escape = (text: string) => text.replace(/[&<>"']/g, mark => `&#${mark.charCodeAt(0)};`);
/** "Sam" from "Sam Taylor"; the greeting uses the first name only. */
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? "";

/** The address of the store's review page for one product of one shipped order. */
export function reviewLink(ctx: PluginContext, id: string, productId: string, secret: string): string {
  return ctx.url(`${REVIEW_PAGE}?o=${encodeURIComponent(id)}&p=${encodeURIComponent(productId)}&k=${secret}`);
}

/** The address of the store's page where a buyer stops review emails; it shows one button, and only the press stops them. */
export function stopLink(ctx: PluginContext, id: string, secret: string): string {
  return ctx.url(`${REVIEW_PAGE}?o=${encodeURIComponent(id)}&k=${secret}&stop=1`);
}

type Line = ShippedOrder["lines"][number];

function email(ctx: PluginContext, id: string, order: ShippedOrder, lines: Line[], secret: string, words: { subject: string; ask: string; foot: string }) {
  const hello = firstName(order.name) ? `Hi ${firstName(order.name)},` : "Hi,";
  const links = lines.map(line => ({ name: line.productName || "Your item", link: reviewLink(ctx, id, line.productId, secret) }));
  const stopWords = `Stop review emails from ${ctx.site.name || "our store"}`, stopAt = stopLink(ctx, id, secret);
  const text = [hello, "", words.ask, "", ...links.flatMap(line => [`${line.name}`, `Write a review: ${line.link}`, ""]), words.foot, `${stopWords}: ${stopAt}`].join("\n");
  const html = `<p>${escape(hello)}</p><p>${escape(words.ask)}</p>${links.map(line =>
    `<p><strong>${escape(line.name)}</strong><br><a href="${escape(line.link)}">Write a review</a></p>`).join("")}<p style="color:#666;font-size:13px">${escape(words.foot)}<br><a href="${escape(stopAt)}">${escape(stopWords)}</a></p>`;
  return { to: order.email, subject: words.subject, text, html };
}

/** The request email: every product in the order with its own link, in plain words and in HTML. */
export function requestEmail(ctx: PluginContext, id: string, order: ShippedOrder, secret: string) {
  const store = ctx.site.name || "our store";
  return email(ctx, id, order, order.lines, secret, {
    subject: `How was your order from ${store}?`,
    ask: `Thank you for your order from ${store}. How was it? A review takes a minute and helps other shoppers.`,
    foot: `Each link works once and for ${LINK_DAYS} days. You are getting this email because you bought from ${store}.`,
  });
}

/** The products of this order with no review yet, in the order they were bought. */
async function unreviewed(ctx: PluginContext, order: ShippedOrder): Promise<Line[]> {
  const pending: { line: Line; id: string }[] = [];
  for (const line of order.lines) pending.push({ line, id: await reviewIdOf(order.orderId, line.productId) });
  const existing = await readReviews(ctx, pending.map(item => item.id));
  const open: Line[] = [];
  for (const item of pending) if (!existing.has(item.id)) open.push(item.line);
  return open;
}

/** The reminder: the same email for the products the buyer has not reviewed yet, and it says it is the last. */
export function reminderEmail(ctx: PluginContext, id: string, order: ShippedOrder, lines: Line[], secret: string) {
  const store = ctx.site.name || "our store";
  return email(ctx, id, order, lines, secret, {
    subject: `A reminder: how was your order from ${store}?`,
    ask: `A while ago we asked how your order from ${store} was. If you have a minute, a review helps other shoppers.`,
    foot: `Each link works once and for ${LINK_DAYS} days. This is the only reminder. You are getting it because you bought from ${store}.`,
  });
}

export interface RunResult { sent: number; failed: number; reminded: number; reason?: "off" | "no-sender" | "no-address" }

interface QueryBudget { used: number }

/** A stored row Commerce marked `test: true`. It is not a buyer's shipment. */
function retainedTest(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return (value as { test?: unknown }).test === true;
}

/** Alternates two cleanup queues so neither has to wait for the other to empty first. */
function interleave<T>(first: readonly T[], second: readonly T[]): T[] {
  const out: T[] = [];
  const max = Math.max(first.length, second.length);
  for (let index = 0; index < max; index++) {
    if (index < first.length) out.push(first[index]!);
    if (index < second.length) out.push(second[index]!);
  }
  return out;
}

/**
 * Marks retained TEST shipments skipped once the page walks have finished, within the run's
 * storage-query budget. Each shipment stays stored, `test` stays true, and the row leaves the
 * waiting and asked reads. No email is sent.
 */
async function skipRetainedTests(ctx: PluginContext, ids: readonly string[], budget: QueryBudget): Promise<void> {
  for (const id of ids) {
    if (budget.used + CLOSE_ROW_QUERIES > MAIL_WORK_BUDGET) return;
    budget.used += 1;
    const stored = await shipped(ctx).getVersioned(id);
    if (!stored || !retainedTest(stored.value) || stored.value.state === "skipped") continue;
    budget.used += 1;
    await shipped(ctx).compareAndSet(id, stored.revision, { ...stored.value, state: "skipped" });
  }
}

type ExpiredQueue = { field: "shippedAt" | "askedAt"; before: number };

/** Only spend leftover queries closing old rows; they must not use up the mail walk. */
async function closeExpiredMail(ctx: PluginContext, budget: QueryBudget, queues: readonly ExpiredQueue[]): Promise<void> {
  const found = [];
  for (const { field, before } of queues) {
    const remaining = MAIL_WORK_BUDGET - budget.used;
    if (remaining < 1 + CLOSE_ROW_QUERIES) break;
    const [state, closed] = field === "shippedAt" ? ["waiting", "missed"] : ["asked", "settled"];
    budget.used += 1;
    const page = await shipped(ctx).query({
      where: { state, [field]: { lt: new Date(before).toISOString() } },
      orderBy: { [field]: "asc" }, limit: Math.floor((remaining - 1) / CLOSE_ROW_QUERIES),
    });
    found.push(page.items.map(({ id }) => ({ id, field, before, state, closed })));
  }
  // Give both expired queues a turn when there is enough budget to read and close in both.
  const [waiting = [], asked = []] = found;
  for (const item of interleave(waiting, asked)) {
    if (budget.used + CLOSE_ROW_QUERIES > MAIL_WORK_BUDGET) return;
    budget.used += 1;
    const stored = await shipped(ctx).getVersioned(item.id);
    if (!stored) continue;
    const value = stored.value;
    const test = retainedTest(value);
    const order = test ? value : kept(value);
    const date = order?.[item.field];
    if (order?.state !== item.state || typeof date !== "string" || !(Date.parse(date) < item.before)) continue;
    budget.used += 1;
    await shipped(ctx).compareAndSet(item.id, stored.revision, { ...order, state: test ? "skipped" : item.closed });
  }
}

/**
 * Reads one stored state oldest first, a page at a time. `visit` returns true to stop the run
 * (the hour's emails are used, or the next order is still inside its wait). Page 0 always runs;
 * extra pages stop once `budget.used` reaches `walkCeiling` so cleanup still has query room left.
 * The same cursor twice, an empty page, or SCAN_PAGES ends the walk.
 */
async function walkPages(
  load: (cursor?: string) => Promise<StoredPage>,
  visit: (id: string, data: unknown) => Promise<boolean>,
  budget: QueryBudget,
  walkCeiling: number | (() => number),
  prefetched?: readonly StoredPage[],
): Promise<void> {
  let cursor: string | undefined;
  for (let page = 0; page < SCAN_PAGES; page++) {
    const cached = prefetched?.[page];
    let found: StoredPage;
    if (cached) {
      found = cached;
    } else {
      const ceiling = typeof walkCeiling === "function" ? walkCeiling() : walkCeiling;
      if (page > 0 && budget.used >= ceiling) return;
      budget.used += 1;
      found = await load(cursor);
    }
    let stop = false;
    for (const { id, data } of found.items) {
      if (await visit(id, data)) { stop = true; break; }
    }
    if (stop || found.items.length === 0 || !found.hasMore || !found.cursor || found.cursor === cursor) return;
    cursor = found.cursor;
  }
}

interface ReminderProbe {
  on?: boolean;
  days?: number;
  cutoff?: number;
  expiresBefore?: number;
  pages: StoredPage[];
  due?: boolean;
  hasTests: boolean;
  settingsUsed: number;
}

/**
 * Checks whether any non-TEST reminder is due inside `remindDue`'s scan window, caching both
 * settings and fetched pages so `remindDue` reuses them without extra bridge calls.
 */
async function probeReminders(ctx: PluginContext, now: number, budget: QueryBudget, probe: ReminderProbe): Promise<boolean> {
  if (probe.due !== undefined) return probe.due;
  if (probe.on === undefined) {
    probe.settingsUsed += 1;
    probe.on = await remindersOn(ctx);
  }
  if (!probe.on) {
    probe.due = false;
    return false;
  }
  if (probe.days === undefined) {
    probe.settingsUsed += 1;
    probe.days = await reminderDays(ctx);
    probe.cutoff = now - probe.days * DAY_MS;
    probe.expiresBefore = probe.cutoff - LATE_DAYS * DAY_MS;
  }
  const cutoff = probe.cutoff!;
  const expiresBefore = probe.expiresBefore!;
  let cursor: string | undefined;
  for (let page = 0; page < SCAN_PAGES; page++) {
    if (page > 0 && budget.used >= MAIL_WORK_BUDGET - CLOSE_ROW_QUERIES) {
      probe.due = false;
      return false;
    }
    if (budget.used >= MAIL_WORK_BUDGET) {
      probe.due = false;
      return false;
    }
    budget.used += 1;
    const found = await shipped(ctx).query({
      where: { state: "asked", askedAt: { gte: new Date(expiresBefore).toISOString() } },
      orderBy: { askedAt: "asc" },
      limit: SCAN_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    probe.pages.push(found);
    for (const { data } of found.items) {
      if (retainedTest(data)) {
        probe.hasTests = true;
        continue;
      }
      const order = kept(data);
      if (!order || order.state !== "asked" || !order.askedAt) continue;
      const askedAt = Date.parse(order.askedAt);
      if (askedAt < expiresBefore) continue;
      // Oldest first: once a non-TEST order is still inside its wait, no later row is due.
      probe.due = askedAt <= cutoff;
      return probe.due;
    }
    if (found.items.length === 0 || !found.hasMore || !found.cursor || found.cursor === cursor) {
      probe.due = false;
      return false;
    }
    cursor = found.cursor;
  }
  probe.due = false;
  return false;
}

const UNCLEAR_NAMES = new Set(["AbortError", "HookTimeoutError", "TimeoutError"]);
// Body and header timeouts can fire after the sender has accepted the message.
// A timeout before the connection opens cannot, so that code is not listed here.
const UNCLEAR_CODES = new Set(["ABORT_ERR", "ECONNABORTED", "ETIMEDOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]);

/** The sender's own words, or null when the bridge did not carry a readable refusal. */
function senderWords(message: string): string | null {
  const wrapped = /^Bridge call email\/send failed: ([\s\S]*)$/.exec(message);
  if (!wrapped) return message;
  const body = wrapped[1];
  if (body === undefined) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const error = (payload as { error?: unknown }).error;
  return typeof error === "string" ? error : null;
}

/** `@` is a word boundary, so an address such as timeout@example.test is not the word timeout. */
function withoutAddresses(text: string): string {
  return text.replace(/[^\s@<>()"']+@[^\s<>()"']+/g, " ");
}

interface Thrown {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  cause?: unknown;
  syscall?: unknown;
}

function fields(error: object): { name: string; message: string; code: string; syscall: string; cause: unknown } {
  const named = error as Thrown;
  return {
    name: typeof named.name === "string" ? named.name : "",
    message: typeof named.message === "string" ? named.message : "",
    code: typeof named.code === "string" ? named.code : "",
    syscall: typeof named.syscall === "string" ? named.syscall : "",
    cause: named.cause,
  };
}

/** The attempt never opened a connection, so the sender cannot have accepted the message. */
function preconnect(error: object): boolean {
  const { name, message, code, syscall } = fields(error);
  if (code === "UND_ERR_CONNECT_TIMEOUT" || name === "ConnectTimeoutError") return true;
  if (code === "ETIMEDOUT" && syscall === "connect") return true;
  const clean = withoutAddresses(message);
  return clean.includes("UND_ERR_CONNECT_TIMEOUT") || clean.includes("ConnectTimeoutError") || /(?:^|\b)connect ETIMEDOUT\b/.test(clean);
}

function preconnectIn(error: unknown, depth: number): boolean {
  if (depth > 3 || typeof error !== "object" || error === null) return false;
  if (preconnect(error)) return true;
  return preconnectIn(fields(error).cause, depth + 1);
}

/** A timeout, an abort, or words that do not say the sender refused. Addresses in the text are ignored. */
function textUnclear(text: string): boolean {
  const clean = withoutAddresses(text).replace(/ConnectTimeoutError/g, " ");
  return /hook timeout after \d+ms/i.test(clean)
    || /\btimed out\b/i.test(clean)
    || /\btimeout\b/i.test(clean)
    || /\baborted?\b/i.test(clean)
    || clean.includes("AbortError")
    || clean.includes("HookTimeoutError")
    || clean.includes("TimeoutError");
}

/**
 * Whether this throw is not a clear refusal. EmDash's email:deliver deadline races the provider
 * and does not stop it, so the message may already have been accepted. A connection that never
 * opens is a refusal. The recipient's address does not decide which one this is.
 */
function handoffUnclear(error: unknown, depth = 0): boolean {
  if (depth > 3 || typeof error !== "object" || error === null) return true;
  const { name, message, code, cause } = fields(error);
  // Verified before the words are read, so a quoted address cannot hide a refusal or invent a timeout.
  if (preconnect(error) || preconnectIn(cause, depth + 1)) return false;
  if (UNCLEAR_NAMES.has(name) || UNCLEAR_CODES.has(code) || textUnclear(name) || textUnclear(code)) return true;
  if (message.length === 0) return cause === undefined ? true : handoffUnclear(cause, depth + 1);
  const words = senderWords(message);
  // The bridge envelope is not the refusal. The sender's error is, with addresses taken out.
  if (words === null || words.length === 0 || words === "Internal error" || textUnclear(words)) return true;
  // EmDash's SMTP sender can lose the final reply after the server kept the email. Match the
  // whole error (including the Workerd prefix), not a refusal quoting the same words.
  if (words === "SMTP connection closed unexpectedly" || words === "SmtpDeliveryError: SMTP connection closed unexpectedly") return true;
  // A refusal wrapped around an unclear cause is still unclear: the inner outcome may have been accepted.
  if (cause !== undefined && handoffUnclear(cause, depth + 1)) return true;
  return false;
}

/**
 * EmDash's Workerd sandbox exposes `ctx.email` whenever `email:send` is granted. With no
 * `email:deliver` provider, `send` rejects: EmailNotConfiguredError from the pipeline, wrapped by
 * the bridge as "No email provider is configured…", or "Email is not configured. No email provider
 * is available." when the host has no send callback. That is not a delivery failure.
 */
function unconfiguredSender(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("name" in error && error.name === "EmailNotConfiguredError") return true;
    if ("code" in error && error.code === "EMAIL_NOT_CONFIGURED") return true;
  }
  const message = typeof error === "string" ? error
    : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message
    : "";
  return /no email provider (?:is )?configured/i.test(message)
    || /email is not configured/i.test(message)
    || /no email provider is available/i.test(message);
}

/**
 * The stop list was read before this claim. Read it again after the claim and before the email is
 * handed to the sender. A buyer who stopped is left as `quiet` and is not emailed. A read that
 * fails puts the order back to `before`, so the next run can check again without using a try.
 */
async function clearToSend(ctx: PluginContext, id: string, revision: string, before: ShippedOrder, quiet: ShippedOrder, budget: QueryBudget): Promise<boolean> {
  try {
    budget.used += 1;
    if (!(await stopped(ctx, before.email))) return true;
  } catch (error) {
    budget.used += 1;
    await shipped(ctx).compareAndSet(id, revision, before);
    throw error;
  }
  budget.used += 1;
  await shipped(ctx).compareAndSet(id, revision, quiet);
  return false;
}

/**
 * One hourly run: sends the request for each shipped order whose wait is over, oldest first.
 * An order is marked as asked before its email is handed over, by a write that only lands while it
 * still waits, so two runs at once never email one buyer twice. A refusal that means no email
 * provider is configured does not use a try: the order keeps waiting, and the owner's page says a
 * sender is needed. If the sender otherwise refuses the handover the order waits again, and after
 * three refusals it is given up on. The recipient's address does not decide that, and a connection
 * that never opens is a refusal. A timeout after the connection, an abort, or a handover the sender
 * does not refuse leaves the links in place and is not tried again: the message may already have
 * been accepted. What is left of the hour's emails goes to reminders.
 */
export async function sendDue(ctx: PluginContext, now = Date.now()): Promise<RunResult> {
  if (!(await requestsOn(ctx))) {
    await reconcileRatings(ctx, { used: 1, limit: BRIDGE_CAP });
    return { sent: 0, failed: 0, reminded: 0, reason: "off" };
  }
  const sender = ctx.email;
  // No email sender in the store: nothing is sent and nothing is lost; the owner's page says so.
  await ctx.kv.set(NO_SENDER, !sender);
  if (!sender) {
    await reconcileRatings(ctx, { used: 2, limit: BRIDGE_CAP });
    return { sent: 0, failed: 0, reminded: 0, reason: "no-sender" };
  }
  // The links in the email must be whole web addresses; a site that does not know its own address would send dead links.
  const addressed = /^https?:\/\/[^/]/.test(ctx.url("/"));
  await ctx.kv.set(NO_ADDRESS, !addressed);
  if (!addressed) {
    await reconcileRatings(ctx, { used: 3, limit: BRIDGE_CAP });
    return { sent: 0, failed: 0, reminded: 0, reason: "no-address" };
  }
  const cutoff = now - (await requestDays(ctx)) * DAY_MS;
  const expiresBefore = cutoff - LATE_DAYS * DAY_MS;
  let sent = 0, failed = 0, held = 0, noSender = false;
  const budget: QueryBudget = { used: 0 };
  const seen: string[] = [];
  const probe: ReminderProbe = { pages: [], hasTests: false, settingsUsed: 4 };
  const testReserve = () => (seen.length > 0 || probe.hasTests ? CLOSE_ROW_QUERIES : 0);
  const requestCeiling = () => {
    const remindReserve = probe.due === undefined
      ? REMIND_QUERY_RESERVE
      : probe.due
        ? ORDER_REMINDER_CALLS
        : 0;
    return MAIL_WORK_BUDGET - remindReserve - testReserve();
  };
  await walkPages(
    cursor => shipped(ctx).query({
      // Courier normalizes shippedAt to ISO, so this range keeps the same inclusive cutoff as Date.parse.
      where: { state: "waiting", shippedAt: { gte: new Date(expiresBefore).toISOString() } },
      orderBy: { shippedAt: "asc" }, limit: SCAN_PAGE_SIZE, ...(cursor ? { cursor } : {}),
    }),
    async (id, data) => {
      if (sent + failed + held >= RUN_MAX) return true;
      // A stored TEST shipment is not a buyer's order. Recognize it from the page item without an
      // extra read, and mark it skipped after the walks finish within the run's query budget.
      if (retainedTest(data)) {
        seen.push(id);
        return false;
      }
      const preview = kept(data);
      if (preview && !(Date.parse(preview.shippedAt) <= cutoff)) return true;
      // Enforce REMIND_QUERY_RESERVE on page 0 as well as later pages before admitting a request
      // that would enter the reminder reserve; probe reminders lazily so non-due ticks keep moving.
      if (probe.due === undefined && budget.used + ORDER_REQUEST_CALLS > requestCeiling()) {
        await probeReminders(ctx, now, budget, probe);
      }
      if (budget.used + ORDER_REQUEST_CALLS > requestCeiling()) return true;
      budget.used += 1;
      const stored = await shipped(ctx).getVersioned(id);
      if (stored && retainedTest(stored.value)) {
        seen.push(id);
        return false;
      }
      const order = stored ? kept(stored.value) : null;
      if (!stored || !order || order.state !== "waiting") return false;
      const shippedAt = Date.parse(order.shippedAt);
      // Oldest first, so the first order still inside its wait ends the run.
      if (!(shippedAt <= cutoff)) return true;
      if (shippedAt < expiresBefore) return false;
      budget.used += 1;
      if (await refunded(ctx, order.orderId)) {
        // Commerce reported a refund for this order: this order is never asked.
        budget.used += 1;
        await shipped(ctx).compareAndSet(id, stored.revision, { ...order, state: "refunded" });
        return false;
      }
      budget.used += 1;
      if (await stopped(ctx, order.email)) {
        // The buyer stopped review emails from this store: this order is never asked.
        budget.used += 1;
        await shipped(ctx).compareAndSet(id, stored.revision, { ...order, state: "stopped" });
        return false;
      }
      const secret = newSecret(), tries = (order.tries ?? 0) + 1;
      const asked: ShippedOrder = { ...order, state: "asked", askedAt: new Date(now).toISOString(), key: await keyOf(secret), tries };
      budget.used += 1;
      const claim = await shipped(ctx).compareAndSet(id, stored.revision, asked);
      if (!claim.applied) return false;
      // The buyer can stop after the check above, while this request is claimed, and before it is handed over.
      // The email never went out, so the order is stopped and the claim is dropped.
      if (!(await clearToSend(ctx, id, claim.revision, order, { ...order, state: "stopped" }, budget))) return false;
      try {
        budget.used += 1;
        await sender.send(requestEmail(ctx, id, order, secret));
        sent++;
      } catch (error) {
        if (unconfiguredSender(error)) {
          // The sandbox object is present, but nothing can deliver yet. Put the order back as it waited.
          budget.used += 1;
          await ctx.kv.set(NO_SENDER, true);
          await putBack(ctx, id, order, budget);
          noSender = true;
          return true;
        }
        if (handoffUnclear(error)) {
          held++;
          // The sender may already have accepted it. The reason may hold the buyer's address, so it is not logged.
          budget.used += 1;
          ctx.log.warn("A review request's handover ended without a refusal, so its links stay open and it is not sent again", { tries });
          return sent + failed + held >= RUN_MAX;
        }
        failed++;
        // The reason may hold the buyer's address, so it is not logged.
        budget.used += 1;
        ctx.log.warn("A review request could not be handed to the store's email sender", { tries });
        const { askedAt: _at, key: _key, ...rest } = asked;
        budget.used += 1;
        const again = await shipped(ctx).getVersioned(id);
        if (again) {
          budget.used += 1;
          await shipped(ctx).compareAndSet(id, again.revision, { ...rest, state: tries >= TRIES_MAX ? "failed" : "waiting" });
        }
      }
      return sent + failed + held >= RUN_MAX;
    },
    budget,
    requestCeiling,
  );
  if (noSender) {
    await skipRetainedTests(ctx, seen, budget);
    await reconcileRatings(ctx, { used: probe.settingsUsed + budget.used, limit: BRIDGE_CAP });
    return { sent, failed, reminded: 0, reason: "no-sender" };
  }
  const reminders = await remindDue(ctx, sender, now, RUN_MAX - sent - failed - held, budget, seen.length > 0, probe);
  await skipRetainedTests(ctx, interleave(seen, reminders.seen), budget);
  if (reminders.noSender) {
    await reconcileRatings(ctx, { used: probe.settingsUsed + budget.used, limit: BRIDGE_CAP });
    return { sent, failed: failed + reminders.failed, reminded: reminders.sent, reason: "no-sender" };
  }
  const expired: ExpiredQueue[] = [{ field: "shippedAt", before: expiresBefore }];
  if (reminders.expiresBefore !== undefined) expired.push({ field: "askedAt", before: reminders.expiresBefore });
  await closeExpiredMail(ctx, budget, expired);
  await reconcileRatings(ctx, { used: probe.settingsUsed + budget.used, limit: BRIDGE_CAP });
  return { sent, failed: failed + reminders.failed, reminded: reminders.sent };
}

/** Writes an order back after a claim that must not stand. The revision is read again, as a failed handover is. */
async function putBack(ctx: PluginContext, id: string, order: ShippedOrder, budget: QueryBudget): Promise<void> {
  budget.used += 1;
  const again = await shipped(ctx).getVersioned(id);
  if (again) {
    budget.used += 1;
    await shipped(ctx).compareAndSet(id, again.revision, order);
  }
}

/**
 * The reminder half of the hourly run: for each order asked long enough ago, oldest first, one
 * reminder listing the products the buyer has not reviewed. An order is marked as reminded before
 * its email is handed over, as a request is, so two runs at once never remind one buyer twice.
 * A refusal puts it back, including one that quotes the recipient and one from a connection that
 * never opened. A timeout after the connection, an abort, or no refusal leaves the reminder's links in place.
 */
async function remindDue(ctx: PluginContext, sender: NonNullable<PluginContext["email"]>, now: number, room: number, budget: QueryBudget, hasWaitingTests: boolean, probe?: ReminderProbe): Promise<{ sent: number; failed: number; noSender: boolean; seen: string[]; expiresBefore?: number }> {
  let sent = 0, failed = 0, held = 0, noSender = false;
  const seen: string[] = [];
  if (room <= 0) return { sent, failed, noSender, seen };
  if (probe) {
    if (probe.on === undefined) {
      probe.settingsUsed += 1;
      probe.on = await remindersOn(ctx);
    }
    if (!probe.on) return { sent, failed, noSender, seen };
    if (probe.days === undefined) {
      probe.settingsUsed += 1;
      probe.days = await reminderDays(ctx);
    }
  } else if (!(await remindersOn(ctx))) {
    return { sent, failed, noSender, seen };
  }
  const days = probe?.days ?? await reminderDays(ctx);
  const cutoff = probe?.cutoff ?? now - days * DAY_MS;
  const expiresBefore = probe?.expiresBefore ?? cutoff - LATE_DAYS * DAY_MS;
  await walkPages(
    cursor => shipped(ctx).query({
      where: { state: "asked", askedAt: { gte: new Date(expiresBefore).toISOString() } },
      orderBy: { askedAt: "asc" }, limit: SCAN_PAGE_SIZE, ...(cursor ? { cursor } : {}),
    }),
    async (id, data) => {
      if (sent + failed + held >= room) return true;
      // A stored TEST shipment is not a buyer's order. Recognize it from the page item without an
      // extra read, and mark it skipped after the walks finish within the run's query budget.
      if (retainedTest(data)) {
        seen.push(id);
        return false;
      }
      const preview = kept(data);
      if (preview && preview.askedAt && !(Date.parse(preview.askedAt) <= cutoff)) return true;
      // Reserve the full worst-case query cost of this reminder, plus at least one deferred TEST
      // skip when TEST rows were seen, so an order is never half-claimed or stranded.
      const reserve = hasWaitingTests || seen.length > 0 ? CLOSE_ROW_QUERIES : 0;
      if (budget.used + ORDER_REMINDER_CALLS + reserve > MAIL_WORK_BUDGET) return true;
      budget.used += 1;
      const stored = await shipped(ctx).getVersioned(id);
      if (stored && retainedTest(stored.value)) {
        seen.push(id);
        return false;
      }
      const order = stored ? kept(stored.value) : null;
      if (!stored || !order || order.state !== "asked" || !order.askedAt) return false;
      const askedAt = Date.parse(order.askedAt);
      if (!(askedAt <= cutoff)) return true;
      if (askedAt < expiresBefore) return false;
      budget.used += 1;
      if (await refunded(ctx, order.orderId)) {
        // Commerce reported a refund after the initial request went out: settle without reminding so the historical asked count stays intact.
        budget.used += 1;
        await shipped(ctx).compareAndSet(id, stored.revision, { ...order, state: "settled" });
        return false;
      }
      // One read for the whole order. A separate read per product spends Workers Free's 50
      // queries on one large order before the reminder is sent, and every later order waits behind it.
      // A buyer who stopped review emails gets no reminder either, and that check still comes first.
      let open: Line[] = [];
      budget.used += 1;
      if (!(await stopped(ctx, order.email))) {
        if (order.lines.length > 0) budget.used += 1;
        open = await unreviewed(ctx, order);
      }
      if (open.length === 0) {
        // Everything is reviewed or the buyer stopped review emails: nothing more is sent for this order.
        budget.used += 1;
        await shipped(ctx).compareAndSet(id, stored.revision, { ...order, state: "settled" });
        return false;
      }
      const secret = newSecret(), remindTries = (order.remindTries ?? 0) + 1;
      const reminded: ShippedOrder = { ...order, state: "reminded", remindedAt: new Date(now).toISOString(), remindKey: await keyOf(secret), remindTries };
      budget.used += 1;
      const claim = await shipped(ctx).compareAndSet(id, stored.revision, reminded);
      if (!claim.applied) return false;
      // The remaining reviews were read after the stop check. A stop saved in that time settles the
      // order, sends nothing, and leaves the request email's review links open.
      if (!(await clearToSend(ctx, id, claim.revision, order, { ...order, state: "settled" }, budget))) return false;
      try {
        budget.used += 1;
        await sender.send(reminderEmail(ctx, id, order, open, secret));
        sent++;
      } catch (error) {
        if (unconfiguredSender(error)) {
          budget.used += 1;
          await ctx.kv.set(NO_SENDER, true);
          await putBack(ctx, id, order, budget);
          noSender = true;
          return true;
        }
        if (handoffUnclear(error)) {
          held++;
          budget.used += 1;
          ctx.log.warn("A review reminder's handover ended without a refusal, so its links stay open and it is not sent again", { tries: remindTries });
          return sent + failed + held >= room;
        }
        failed++;
        budget.used += 1;
        ctx.log.warn("A review reminder could not be handed to the store's email sender", { tries: remindTries });
        const { remindedAt: _at, remindKey: _key, ...rest } = reminded;
        budget.used += 1;
        const again = await shipped(ctx).getVersioned(id);
        if (again) {
          budget.used += 1;
          await shipped(ctx).compareAndSet(id, again.revision, { ...rest, state: remindTries >= TRIES_MAX ? "settled" : "asked" });
        }
      }
      return sent + failed + held >= room;
    },
    budget,
    MAIL_WORK_BUDGET - CLOSE_ROW_QUERIES,
    probe?.pages,
  );
  return { sent, failed, noSender, seen, expiresBefore };
}

export interface RequestState { on: boolean; days: number; remind: boolean; remindDays: number; noSender: boolean; noAddress: boolean; waiting: number; asked: number; reminded: number; failed: number; stopped: number }

/** What the owner's page says about review requests. */
export async function requestState(ctx: PluginContext, waitingCount?: number | Promise<number>): Promise<RequestState> {
  const [on, days, remind, remindDays, noSender, noAddress, waiting, asked, reminded, settled, failed, stoppedBuyers] = await Promise.all([
    requestsOn(ctx), requestDays(ctx), remindersOn(ctx), reminderDays(ctx), ctx.kv.get<unknown>(NO_SENDER), ctx.kv.get<unknown>(NO_ADDRESS),
    waitingCount ?? shipped(ctx).count({ state: "waiting" }), shipped(ctx).count({ state: "asked" }), shipped(ctx).count({ state: "reminded" }),
    shipped(ctx).count({ state: "settled" }), shipped(ctx).count({ state: "failed" }), stops(ctx).count(),
  ]);
  // Every buyer whose request went out was asked, whatever happened with the reminder.
  return { on, days, remind, remindDays, noSender: noSender === true, noAddress: noAddress === true, waiting, asked: asked + reminded + settled, reminded, failed, stopped: stoppedBuyers };
}

/**
 * Makes sure the hourly run is on the site's scheduler. Switching the plugin on always writes it;
 * opening the Reviews page writes it only when it is missing, which covers a store that updated
 * from a version without requests. Never throws: a page must still open if the scheduler is down.
 */
export async function ensureRequestsTask(ctx: PluginContext, activate = false): Promise<void> {
  const cron = ctx.cron;
  if (!cron) return;
  try {
    if (!activate && (await cron.list()).some(task => task.name === REQUESTS_TASK && task.schedule === REQUESTS_SCHEDULE)) return;
    await cron.schedule(REQUESTS_TASK, { schedule: REQUESTS_SCHEDULE });
  } catch {
    ctx.log.warn("The hourly review request run is not scheduled yet; opening Reviews tries again");
  }
}
