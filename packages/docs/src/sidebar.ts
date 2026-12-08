export type SidebarItem =
	| { label: string; slug: string }
	| { label: string; link: string }
	| { label: string; autogenerate: { directory: string } };

export interface SidebarGroup {
	label: string;
	items: SidebarItem[];
}

export const sidebar: SidebarGroup[] = [
	{
		label: "Get started",
		items: [
			{ label: "Home", link: "/" },
			{ label: "Quick start", slug: "getting-started/quick-start" },
			{ label: "Model providers", slug: "getting-started/model-providers" },
			{ label: "How Bound fits together", slug: "concepts/system-model" },
		],
	},
	{
		label: "Workflows",
		items: [
			{ label: "Customize persona, memory, and instructions", slug: "workflows/customize-agent" },
			{ label: "Schedule recurring and event-driven tasks", slug: "workflows/scheduled-tasks" },
			{ label: "Use auxiliary agents and Yards", slug: "workflows/auxiliary-agents-and-yards" },
			{
				label: "Manage models, routing, effort, and budgets",
				slug: "workflows/models-and-budgets",
			},
			{
				label: "Control approvals, network egress, and access",
				slug: "workflows/security-and-approvals",
			},
		],
	},
	{
		label: "Interfaces",
		items: [
			{ label: "Web UI", slug: "interfaces/web-ui" },
			{ label: "Terminal client (boundless)", slug: "interfaces/boundless" },
			{ label: "Connect an ACP editor", slug: "interfaces/acp-editor" },
			{ label: "Connect Discord", slug: "interfaces/discord" },
			{ label: "Connect Telegram", slug: "interfaces/telegram" },
		],
	},
	{
		label: "Integrations",
		items: [
			{ label: "Connect MCP servers", slug: "integrations/mcp-servers" },
			{ label: "Create a webhook", slug: "integrations/webhooks" },
			{ label: "Add an RSS feed", slug: "integrations/rss-feeds" },
			{ label: "Create a scheduled pre-check", slug: "integrations/scheduled-checks" },
			{ label: "Manage skills", slug: "integrations/skills" },
		],
	},
	{
		label: "Operations",
		items: [
			{ label: "Run Bound as a service", slug: "operations/run-as-service" },
			{ label: "Run Bound in a container", slug: "operations/run-in-container" },
			{ label: "Configure a multi-host cluster", slug: "operations/multi-host" },
			{ label: "CLI and operations", slug: "operations/cli" },
		],
	},
	{
		label: "Concepts",
		items: [
			{ label: "Agent loop and work lifecycle", slug: "concepts/agent-system" },
			{ label: "Auxiliary agents and Yards", slug: "concepts/auxiliary-agents" },
			{ label: "Inference and model routing", slug: "concepts/inference" },
			{ label: "Memory and knowledge graph", slug: "concepts/memory" },
			{ label: "State, consistency, and multi-host operation", slug: "concepts/sync" },
			{ label: "Security, sandboxes, and filesystems", slug: "concepts/security-boundaries" },
		],
	},
	{
		label: "Reference",
		items: [
			{ label: "Configuration", slug: "reference/configuration" },
			{ label: "boundless client", slug: "reference/boundless" },
			{ label: "Agent tools", slug: "reference/agent-tools" },
			{ label: "MCP feature support", slug: "reference/mcp-support" },
			{ label: "HTTP API", slug: "reference/http-api" },
			{ label: "Responses API", slug: "reference/responses-api" },
		],
	},
];
