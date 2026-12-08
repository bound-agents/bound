import { afterEach, describe, expect, it } from "bun:test";
import type { OAuthLoginSession, OAuthProvidersResponse } from "@bound/client";
import { installDom } from "../harness/dom";

// OAuthProvidersPanel (#329): Settings › Models block that signs declared
// github-copilot / chatgpt-oauth backends in from the web UI.

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

const LIST: OAuthProvidersResponse = {
	available: true,
	providers: [
		{
			id: "copilot",
			provider: "github-copilot",
			authenticated: false,
			loopback: true,
			session: null,
		},
		{
			id: "codex",
			provider: "chatgpt-oauth",
			authenticated: true,
			accountLabel: "kara@example.com",
			expiresAt: "2026-12-03T10:00:00.000Z",
			loopback: true,
			session: null,
		},
	],
};

const pending = (backendId: string, flow: "device_code" | "pkce"): OAuthLoginSession => ({
	sessionId: `s-${backendId}`,
	backendId,
	flow,
	status: "pending",
	startedAt: "2026-12-03T00:00:00.000Z",
});

async function mount(list: OAuthProvidersResponse | null = LIST) {
	dom = installDom();
	if (list) dom.route("GET", "/api/oauth/providers", () => list);
	(dom.window as unknown as { open: () => null }).open = () => null;
	const Panel = (await import("../../components/OAuthProvidersPanel.svelte")).default;
	const mounted = await dom.mount(Panel, {});
	await dom.settle();
	return mounted;
}

const click = async (el: Element | null | undefined) => {
	if (!el) throw new Error("element not found");
	await dom?.fire(el, "click");
};

const buttonByText = (root: Element, text: string) =>
	[...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

describe("OAuthProvidersPanel", () => {
	it("renders nothing when the daemon has no OAuth route", async () => {
		const { target } = await mount(null);
		expect(target.querySelector(".oauth")).toBeNull();
	});

	it("lists declared backends with auth status and sign-in buttons", async () => {
		const { target } = await mount();
		const rows = [...target.querySelectorAll(".provider")];
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain("GitHub Copilot");
		expect(rows[0]?.textContent).toContain("Not signed in");
		expect(buttonByText(rows[0] as Element, "Sign in")).toBeDefined();
		expect(rows[1]?.textContent).toContain("kara@example.com");
		expect(buttonByText(rows[1] as Element, "Re-authenticate")).toBeDefined();
	});

	it("shows the Copilot device code and verification link after Sign in", async () => {
		const { target } = await mount();
		dom?.route("POST", "/api/oauth/providers/copilot/start", () => ({
			flow: "device_code",
			sessionId: "s-copilot",
			verificationUri: "https://github.com/login/device",
			userCode: "ABCD-1234",
			expiresIn: 900,
		}));
		dom?.route("GET", "/api/oauth/providers/copilot/status", () =>
			pending("copilot", "device_code"),
		);
		const row = target.querySelector('[data-backend="copilot"]') as Element;
		await click(buttonByText(row, "Sign in"));
		await dom?.settle();
		expect(row.querySelector(".user-code")?.textContent).toBe("ABCD-1234");
		expect(row.querySelector('a[href="https://github.com/login/device"]')).not.toBeNull();
		expect(buttonByText(row, "Cancel")).toBeDefined();
	});

	it("completes a ChatGPT login from a pasted redirect URL", async () => {
		const { target } = await mount();
		dom?.route("POST", "/api/oauth/providers/codex/start", () => ({
			flow: "pkce",
			sessionId: "s-codex",
			authorizeUrl: "https://auth.openai.com/oauth/authorize?state=x",
			callbackListening: false,
			supportsPasteFallback: true,
		}));
		dom?.route("GET", "/api/oauth/providers/codex/status", () => pending("codex", "pkce"));
		let pasted: unknown = null;
		dom?.route("POST", "/api/oauth/providers/codex/complete", (req) => {
			pasted = req.body;
			return { ...pending("codex", "pkce"), status: "completed", accountLabel: "kara@example.com" };
		});
		const row = target.querySelector('[data-backend="codex"]') as Element;
		await click(buttonByText(row, "Re-authenticate"));
		await dom?.settle();
		expect(row.textContent).toContain("paste the redirect URL");
		const input = row.querySelector(".paste-input") as HTMLInputElement;
		await dom?.type(input, "http://localhost:1455/auth/callback?code=c&state=x");
		await click(buttonByText(row, "Complete"));
		await dom?.settle();
		expect(JSON.stringify(pasted)).toContain("http://localhost:1455/auth/callback?code=c&state=x");
		expect(row.textContent).toContain("Signed in as kara@example.com");
	});

	it("shows spoke-relayed callback capture and sends the chosen capture host", async () => {
		const { target } = await mount({
			...LIST,
			captureHosts: [
				{ siteId: "hub", hostName: "polaris", remote: false },
				{ siteId: "laptop", hostName: "kara-mbp", remote: true },
			],
		});
		const select = target.querySelector(".capture select") as HTMLSelectElement;
		expect(select).not.toBeNull();
		expect(select.textContent).toContain("polaris (this server)");
		expect(select.textContent).toContain("kara-mbp");
		await dom?.type(select, "laptop");
		let startBody: unknown = null;
		dom?.route("POST", "/api/oauth/providers/codex/start", (req) => {
			startBody = req.body;
			return {
				flow: "pkce",
				sessionId: "s-codex",
				authorizeUrl: "https://auth.openai.com/oauth/authorize?state=x",
				callbackListening: true,
				callbackHost: { siteId: "laptop", hostName: "kara-mbp", remote: true },
				supportsPasteFallback: true,
			};
		});
		dom?.route("GET", "/api/oauth/providers/codex/status", () => pending("codex", "pkce"));
		const row = target.querySelector('[data-backend="codex"]') as Element;
		await click(buttonByText(row, "Re-authenticate"));
		await dom?.settle();
		expect(JSON.stringify(startBody)).toContain('"captureHost":"laptop"');
		expect(row.querySelector(".status.relay")?.textContent).toContain(
			"Listening via kara-mbp (localhost:1455)",
		);
		// The paste fallback stays available, collapsed.
		const paste = row.querySelector("details.paste") as HTMLDetailsElement;
		expect(paste).not.toBeNull();
		expect(paste.open).toBe(false);
	});

	it("explains a failed relay capture and opens the paste fallback", async () => {
		const { target } = await mount();
		dom?.route("POST", "/api/oauth/providers/codex/start", () => ({
			flow: "pkce",
			sessionId: "s-codex",
			authorizeUrl: "https://auth.openai.com/oauth/authorize?state=x",
			callbackListening: false,
			callbackError: "kara-mbp could not listen on localhost:1455: busy",
			supportsPasteFallback: true,
		}));
		dom?.route("GET", "/api/oauth/providers/codex/status", () => pending("codex", "pkce"));
		const row = target.querySelector('[data-backend="codex"]') as Element;
		await click(buttonByText(row, "Re-authenticate"));
		await dom?.settle();
		expect(row.textContent).toContain("kara-mbp could not listen on localhost:1455: busy");
		expect((row.querySelector("details.paste") as HTMLDetailsElement).open).toBe(true);
	});

	it("hides the capture host picker when no peers are online", async () => {
		const { target } = await mount({
			...LIST,
			captureHosts: [{ siteId: "hub", hostName: "polaris", remote: false }],
		});
		expect(target.querySelector(".capture")).toBeNull();
	});

	it("builds a copyable model_backends.js snippet for a new backend id", async () => {
		const { target } = await mount();
		const id = target.querySelector(".snippet-id") as HTMLInputElement;
		await dom?.type(id, "codex-work");
		const select = target.querySelector(".snippet select") as HTMLSelectElement;
		await dom?.type(select, "chatgpt-oauth");
		const code = target.querySelector(".snippet-code")?.textContent ?? "";
		expect(code).toContain('id: "codex-work"');
		expect(code).toContain('provider: "chatgpt-oauth"');
		expect(code).toContain('token_store_path: "codex-work-auth.json"');
	});

	it("collapses multiple backends for the same provider on one host into a single row", async () => {
		const { target } = await mount({
			available: true,
			providers: [
				{
					id: "copilot-gpt-5",
					provider: "github-copilot",
					authenticated: true,
					loopback: true,
					session: null,
				},
				{
					id: "copilot-claude-sonnet",
					provider: "github-copilot",
					authenticated: true,
					loopback: true,
					session: null,
				},
				{
					id: "copilot-gemini",
					provider: "github-copilot",
					authenticated: true,
					loopback: true,
					session: null,
				},
				{
					id: "codex-a",
					provider: "chatgpt-oauth",
					authenticated: false,
					loopback: true,
					session: null,
				},
				{
					id: "codex-b",
					provider: "chatgpt-oauth",
					authenticated: true,
					loopback: true,
					session: null,
				},
			],
		});
		const rows = [...target.querySelectorAll(".provider")];
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toContain("GitHub Copilot");
		expect(rows[0]?.textContent).toContain("3 backends");
		expect(rows[0]?.textContent).toContain("Signed in");
		expect(rows[1]?.textContent).toContain("ChatGPT");
		expect(rows[1]?.textContent).toContain("2 backends");
		expect(rows[1]?.textContent).toContain("1/2 signed in");
		// Unauthenticated member is chosen as representative so clicking Sign in targets it.
		expect(rows[1]?.getAttribute("data-backend")).toBe("codex-a");
	});

	it("signs in a peer-declared backend through the host-scoped routes (#448)", async () => {
		const hub = { siteId: "site-b", hostName: "hub", remote: true };
		const { target } = await mount({
			available: true,
			providers: [
				{
					id: "copilot",
					provider: "github-copilot",
					authenticated: false,
					loopback: true,
					session: null,
					host: { siteId: "site-a", hostName: "laptop", remote: false },
				},
				{
					id: "copilot",
					provider: "github-copilot",
					authenticated: false,
					loopback: true,
					session: null,
					host: hub,
				},
			],
			unreachableHosts: [{ siteId: "site-c", hostName: "desk", error: "Timeout" }],
		});
		expect(target.textContent).toContain("Could not list OAuth backends on desk: Timeout");
		const seen: string[] = [];
		dom?.route("POST", "/api/oauth/providers/copilot/start", (req) => {
			seen.push(new URL(req.url).search);
			return {
				flow: "device_code",
				sessionId: "s-hub",
				verificationUri: "https://github.com/login/device",
				userCode: "HUB-0001",
				expiresIn: 900,
			};
		});
		dom?.route("GET", "/api/oauth/providers/copilot/status", (req) => {
			seen.push(new URL(req.url).search);
			return pending("copilot", "device_code");
		});
		const row = target.querySelector('[data-host="site-b"]') as Element;
		expect(row.textContent).toContain("on hub");
		await click(buttonByText(row, "Sign in"));
		await dom?.settle();
		expect(seen[0]).toBe("?host=site-b");
		expect(seen[1]).toBe("?host=site-b&sessionId=s-hub");
		expect(row.querySelector(".user-code")?.textContent).toBe("HUB-0001");
		const localRow = target.querySelector('[data-host="site-a"]') as Element;
		expect(localRow.querySelector(".user-code")).toBeNull();
	});
});
