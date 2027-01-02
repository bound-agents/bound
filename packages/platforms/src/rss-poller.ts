import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	emitDurableWorkWritten,
	fetchValidatedUrl as fetchPinnedUrl,
	insertDurableWork,
	listActiveRssFeeds,
	type ResolveHost,
	readBoundedBody,
	safeFetch,
	updateRow,
} from "@bound/core";
import type { RssFeed, TypedEventEmitter } from "@bound/shared";
import { counter, histogram, RSS_SEEN_GUIDS_CAP } from "@bound/shared";
import { SpanStatusCode, trace } from "@opentelemetry/api";

/**
 * Leader-gated RSS/Atom feed poller.
 *
 * The pull-side counterpart of the webhook intake pipeline: where webhooks
 * are pushed to `/webhook/:name` and land in `relay_inbox` as passive
 * `webhook_intake` rows, this poller PULLS feeds on a per-feed cadence and
 * writes one passive `rss_intake` row per new item, then emits
 * `connector:event` with `trigger_key: rss:<name>` so the scheduler wakes the
 * feed's bound event task and folds the items into its wakeup via
 * `buildEventWakeupContent`. Everything downstream of the inbox row is the
 * existing webhook/connector delivery track — this module only walks the
 * platform and checks the arrival boards.
 *
 * Runs on exactly one host: gated by `PlatformLeaderElection` under
 * `platform_leader:rss` (see packages/cli/src/commands/start/server.ts).
 * Dedup state (`rss_feeds.seen_guids`) lives on the synced row, so a
 * failed-over leader resumes without re-delivering the backlog; the
 * per-delivery `idempotency_key` is a second,
 * local-only fence while the inbox row is alive.
 */

export interface RssItem {
	/** Stable item identity: <guid>/<id>, falling back to link, then title+date. */
	guid: string;
	title: string | null;
	link: string | null;
	/** pubDate (RSS) / published / updated (Atom), verbatim from the feed. */
	published: string | null;
	/** description (RSS) / summary|content (Atom), tag-stripped and capped. */
	summary: string | null;
}

/** Cap per-item summary text so a full-content feed can't bloat the wakeup. */
const MAX_ITEM_SUMMARY_CHARS = 4096;

/** Floor on per-feed cadence — protects feed hosts from misconfigured rows. */
export const MIN_POLL_INTERVAL_SECONDS = 60;

/** How often the poller scans for due feeds. */
const TICK_INTERVAL_MS = 30_000;

/** Per-fetch timeout. */
const FETCH_TIMEOUT_MS = 30_000;

/** Bound redirects explicitly so every destination passes the SSRF guard. */
const MAX_REDIRECTS = 10;

/** Cap a feed document before parsing it into memory. */
const MAX_RSS_BODY_BYTES = 5 * 1024 * 1024;

/**
 * Retry window after a failed poll. A failed fetch used to wait the feed's
 * FULL cadence before retrying — observed in production: a 4h-cadence feed's
 * first fetch hiccuped once and the feed sat dark for the whole 4h. Failed
 * polls now become eligible again in min(cadence, this window).
 */
const FAILURE_RETRY_MS = 5 * 60_000;
const rssPollCounter = counter("bound.platform.rss.polls", { description: "RSS poll outcomes" });
const rssPollDuration = histogram("bound.platform.rss.poll.duration", {
	description: "RSS poll duration",
	unit: "ms",
});
const rssDeliveryCounter = counter("bound.platform.rss.deliveries", {
	description: "RSS items accepted for delivery",
});

function decodeEntities(text: string): string {
	return text.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-fA-F]+);/g, (entity, token: string) => {
		switch (token) {
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
				return "'";
			case "amp":
				return "&";
		}
		const code = token.startsWith("#x")
			? Number.parseInt(token.slice(2), 16)
			: Number(token.slice(1));
		// Invalid numeric references should not make a lenient feed parser throw.
		return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
			? String.fromCodePoint(code)
			: entity;
	});
}

function stripTags(text: string): string {
	let previous: string;
	let current = text;
	do {
		previous = current;
		current = current.replace(/<[^>]+>/g, "");
	} while (current !== previous);
	return current;
}

/** Extract the text content of the FIRST occurrence of `tag` within `xml`. */
function firstTagText(xml: string, tag: string): string | null {
	// <tag ...>content</tag> — non-greedy, tolerant of attributes and CDATA.
	const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
	if (!m) return null;
	const text = m[1].trim();
	const cdata = text.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
	if (cdata) return stripTags(cdata[1]).trim() || null;
	return decodeEntities(stripTags(text).trim()) || null;
}

/** Atom `<link href="..."/>` — prefer rel="alternate", fall back to first href. */
function atomLinkHref(xml: string): string | null {
	let first: string | null = null;
	for (const [, attrs] of xml.matchAll(/<link\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
		let href: string | null = null;
		let rel: string | undefined;
		for (const [, name, doubleQuoted, singleQuoted] of attrs.matchAll(
			/\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
		)) {
			const value = decodeEntities(doubleQuoted ?? singleQuoted);
			if (name === "href") href = value || null;
			if (name === "rel") rel = value;
		}
		if (href && rel === "alternate") return href;
		first ??= href;
	}
	return first;
}

function capSummary(text: string | null): string | null {
	if (text === null) return null;
	if (text.length <= MAX_ITEM_SUMMARY_CHARS) return text;
	return `${text.slice(0, MAX_ITEM_SUMMARY_CHARS)}…`;
}

/**
 * Parse an RSS 2.0 or Atom document into items, newest-first as ordered in
 * the document. Deliberately dependency-free: both formats reduce to the
 * same five fields, and feeds in the wild are messy enough that a lenient
 * regex extraction outperforms a strict XML parse for this purpose. Returns
 * `[]` for anything unrecognizable — the poller treats that as "no items",
 * never as an error worth crashing over.
 */
export function parseFeed(xml: string): RssItem[] {
	const items: RssItem[] = [];

	// RSS 2.0: <item>...</item>. Atom: <entry>...</entry>.
	const blocks = [
		...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi),
		...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi),
	];

	for (const block of blocks) {
		const body = block[1];
		const isAtom = block[0].startsWith("<entry");

		const title = firstTagText(body, "title");
		const link = isAtom ? atomLinkHref(body) : firstTagText(body, "link");
		const published = isAtom
			? (firstTagText(body, "published") ?? firstTagText(body, "updated"))
			: (firstTagText(body, "pubDate") ?? firstTagText(body, "dc:date"));
		const summary = capSummary(
			isAtom
				? (firstTagText(body, "summary") ?? firstTagText(body, "content"))
				: firstTagText(body, "description"),
		);
		const explicitId = firstTagText(body, isAtom ? "id" : "guid");
		if (explicitId === null && link === null && title === null && published === null) continue;
		const guid = explicitId ?? link ?? `${title ?? ""}|${published ?? ""}`;

		items.push({ guid, title, link, published, summary });
	}

	return items;
}

/** Cap on the persisted `rss_feeds.last_error` text. */
const MAX_POLL_ERROR_CHARS = 1024;

/**
 * Whether `body` is an RSS 2.0, RSS 1.0 (RDF), or Atom document: its root
 * element, after any XML declaration, processing instructions, comments, and
 * doctype, is `<rss>`, `<rdf:RDF>`, or `<feed>`. Separates a valid feed with no
 * items from an HTML page or other body that merely parses to zero items.
 *
 * Scanned linearly rather than with a single regex so adversarial prologues
 * (e.g. many `<?...?>` or `<!--...-->` fragments without a feed root) cannot
 * trigger catastrophic backtracking.
 */
export function isFeedDocument(body: string): boolean {
	const ws = /\s*/y;
	let i = body.startsWith("\uFEFF") ? 1 : 0;

	while (i < body.length) {
		ws.lastIndex = i;
		ws.exec(body);
		i = ws.lastIndex;

		if (body.startsWith("<?", i)) {
			const end = body.indexOf("?>", i + 2);
			if (end === -1) return false;
			i = end + 2;
			continue;
		}
		if (body.startsWith("<!--", i)) {
			const end = body.indexOf("-->", i + 4);
			if (end === -1) return false;
			i = end + 3;
			continue;
		}
		if (body.slice(i, i + 9).toUpperCase() === "<!DOCTYPE") {
			const end = body.indexOf(">", i + 9);
			if (end === -1) return false;
			i = end + 1;
			continue;
		}
		break;
	}

	const rootTag = /<(?:rss|feed|rdf:RDF)[\s>/]/iy;
	rootTag.lastIndex = i;
	return rootTag.test(body);
}

/** Logger surface this module needs. */
interface PollerLogger {
	info: (msg: string, meta?: Record<string, unknown>) => void;
	warn: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * Fetch a URL through a connection pinned to a previously validated address.
 * Kept injectable so the poller test can assert the address reaching the
 * transport rather than merely the address returned by a DNS preflight.
 */
type FetchValidatedUrl = (url: URL, address: string, init: RequestInit) => Promise<Response>;

/**
 * The shared pinned HTTP(S) transport (`@bound/core` safe-fetch) with the RSS
 * body cap and error labels.
 */
export function fetchValidatedUrl(url: URL, address: string, init: RequestInit): Promise<Response> {
	return fetchPinnedUrl(url, address, init, {
		maxBodyBytes: MAX_RSS_BODY_BYTES,
		label: "RSS feed",
	});
}

async function readResponseBody(response: Response): Promise<string> {
	return new TextDecoder().decode(await readBoundedBody(response, MAX_RSS_BODY_BYTES, "RSS feed"));
}

export interface RssPollerDeps {
	db: Database;
	siteId: string;
	eventBus?: TypedEventEmitter;
	logger?: PollerLogger;
	/** Injectable fetch for tests. Defaults to global fetch. */
	fetchImpl?: typeof fetch;
	/** Injectable DNS resolver for tests. Every resolved address must be public. */
	resolveHost?: ResolveHost;
	/** Injectable pinned transport for tests. Production uses the Node HTTP(S) transport below. */
	fetchValidatedUrl?: FetchValidatedUrl;
	/** Injectable full-chain deadline for deterministic tests. */
	createFetchDeadline?: (timeoutMs: number) => AbortSignal;
	/** Injectable clock for tests. */
	now?: () => number;
	/** Captures the active W3C context at durable intake time. */
	traceContext?: () => Record<string, string> | null;
	/** Injectable only for durable failure-path tests. */
	/** Injectable only for durable failure-path tests (mirrors the legacy insertInbox seam). */
	insertDurableWork?: typeof insertDurableWork;
}

interface FeedRuntimeState {
	lastPolledMs: number;
	etag: string | null;
	lastModified: string | null;
}

export class RssPoller {
	private timer: ReturnType<typeof setInterval> | null = null;
	/** Per-feed cadence + HTTP validator cache. In-memory by design: a fresh
	 * leader simply re-fetches once and the seen_guids cursor absorbs it. */
	private runtime = new Map<string, FeedRuntimeState>();
	private tickingGeneration: number | null = null;
	private generation = 0;

	constructor(private readonly deps: RssPollerDeps) {}

	/** PlatformLeaderElection connector-shape adapter: called on leadership gain. */
	async connect(): Promise<void> {
		if (this.timer) return;
		this.deps.logger?.info("[rss-poller] Leadership gained — starting poll loop");
		// First tick immediately so a fresh leader doesn't wait a full interval.
		this.timer = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
		void this.tick();
	}

	/** PlatformLeaderElection connector-shape adapter: called on leadership loss/shutdown. */
	async disconnect(): Promise<void> {
		this.generation++;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		this.runtime.clear();
		this.deps.logger?.info("[rss-poller] Stopped");
	}

	/** One scan over all live feeds, polling those past their cadence. */
	async tick(): Promise<void> {
		// Ticks are cheap but fetches aren't; if a slow feed pushes a tick past
		// the interval, skip the overlap rather than stacking fetches.
		const generation = this.generation;
		if (this.tickingGeneration === generation) return;
		this.tickingGeneration = generation;
		try {
			const nowMs = (this.deps.now ?? Date.now)();
			const feeds = listActiveRssFeeds(this.deps.db);

			// Drop runtime state for feeds that no longer exist.
			const liveIds = new Set(feeds.map((f) => f.id));
			for (const id of this.runtime.keys()) {
				if (!liveIds.has(id)) this.runtime.delete(id);
			}

			for (const feed of feeds) {
				if (generation !== this.generation) return;
				const intervalMs = Math.max(feed.poll_interval_seconds, MIN_POLL_INTERVAL_SECONDS) * 1000;
				const state = this.runtime.get(feed.id);
				if (state && nowMs - state.lastPolledMs < intervalMs) continue;
				await this.pollFeed(feed, nowMs, intervalMs, generation);
			}
		} finally {
			if (this.tickingGeneration === generation) this.tickingGeneration = null;
		}
	}

	private async pollFeed(
		feed: RssFeed,
		nowMs: number,
		intervalMs: number,
		generation: number,
	): Promise<void> {
		const span = trace.getTracer("bound.platforms").startSpan("rss.poll");
		const startedAt = performance.now();
		let outcome = "error";
		try {
			const state = this.runtime.get(feed.id) ?? {
				lastPolledMs: 0,
				etag: null,
				lastModified: null,
			};
			state.lastPolledMs = nowMs;
			this.runtime.set(feed.id, state);

			let body: string;
			let nextEtag: string | null;
			let nextLastModified: string | null;
			let contentType: string | undefined;
			try {
				const headers: Record<string, string> = {
					accept: "application/rss+xml, application/atom+xml, application/xml, text/xml",
					"user-agent": "bound-rss-poller",
				};
				if (state.etag) headers["if-none-match"] = state.etag;
				if (state.lastModified) headers["if-modified-since"] = state.lastModified;

				const deadline = (this.deps.createFetchDeadline ?? AbortSignal.timeout)(FETCH_TIMEOUT_MS);
				const { response: resp } = await safeFetch(feed.url, {
					signal: deadline,
					headers,
					maxBodyBytes: MAX_RSS_BODY_BYTES,
					maxRedirects: MAX_REDIRECTS,
					label: "RSS feed",
					...(this.deps.resolveHost && { resolveHost: this.deps.resolveHost }),
					// Test seams only. Production uses the pinned transport.
					fetchValidatedUrl:
						this.deps.fetchValidatedUrl ?? (this.deps.fetchImpl ? undefined : fetchValidatedUrl),
					...(this.deps.fetchImpl && { fetchImpl: this.deps.fetchImpl }),
				});

				if (resp.status === 304) {
					if (generation !== this.generation) return;
					this.recordPollStatus(feed, nowMs, null);
					outcome = "not_modified";
					span.setStatus({ code: SpanStatusCode.OK });
					return;
				} // validators say nothing changed
				if (!resp.ok) {
					this.deps.logger?.warn("[rss-poller] Feed fetch failed", {
						feed: feed.name,
						url: feed.url,
						status: resp.status,
					});
					this.scheduleRetry(state, nowMs, intervalMs);
					if (generation === this.generation) {
						const reason = resp.statusText ? ` ${resp.statusText}` : "";
						this.recordPollStatus(feed, nowMs, `HTTP ${resp.status}${reason}`);
					}
					outcome = "http_error";
					span.setStatus({ code: SpanStatusCode.ERROR });
					return;
				}

				body = await readResponseBody(resp);
				if (generation !== this.generation) return;
				// Do not publish validators before the body and cursor commit succeed.
				nextEtag = resp.headers.get("etag");
				nextLastModified = resp.headers.get("last-modified");
				contentType = resp.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
			} catch (error) {
				// Transient network failure — retry sooner than a long cadence (see
				// scheduleRetry). Observed in production: a 4h-cadence feed's first
				// fetch hiccuped once and the feed sat dark for the full 4h.
				const message = error instanceof Error ? error.message : String(error);
				this.deps.logger?.warn("[rss-poller] Feed fetch threw", {
					feed: feed.name,
					url: feed.url,
					error: message,
				});
				this.scheduleRetry(state, nowMs, intervalMs);
				if (generation === this.generation) {
					this.recordPollStatus(feed, nowMs, `Fetch failed: ${message}`);
				}
				outcome = "network_error";
				throw error;
			}

			const items = parseFeed(body);
			if (items.length === 0 && !isFeedDocument(body)) {
				// A 2xx body that is not an RSS/Atom document is a wrong URL or a
				// challenge/HTML page — and this path used to return in total silence
				// (production: it ate the first 4h of the first real feed with nothing
				// in the logs). Warn with enough of the body to diagnose, record the
				// failure on the row, and while the feed has never seeded (null
				// cursor) retry soon; an established feed stays on its cadence.
				this.deps.logger?.warn("[rss-poller] Feed body is not an RSS or Atom document", {
					feed: feed.name,
					url: feed.url,
					bytes: body.length,
					head: body.slice(0, 160),
				});
				if (feed.seen_guids === null) {
					this.scheduleRetry(state, nowMs, intervalMs);
				}
				const head = body.trimStart().slice(0, 80).replace(/\s+/g, " ");
				this.recordPollStatus(
					feed,
					nowMs,
					`Response is not an RSS or Atom feed${contentType ? ` (${contentType})` : ""}: ${head || "empty body"}`,
				);
				outcome = "parse_error";
				span.setStatus({ code: SpanStatusCode.ERROR });
				return;
			}
			// A valid feed document with no items is a healthy, quiet feed. The cursor
			// stays as it was (an unseeded feed keeps retrying soon so its seeding
			// poll sees real items), but the status records a healthy poll.
			if (items.length === 0) {
				if (feed.seen_guids === null) this.scheduleRetry(state, nowMs, intervalMs);
				this.recordPollStatus(feed, nowMs, null);
				outcome = "empty";
				span.setStatus({ code: SpanStatusCode.OK });
				return;
			}

			let seen: string[];
			try {
				const parsed: unknown = feed.seen_guids ? JSON.parse(feed.seen_guids) : [];
				seen = Array.isArray(parsed)
					? parsed.filter((g): g is string => typeof g === "string")
					: [];
			} catch {
				seen = [];
			}
			const seenSet = new Set(seen);

			// First poll of a brand-new feed (no cursor yet): seed the cursor
			// WITHOUT delivering. Dumping a feed's entire current contents as
			// "new items" on creation is noise, not events — deliveries start
			// with the first item that appears after the binding exists.
			const isFirstPoll = feed.seen_guids === null;

			// Feed documents are newest-first; deliver oldest-first so the folded
			// wakeup reads chronologically. Dedupe within the batch as well — a
			// single document can list the same guid twice (e.g. Bluesky reposts
			// re-list the original post's URI), which would otherwise store
			// duplicate cursor entries and burn idempotency-key inserts.
			const fresh: RssItem[] = [];
			const batchSeen = new Set<string>();
			for (const item of items.filter((i) => !seenSet.has(i.guid)).reverse()) {
				if (batchSeen.has(item.guid)) continue;
				batchSeen.add(item.guid);
				fresh.push(item);
			}

			let delivered = 0;
			// Durable-work ids that actually became durable INSIDE the poll
			// transaction. insertDurableWork suppresses its automatic
			// durable_work:written emit while db.inTransaction is true (invariant #6
			// — events fire after COMMIT). We collect the genuinely-inserted ids here
			// and flush them via emitDurableWorkWritten AFTER persistTransaction()
			// returns, so a spool-drain listener never sees a row whose enclosing
			// transaction (this insert PLUS the seen_guids cursor advance) has not
			// committed and may still roll back.
			const durableWritten: Array<{ id: string; target_site_id: string }> = [];
			const persistDurable = this.deps.insertDurableWork ?? insertDurableWork;
			const persistTransaction = this.deps.db.transaction(() => {
				if (!isFirstPoll) {
					for (const item of fresh) {
						const id = randomUUID();
						const idempotencyKey = `rss:${JSON.stringify([feed.name, item.guid])}`;
						// Honor the old local fence only when it belongs to this exact
						// delivery; distinct name/GUID pairs could share that old key.
						if (
							this.deps.db
								.query(
									`SELECT 1 FROM durable_work
							WHERE kind = 'rss_intake' AND idempotency_key = ?
							AND ref_id = ? AND json_extract(payload, '$.guid') = ?`,
								)
								.get(`rss-${feed.name}-${item.guid}`, feed.thread_id, item.guid)
						)
							continue;
						const payload = JSON.stringify({ feed: feed.name, url: feed.url, ...item });
						const receivedAt = new Date(nowMs).toISOString();
						const expiresAt = new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString();
						const inserted = persistDurable(this.deps.db, {
							id,
							target_site_id: this.deps.siteId,
							kind: "rss_intake",
							payload,
							idempotency_key: idempotencyKey,
							expires_at: expiresAt,
							ref_id: feed.thread_id,
							source_site: this.deps.siteId,
							received_at: receivedAt,
						});
						if (inserted) {
							delivered++;
							// The durable path emits durable_work:written; collect for post-commit flush.
							durableWritten.push({ id, target_site_id: this.deps.siteId });
						}
					}
				}

				// One synced write carries the poll status (#1120) and, when it moved,
				// the advanced cursor (newest last, capped). Synced deliberately: the
				// cursor must survive leader failover, and every host's UI reads the status.
				const update: Partial<RssFeed> = {
					last_polled_at: new Date(nowMs).toISOString(),
					last_error: null,
				};
				if (fresh.length > 0 || isFirstPoll) {
					const advanced = [...seen, ...fresh.map((i) => i.guid)].slice(-RSS_SEEN_GUIDS_CAP);
					update.seen_guids = JSON.stringify(advanced);
				}
				updateRow(this.deps.db, "rss_feeds", feed.id, update, this.deps.siteId);
			});
			if (generation !== this.generation) return;
			persistTransaction();
			state.etag = nextEtag;
			state.lastModified = nextLastModified;
			// Post-commit: now that the poll transaction (durable inserts PLUS the
			// seen_guids cursor advance) has committed, it is safe to fire
			// durable_work:written for the rows that became durable — the spool drain
			// can transition/send them without racing an open transaction (invariant #6).
			for (const row of durableWritten) {
				emitDurableWorkWritten([row]);
			}
			if (delivered > 0) rssDeliveryCounter.add(delivered);

			if (isFirstPoll) {
				// Leave a visible trace of the seeding poll. Without this, a freshly
				// created feed's entire setup phase is silent and "it doesn't seem to
				// be working" is indistinguishable from "nothing new has been
				// published since creation" (observed in production, 2026-07-15).
				this.deps.logger?.info(
					"[rss-poller] Seeded feed cursor (first poll delivers nothing by design)",
					{ feed: feed.name, items: fresh.length },
				);
			}

			outcome = "success";
			span.setStatus({ code: SpanStatusCode.OK });

			if (delivered > 0) {
				this.deps.logger?.info("[rss-poller] Delivered new feed items", {
					feed: feed.name,
					items: delivered,
				});
				this.deps.eventBus?.emit("connector:event", {
					trigger_key: `rss:${feed.name}`,
					handle_id: feed.id,
					task_id: feed.task_id,
					batch_size: delivered,
				});
			}
		} catch (error) {
			const exception = error instanceof Error ? error : new Error(String(error));
			span.recordException(exception);
			span.setStatus({ code: SpanStatusCode.ERROR, message: exception.message });
			if (outcome !== "network_error") throw error;
		} finally {
			rssPollCounter.add(1, { outcome });
			rssPollDuration.record(performance.now() - startedAt, { outcome });
			span.end();
		}
	}
	/**
	 * Back-date a failed poll's cadence stamp so the feed becomes eligible
	 * again in min(cadence, FAILURE_RETRY_MS) instead of a full interval.
	 * A transient fetch failure on a long-cadence feed otherwise costs the
	 * whole interval — observed: a 4h feed's first fetch hiccuped once and
	 * the feed sat dark, silently, for 4 hours.
	 */
	private scheduleRetry(state: FeedRuntimeState, nowMs: number, intervalMs: number): void {
		state.lastPolledMs = nowMs - Math.max(0, intervalMs - FAILURE_RETRY_MS);
	}

	/**
	 * Persist the latest poll's outcome on the synced row (#1120) so the web UI
	 * can tell a broken feed from a quiet one. `error` null marks a healthy poll.
	 */
	private recordPollStatus(feed: RssFeed, nowMs: number, error: string | null): void {
		updateRow(
			this.deps.db,
			"rss_feeds",
			feed.id,
			{
				last_polled_at: new Date(nowMs).toISOString(),
				last_error: error === null ? null : error.slice(0, MAX_POLL_ERROR_CHARS),
			},
			this.deps.siteId,
		);
	}
}
