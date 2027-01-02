import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { AntigravityProviderInfo, OAuthProvidersResponse } from "@bound/client";
import { installDom } from "../harness/dom";

// OAuthProvidersPanel, Antigravity row (2026-12-29-antigravity-external-turns.md
// R-ET24, R-ET67, R-ET68, R-ET69): sign in with a pasted one-time code, confirm
// the account `agy login --status` names, sign out.

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

const P = "/api/oauth/providers/antigravity";
const NOTICE =
	"Antigravity's Enable Telemetry setting belongs to the account. Bound cannot change it; turn it off in Antigravity settings.";
const URL_ = "https://accounts.google.com/o/oauth2/auth?client_id=agy";
const CODE = "4/0AVsecret-one-time-code";
const ACCOUNT = "ada@example.com";

const agyListing = (over: Partial<AntigravityProviderInfo> = {}): AntigravityProviderInfo => ({
	id: "antigravity",
	provider: "antigravity",
	authenticated: false,
	notice: NOTICE,
	loopback: true,
	session: null,
	...over,
});

const view = (status: string, extra: Record<string, unknown> = {}) => ({
	sessionId: "agy-1",
	backendId: "antigravity",
	flow: "agy_login",
	status,
	...extra,
});

const COPILOT = {
	id: "copilot",
	provider: "github-copilot" as const,
	authenticated: false,
	loopback: true,
	session: null,
};

function listOf(agy: AntigravityProviderInfo | null = agyListing()): OAuthProvidersResponse {
	return { available: true, providers: agy ? [COPILOT, agy] : [COPILOT] };
}

async function mount(list: () => OAuthProvidersResponse = () => listOf()) {
	dom = installDom();
	dom.route("GET", "/api/oauth/providers", () => list());
	(dom.window as unknown as { open: () => null }).open = () => null;
	const Panel = (await import("../../components/OAuthProvidersPanel.svelte")).default;
	const mounted = await dom.mount(Panel, {});
	await dom.settle();
	return mounted;
}

const click = async (el: Element | null | undefined) => {
	if (!el) throw new Error("element not found");
	await dom?.fire(el, "click");
	await dom?.settle();
};

const buttonByText = (root: Element, text: string) =>
	[...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

const agyRow = (target: Element) =>
	target.querySelector('[data-provider="antigravity"]') as Element;

const errorResponse = (status: number, error: string) =>
	new Response(JSON.stringify({ error }), {
		status,
		headers: { "content-type": "application/json" },
	});

function routeStart() {
	dom?.route("POST", `${P}/start`, () => ({
		flow: "agy_login",
		sessionId: "agy-1",
		url: URL_,
		notice: NOTICE,
	}));
}

function routeComplete(seen: unknown[] = []) {
	dom?.route("POST", `${P}/complete`, (req) => {
		seen.push(req.body);
		return view("awaiting_confirmation", { account: ACCOUNT, notice: NOTICE });
	});
}

async function toCodeStep(target: Element) {
	routeStart();
	const row = agyRow(target);
	await click(buttonByText(row, "Sign in"));
	return row;
}

async function toConfirmStep(target: Element, seen: unknown[] = []) {
	const row = await toCodeStep(target);
	routeComplete(seen);
	await dom?.type(row.querySelector(".agy-code-input") as HTMLInputElement, CODE);
	await click(buttonByText(row, "Submit code"));
	return row;
}

describe("OAuthProvidersPanel: Antigravity", () => {
	it("lists Antigravity with the R-ET24 telemetry notice and a Sign in button", async () => {
		const { target } = await mount();
		const row = agyRow(target);
		expect(row).not.toBeNull();
		expect(row.textContent).toContain("Antigravity");
		expect(row.textContent).toContain("Not signed in");
		expect(row.querySelector(".agy-notice")?.textContent).toContain(NOTICE);
		expect(buttonByText(row, "Sign in")).toBeDefined();
		expect(buttonByText(row, "Sign out")).toBeUndefined();
	});

	it("names the leader host when a peer lists it", async () => {
		const { target } = await mount(() =>
			listOf(agyListing({ host: { siteId: "site-b", hostName: "hub", remote: true } })),
		);
		expect(agyRow(target).textContent).toContain("on hub");
	});

	it("start shows the sign-in link in a new tab, the notice, and a code input", async () => {
		const { target } = await mount();
		const row = await toCodeStep(target);
		const link = row.querySelector(`a[href="${URL_}"]`) as HTMLAnchorElement;
		expect(link).not.toBeNull();
		expect(link.target).toBe("_blank");
		expect(link.rel).toBe("noopener noreferrer");
		expect(row.querySelector(".agy-notice")?.textContent).toContain(NOTICE);
		expect(row.querySelector(".agy-code-input")).not.toBeNull();
		expect(buttonByText(row, "Cancel")).toBeDefined();
		// Start is not host-scoped: the routes forward to the leader themselves.
		const start = dom?.requests.find((r) => r.method === "POST" && r.path.startsWith(`${P}/start`));
		expect(start?.path).toBe(`${P}/start`);
	});

	it("submits the code, then shows the account agy names and asks for confirmation", async () => {
		const { target } = await mount();
		const seen: unknown[] = [];
		const row = await toConfirmStep(target, seen);
		expect(seen).toEqual([{ sessionId: "agy-1", code: CODE }]);
		expect(row.querySelector(".agy-account")?.textContent).toBe(ACCOUNT);
		expect(buttonByText(row, "Confirm account")).toBeDefined();
		expect(buttonByText(row, "Cancel")).toBeDefined();
		expect(row.querySelector(".agy-code-input")).toBeNull();
	});

	it("confirms the exact account shown and lands signed in", async () => {
		let signedIn = false;
		const { target } = await mount(() =>
			listOf(agyListing(signedIn ? { authenticated: true } : {})),
		);
		const row = await toConfirmStep(target);
		const confirms: unknown[] = [];
		dom?.route("POST", `${P}/confirm`, (req) => {
			confirms.push(req.body);
			signedIn = true;
			return view("signed_in", { account: ACCOUNT });
		});
		await click(buttonByText(row, "Confirm account"));
		expect(confirms).toEqual([{ sessionId: "agy-1", account: ACCOUNT }]);
		const after = agyRow(target);
		expect(after.textContent).toContain(`Signed in as ${ACCOUNT}`);
		expect(buttonByText(after, "Sign out")).toBeDefined();
	});

	it("shows the layer warning a signed-in session carries", async () => {
		let signedIn = false;
		const { target } = await mount(() =>
			listOf(agyListing(signedIn ? { authenticated: true } : {})),
		);
		const row = await toConfirmStep(target);
		dom?.route("POST", `${P}/confirm`, () => {
			signedIn = true;
			return view("signed_in", {
				account: ACCOUNT,
				warning: "Signed in, but deleting the sign-in layer failed.",
			});
		});
		await click(buttonByText(row, "Confirm account"));
		expect(agyRow(target).textContent).toContain("deleting the sign-in layer failed");
	});

	it("never logs the code and clears it from the input after submission", async () => {
		const spies = (["log", "info", "debug", "warn", "error"] as const).map((m) =>
			spyOn(console, m),
		);
		try {
			const { target } = await mount();
			const row = await toCodeStep(target);
			dom?.route("POST", `${P}/complete`, () => errorResponse(502, "agy rejected the code"));
			dom?.route("GET", `${P}/status`, () => view("failed", { error: "agy rejected the code" }));
			const input = row.querySelector(".agy-code-input") as HTMLInputElement;
			await dom?.type(input, CODE);
			await click(buttonByText(row, "Submit code"));
			const logged = spies.flatMap((s) => s.mock.calls).map((c) => JSON.stringify(c));
			expect(logged.some((l) => l.includes(CODE))).toBe(false);
			expect(agyRow(target).textContent).toContain("agy rejected the code");
			expect(agyRow(target).textContent).not.toContain(CODE);
		} finally {
			for (const s of spies) s.mockRestore();
		}
	});

	it("clears the code even when submission fails and keeps the code step open", async () => {
		const { target } = await mount();
		const row = await toCodeStep(target);
		dom?.route("POST", `${P}/complete`, () => errorResponse(400, "Enter the sign-in code"));
		dom?.route("GET", `${P}/status`, () => view("awaiting_code", { url: URL_, notice: NOTICE }));
		const input = row.querySelector(".agy-code-input") as HTMLInputElement;
		await dom?.type(input, CODE);
		await click(buttonByText(row, "Submit code"));
		const after = agyRow(target);
		expect(after.textContent).toContain("Enter the sign-in code");
		expect((after.querySelector(".agy-code-input") as HTMLInputElement).value).toBe("");
	});

	it("disables Submit code until a code is typed", async () => {
		const { target } = await mount();
		const row = await toCodeStep(target);
		expect((buttonByText(row, "Submit code") as HTMLButtonElement).disabled).toBe(true);
		await dom?.type(row.querySelector(".agy-code-input") as HTMLInputElement, "   ");
		expect((buttonByText(row, "Submit code") as HTMLButtonElement).disabled).toBe(true);
	});

	it("cancel during awaiting_code calls cancel and resets without confirming", async () => {
		const { target } = await mount();
		const row = await toCodeStep(target);
		const cancels: unknown[] = [];
		dom?.route("POST", `${P}/cancel`, (req) => {
			cancels.push(req.body);
			return view("cancelled");
		});
		await click(buttonByText(row, "Cancel"));
		expect(cancels).toEqual([{ sessionId: "agy-1" }]);
		const after = agyRow(target);
		expect(after.textContent).toContain("Sign-in cancelled.");
		expect(after.querySelector(".agy-code-input")).toBeNull();
		expect(buttonByText(after, "Sign in")).toBeDefined();
		expect(dom?.requests.some((r) => r.path.startsWith(`${P}/confirm`))).toBe(false);
	});

	it("cancel during awaiting_confirmation calls cancel and never confirms", async () => {
		const { target } = await mount();
		const row = await toConfirmStep(target);
		const cancels: unknown[] = [];
		dom?.route("POST", `${P}/cancel`, (req) => {
			cancels.push(req.body);
			return view("cancelled");
		});
		await click(buttonByText(row, "Cancel"));
		expect(cancels).toEqual([{ sessionId: "agy-1" }]);
		const after = agyRow(target);
		expect(after.textContent).toContain("Sign-in cancelled.");
		expect(buttonByText(after, "Confirm account")).toBeUndefined();
		expect(dom?.requests.some((r) => r.path.startsWith(`${P}/confirm`))).toBe(false);
	});

	it("reports an account mismatch from confirm and does not show signed in", async () => {
		const { target } = await mount();
		const row = await toConfirmStep(target);
		dom?.route("POST", `${P}/confirm`, () =>
			errorResponse(409, "The account agy names is not the one confirmed"),
		);
		dom?.route("GET", `${P}/status`, () =>
			view("failed", { error: "The account agy names is not the one confirmed" }),
		);
		await click(buttonByText(row, "Confirm account"));
		const after = agyRow(target);
		expect(after.querySelector('[role="alert"]')?.textContent).toContain(
			"The account agy names is not the one confirmed",
		);
		expect(after.textContent).not.toContain("Signed in as");
		expect(buttonByText(after, "Sign in")).toBeDefined();
	});

	it("reports a start failure", async () => {
		const { target } = await mount();
		dom?.route("POST", `${P}/start`, () =>
			errorResponse(503, "No Antigravity leader is elected, so sign-in is unavailable"),
		);
		await click(buttonByText(agyRow(target), "Sign in"));
		expect(agyRow(target).textContent).toContain("No Antigravity leader is elected");
		expect(agyRow(target).querySelector(".agy-code-input")).toBeNull();
	});

	it("resumes a sign-in in progress from the listing", async () => {
		const { target } = await mount(() =>
			listOf(
				agyListing({
					session: {
						sessionId: "agy-1",
						backendId: "antigravity",
						flow: "agy_login",
						status: "awaiting_confirmation",
						account: ACCOUNT,
						notice: NOTICE,
					},
				}),
			),
		);
		const row = agyRow(target);
		expect(row.querySelector(".agy-account")?.textContent).toBe(ACCOUNT);
		expect(buttonByText(row, "Confirm account")).toBeDefined();
	});

	it("signs out and refreshes the listing", async () => {
		let signedIn = true;
		const { target } = await mount(() => listOf(agyListing({ authenticated: signedIn })));
		const row = agyRow(target);
		expect(row.textContent).toContain("Signed in");
		expect(buttonByText(row, "Sign in")).toBeUndefined();
		let signOuts = 0;
		dom?.route("POST", `${P}/sign_out`, () => {
			signOuts += 1;
			signedIn = false;
			return { backendId: "antigravity", authenticated: false };
		});
		await click(buttonByText(row, "Sign out"));
		expect(signOuts).toBe(1);
		const after = agyRow(target);
		expect(after.textContent).toContain("Not signed in");
		expect(buttonByText(after, "Sign in")).toBeDefined();
	});

	it("reports a sign-out failure and stays signed in", async () => {
		const { target } = await mount(() => listOf(agyListing({ authenticated: true })));
		dom?.route("POST", `${P}/sign_out`, () =>
			errorResponse(500, "Signing out of Antigravity failed"),
		);
		await click(buttonByText(agyRow(target), "Sign out"));
		const after = agyRow(target);
		expect(after.querySelector('[role="alert"]')?.textContent).toContain(
			"Signing out of Antigravity failed",
		);
		expect(buttonByText(after, "Sign out")).toBeDefined();
	});

	it("leaves declared-backend rows untouched beside Antigravity", async () => {
		const { target } = await mount();
		const rows = [...target.querySelectorAll(".provider")];
		expect(rows).toHaveLength(2);
		const copilot = target.querySelector('[data-backend="copilot"]') as Element;
		expect(copilot.textContent).toContain("GitHub Copilot");
		expect(copilot.querySelector(".agy-notice")).toBeNull();
		expect(target.textContent).not.toContain("No github-copilot or chatgpt-oauth backends");
	});

	it("omits the Antigravity row when the listing has none", async () => {
		const { target } = await mount(() => listOf(null));
		expect(agyRow(target)).toBeNull();
	});

	it("clears a listed sign-in the leader no longer has, so Sign in is offered again", async () => {
		const { target } = await mount(() =>
			listOf(
				agyListing({ session: view("awaiting_code", { url: URL_, notice: NOTICE }) as never }),
			),
		);
		const row = agyRow(target);
		expect(row.querySelector(".agy-code-input")).not.toBeNull();
		dom?.route("POST", `${P}/complete`, () => errorResponse(404, "No such sign-in session"));
		dom?.route("GET", `${P}/status`, () => errorResponse(404, "No such sign-in session"));
		await dom?.type(row.querySelector(".agy-code-input") as HTMLInputElement, CODE);
		await click(buttonByText(row, "Submit code"));
		const after = agyRow(target);
		expect(after.querySelector(".agy-code-input")).toBeNull();
		expect(buttonByText(after, "Cancel")).toBeUndefined();
		expect(buttonByText(after, "Sign in")).toBeDefined();
	});

	it("clears the sign-in when cancel answers 404", async () => {
		const { target } = await mount();
		const row = await toCodeStep(target);
		dom?.route("POST", `${P}/cancel`, () => errorResponse(404, "No such sign-in session"));
		await click(buttonByText(row, "Cancel"));
		const after = agyRow(target);
		expect(after.querySelector(".agy-code-input")).toBeNull();
		expect(buttonByText(after, "Sign in")).toBeDefined();
	});

	it("a refreshed listing naming a different session replaces the local one", async () => {
		let listed: AntigravityProviderInfo = agyListing();
		const { target } = await mount(() => listOf(listed));
		const row = await toConfirmStep(target);
		dom?.route("POST", `${P}/confirm`, () => {
			listed = agyListing({
				session: {
					...view("awaiting_code", { url: URL_, notice: NOTICE }),
					sessionId: "agy-2",
				} as never,
			});
			return view("signed_in", { account: ACCOUNT });
		});
		await click(buttonByText(row, "Confirm account"));
		const after = agyRow(target);
		expect(after.querySelector(".agy-code-input")).not.toBeNull();
		const cancels: unknown[] = [];
		dom?.route("POST", `${P}/cancel`, (req) => {
			cancels.push(req.body);
			return { ...view("cancelled"), sessionId: "agy-2" };
		});
		await click(buttonByText(after, "Cancel"));
		expect(cancels).toEqual([{ sessionId: "agy-2" }]);
	});

	it("drops a signed-in banner the listing contradicts", async () => {
		const { target } = await mount();
		const row = await toConfirmStep(target);
		// Signed out elsewhere before the listing refresh: authenticated stays false.
		dom?.route("POST", `${P}/confirm`, () => view("signed_in", { account: ACCOUNT }));
		await click(buttonByText(row, "Confirm account"));
		const after = agyRow(target);
		expect(after.textContent).not.toContain("Signed in as");
		expect(after.textContent).toContain("Not signed in");
		expect(buttonByText(after, "Sign in")).toBeDefined();
	});

	it("hides the empty-state message when Antigravity is the only provider", async () => {
		const { target } = await mount(() => ({ available: true, providers: [agyListing()] }));
		expect(agyRow(target)).not.toBeNull();
		expect(target.textContent).not.toContain("No github-copilot or chatgpt-oauth backends");
	});

	it("shows the empty-state message when nothing is listed", async () => {
		const { target } = await mount(() => ({ available: true, providers: [] }));
		expect(target.textContent).toContain("No github-copilot or chatgpt-oauth backends");
	});

	it("renders no sign-in link for a non-https URL", async () => {
		const { target } = await mount();
		dom?.route("POST", `${P}/start`, () => ({
			flow: "agy_login",
			sessionId: "agy-1",
			url: "javascript:alert(1)",
			notice: NOTICE,
		}));
		const row = agyRow(target);
		await click(buttonByText(row, "Sign in"));
		const after = agyRow(target);
		expect(after.querySelector(".agy-code a")).toBeNull();
		expect(after.querySelector(".agy-bad-url")?.textContent).toContain("not an https:// URL");
	});
});
