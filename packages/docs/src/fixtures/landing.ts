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
