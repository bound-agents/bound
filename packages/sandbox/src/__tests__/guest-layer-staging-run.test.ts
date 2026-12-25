import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	captureFromGuest,
	GUEST_LIST_SCRIPT,
	type GuestRunner,
} from "../unkernel/guest-layer/guest";
import { GuestLayerStore } from "../unkernel/guest-layer/store";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-run-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

describe.skipIf(process.platform === "win32")("staging run directory (#817)", () => {
	it("refuses to open files in a run directory the guest swapped for a link", async () => {
		const root = tmp();
		const staging = join(root, "staging");
		mkdirSync(staging);
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere);
		writeFileSync(join(elsewhere, "probe"), "alpine\n1\naarch64\n");
		writeFileSync(join(elsewhere, "list"), "");
		const runner: GuestRunner = async (argv) => {
			if (argv[2] === GUEST_LIST_SCRIPT) {
				const run = argv[5] as string;
				renameSync(run, `${run}-moved`);
				symlinkSync(elsewhere, run);
			}
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		await expect(
			captureFromGuest({
				runner,
				store: new GuestLayerStore(join(root, "store")),
				paths: { upper: "/u", merged: "/", staging, stagingHost: staging },
				volume: "v",
			}),
		).rejects.toThrow("was replaced");
	});
});
