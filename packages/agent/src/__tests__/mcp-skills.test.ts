import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { applySchema, createDatabase, setSkillEnabled } from "@bound/core";
import { updateHostMCPInfo } from "../mcp-bridge";
import type { MCPClient, ResourceContent } from "../mcp-client";
import {
	fetchMcpSkill,
	findMcpSkill,
	listAgentSkillIndex,
	listMcpSkillCatalog,
	type PublishedSkill,
	toPublishedSkill,
} from "../mcp-skills";

const SELF = "site-self";
const PEER = "site-peer";

function digest(text: string | Buffer): string {
	return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

const SKILL_MD = "---\nname: triage\ndescription: Triage issues\n---\n\nDo triage.\n";
const REF_MD = "# Forms\n";
const BIN = Buffer.from([0xff, 0x00, 0x81]);

const verifiedSkill: PublishedSkill = {
	uri: "skill://github/triage/SKILL.md",
	name: "triage",
	description: "Triage issues",
	mode: "verified",
	resources: [
		{ uri: "skill://github/triage/SKILL.md", digest: digest(SKILL_MD), size: SKILL_MD.length },
		{
			uri: "skill://github/triage/references/FORMS.md",
			digest: digest(REF_MD),
			size: REF_MD.length,
		},
		{ uri: "skill://github/triage/assets/logo.bin", digest: digest(BIN), size: BIN.length },
		{ uri: "skill://elsewhere/escape.md", digest: digest("x"), size: 1 },
		{ uri: "skill://github/triage/../evil.md", digest: digest("x"), size: 1 },
	],
};

function insertHost(db: Database, siteId: string, caps: unknown): void {
	db.run(
		"INSERT INTO hosts (site_id, host_name, modified_at, deleted, mcp_capabilities) VALUES (?, ?, ?, 0, ?)",
		[siteId, siteId, "2026-01-01T00:00:00.000Z", caps === null ? null : JSON.stringify(caps)],
	);
}

let db: Database;
beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

describe("toPublishedSkill", () => {
	it("projects verified and dynamic entries", () => {
		expect(
			toPublishedSkill({
				uri: "u",
				frontmatter: { name: "a", description: "d".repeat(2000) },
				resources: [{ uri: "u", digest: digest("x"), size: 1 }],
			}),
		).toEqual({
			uri: "u",
			name: "a",
			description: "d".repeat(1024),
			mode: "verified",
			resources: [{ uri: "u", digest: digest("x"), size: 1 }],
		});
		expect(
			toPublishedSkill({
				uri: "u",
				frontmatter: { name: "a", description: "d" },
				resources: "dynamic",
			}),
		).toEqual({ uri: "u", name: "a", description: "d", mode: "dynamic" });
	});
});

describe("listMcpSkillCatalog", () => {
	it("qualifies, dedupes across hosts, disambiguates collisions, and orders owners", () => {
		const dyn = (uri: string, name: string) => ({ uri, name, description: name, mode: "dynamic" });
		insertHost(db, PEER, {
			github: { skills: [verifiedSkill, dyn("skill://github/z/SKILL.md", "Triage")] },
			"odd server!": { skills: [dyn("skill://o/SKILL.md", "My Skill")] },
		});
		insertHost(db, SELF, {
			github: { skills: [verifiedSkill, { bogus: true }, dyn("skill://g/x/SKILL.md", "!!!")] },
			plain: {},
			broken: { skills: "nope" },
		});
		insertHost(db, "site-bad", null);
		db.run("UPDATE hosts SET mcp_capabilities = '{bad' WHERE site_id = 'site-bad'");
		insertHost(db, "site-scalar", 5);

		const catalog = listMcpSkillCatalog(db, SELF);
		expect(catalog.map((r) => r.key)).toEqual([
			"github/triage",
			"github/triage-2",
			"odd-server-/my-skill",
		]);
		const triage = catalog.find((r) => r.skill.uri === verifiedSkill.uri);
		expect(triage?.key).toBe("github/triage");
		expect(triage?.ownerSiteIds).toEqual([SELF, PEER]);
		expect(findMcpSkill(db, "github/triage", SELF)?.serverName).toBe("github");
		expect(findMcpSkill(db, "github/none", SELF)).toBeNull();
	});
});

describe("listAgentSkillIndex", () => {
	it("merges local and MCP skills and drops disabled keys", () => {
		db.run(
			"INSERT INTO skills (id, name, description, skill_root, activation_count, last_activated_at, modified_at, deleted) VALUES ('1', 'local-a', 'A', 'r', 1, '2026-01-02', '2026-01-02', 0), ('2', 'local-b', 'B', 'r', 1, '2026-01-01', '2026-01-01', 0), ('3', 'github/triage', 'snap', 'r', 1, '2026-01-03', '2026-01-03', 0)",
		);
		insertHost(db, SELF, {
			github: {
				skills: [
					verifiedSkill,
					{ uri: "skill://github/z/SKILL.md", name: "zeta", description: "Z", mode: "dynamic" },
				],
			},
		});
		expect(listAgentSkillIndex(db)).toEqual([
			{ name: "github/triage", description: "snap" },
			{ name: "local-a", description: "A" },
			{ name: "local-b", description: "B" },
			{ name: "github/zeta", description: "Z" },
		]);
		setSkillEnabled(db, "local-b", false, SELF);
		setSkillEnabled(db, "github/zeta", false, SELF);
		setSkillEnabled(db, "github/triage", false, SELF);
		expect(listAgentSkillIndex(db)).toEqual([{ name: "local-a", description: "A" }]);
	});
});

function fakeClient(overrides: Partial<Record<string, unknown>> = {}): MCPClient {
	const entry = {
		uri: verifiedSkill.uri,
		frontmatter: { name: "triage", description: "Triage issues" },
		resources: verifiedSkill.resources,
	};
	return {
		isConnected: () => true,
		supportsSkills: () => true,
		getSkill: async () => entry,
		readSkillFile: async (_skill: unknown, ref?: string) => {
			if (!ref)
				return { uri: entry.uri, bytes: Buffer.from(SKILL_MD), text: SKILL_MD, verified: true };
			if (ref.endsWith("FORMS.md"))
				return { uri: ref, bytes: Buffer.from(REF_MD), text: REF_MD, verified: true };
			return { uri: ref, bytes: BIN, verified: true };
		},
		...overrides,
	} as unknown as MCPClient;
}

describe("fetchMcpSkill", () => {
	beforeEach(() => {
		insertHost(db, SELF, { github: { skills: [verifiedSkill] } });
		insertHost(db, PEER, { github: { skills: [verifiedSkill] } });
	});
	const ref = () => {
		const r = findMcpSkill(db, "github/triage", SELF);
		if (!r) throw new Error("missing ref");
		return r;
	};

	it("reads the full verified tree through a local client, skipping unsafe paths", async () => {
		const fetched = await fetchMcpSkill(
			{ siteId: SELF, clients: new Map([["github", fakeClient()]]) },
			ref(),
			"all",
		);
		expect(fetched.verified).toBe(true);
		expect(fetched.servedBy).toBe(SELF);
		expect(fetched.files).toEqual([
			{ path: "SKILL.md", content: SKILL_MD },
			{ path: "references/FORMS.md", content: REF_MD },
			{ path: "assets/logo.bin", content: BIN.toString("base64"), isBinary: true },
		]);
	});

	it("manifest scope reads only SKILL.md; bytes-only manifests decode as UTF-8", async () => {
		const client = fakeClient({
			readSkillFile: async () => ({ uri: "u", bytes: Buffer.from(SKILL_MD), verified: false }),
		});
		const fetched = await fetchMcpSkill(
			{ siteId: SELF, clients: new Map([["github", client]]) },
			ref(),
			"manifest",
		);
		expect(fetched).toEqual({
			files: [{ path: "SKILL.md", content: SKILL_MD }],
			verified: false,
			servedBy: SELF,
		});
	});

	it("relays reads to the owning peer and verifies size and digest", async () => {
		const reads: Array<[string, string, string | undefined]> = [];
		const reader = async (
			server: string,
			uri: string,
			owner?: string,
		): Promise<ResourceContent> => {
			reads.push([server, uri, owner]);
			if (uri.endsWith("SKILL.md")) return { uri, content: SKILL_MD };
			if (uri.endsWith("FORMS.md")) return { uri, content: REF_MD };
			return { uri, content: BIN.toString("base64"), isBinary: true };
		};
		const fetched = await fetchMcpSkill({ siteId: SELF, remoteReader: reader }, ref(), "all");
		expect(fetched.servedBy).toBe(PEER);
		expect(fetched.files.map((f) => f.path)).toEqual([
			"SKILL.md",
			"references/FORMS.md",
			"assets/logo.bin",
		]);
		expect(fetched.files[2]).toEqual({
			path: "assets/logo.bin",
			content: BIN.toString("base64"),
			isBinary: true,
		});
		expect(reads.every(([server, , owner]) => server === "github" && owner === PEER)).toBe(true);
	});

	it("rejects a relayed file whose digest does not match", async () => {
		const reader = async (_s: string, uri: string): Promise<ResourceContent> => ({
			uri,
			content: "tampered",
		});
		await expect(
			fetchMcpSkill({ siteId: SELF, remoteReader: reader }, ref(), "manifest"),
		).rejects.toThrow("failed size/digest verification");
	});

	it("rejects an unlisted relayed file and skips checks for dynamic skills", async () => {
		const r = ref();
		const unlisted = { ...r, skill: { ...r.skill, resources: [] } };
		const reader = async (_s: string, uri: string): Promise<ResourceContent> => ({
			uri,
			content: SKILL_MD,
		});
		await expect(
			fetchMcpSkill({ siteId: SELF, remoteReader: reader }, unlisted, "manifest"),
		).rejects.toThrow("is not listed");
		const dynamic = { ...r, skill: { ...r.skill, mode: "dynamic" as const, resources: undefined } };
		const fetched = await fetchMcpSkill({ siteId: SELF, remoteReader: reader }, dynamic, "all");
		expect(fetched).toEqual({
			files: [{ path: "SKILL.md", content: SKILL_MD }],
			verified: false,
			servedBy: PEER,
		});
	});

	it("errors when neither a local client nor a peer can serve the skill", async () => {
		const r = { ...ref(), ownerSiteIds: [SELF] };
		const disconnected = fakeClient({ isConnected: () => false });
		await expect(
			fetchMcpSkill({ siteId: SELF, clients: new Map([["github", disconnected]]) }, r, "manifest"),
		).rejects.toThrow("is not connected");
		await expect(fetchMcpSkill({ siteId: SELF }, ref(), "manifest")).rejects.toThrow(
			"is not connected",
		);
	});
});

describe("updateHostMCPInfo skill catalog", () => {
	function bridgeClient(skills: () => Promise<unknown[]>, supports = true): MCPClient {
		return {
			isConnected: () => true,
			listTools: async () => [],
			getServerCapabilities: () => ({ tools: {} }),
			supportsSkills: () => supports,
			listSkills: skills,
		} as unknown as MCPClient;
	}

	it("publishes skills for servers declaring the extension and omits them on failure", async () => {
		insertHost(db, SELF, null);
		await updateHostMCPInfo(
			db,
			SELF,
			new Map([
				[
					"github",
					bridgeClient(async () => [
						{
							uri: verifiedSkill.uri,
							frontmatter: { name: "triage", description: "Triage issues" },
							resources: "dynamic",
						},
					]),
				],
				[
					"flaky",
					bridgeClient(async () => {
						throw new Error("boom");
					}),
				],
				["plain", bridgeClient(async () => [], false)],
			]),
		);
		const row = db.query("SELECT mcp_capabilities FROM hosts WHERE site_id = ?").get(SELF) as {
			mcp_capabilities: string;
		};
		const caps = JSON.parse(row.mcp_capabilities);
		expect(caps.github.skills).toEqual([
			{ uri: verifiedSkill.uri, name: "triage", description: "Triage issues", mode: "dynamic" },
		]);
		expect(caps.flaky.skills).toBeUndefined();
		expect(caps.plain.skills).toBeUndefined();
		expect(listMcpSkillCatalog(db, SELF).map((r) => r.key)).toEqual(["github/triage"]);
	});
});
