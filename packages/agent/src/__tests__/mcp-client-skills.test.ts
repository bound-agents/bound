/**
 * MCPClient Skills extension (SEP-2640, #514): capability declaration,
 * server-side detection, and the list/get/read surface backed by the SDK's
 * `SkillsClient`.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { type Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MCPClient } from "../mcp-client";

const SKILLS = "io.modelcontextprotocol/skills";
const URI = "skill://s/triage/SKILL.md";
const SKILL_MD = "---\nname: triage\ndescription: Triage issues\n---\n\nDo triage.\n";
const digest = `sha256:${createHash("sha256").update(SKILL_MD).digest("hex")}`;
const entry = {
	uri: URI,
	frontmatter: { name: "triage", description: "Triage issues" },
	resources: [{ uri: URI, digest, size: Buffer.byteLength(SKILL_MD) }],
};

async function connect(client: MCPClient, server: Server): Promise<void> {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const internals = client as unknown as { client: Client; connected: boolean };
	await internals.client.connect(clientSide);
	internals.connected = true;
}

function newClient(): MCPClient {
	return new MCPClient({ name: "ext", transport: "stdio", command: "unused" });
}

function skillsServer(): Server {
	const server = new Server(
		{ name: "s", version: "1" },
		{ capabilities: { resources: {}, extensions: { [SKILLS]: {} } } },
	);
	server.setRequestHandler("skills/list", { params: z.object({}).passthrough() }, async () => ({
		ttlMs: 0,
		cacheScope: "private",
		skills: [entry],
	}));
	server.setRequestHandler("skills/get", { params: z.object({}).passthrough() }, async () => ({
		ttlMs: 0,
		cacheScope: "private",
		skill: entry,
	}));
	server.setRequestHandler("resources/read", async (req) => ({
		contents: [{ uri: req.params.uri, mimeType: "text/markdown", text: SKILL_MD }],
	}));
	return server;
}

describe("MCPClient Skills extension (#514)", () => {
	it("declares io.modelcontextprotocol/skills in its client capabilities", async () => {
		const server = new Server({ name: "s", version: "1" }, { capabilities: {} });
		const client = newClient();
		await connect(client, server);
		expect(server.getClientCapabilities()?.extensions?.[SKILLS]).toBeDefined();
	});

	it("supportsSkills() reflects the server's declaration; listSkills() is empty without it", async () => {
		const plain = newClient();
		expect(plain.supportsSkills()).toBe(false);
		await connect(plain, new Server({ name: "s", version: "1" }, { capabilities: {} }));
		expect(plain.supportsSkills()).toBe(false);
		expect(await plain.listSkills()).toEqual([]);

		const skilled = newClient();
		await connect(skilled, skillsServer());
		expect(skilled.supportsSkills()).toBe(true);
	});

	it("lists, gets, and reads a verified skill", async () => {
		const client = newClient();
		await connect(client, skillsServer());
		const listed = await client.listSkills();
		expect(listed.map((s) => s.uri)).toEqual([URI]);
		const got = await client.getSkill(URI);
		expect(got.frontmatter.name).toBe("triage");
		const file = await client.readSkillFile(got);
		expect(file.verified).toBe(true);
		expect(file.text).toBe(SKILL_MD);
		// The SkillsClient is cached per SDK client instance.
		expect((await client.readSkillFile(got)).verified).toBe(true);
	});
});
