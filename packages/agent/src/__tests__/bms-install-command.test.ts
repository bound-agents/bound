import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, getClusterGuestInstalls } from "@bound/core";
import { type CommandContext, runCommandDefinition } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createBmsInstallCommand } from "../bms-install-command";

describe("bms-install command (#817)", () => {
	let db: Database;
	let ctx: CommandContext;
	const cmd = createBmsInstallCommand();
	const run = (...argv: string[]) => runCommandDefinition(cmd, ctx, argv);

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		ctx = {
			db,
			siteId: "site-a",
			eventBus: new TypedEventEmitter(),
			logger: {
				debug() {},
				info() {},
				warn() {},
				error() {},
			} as unknown as CommandContext["logger"],
		};
	});

	it("records packages and runtimes in the replicated row", async () => {
		const a = await run("add", "package", "jq", "ripgrep,git");
		expect(a.exitCode).toBe(0);
		expect(a.stdout).toContain("packages: git jq ripgrep");
		const b = await run("add", "runtime", "bun", "node");
		expect(b.stdout).toContain("runtimes: bun node");
		const state = getClusterGuestInstalls(db);
		expect(state.status).toBe("ok");
		if (state.status === "ok") {
			expect(state.installs).toEqual({
				packages: ["git", "jq", "ripgrep"],
				runtimes: ["bun", "node"],
			});
		}
		const listed = await run("list");
		expect(listed.stdout).toBe("packages: git jq ripgrep\nruntimes: bun node\n");
	});

	it("removes names without uninstalling", async () => {
		await run("add", "package", "jq", "git");
		const r = await run("remove", "package", "jq");
		expect(r.exitCode).toBe(0);
		expect(r.stdout).toContain("packages: git");
		expect(r.stdout).toContain("apk del");
	});

	it("rejects unknown runtimes, unsafe package names, and missing arguments", async () => {
		expect((await run("add", "runtime", "ruby")).stderr).toContain('unknown runtime "ruby"');
		expect((await run("add", "package", "a;b")).stderr).toContain('invalid package name "a;b"');
		expect((await run("add", "package")).exitCode).toBe(2);
		expect((await run("add", "thing", "x")).exitCode).toBe(2);
		expect((await run("frob")).exitCode).toBe(2);
		expect(getClusterGuestInstalls(db)).toEqual({ status: "unset" });
	});

	it("prints usage on --help", async () => {
		const r = await run("--help");
		expect(r.stdout).toContain("bms-install add package");
	});
});
