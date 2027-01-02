// @ts-check
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import { sidebar } from "./src/sidebar";

// Deployed as a GitHub Pages *project site* at
// https://bound-agents.github.io/bound/ — so the base path is the repo name.
// Astro bakes `base` into every asset/link URL at build time; if the repo
// slug ever changes, update `site` + `base` together here.
export default defineConfig({
	site: "https://bound-agents.github.io",
	base: "/bound/",
	redirects: {
		"/guides/quick-start": "/bound/getting-started/quick-start/",
		"/concepts/web-ui": "/bound/interfaces/web-ui/",
		"/guides/boundless": "/bound/interfaces/boundless/",
		"/guides/acp-editor": "/bound/interfaces/acp-editor/",
		"/guides/mcp-servers": "/bound/integrations/mcp-servers/",
		"/guides/webhooks": "/bound/integrations/webhooks/",
		"/guides/rss-feeds": "/bound/integrations/rss-feeds/",
		"/guides/manage-skills": "/bound/integrations/skills/",
		"/guides/run-as-service": "/bound/operations/run-as-service/",
		"/guides/multi-host": "/bound/operations/multi-host/",
		"/guides/cli-operations": "/bound/operations/cli/",
		"/guides/orchestrate-with-yard":
			"/bound/concepts/auxiliary-agents/#work-orchestration-with-yards",
		"/concepts/yards": "/bound/concepts/auxiliary-agents/#work-orchestration-with-yards",
		"/concepts/work-lifecycle": "/bound/concepts/agent-system/",
		"/concepts/sandbox": "/bound/concepts/security-boundaries/",
		"/concepts/skills": "/bound/integrations/skills/",
		"/reference/architecture": "/bound/concepts/system-model/",
	},
	integrations: [
		starlight({
			title: "Bound",
			logo: {
				src: "./src/assets/bound-mark.svg",
				alt: "",
			},
			description:
				"A self-contained personal cloud for your agent: replicated memory, encrypted secrets, routed models, and isolated compute across your machines.",
			customCss: ["./src/styles/theme.css"],
			head: [
				{
					tag: "link",
					attrs: {
						rel: "preconnect",
						href: "https://fonts.googleapis.com",
					},
				},
				{
					tag: "link",
					attrs: {
						rel: "preconnect",
						href: "https://fonts.gstatic.com",
						crossorigin: "",
					},
				},
				{
					tag: "link",
					attrs: {
						rel: "stylesheet",
						href: "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap",
					},
				},
			],
			social: [
				{
					icon: "github",
					label: "GitHub",
					href: "https://github.com/bound-agents/bound",
				},
			],
			sidebar,
			editLink: {
				baseUrl: "https://github.com/bound-agents/bound/edit/main/packages/docs/",
			},
		}),
	],
});
