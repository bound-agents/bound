interface InstallTab {
	id: string;
	label: string;
	command: string;
	note: string;
}

interface MeshSpokeFixture {
	id: string;
	name: string;
	role: string;
	status: "online" | "degraded" | "offline";
	health: "healthy" | "degraded" | "unreachable";
	capabilities: string[];
	angleDeg: number;
}

interface MeshFixture {
	hub: {
		name: string;
		version: string;
		cipher: string;
		identity: string;
	};
	spokes: MeshSpokeFixture[];
}

interface ContextSectionFixture {
	name: string;
	tokens: number;
	colorVar: string;
	role: string;
	cached: boolean;
}

interface ContextBreakpointFixture {
	kind: "system" | "message";
	positionTokens: number;
	label: string;
	state: "hit" | "write";
}

interface ContextFixture {
	threadLabel: string;
	model: string;
	contextWindow: number;
	cacheHitRate: string;
	sections: ContextSectionFixture[];
	breakpoints: ContextBreakpointFixture[];
}

interface SurfaceFixture {
	id: "tui" | "web" | "chat";
	kicker: string;
	title: string;
	host: string;
	status: string;
	lines: Array<{ prefix?: string; text: string; tone?: "ink" | "muted" | "accent" | "ok" }>;
}

export const INSTALL_TABS: InstallTab[] = [
	{
		id: "macos",
		label: "macOS",
		command:
			"curl -fLo bound https://github.com/bound-agents/bound/releases/latest/download/bound-darwin-arm64 && chmod +x bound",
		note: "Apple Silicon binary. Then run ./bound init --ollama && ./bound start.",
	},
	{
		id: "linux",
		label: "Linux",
		command:
			"curl -fLo bound https://github.com/bound-agents/bound/releases/latest/download/bound-linux-amd64 && chmod +x bound",
		note: "x86_64 binary (use bound-linux-arm64 on arm64). Then run ./bound init --ollama && ./bound start.",
	},
	{
		id: "docker",
		label: "Docker",
		command: "docker pull ghcr.io/bound-agents/bound:latest",
		note: "Multi-arch linux/amd64 and linux/arm64 image for always-on hubs and spokes.",
	},
];

export const MESH_FIXTURE: MeshFixture = {
	hub: {
		name: "cloud-hub",
		version: "v0.0.290",
		cipher: "XChaCha20-Poly1305",
		identity: "ML-KEM-1024 · ML-DSA-87",
	},
	spokes: [
		{
			id: "laptop",
			name: "laptop",
			role: "Workspace spoke",
			status: "online",
			health: "healthy",
			capabilities: ["boundless TUI", "Seatbelt sandbox", "MCP tools"],
			angleDeg: -145,
		},
		{
			id: "gpu-box",
			name: "gpu-box",
			role: "Inference spoke",
			status: "online",
			health: "healthy",
			capabilities: ["Ollama local", "Cloud routes", "Vault secrets"],
			angleDeg: -35,
		},
		{
			id: "home-box",
			name: "home-box",
			role: "Always-on spoke",
			status: "online",
			health: "healthy",
			capabilities: ["Discord + Telegram", "Cron scheduler", "RSS + webhooks"],
			angleDeg: 90,
		},
	],
};

export const CONTEXT_FIXTURE: ContextFixture = {
	threadLabel: "deploy-api-v2",
	model: "claude-sonnet-4-6",
	contextWindow: 200_000,
	cacheHitRate: "92.4%",
	sections: [
		{
			name: "system",
			tokens: 8_400,
			colorVar: "var(--bound-ink)",
			role: "Persona, orientation, DB schema",
			cached: true,
		},
		{
			name: "volatile-prefix",
			tokens: 14_200,
			colorVar: "var(--bound-accent-2)",
			role: "Pinned rules, summaries, archive titles",
			cached: true,
		},
		{
			name: "tools",
			tokens: 9_600,
			colorVar: "var(--bound-line-y)",
			role: "Native tools + scoped MCP schemas",
			cached: true,
		},
		{
			name: "middle-digest",
			tokens: 4_120,
			colorVar: "var(--bound-ink-3)",
			role: "Folded older tool cycles",
			cached: true,
		},
		{
			name: "history",
			tokens: 46_800,
			colorVar: "var(--bound-line-m)",
			role: "Recent turns at full resolution",
			cached: true,
		},
		{
			name: "volatile-tail",
			tokens: 3_300,
			colorVar: "var(--bound-line-n)",
			role: "Live state, turn-matched memory",
			cached: false,
		},
	],
	breakpoints: [
		{
			kind: "system",
			positionTokens: 22_600,
			label: "↑ 22.6k",
			state: "hit",
		},
		{
			kind: "message",
			positionTokens: 83_120,
			label: "↑ 83.1k",
			state: "hit",
		},
	],
};

export const SURFACES_FIXTURE: {
	threadId: string;
	threadTitle: string;
	surfaces: SurfaceFixture[];
} = {
	threadId: "thr_9c4e2a1f",
	threadTitle: "deploy-api-v2",
	surfaces: [
		{
			id: "tui",
			kicker: "Terminal client",
			title: "boundless",
			host: "laptop · ~/src/api",
			status: "SANDBOX: SEATBELT",
			lines: [
				{ prefix: "$", text: "boundless --attach thr_9c4e2a1f", tone: "muted" },
				{ prefix: "edit", text: "src/routes/health.ts (+14 -3)", tone: "ink" },
				{ prefix: "bash", text: "bun test packages/api  -> 42 pass", tone: "ok" },
				{ prefix: "note", text: "Queued staging deploy on cloud-hub", tone: "accent" },
			],
		},
		{
			id: "web",
			kicker: "Web UI",
			title: "Line view",
			host: "localhost:3001/#/line/thr_9c4e2a1f",
			status: "SYNCED · 3 HOSTS",
			lines: [
				{ prefix: "yard", text: "3/3 stages complete (18.4s)", tone: "ok" },
				{ prefix: "ctx", text: "86.4k / 200k tok · 92.4% cache hit", tone: "muted" },
				{ prefix: "mem", text: "Saved deploy:api-v2:canary-ok", tone: "ink" },
				{ prefix: "route", text: "claude-sonnet-4-6 via gpu-box", tone: "accent" },
			],
		},
		{
			id: "chat",
			kicker: "Chat connector",
			title: "Discord / Telegram",
			host: "#ops · home-box leader",
			status: "LIVE CONTINUITY",
			lines: [
				{ prefix: "bound", text: "api-v2 passed 42 tests on laptop.", tone: "ink" },
				{ prefix: "bound", text: "Canary is green; ready to promote?", tone: "ok" },
				{ prefix: "user", text: "Promote and watch error rate 15m.", tone: "muted" },
				{ prefix: "task", text: "Scheduled follow-up check (+15m)", tone: "accent" },
			],
		},
	],
};

type RoutingState = "healthy" | "degraded" | "drained" | "offline";

interface RoutingRouteFixture {
	id: string;
	priority: number;
	label: string;
	shortLabel: string;
	state: RoutingState;
	chosen: boolean;
	bypassed: boolean;
}

interface RoutingModelFixture {
	id: string;
	displayName: string;
	failover: boolean;
	routes: RoutingRouteFixture[];
}

export const ROUTING_FIXTURE: {
	models: RoutingModelFixture[];
} = {
	models: [
		{
			id: "claude-sonnet-4-6",
			displayName: "claude-sonnet-4-6",
			failover: true,
			routes: [
				{
					id: "gpu-box:bedrock:claude-sonnet-4-6",
					priority: 1,
					label: "bedrock:claude-sonnet-4-6 on gpu-box",
					shortLabel: "bedrock on gpu-box",
					state: "drained",
					chosen: false,
					bypassed: true,
				},
				{
					id: "cloud-hub:anthropic:claude-sonnet-4-6",
					priority: 2,
					label: "anthropic:claude-sonnet-4-6 on cloud-hub",
					shortLabel: "anthropic on cloud-hub",
					state: "healthy",
					chosen: true,
					bypassed: false,
				},
				{
					id: "laptop:copilot:claude-sonnet-4-6",
					priority: 3,
					label: "copilot:claude-sonnet-4-6 on laptop",
					shortLabel: "copilot on laptop",
					state: "healthy",
					chosen: false,
					bypassed: false,
				},
			],
		},
		{
			id: "qwen3-coder-30b",
			displayName: "qwen3-coder-30b",
			failover: false,
			routes: [
				{
					id: "gpu-box:ollama:qwen3-coder-30b",
					priority: 1,
					label: "ollama:qwen3-coder-30b on gpu-box",
					shortLabel: "ollama on gpu-box",
					state: "healthy",
					chosen: true,
					bypassed: false,
				},
				{
					id: "cloud-hub:bedrock:qwen3-coder-30b",
					priority: 2,
					label: "bedrock:qwen3-coder-30b on cloud-hub",
					shortLabel: "bedrock on cloud-hub",
					state: "degraded",
					chosen: false,
					bypassed: false,
				},
				{
					id: "laptop:ollama:qwen3-coder-30b",
					priority: 3,
					label: "ollama:qwen3-coder-30b on laptop",
					shortLabel: "ollama on laptop",
					state: "offline",
					chosen: false,
					bypassed: false,
				},
			],
		},
	],
};

interface InterchangeLandmarkFixture {
	id: string;
	label: string;
	detail: string;
	count: number;
	status: "ok" | "warn" | "idle";
}

interface InterchangeZoneFixture {
	id: "gateways" | "vault" | "execution";
	label: string;
	highlight?: boolean;
	landmarks: InterchangeLandmarkFixture[];
}

export const INTERCHANGES_FIXTURE: {
	cipher: string;
	zones: InterchangeZoneFixture[];
} = {
	cipher: "XChaCha20-Poly1305 vault",
	zones: [
		{
			id: "gateways",
			label: "External Gateways",
			landmarks: [
				{
					id: "platform-connectors",
					label: "Platform connectors",
					detail: "4 bindings",
					count: 2,
					status: "ok",
				},
				{
					id: "remote-mcp",
					label: "Remote MCP servers",
					detail: "18 tools",
					count: 3,
					status: "ok",
				},
				{
					id: "local-mcp",
					label: "Host MCP servers",
					detail: "11 tools",
					count: 2,
					status: "ok",
				},
			],
		},
		{
			id: "vault",
			label: "Vault & Policy Gate",
			highlight: true,
			landmarks: [
				{
					id: "credential-store",
					label: "Encrypted credentials",
					detail: "replicated",
					count: 5,
					status: "ok",
				},
				{
					id: "vault-key",
					label: "Vault key",
					detail: "active vk_8a4c9f2b",
					count: 1,
					status: "ok",
				},
				{
					id: "refresh-owners",
					label: "OAuth refresh owners",
					detail: "3 OAuth credentials",
					count: 2,
					status: "ok",
				},
			],
		},
		{
			id: "execution",
			label: "Execution Zones",
			landmarks: [
				{
					id: "boundless-sandboxes",
					label: "boundless OS sandboxes",
					detail: "across 2 hosts",
					count: 3,
					status: "ok",
				},
				{
					id: "bms-jails",
					label: "BMS jails",
					detail: "3 online",
					count: 3,
					status: "ok",
				},
			],
		},
	],
};

interface YardStepFixture {
	id: string;
	kind: "tool" | "aux" | "infer";
	name: string;
	meta: string;
	duration: string;
	status: "ok" | "running";
}

export const YARD_FIXTURE: {
	traceId: string;
	elapsed: string;
	settledCount: number;
	totalCount: number;
	lead: YardStepFixture;
	parallel: {
		label: string;
		lanes: YardStepFixture[];
	};
	synthesis: YardStepFixture;
	tail: YardStepFixture;
} = {
	traceId: "7a4f9c12",
	elapsed: "10.1s",
	settledCount: 6,
	totalCount: 6,
	lead: {
		id: "enum",
		kind: "tool",
		name: "list packages",
		meta: "tool",
		duration: "0.4s",
		status: "ok",
	},
	parallel: {
		label: "all ×3",
		lanes: [
			{
				id: "lane-core",
				kind: "aux",
				name: "scout · core",
				meta: "aux",
				duration: "4.2s",
				status: "ok",
			},
			{
				id: "lane-sync",
				kind: "aux",
				name: "scout · sync",
				meta: "aux",
				duration: "5.8s",
				status: "ok",
			},
			{
				id: "lane-web",
				kind: "aux",
				name: "scout · web",
				meta: "aux",
				duration: "6.4s",
				status: "ok",
			},
		],
	},
	synthesis: {
		id: "synth",
		kind: "infer",
		name: "synthesize plan",
		meta: "infer",
		duration: "2.9s",
		status: "ok",
	},
	tail: {
		id: "verify",
		kind: "tool",
		name: "verify checks",
		meta: "tool",
		duration: "0.4s",
		status: "ok",
	},
};

interface MemoryClusterFixture {
	id: string;
	label: string;
	count: number;
	tierMix: { summary: number; default: number; detail: number };
	col: number;
	row: number;
	focused?: boolean;
}

interface MemoryInterchangeFixture {
	a: string;
	b: string;
	weight: number;
	relation: string;
}

interface MemoryEgoNodeFixture {
	key: string;
	shortLabel: string;
	tier: "pinned" | "summary" | "default" | "detail";
	colorVar: string;
	relation?: string;
	angleDeg?: number;
}

export const MEMORY_FIXTURE: {
	totalMemories: number;
	totalEdges: number;
	pinnedCap: number;
	pinned: Array<{ key: string; colorVar: string }>;
	clusters: MemoryClusterFixture[];
	interchanges: MemoryInterchangeFixture[];
	micro: {
		clusterLabel: string;
		clusterCount: number;
		center: MemoryEgoNodeFixture;
		neighbors: MemoryEgoNodeFixture[];
		extraEdge: [number, number];
	};
} = {
	totalMemories: 142,
	totalEdges: 218,
	pinnedCap: 10,
	pinned: [
		{ key: "rule:verify-before-deploy", colorVar: "var(--bound-line-m)" },
		{ key: "rule:kysely-reads-only", colorVar: "var(--bound-line-t)" },
		{ key: "ops:hub-url-production", colorVar: "var(--bound-line-c)" },
		{ key: "user:tz-utc-preferred", colorVar: "var(--bound-line-n)" },
	],
	clusters: [
		{
			id: "deploy",
			label: "deploy",
			count: 28,
			tierMix: { summary: 5, default: 13, detail: 10 },
			col: 0,
			row: 0,
			focused: true,
		},
		{
			id: "routing",
			label: "routing",
			count: 22,
			tierMix: { summary: 4, default: 10, detail: 8 },
			col: 1,
			row: 0,
		},
		{
			id: "sync",
			label: "sync",
			count: 31,
			tierMix: { summary: 6, default: 14, detail: 11 },
			col: 2,
			row: 0,
		},
		{
			id: "auth",
			label: "auth",
			count: 19,
			tierMix: { summary: 3, default: 9, detail: 7 },
			col: 0,
			row: 1,
		},
		{
			id: "tools",
			label: "tools",
			count: 24,
			tierMix: { summary: 4, default: 12, detail: 8 },
			col: 1,
			row: 1,
		},
		{
			id: "infra",
			label: "infra",
			count: 14,
			tierMix: { summary: 2, default: 7, detail: 5 },
			col: 2,
			row: 1,
		},
	],
	interchanges: [
		{ a: "deploy", b: "routing", weight: 14, relation: "uses" },
		{ a: "deploy", b: "auth", weight: 11, relation: "depends_on" },
		{ a: "routing", b: "sync", weight: 9, relation: "relates_to" },
		{ a: "auth", b: "tools", weight: 8, relation: "enables" },
		{ a: "sync", b: "infra", weight: 12, relation: "depends_on" },
		{ a: "tools", b: "infra", weight: 6, relation: "uses" },
	],
	micro: {
		clusterLabel: "deploy",
		clusterCount: 28,
		center: {
			key: "deploy:api-v2:canary",
			shortLabel: "deploy:api-v2:canary",
			tier: "summary",
			colorVar: "var(--bound-line-m)",
		},
		neighbors: [
			{
				key: "deploy:api-v2:rollback",
				shortLabel: "api-v2:rollback",
				tier: "default",
				colorVar: "var(--bound-line-m)",
				relation: "supersedes",
				angleDeg: -90,
			},
			{
				key: "routing:sonnet-failover",
				shortLabel: "routing:failover",
				tier: "summary",
				colorVar: "var(--bound-line-t)",
				relation: "uses",
				angleDeg: -18,
			},
			{
				key: "sync:outbox-watermark",
				shortLabel: "sync:watermark",
				tier: "detail",
				colorVar: "var(--bound-line-c)",
				relation: "depends_on",
				angleDeg: 54,
			},
			{
				key: "auth:vault-key-rotation",
				shortLabel: "auth:vault-key",
				tier: "pinned",
				colorVar: "var(--bound-accent)",
				relation: "depends_on",
				angleDeg: 126,
			},
			{
				key: "infra:cloud-hub-tls",
				shortLabel: "infra:hub-tls",
				tier: "default",
				colorVar: "var(--bound-line-n)",
				relation: "relates_to",
				angleDeg: 198,
			},
		],
		extraEdge: [1, 2],
	},
};

interface SignalFlowNodeFixture {
	id: "cron" | "webhooks" | "rss" | "connectors" | "prechecks" | "direct" | "firing";
	label: string;
	meta: string;
	extraMeta?: string;
	pulses: number;
	status: "recent" | "ok" | "warn" | "idle";
	navigable: boolean;
	arrow?: "›" | "↗";
}

interface SignalFlowEdgeFixture {
	from: SignalFlowNodeFixture["id"];
	to: SignalFlowNodeFixture["id"];
	dashed?: boolean;
	active?: boolean;
}

export const SIGNAL_FLOW_FIXTURE: {
	summary: string;
	pillText: string;
	pillTone: "recent" | "ok" | "idle";
	sources: SignalFlowNodeFixture[];
	filters: SignalFlowNodeFixture[];
	firing: SignalFlowNodeFixture;
	edges: SignalFlowEdgeFixture[];
} = {
	summary: "11 active · 9 tasks · 6 threads",
	pillText: "3 recent · 15m",
	pillTone: "recent",
	sources: [
		{
			id: "cron",
			label: "Cron & timers",
			meta: "4 active",
			pulses: 1,
			status: "recent",
			navigable: true,
			arrow: "›",
		},
		{
			id: "webhooks",
			label: "Webhooks",
			meta: "3 active",
			pulses: 2,
			status: "recent",
			navigable: true,
			arrow: "›",
		},
		{
			id: "rss",
			label: "RSS feeds",
			meta: "2 active",
			pulses: 0,
			status: "ok",
			navigable: true,
			arrow: "›",
		},
		{
			id: "connectors",
			label: "Connectors",
			meta: "1 active",
			pulses: 0,
			status: "ok",
			navigable: true,
			arrow: "↗",
		},
	],
	filters: [
		{
			id: "prechecks",
			label: "Scheduled pre-checks",
			meta: "1 active · 1 paused",
			pulses: 1,
			status: "recent",
			navigable: true,
			arrow: "›",
		},
		{
			id: "direct",
			label: "Pass-through",
			meta: "10 active",
			pulses: 2,
			status: "recent",
			navigable: false,
		},
	],
	firing: {
		id: "firing",
		label: "Firing lines",
		meta: "6 threads · 9 tasks",
		extraMeta: "1 running now",
		pulses: 3,
		status: "recent",
		navigable: false,
	},
	edges: [
		{ from: "cron", to: "prechecks", dashed: true, active: true },
		{ from: "cron", to: "direct" },
		{ from: "webhooks", to: "direct", active: true },
		{ from: "rss", to: "direct" },
		{ from: "connectors", to: "direct" },
		{ from: "prechecks", to: "firing", active: true },
		{ from: "direct", to: "firing", active: true },
	],
};
