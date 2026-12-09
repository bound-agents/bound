import { describe, expect, it } from "bun:test";
import { isPidAlive } from "../pid.js";

describe("isPidAlive", () => {
	it("returns true when kill(pid, 0) succeeds", () => {
		expect(isPidAlive(1234, () => {})).toBe(true);
	});

	it("returns true when kill(pid, 0) throws EPERM (process owned by another account, e.g. NT SERVICE\\Bound)", () => {
		const kill = () => {
			throw Object.assign(new Error("kill() failed: EPERM"), { code: "EPERM" });
		};
		expect(isPidAlive(1234, kill)).toBe(true);
	});

	it("returns false when kill(pid, 0) throws ESRCH or another error", () => {
		const esrch = () => {
			throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		};
		expect(isPidAlive(1234, esrch)).toBe(false);
		expect(
			isPidAlive(1234, () => {
				throw new Error("boom");
			}),
		).toBe(false);
	});
});
