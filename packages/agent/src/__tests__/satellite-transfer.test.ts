import { expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { SATELLITE_TRANSFER_MAX_BYTES } from "@bound/shared";
import { SatelliteTransferStore } from "../satellite-transfer";

it("scopes staged bytes by owner and transfer direction", () => {
	const store = new SatelliteTransferStore();
	const id = randomUUID();
	const deadline_ms = Date.now() + 10_000;
	const owner = "origin";
	const reserve = { op: "reserve", id, deadline_ms } as const;
	const read = { op: "read", id, deadline_ms } as const;
	const drop = { op: "drop", id } as const;
	expect(store.canUpload(id)).toBe(false);
	expect(store.execute(owner, reserve)).toEqual({});
	expect(store.execute(owner, reserve)).toEqual({});
	expect(() => store.execute(owner, read)).toThrow("Source staging is empty");
	expect(() => store.execute("other", drop)).toThrow("Staging owner mismatch");
	expect(store.canUpload(id)).toBe(true);
	expect(() => store.upload(id, new Uint8Array(SATELLITE_TRANSFER_MAX_BYTES + 1))).toThrow(
		"8 MiB file limit",
	);
	expect(store.upload(id, Uint8Array.of(0, 255))).toBe(true);
	expect(store.upload(id, Uint8Array.of(9))).toBe(false);
	expect(store.canUpload(id)).toBe(false);
	expect(store.download(id)).toBeUndefined();
	expect(store.execute(owner, read)).toEqual({ data: "AP8=" });
	expect(() => store.execute(owner, { ...read, op: "write", data: "" })).toThrow(
		"Staging direction mismatch",
	);
	store.execute(owner, drop);
	expect(store.canUpload(id)).toBe(false);
	expect(() => store.execute(owner, { ...reserve, deadline_ms: Date.now() - 1 })).toThrow(
		"deadline expired",
	);
	store.execute(owner, { ...read, op: "write", data: "" });
	expect(store.download(id)).toHaveLength(0);
	expect(store.upload(id, Uint8Array.of(9))).toBe(false);
	store.execute(owner, drop);
	expect(store.download(id)).toBeUndefined();
});
