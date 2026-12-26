import { expect, test } from "bun:test";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

// SQLite's default differs by platform (Apple's build already uses NORMAL in WAL).
test("fixture connections commit without a disk flush, like production, on every platform", () => {
	using wal = recoveryWalFixture();
	for (const reopen of [false, true]) {
		using db = wal.open("state");
		expect({ reopen, ...(db.query("PRAGMA synchronous").get() as object) }).toEqual({
			reopen,
			synchronous: 1,
		});
	}
});
