import { afterAll, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// NetworkStatus loads GET /api/status/network on mount and renders a host grid
// (one card per host, each with a LineBadge, a StatusChip, version/last-seen/
// sync/error fields, and model/MCP pills), a TopologyDiagram, and a Sync Mesh
// table. It also exercises the online/health classifiers and the loading/error
// states. The children (TopologyDiagram, LineBadge, StatusChip, TicketTab,
// SectionHeader, Page) all render through this view.

const dom = installDom({ url: "http://localhost/#/network" });
afterAll(() => dom.teardown());

const LOCAL_SITE = "site-local-aaaaaaaaaaaaaaaa";
const PEER_SITE = "site-peer-bbbbbbbbbbbbbbbb";
const HUB_SITE = "site-hub-cccccccccccccccc";

function nowIso(offsetMs = 0): string {
	return new Date(Date.now() + offsetMs).toISOString();
}

/** A network payload with a local node, an online hub, and a stale peer. */
function sampleNetwork() {
	return {
		localSiteId: LOCAL_SITE,
		hub: { siteId: HUB_SITE, hostName: "hub-node" },
		hosts: [
			{
				site_id: LOCAL_SITE,
				host_name: "local-node",
				version: "0.1.2",
				sync_url: null,
				online_at: nowIso(),
				models: JSON.stringify([{ id: "gpt-x" }, "haiku"]),
				mcp_tools: JSON.stringify(["github", "tavily"]),
				modified_at: nowIso(),
			},
			{
				site_id: HUB_SITE,
				host_name: "hub-node",
				version: "0.1.2",
				sync_url: "https://hub.example",
				online_at: nowIso(),
				models: null,
				mcp_tools: null,
				modified_at: nowIso(),
			},
			{
				// Stale peer: modified_at well beyond the 5-minute online threshold.
				site_id: PEER_SITE,
				host_name: "peer-node",
				version: null,
				sync_url: "https://peer.example",
				online_at: nowIso(-20 * 60 * 1000),
				models: null,
				mcp_tools: null,
				modified_at: nowIso(-20 * 60 * 1000),
			},
		],
		syncState: [
			{
				peer_site_id: HUB_SITE,
				last_received: "2026-11-19T00:00:00.000Z",
				last_sent: "2026-11-19T00:00:00.000Z",
				last_sync_at: nowIso(-30 * 1000),
				sync_errors: 0,
			},
			{
				peer_site_id: PEER_SITE,
				last_received: "2026-11-18T00:00:00.000Z",
				last_sent: "2026-11-18T00:00:00.000Z",
				last_sync_at: nowIso(-20 * 60 * 1000),
				sync_errors: 3,
			},
		],
	};
}

async function mountNetwork(payload: unknown) {
	dom.route("GET", "/api/status/network", () => payload);
	const NetworkStatus = (await import("../../views/NetworkStatus.svelte")).default;
	const mounted = await dom.mount(NetworkStatus, {});
	await dom.settle();
	return mounted;
}

describe("NetworkStatus", () => {
	it("loads the network and renders one host card per host", async () => {
		const { target } = await mountNetwork(sampleNetwork());
		expect(dom.requests.some((r) => r.path === "/api/status/network")).toBe(true);
		const cards = target.querySelectorAll(".host-card");
		expect(cards.length).toBe(3);
		expect(target.textContent).toContain("local-node");
		expect(target.textContent).toContain("hub-node");
		expect(target.textContent).toContain("peer-node");
	});

	it("marks the hub card with a HUB badge", async () => {
		const { target } = await mountNetwork(sampleNetwork());
		const badges = Array.from(target.querySelectorAll(".hub-badge"));
		expect(badges.length).toBe(1);
		expect(badges[0].textContent).toBe("HUB");
	});

	it("shows the online StatusChip for the local node and offline for the stale peer", async () => {
		const { target } = await mountNetwork(sampleNetwork());
		const chips = Array.from(target.querySelectorAll(".status-chip .label")).map(
			(el) => el.textContent,
		);
		// StatusChip renders "Online"/"Offline" labels (child component coverage).
		expect(chips).toContain("Online");
		expect(chips).toContain("Offline");
	});

	it("renders model and MCP-tool pills from the JSON columns", async () => {
		const { target } = await mountNetwork(sampleNetwork());
		const pills = Array.from(target.querySelectorAll(".pill")).map((el) => el.textContent?.trim());
		expect(pills).toContain("gpt-x");
		expect(pills).toContain("haiku");
		expect(pills).toContain("github");
		expect(pills).toContain("tavily");
	});

	it("renders the Sync Mesh table sorted by peer name with the error count surfaced", async () => {
		const { target } = await mountNetwork(sampleNetwork());
		expect(target.textContent).toContain("Sync Mesh");
		const rows = Array.from(target.querySelectorAll(".mesh-row"));
		expect(rows.length).toBe(2);
		// Rows sort by peer host_name: "hub-node" before "peer-node".
		const peerNames = rows.map((r) => r.querySelector(".peer")?.textContent);
		expect(peerNames).toEqual(["hub-node", "peer-node"]);
		// The peer with 3 sync_errors shows that count.
		expect(target.textContent).toContain("3");
	});

	it("renders the TopologyDiagram with the hub in the center and a peer orbit", async () => {
		const { target } = await mountNetwork(sampleNetwork());
		const svg = target.querySelector(".topology-svg");
		expect(svg).not.toBeNull();
		// Hub center label + peer online/offline labels come from TopologyDiagram.
		expect(svg?.textContent).toContain("HUB");
		expect(svg?.textContent).toContain("hub-node");
		expect(svg?.textContent).toContain("ONLINE");
		expect(svg?.textContent).toContain("OFFLINE");
	});

	it("degrades a peer with sync errors inside the 10-minute window", async () => {
		// last_sync_at recent (<5m) but sync_errors > 0 → "degraded".
		const payload = sampleNetwork();
		payload.syncState = [
			{
				peer_site_id: PEER_SITE,
				last_received: "x",
				last_sent: "x",
				last_sync_at: nowIso(-30 * 1000),
				sync_errors: 2,
			},
		];
		// Make the peer itself online so the card isn't forced to the offline color.
		payload.hosts[2].modified_at = nowIso();
		payload.hosts[2].online_at = nowIso();
		const { target } = await mountNetwork(payload);
		expect(target.textContent).toContain("DEGRADED");
	});

	describe("one-way outbound-only sync", () => {
		/** HLC cursor whose wall-clock prefix is `offsetMs` from now. */
		function hlc(offsetMs: number): string {
			return `${nowIso(offsetMs)}_0000_${HUB_SITE}`;
		}

		function hubHealth(target: HTMLElement): string | undefined {
			const card = Array.from(target.querySelectorAll(".host-card")).find((el) =>
				el.textContent?.includes("hub-node"),
			);
			return card?.querySelector(".sync-health")?.textContent?.trim();
		}

		/** Outbound ACKs keep last_sync_at fresh; the hub's heartbeat row is stale. */
		function outboundOnly(receivedOffsetMs: number) {
			const payload = sampleNetwork();
			payload.hosts[1].modified_at = nowIso(-20 * 60 * 1000);
			payload.hosts[1].online_at = nowIso(-20 * 60 * 1000);
			payload.syncState[0].last_received = hlc(receivedOffsetMs);
			payload.syncState[0].last_sync_at = nowIso(-30 * 1000);
			return payload;
		}

		it("an offline hub with inbound frozen for >10m is UNREACHABLE, not HEALTHY", async () => {
			const { target } = await mountNetwork(outboundOnly(-20 * 60 * 1000));
			expect(hubHealth(target)).toBe("UNREACHABLE");
		});

		it("an offline hub with inbound frozen for 5-10m is DEGRADED", async () => {
			const { target } = await mountNetwork(outboundOnly(-7 * 60 * 1000));
			expect(hubHealth(target)).toBe("DEGRADED");
		});

		it("recent inbound keeps an outbound-fresh hub HEALTHY", async () => {
			const { target } = await mountNetwork(outboundOnly(-60 * 1000));
			expect(hubHealth(target)).toBe("HEALTHY");
		});

		it("an online hub stays HEALTHY even when last_received is old", async () => {
			// The default fixture: hub heartbeat fresh, last_received a fixed past date.
			const { target } = await mountNetwork(sampleNetwork());
			expect(hubHealth(target)).toBe("HEALTHY");
		});

		it("an unparseable last_received never downgrades", async () => {
			const payload = outboundOnly(0);
			payload.syncState[0].last_received = "x";
			const { target } = await mountNetwork(payload);
			expect(hubHealth(target)).toBe("HEALTHY");
		});
	});

	describe("sync crypto (#430)", () => {
		function cryptoNetwork() {
			const payload = sampleNetwork() as ReturnType<typeof sampleNetwork> & {
				hosts: Array<Record<string, unknown>>;
			};
			Object.assign(payload.hosts[0], {
				crypto_suite: "mlkem1024-mldsa87",
				psk_peers: [HUB_SITE],
			});
			Object.assign(payload.hosts[1], {
				crypto_suite: "mlkem1024-mldsa87",
				psk_peers: [LOCAL_SITE, PEER_SITE],
			});
			// The stale peer advertises nothing (predates #430).
			return payload;
		}

		it("renders each host's crypto suite and PSK peers by host name", async () => {
			const { target } = await mountNetwork(cryptoNetwork());
			const suites = Array.from(target.querySelectorAll(".crypto-suite")).map((el) =>
				el.textContent?.trim(),
			);
			expect(suites).toEqual(["mlkem1024-mldsa87", "mlkem1024-mldsa87", "unknown"]);
			const psk = Array.from(target.querySelectorAll(".psk-peers")).map((el) =>
				el.textContent?.trim(),
			);
			expect(psk).toEqual(["hub-node", "local-node, peer-node", "unknown"]);
		});

		it("shows 'none' for a host that advertises an empty PSK set", async () => {
			const payload = cryptoNetwork();
			payload.hosts[0].psk_peers = [];
			const { target } = await mountNetwork(payload);
			expect(target.querySelector(".psk-peers")?.textContent?.trim()).toBe("none");
		});

		it("marks each Sync Mesh peer PSK on/off from the local host's advertisement", async () => {
			const { target } = await mountNetwork(cryptoNetwork());
			const rows = Array.from(target.querySelectorAll(".mesh-row")).map((r) => [
				r.querySelector(".peer")?.textContent,
				r.querySelector(".mesh-psk")?.textContent?.trim(),
			]);
			expect(rows).toEqual([
				["hub-node", "ON"],
				["peer-node", "OFF"],
			]);
		});

		it("marks Sync Mesh PSK unknown when the local host advertises nothing", async () => {
			const { target } = await mountNetwork(sampleNetwork());
			const psk = Array.from(target.querySelectorAll(".mesh-psk")).map((el) =>
				el.textContent?.trim(),
			);
			expect(psk).toEqual(["UNKNOWN", "UNKNOWN"]);
		});
	});

	describe("capabilities (#466)", () => {
		function manyModels(n: number): string {
			return JSON.stringify(
				Array.from({ length: n }, (_, i) => ({
					route_id: `${LOCAL_SITE}:${i % 2 === 0 ? "bedrock" : "copilot"}:m${i}`,
					provider_model_id: `model-${String(i).padStart(2, "0")}`,
				})),
			);
		}

		it("summarizes each capability kind with a count", async () => {
			const { target } = await mountNetwork(sampleNetwork());
			const card = target.querySelector(".host-card");
			expect(card?.querySelector(".cap-models .cap-count")?.textContent?.trim()).toBe("2");
			expect(card?.querySelector(".cap-mcp .cap-count")?.textContent?.trim()).toBe("2");
		});

		it("keeps short capability lists expanded", async () => {
			const { target } = await mountNetwork(sampleNetwork());
			const models = target.querySelector<HTMLDetailsElement>(".cap-models");
			expect(models?.open).toBe(true);
		});

		it("collapses a long model list and groups it by provider", async () => {
			const payload = sampleNetwork();
			payload.hosts[0].models = manyModels(30);
			const { target } = await mountNetwork(payload);
			const models = target.querySelector<HTMLDetailsElement>(".cap-models");
			expect(models?.open).toBe(false);
			expect(models?.querySelector(".cap-count")?.textContent?.trim()).toBe("30");
			const providers = Array.from(models?.querySelectorAll(".cap-provider") ?? []).map((el) =>
				el.textContent?.replace(/\s+/g, " ").trim(),
			);
			expect(providers).toEqual(["bedrock 15", "copilot 15"]);
			// Pills drop the provider prefix but keep it in the tooltip.
			const pill = models?.querySelector(".pill");
			expect(pill?.textContent).toBe("model-00");
			expect(pill?.getAttribute("title")).toBe("bedrock:model-00");
		});

		it("does not render a capabilities block for a host with none", async () => {
			const { target } = await mountNetwork(sampleNetwork());
			const cards = Array.from(target.querySelectorAll(".host-card"));
			expect(cards[1].querySelector(".capabilities")).toBeNull();
		});
	});

	describe("sync recovery (#1125)", () => {
		function hubCard(target: HTMLElement) {
			return Array.from(target.querySelectorAll(".host-card")).find((el) =>
				el.textContent?.includes("hub-node"),
			);
		}

		it("a connected hub with no paused replay stays HEALTHY with no recovery row", async () => {
			const payload = {
				...sampleNetwork(),
				syncRecovery: [
					{
						peer_site_id: HUB_SITE,
						replay_paused: false,
						first_missed_at: null,
						verification_blocked: null,
						merge_blocked: null,
					},
				],
			};
			const { target } = await mountNetwork(payload);
			const card = hubCard(target);
			expect(card?.querySelector(".sync-health")?.textContent?.trim()).toBe("HEALTHY");
			expect(card?.querySelector(".sync-recovery")).toBeNull();
		});

		it("a connected hub with paused outbound replay shows the paused state and its reason", async () => {
			const payload = {
				...sampleNetwork(),
				syncRecovery: [
					{
						peer_site_id: HUB_SITE,
						replay_paused: true,
						first_missed_at: "2026-12-30T10:00:00.000Z",
						verification_blocked: "deadline-exceeded",
						merge_blocked: null,
					},
				],
			};
			const { target } = await mountNetwork(payload);
			const card = hubCard(target);
			expect(card?.querySelector(".sync-health")?.textContent?.trim()).toBe(
				"CONNECTED, REPLICATION PAUSED",
			);
			expect(card?.querySelector(".sync-recovery")?.textContent?.trim()).toBe(
				"recovery verification blocked: deadline-exceeded",
			);
			expect(card?.querySelector(".band")?.getAttribute("style")).toContain("var(--warn)");
			expect(target.querySelector(".topology")?.textContent).toContain("Replication paused");
		});
	});

	it("renders status words and relative times in body type, identifiers in mono (#462)", async () => {
		const { target } = await mountNetwork(sampleNetwork());
		const card = target.querySelector(".host-card");
		expect(card?.querySelector(".sync-health")?.classList.contains("mono")).toBe(false);
		expect(card?.querySelector(".psk-peers")?.classList.contains("mono")).toBe(false);
		expect(card?.querySelector(".crypto-suite")?.classList.contains("mono")).toBe(true);
		expect(card?.querySelector(".site-id")?.classList.contains("mono")).toBe(true);
	});

	it("shows the error state when the network request fails", async () => {
		dom.route("GET", "/api/status/network", () => new Response("nope", { status: 500 }));
		const NetworkStatus = (await import("../../views/NetworkStatus.svelte")).default;
		const { target } = await dom.mount(NetworkStatus, {});
		await dom.settle();
		expect(target.querySelector(".state.err")).not.toBeNull();
		expect(target.textContent).toContain("Failed to load network status");
	});
});
