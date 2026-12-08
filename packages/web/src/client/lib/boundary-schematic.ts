/**
 * Pure model for the Interchanges Boundary & Vault schematic (#502).
 *
 * Three zones sit left to right: External Gateways (platform connectors and
 * MCP servers), the Vault & Policy Gate (replicated credential store, vault
 * key, OAuth refresh owners), and Execution Zones (per-host boundless OS
 * sandboxes and BMS jails). Every zone renders a fixed set of landmarks whose
 * counts aggregate tools, channels, and secrets; no individual tool or secret
 * ever becomes its own node, so the schematic stays at 8 landmarks however
 * large the cluster grows.
 *
 * A `null` input means that source has not loaded (or failed); its landmarks
 * render with an unknown count instead of a misleading zero.
 */

export type BoundarySection = "mcp" | "connectors" | "credentials";
type ZoneId = "gateways" | "vault" | "execution";
export type ConduitId = "gateways-vault" | "vault-execution" | "gateways-execution";
type LandmarkStatus = "ok" | "warn" | "idle" | "unknown";

interface BoundaryMcpServer {
	name: string;
	source?: "cluster" | "bms" | "local";
	tools?: unknown[];
	hosts?: unknown[];
	divergence?: unknown[];
}

interface BoundaryBinding {
	server_name: string;
	event_name: string;
}

export interface BoundaryCredential {
	id: string;
	kind?: string;
	status?: string;
	refresh_owner?: string | null;
	last_refreshed_at?: string | null;
}

interface BoundaryVault {
	credentials: BoundaryCredential[];
	vault_ready: boolean;
	active_key_id: string | null;
}

interface BoundaryHost {
	site_id: string;
	host_name: string;
	online_at?: unknown;
}

interface BoundaryClientSession {
	connection_id: string;
	site_id: string;
}

export interface BoundaryInputs {
	mcpServers: BoundaryMcpServer[] | null;
	bindings: BoundaryBinding[] | null;
	vault: BoundaryVault | null;
	hosts: BoundaryHost[] | null;
	clientSessions?: BoundaryClientSession[] | null;
}

interface Landmark {
	id: string;
	zone: ZoneId;
	label: string;
	/** Aggregate count; null when the backing source is unavailable. */
	count: number | null;
	detail: string;
	status: LandmarkStatus;
	section: BoundarySection;
}

export interface Zone {
	id: ZoneId;
	label: string;
	section: BoundarySection;
	landmarks: Landmark[];
}

export const SECTION_HASH: Record<BoundarySection, string> = {
	mcp: "#/interchanges",
	connectors: "#/interchanges/connectors",
	credentials: "#/interchanges/credentials",
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function gatewayLandmarks(inputs: BoundaryInputs): Landmark[] {
	const { bindings, mcpServers } = inputs;
	const connectors = bindings ? new Set(bindings.map((b) => b.server_name)) : null;
	const remote = mcpServers ? mcpServers.filter((s) => s.source === "cluster") : null;
	const local = mcpServers
		? mcpServers.filter((s) => s.source !== "cluster" && s.source !== "bms")
		: null;
	const tools = (list: BoundaryMcpServer[]) =>
		list.reduce((sum, s) => sum + (Array.isArray(s.tools) ? s.tools.length : 0), 0);
	const divergent = (list: BoundaryMcpServer[]) =>
		list.filter((s) => Array.isArray(s.divergence) && s.divergence.length > 0).length;
	const mcpStatus = (list: BoundaryMcpServer[] | null): LandmarkStatus => {
		if (!list) return "unknown";
		if (divergent(list) > 0) return "warn";
		return list.length > 0 ? "ok" : "idle";
	};
	const mcpDetail = (list: BoundaryMcpServer[] | null): string => {
		if (!list) return "unavailable";
		const d = divergent(list);
		const base = plural(tools(list), "tool");
		return d > 0 ? `${base} · ${d} divergent` : base;
	};
	return [
		{
			id: "platform-connectors",
			zone: "gateways",
			label: "Platform connectors",
			count: connectors ? connectors.size : null,
			detail: bindings ? plural(bindings.length, "binding") : "unavailable",
			status: !bindings ? "unknown" : bindings.length > 0 ? "ok" : "idle",
			section: "connectors",
		},
		{
			id: "remote-mcp",
			zone: "gateways",
			label: "Remote MCP servers",
			count: remote ? remote.length : null,
			detail: mcpDetail(remote),
			status: mcpStatus(remote),
			section: "mcp",
		},
		{
			id: "local-mcp",
			zone: "gateways",
			label: "Host MCP servers",
			count: local ? local.length : null,
			detail: mcpDetail(local),
			status: mcpStatus(local),
			section: "mcp",
		},
	];
}

function vaultLandmarks(vault: BoundaryVault | null): Landmark[] {
	const creds = vault?.credentials ?? null;
	const failing = creds ? creds.filter((c) => c.status && c.status !== "active").length : 0;
	const owners = creds
		? new Set(creds.map((c) => c.refresh_owner).filter((o): o is string => !!o))
		: null;
	const oauth = creds ? creds.filter((c) => c.kind === "oauth_bundle").length : 0;
	return [
		{
			id: "credential-store",
			zone: "vault",
			label: "Encrypted credentials",
			count: creds ? creds.length : null,
			detail: !creds ? "unavailable" : failing > 0 ? `${failing} need attention` : "replicated",
			status: !creds ? "unknown" : failing > 0 ? "warn" : creds.length > 0 ? "ok" : "idle",
			section: "credentials",
		},
		{
			id: "vault-key",
			zone: "vault",
			label: "Vault key",
			count: vault ? (vault.active_key_id ? 1 : 0) : null,
			detail: !vault
				? "unavailable"
				: !vault.vault_ready
					? "locked on this host"
					: vault.active_key_id
						? `active ${vault.active_key_id.slice(0, 11)}`
						: "no active key",
			status: !vault ? "unknown" : vault.vault_ready && vault.active_key_id ? "ok" : "warn",
			section: "credentials",
		},
		{
			id: "refresh-owners",
			zone: "vault",
			label: "OAuth refresh owners",
			count: owners ? owners.size : null,
			detail: creds ? plural(oauth, "OAuth credential") : "unavailable",
			status: !owners ? "unknown" : owners.size > 0 ? "ok" : "idle",
			section: "credentials",
		},
	];
}

function executionLandmarks(
	hosts: BoundaryHost[] | null,
	mcpServers: BoundaryMcpServer[] | null,
	clientSessions: BoundaryClientSession[] | null | undefined,
): Landmark[] {
	const online = hosts ? hosts.filter((h) => h.online_at != null).length : 0;
	const bmsMcp = mcpServers ? mcpServers.filter((s) => s.source === "bms") : null;
	const bmsTools = bmsMcp
		? bmsMcp.reduce((sum, s) => sum + (Array.isArray(s.tools) ? s.tools.length : 0), 0)
		: 0;
	const sessions = clientSessions ?? null;
	const sessionCount = sessions ? new Set(sessions.map((s) => s.connection_id)).size : null;
	const sessionHosts = sessions ? new Set(sessions.map((s) => s.site_id)).size : 0;
	return [
		{
			id: "boundless-sandboxes",
			zone: "execution",
			label: "boundless OS sandboxes",
			count: sessionCount,
			detail:
				sessionCount === null
					? "unavailable"
					: sessionCount === 0
						? "none attached"
						: `across ${plural(sessionHosts, "host")}`,
			status: sessionCount === null ? "unknown" : sessionCount > 0 ? "ok" : "idle",
			section: "mcp",
		},
		{
			id: "bms-jails",
			zone: "execution",
			label: "BMS jails",
			count: hosts ? hosts.length : null,
			detail: hosts ? `${online} online` : "unavailable",
			status: !hosts ? "unknown" : hosts.length > 0 ? "ok" : "idle",
			section: "mcp",
		},
		{
			id: "bms-mcp",
			zone: "execution",
			label: "Jailed MCP servers",
			count: bmsMcp ? bmsMcp.length : null,
			detail: bmsMcp
				? bmsMcp.length > 0
					? plural(bmsTools, "tool")
					: "none installed"
				: "unavailable",
			status: !bmsMcp ? "unknown" : bmsMcp.length > 0 ? "ok" : "idle",
			section: "mcp",
		},
	];
}

/** Aggregate live MCP, connector, credential, and host state into three zones. */
export function buildBoundaryZones(inputs: BoundaryInputs): Zone[] {
	return [
		{
			id: "gateways",
			label: "External Gateways",
			section: "connectors",
			landmarks: gatewayLandmarks(inputs),
		},
		{
			id: "vault",
			label: "Vault & Policy Gate",
			section: "credentials",
			landmarks: vaultLandmarks(inputs.vault),
		},
		{
			id: "execution",
			label: "Execution Zones",
			section: "mcp",
			landmarks: executionLandmarks(inputs.hosts, inputs.mcpServers, inputs.clientSessions),
		},
	];
}

interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

interface BoundaryConduit {
	id: ConduitId;
	d: string;
	label: string;
	labelX: number;
	labelY: number;
}

export interface BoundaryLayout {
	width: number;
	height: number;
	zones: Map<ZoneId, Box>;
	landmarks: Map<string, Box>;
	conduits: BoundaryConduit[];
}

/** Landmark height in viewBox units; the narrow layout renders 1:1, so >= 44px taps. */
export const LANDMARK_H = 52;
const HEADER_H = 42;
const GAP = 10;
const PAD = 12;
const WIDE_TOP = 44;

/**
 * Wide: three columns joined by horizontal conduits. Narrow (< 640px): the
 * same zones stacked top to bottom at a 360-unit width with vertical conduits.
 */
export function layoutBoundary(zones: Zone[], narrow: boolean): BoundaryLayout {
	const zoneBoxes = new Map<ZoneId, Box>();
	const landmarkBoxes = new Map<string, Box>();
	const tallest = Math.max(1, ...zones.map((z) => z.landmarks.length));
	const zoneH = (n: number) => HEADER_H + n * (LANDMARK_H + GAP) + PAD - GAP + PAD;
	const f = (v: number) => Math.round(v * 10) / 10;

	if (narrow) {
		const width = 360;
		const zoneW = width - 2 * PAD;
		const stride = 36;
		let y = PAD;
		for (const z of zones) {
			const h = zoneH(z.landmarks.length);
			zoneBoxes.set(z.id, { x: PAD, y, w: zoneW, h });
			z.landmarks.forEach((l, i) => {
				landmarkBoxes.set(l.id, {
					x: PAD * 2,
					y: y + HEADER_H + i * (LANDMARK_H + GAP),
					w: zoneW - PAD * 2,
					h: LANDMARK_H,
				});
			});
			y += h + stride;
		}
		const conduits: BoundaryConduit[] = [];
		const pairs: Array<[ConduitId, ZoneId, ZoneId, number, string]> = [
			["gateways-vault", "gateways", "vault", width / 2, "AUTH / TOKENS"],
			["vault-execution", "vault", "execution", width / 2, "SCOPED INJECT"],
		];
		for (const [id, a, b, x, label] of pairs) {
			const ba = zoneBoxes.get(a);
			const bb = zoneBoxes.get(b);
			if (ba && bb) {
				conduits.push({
					id,
					d: `M ${f(x)} ${f(ba.y + ba.h)} L ${f(x)} ${f(bb.y)}`,
					label,
					labelX: f(x),
					labelY: f((ba.y + ba.h + bb.y) / 2),
				});
			}
		}
		const ga = zoneBoxes.get("gateways");
		const ex = zoneBoxes.get("execution");
		if (ga && ex) {
			// Direct MCP lane bypasses the vault along the right margin.
			const rx = width - 4;
			conduits.push({
				id: "gateways-execution",
				d: `M ${f(ga.x + ga.w)} ${f(ga.y + ga.h / 2)} L ${f(rx)} ${f(ga.y + ga.h / 2)} L ${f(rx)} ${f(ex.y + ex.h / 2)} L ${f(ex.x + ex.w)} ${f(ex.y + ex.h / 2)}`,
				label: "DIRECT MCP",
				labelX: f(rx),
				labelY: f((ga.y + ga.h / 2 + ex.y + ex.h / 2) / 2),
			});
		}
		return {
			width,
			height: Math.max(PAD * 2, y - stride + PAD),
			zones: zoneBoxes,
			landmarks: landmarkBoxes,
			conduits,
		};
	}

	const width = 1040;
	const colGap = 108;
	const zoneW = (width - 2 * PAD - colGap * (zones.length - 1)) / Math.max(1, zones.length);
	const h = zoneH(tallest);
	zones.forEach((z, i) => {
		const x = PAD + i * (zoneW + colGap);
		zoneBoxes.set(z.id, { x, y: WIDE_TOP, w: zoneW, h });
		z.landmarks.forEach((l, j) => {
			landmarkBoxes.set(l.id, {
				x: x + PAD,
				y: WIDE_TOP + HEADER_H + j * (LANDMARK_H + GAP),
				w: zoneW - PAD * 2,
				h: LANDMARK_H,
			});
		});
	});
	const conduits: BoundaryConduit[] = [];
	const midY = WIDE_TOP + h / 2;
	const ga = zoneBoxes.get("gateways");
	const va = zoneBoxes.get("vault");
	const ex = zoneBoxes.get("execution");
	if (ga && va) {
		const x1 = ga.x + ga.w;
		const x2 = va.x;
		conduits.push({
			id: "gateways-vault",
			d: `M ${f(x1)} ${f(midY)} L ${f(x2)} ${f(midY)}`,
			label: "AUTH / TOKENS",
			labelX: f((x1 + x2) / 2),
			labelY: f(midY - 12),
		});
	}
	if (va && ex) {
		const x1 = va.x + va.w;
		const x2 = ex.x;
		conduits.push({
			id: "vault-execution",
			d: `M ${f(x1)} ${f(midY)} L ${f(x2)} ${f(midY)}`,
			label: "SCOPED INJECT",
			labelX: f((x1 + x2) / 2),
			labelY: f(midY - 12),
		});
	}
	if (ga && ex) {
		// The MCP call lane arcs cleanly over the vault inside the viewBox headroom.
		const top = WIDE_TOP;
		conduits.push({
			id: "gateways-execution",
			d: `M ${f(ga.x + ga.w / 2)} ${f(top)} Q ${f(width / 2)} ${f(-8)} ${f(ex.x + ex.w / 2)} ${f(top)}`,
			label: "DIRECT MCP TOOL CALLS",
			labelX: f(width / 2),
			labelY: 16,
		});
	}
	return {
		width,
		height: WIDE_TOP + h + PAD,
		zones: zoneBoxes,
		landmarks: landmarkBoxes,
		conduits,
	};
}

export type PulseKind = "mcp-call" | "oauth";

export const PULSE_CONDUITS: Record<PulseKind, ConduitId[]> = {
	"mcp-call": ["gateways-execution"],
	oauth: ["gateways-vault", "vault-execution"],
};

/**
 * Classify a WS event into a conduit pulse. OAuth challenge updates pulse the
 * vault lanes; a `tool_call` message naming a known MCP server pulses the MCP
 * lane. Everything else is ignored.
 */
export function classifyPulse(
	type: string,
	data: unknown,
	mcpServerNames: ReadonlySet<string>,
): PulseKind | null {
	if (type === "mcp_challenges:updated") return "oauth";
	if (type !== "message:created" || !data || typeof data !== "object") return null;
	const msg = data as { role?: unknown; tool_name?: unknown; content?: unknown };
	if (msg.role !== "tool_call") return null;
	const names: string[] = [];
	if (typeof msg.tool_name === "string") names.push(msg.tool_name);
	if (typeof msg.content === "string") {
		try {
			const parsed: unknown = JSON.parse(msg.content);
			const blocks = Array.isArray(parsed) ? parsed : [parsed];
			for (const b of blocks) {
				if (b && typeof b === "object" && typeof (b as { name?: unknown }).name === "string") {
					names.push((b as { name: string }).name);
				}
			}
		} catch {
			// Non-JSON tool_call content carries no tool names to match.
		}
	}
	return names.some((n) => mcpServerNames.has(n)) ? "mcp-call" : null;
}

/** Number of credentials whose `last_refreshed_at` advanced between two polls. */
export function countRefreshes(
	prev: BoundaryCredential[] | null,
	next: BoundaryCredential[] | null,
): number {
	if (!prev || !next) return 0;
	const before = new Map(prev.map((c) => [c.id, c.last_refreshed_at ?? null] as const));
	let n = 0;
	for (const c of next) {
		const was = before.get(c.id);
		if (was === undefined) continue;
		const now = c.last_refreshed_at ?? null;
		if (now && now !== was) n++;
	}
	return n;
}
