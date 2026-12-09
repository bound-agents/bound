import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import { RSS_SEEN_GUIDS_CAP } from "@bound/shared";
import fc from "fast-check";
import { parseFeed, RssPoller } from "../rss-poller.js";

const text = fc.constantFrom("0", "1", "-1", "", "__proto__", ":", "|", "&", "<", '"', "🚆", "a-b");
const escapeXml = (s: string) =>
	s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const rss = (guids: string[]) =>
	`<rss version="2.0"><channel>${guids.map((id) => `<item><guid isPermaLink="false">${escapeXml(id)}</guid></item>`).join("")}</channel></rss>`;

it("projects RSS and Atom documents to ordered items and honors Atom attribute syntax", () => {
	const item = fc.record({ id: text, title: text, spaced: fc.boolean(), reverse: fc.boolean() });
	fc.assert(
		fc.property(fc.boolean(), fc.array(item, { minLength: 1, maxLength: 8 }), (atom, items) => {
			const link = "https://example.com/?a=1&b=2";
			const xml = items
				.map(({ id, title, spaced, reverse }) => {
					if (!atom)
						return `<item><guid isPermaLink="false">${escapeXml(id)}</guid><title>${escapeXml(title)}</title><link>${escapeXml(link)}</link></item>`;
					const eq = spaced ? " = " : "=";
					const attrs = [`rel${eq}'alternate'`, `href${eq}'${escapeXml(link)}'`];
					if (reverse) attrs.reverse();
					const linkTag = attrs.join(" ");
					return `<entry><id>${escapeXml(id)}</id><title>${escapeXml(title)}</title><link rel='self' href='https://example.com/self'/><link ${linkTag}/></entry>`;
				})
				.join("");
			const doc = atom
				? `<feed xmlns="http://www.w3.org/2005/Atom">${xml}</feed>`
				: `<rss version="2.0"><channel>${xml}</channel></rss>`;
			expect(parseFeed(doc)).toEqual(
				items.map(({ id, title }) => ({
					guid: id || link,
					title: title || null,
					link,
					published: null,
					summary: null,
				})),
			);
		}),
		{
			numRuns: 100,
			examples: [
				[true, [{ id: "1", title: "1", spaced: true, reverse: false }]],
				[false, [{ id: "|", title: "", spaced: false, reverse: false }]],
			],
		},
	);
});

function seed(db: Database, name: string, seen: string[] | null) {
	const now = new Date().toISOString();
	insertRow(
		db,
		"rss_feeds",
		{
			id: name,
			name,
			url: `https://example.com/${name}`,
			description: null,
			poll_interval_seconds: 60,
			seen_guids: seen === null ? null : JSON.stringify(seen),
			thread_id: name,
			task_id: name,
			created_at: now,
			modified_at: now,
		},
		"self",
	);
}

it("refines an oldest-first bounded seen window through empty, failed and successful polls", async () => {
	const op = fc.record({
		kind: fc.constantFrom(
			"success",
			"success",
			"http-error",
			"network-error",
			"not-modified",
			"failover",
		),
		ids: fc.array(text, { maxLength: 8 }),
	});
	await fc.assert(
		fc.asyncProperty(
			fc.array(op, { minLength: 3, maxLength: 12 }),
			fc.boolean(),
			fc.integer({ min: -2, max: 0 }),
			async (steps, seeded, delta) => {
				using db = new Database(":memory:");
				applySchema(db);
				let seen: string[] | null = seeded
					? Array.from({ length: RSS_SEEN_GUIDS_CAP + delta }, (_, n) => `backlog-${n}`)
					: null;
				seed(db, "feed", seen);
				let now = Date.UTC(2026, 0, 1);
				let response: () => Response;
				const deps = {
					db,
					siteId: "self",
					now: () => now,
					resolveHost: async () => ["93.184.216.34"],
					createFetchDeadline: () => new AbortController().signal,
					fetchValidatedUrl: async () => response(),
				};
				let poller = new RssPoller(deps);
				const deliveries: string[] = [];
				for (const { kind, ids } of steps) {
					now += 60_000;
					if (kind === "failover") poller = new RssPoller(deps);
					response = () => {
						if (kind === "network-error") throw new Error("temporary error");
						if (kind === "http-error") return new Response(null, { status: 503 });
						if (kind === "not-modified") return new Response(null, { status: 304 });
						return new Response(rss(ids));
					};
					if (kind === "success" || kind === "failover") {
						const fresh: string[] = [];
						for (let i = ids.length - 1; i >= 0; i--) {
							const id = ids[i];
							if (id && !seen?.includes(id) && !fresh.includes(id)) fresh.push(id);
						}
						if (fresh.length) {
							if (seen) for (const id of fresh) if (!deliveries.includes(id)) deliveries.push(id);
							seen = [...(seen ?? []), ...fresh].slice(-RSS_SEEN_GUIDS_CAP);
						}
					}
					await poller.tick();
					const row = db
						.query<{ seen_guids: string | null }, []>("SELECT seen_guids FROM rss_feeds")
						.get();
					expect(row?.seen_guids).toBe(seen === null ? null : JSON.stringify(seen));
				}
				const rows = db
					.query<{ payload: string }, []>(
						"SELECT payload FROM durable_work WHERE kind = 'rss_intake' ORDER BY rowid",
					)
					.all();
				expect(rows.map(({ payload }) => JSON.parse(payload).guid)).toEqual(deliveries);
			},
		),
		{
			numRuns: 24,
			examples: [
				[
					[
						{ kind: "success", ids: ["|", "0"] },
						{ kind: "network-error", ids: [] },
						{ kind: "failover", ids: ["0", "1"] },
					],
					true,
					0,
				],
			],
		},
	);
});

it("does not deduplicate different live feeds whose names and GUIDs share a dash boundary", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom("a", "0", "x_"),
			fc.constantFrom("b", "1", "_"),
			fc.constantFrom("c", "0", "|", "__proto__"),
			async (a, b, c) => {
				using db = new Database(":memory:");
				applySchema(db);
				seed(db, a, []);
				seed(db, `${a}-${b}`, []);
				const poller = new RssPoller({
					db,
					siteId: "self",
					resolveHost: async () => ["93.184.216.34"],
					fetchValidatedUrl: async (url) =>
						new Response(rss([url.pathname === `/${a}` ? `${b}-${c}` : c])),
				});
				await poller.tick();
				const rows = db
					.query<{ payload: string }, []>(
						"SELECT payload FROM durable_work WHERE kind = 'rss_intake'",
					)
					.all();
				expect(rows.map(({ payload }) => JSON.parse(payload).feed).sort()).toEqual([
					a,
					`${a}-${b}`,
				]);
			},
		),
		{ numRuns: 12 },
	);
});
