export type SidebarItem =
	{ label: string; slug: string } | { label: string; autogenerate: { directory: string } };

export interface SidebarGroup {
	label: string;
	items: SidebarItem[];
}

export const sidebar: SidebarGroup[] = [
	{
		label: "Get started",
		items: [
			{ label: "Introduction", slug: "index" },
			{ label: "Quick start", slug: "getting-started/quick-start" },
			{ label: "Model providers", slug: "getting-started/model-providers" },
			{ label: "How Bound fits together", slug: "concepts/system-model" },
		],
	},
	{
		label: "Interfaces",
		items: [
			{ label: "Web UI", slug: "interfaces/web-ui" },
			{ label: "Terminal client (boundless)", slug: "interfaces/boundless" },
			{ label: "Connect an ACP editor", slug: "interfaces/acp-editor" },
			{ label: "Connect Discord", slug: "interfaces/discord" },
		],
	},
	{
		label: "Integrations",
		items: [
			{ label: "Connect MCP servers", slug: "integrations/mcp-servers" },
			{ label: "Create a webhook", slug: "integrations/webhooks" },
			{ label: "Add an RSS feed", slug: "integrations/rss-feeds" },
			{ label: "Manage skills", slug: "integrations/skills" },
		],
	},
	{
		label: "Operations",
		items: [
			{ label: "Run Bound as a service", slug: "operations/run-as-service" },
			{ label: "Configure a multi-host cluster", slug: "operations/multi-host" },
			{ label: "CLI and operations", slug: "operations/cli" },
		],
	},
	{
		label: "Concepts",
		items: [
			{ label: "Agent loop and tools", slug: "concepts/agent-system" },
			{ label: "Auxiliary agents", slug: "concepts/auxiliary-agents" },
			{ label: "Work orchestration with Yards", slug: "concepts/yards" },
			{ label: "Work lifecycle and reliability", slug: "concepts/work-lifecycle" },
			{ label: "Inference and model routing", slug: "concepts/inference" },
			{ label: "Memory and knowledge graph", slug: "concepts/memory" },
			{ label: "Skills and activation", slug: "concepts/skills" },
			{ label: "State, consistency, and multi-host operation", slug: "concepts/sync" },
			{ label: "Sandbox and filesystems", slug: "concepts/sandbox" },
			{ label: "Security and execution boundaries", slug: "concepts/security-boundaries" },
		],
	},
	{
		label: "Reference",
		items: [
			{ label: "Configuration", slug: "reference/configuration" },
			{ label: "boundless client", slug: "reference/boundless" },
			{ label: "Agent tools", slug: "reference/agent-tools" },
			{ label: "HTTP API", slug: "reference/http-api" },
			{ label: "Responses API", slug: "reference/responses-api" },
		],
	},
];
