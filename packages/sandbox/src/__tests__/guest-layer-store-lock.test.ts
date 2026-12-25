import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { collectGuestLayerGarbage, emptyGuestLayerState } from "../unkernel/guest-layer/state";
import { GuestLayerStore, GuestLayerStoreClosedError } from "../unkernel/guest-layer/store";

const dirs: string[] = [];
function store(): GuestLayerStore {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-lock-"));
	dirs.push(d);
	return new GuestLayerStore(d);
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const DATA = new Uint8Array(4096).map((_, i) => i & 0xff);
const HASH = createHash("sha256").update(DATA).digest("hex");

describe("guest layer store locks", () => {
	it("collection skips while a fetch holds the store, so the partial file survives", async () => {
		const s = store();
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let calls = 0;
		const fetching = s.fetch(
			HASH,
			DATA.length,
			async (_h, off, len) => {
				calls++;
				if (calls === 2) await gate;
				return DATA.subarray(off, off + len);
			},
			1024,
		);
		await Bun.sleep(5);
		const part = `${s.objectPath(HASH)}.part`;
		expect(existsSync(part)).toBe(true);
		// Nothing names HASH: an unlocked collection would delete the part mid-download.
		expect(collectGuestLayerGarbage(s, [emptyGuestLayerState("alpine")])).toBe(0);
		expect(existsSync(part)).toBe(true);
		release();
		await fetching;
		expect(s.has(HASH)).toBe(true);
		// Idle store: collection runs and removes the unreferenced object.
		expect(collectGuestLayerGarbage(s, [emptyGuestLayerState("alpine")])).toBe(DATA.length);
		expect(s.has(HASH)).toBe(false);
	});

	it("two fetches of one hash never write the same partial file", async () => {
		const s = store();
		let inFlight = 0;
		let maxInFlight = 0;
		let reads = 0;
		const read = async (_h: string, off: number, len: number) => {
			reads++;
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Bun.sleep(1);
			inFlight--;
			return DATA.subarray(off, off + len);
		};
		await Promise.all([
			s.fetch(HASH, DATA.length, read, 1024),
			s.fetch(HASH, DATA.length, read, 1024),
		]);
		expect(maxInFlight).toBe(1);
		expect(reads).toBe(4);
		expect(s.has(HASH)).toBe(true);
	});

	it("releases both locks when a fetch fails; a retry and a collection then proceed", async () => {
		const s = store();
		await expect(
			s.fetch(HASH, DATA.length, async () => {
				throw new Error("origin offline");
			}),
		).rejects.toThrow("origin offline");
		await s.fetch(HASH, DATA.length, async (_h, off, len) => DATA.subarray(off, off + len));
		expect(s.has(HASH)).toBe(true);
		expect(collectGuestLayerGarbage(s, [emptyGuestLayerState("alpine")])).toBe(DATA.length);
	});

	it("after shutdown no fetch or collection starts", async () => {
		const s = store();
		writeFileSync(join(s.objectsDir, `${"b".repeat(64)}.part`), "x");
		s.close();
		await expect(
			s.fetch(HASH, DATA.length, async (_h, off, len) => DATA.subarray(off, off + len)),
		).rejects.toBeInstanceOf(GuestLayerStoreClosedError);
		expect(collectGuestLayerGarbage(s, [emptyGuestLayerState("alpine")])).toBe(0);
		expect(existsSync(join(s.objectsDir, `${"b".repeat(64)}.part`))).toBe(true);
	});
});
