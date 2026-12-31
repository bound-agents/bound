import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GUEST_INSTALL_FAILED_EXIT_CODE,
	guestInstallScript,
	isEmptyGuestInstalls,
	parseClusterGuestInstalls,
} from "../cluster-guest-installs";

describe("cluster guest install declaration (#817)", () => {
	it("parses and normalizes a stored value; rejects malformed ones", () => {
		expect(
			parseClusterGuestInstalls('{"packages":["jq","git","jq"],"runtimes":["node","bun"]}'),
		).toEqual({ packages: ["git", "jq"], runtimes: ["bun", "node"] });
		expect(parseClusterGuestInstalls("not json")).toBe("invalid");
		expect(parseClusterGuestInstalls('{"packages":["$(x)"],"runtimes":[]}')).toBe("invalid");
		expect(parseClusterGuestInstalls('{"packages":[],"runtimes":["ruby"]}')).toBe("invalid");
		expect(parseClusterGuestInstalls('{"packages":[],"runtimes":[],"bin":"x"}')).toBe("invalid");
	});

	it("knows an empty declaration", () => {
		expect(isEmptyGuestInstalls({ packages: [], runtimes: [] })).toBe(true);
		expect(isEmptyGuestInstalls({ packages: ["jq"], runtimes: [] })).toBe(false);
	});

	it("builds a check-then-install script for packages and runtimes", () => {
		const script = guestInstallScript({ packages: ["jq", "git"], runtimes: ["bun"] });
		expect(script).toContain("for p in git jq; do apk info -e");
		expect(script).toContain("apk add --no-cache $m");
		// Debian guests: apt's _apt sandbox user writes its temporary files under
		// TMPDIR, so point it at /var/tmp and keep the privilege separation.
		expect(script).toContain("TMPDIR=/var/tmp");
		expect(script).not.toContain("APT::Sandbox::User");
		expect(script).toContain('command -v "$r" >/dev/null 2>&1 || /usr/lib/kw/bin/"$r" --version');
		expect(script).toContain(`exit ${GUEST_INSTALL_FAILED_EXIT_CODE}`);
		// Equal declarations give byte-equal scripts (the executor keys reruns on them).
		expect(guestInstallScript({ packages: ["git", "jq", "jq"], runtimes: ["bun"] })).toBe(script);
	});

	it("omits package handling when only runtimes are declared, and drops unsafe names", () => {
		const script = guestInstallScript({ packages: [], runtimes: ["node"] });
		expect(script).not.toContain("apk");
		const unsafe = guestInstallScript({ packages: ["a;b"], runtimes: [] } as never);
		expect(unsafe).not.toContain("a;b");
	});

	/**
	 * Run the script under /bin/sh with fake package managers on PATH. The fake
	 * installer refuses any batch holding `nosuch`, as apk and apt-get do.
	 */
	function runWithFakes(kind: "apk" | "apt"): { log: string; stderr: string; exitCode: number } {
		const dir = mkdtempSync(join(tmpdir(), "guest-installs-"));
		try {
			const log = join(dir, "log");
			const fake = (name: string, body: string): void => {
				writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
				chmodSync(join(dir, name), 0o755);
			};
			const installer = `for a in "$@"; do [ "$a" = nosuch ] && { echo "unknown $a" >&2; exit 1; }; done; echo "$@" >> ${log}`;
			if (kind === "apk") {
				fake("apk", `[ "$1" = info ] && exit 1\n${installer}`);
			} else {
				fake("dpkg", "exit 1");
				fake("apt-get", `[ "$TMPDIR" = /var/tmp ] || exit 9\n${installer}`);
			}
			const script = guestInstallScript({ packages: ["git", "nosuch", "jq"], runtimes: [] });
			const r = Bun.spawnSync(["/bin/sh", "-c", script], { env: { PATH: dir } });
			let written = "";
			try {
				written = readFileSync(log, "utf8");
			} catch {}
			return { log: written, stderr: r.stderr.toString(), exitCode: r.exitCode };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	for (const kind of ["apk", "apt"] as const) {
		it.skipIf(process.platform === "win32")(
			`${kind}: one unknown name does not stop the known ones, and is reported`,
			() => {
				const r = runWithFakes(kind);
				const installed = r.log.split("\n").filter((l) => !l.includes("update"));
				expect(installed.some((l) => /(^|\s)git(\s|$)/.test(l))).toBe(true);
				expect(installed.some((l) => /(^|\s)jq(\s|$)/.test(l))).toBe(true);
				expect(r.stderr).toContain("nosuch failed");
				expect(r.stderr).not.toMatch(/git failed|jq failed/);
				expect(r.exitCode).toBe(GUEST_INSTALL_FAILED_EXIT_CODE);
			},
		);
	}
});
