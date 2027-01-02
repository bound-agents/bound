import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { findCredentialById } from "../../repositories/credentials";
import { applySchema } from "../../schema";
import {
	ANTIGRAVITY_LOGIN_CREDENTIAL_ID,
	deleteAntigravityLogin,
	readAntigravityLogin,
	sealAntigravityLogin,
} from "../antigravity-login";

const SITE = "site-a";
const key = { keyId: `vk_${"a".repeat(32)}`, key: new Uint8Array(randomBytes(32)) };
const resolve = (id: string) => (id === key.keyId ? key.key : null);
const LOGIN = "opaque-login-bundle-SECRET";

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

function changeLogRowData(): string[] {
	return (db.query("SELECT row_data FROM change_log").all() as { row_data: string }[]).map(
		(r) => r.row_data,
	);
}

describe("Antigravity login credential (R-ET62, R-ET63, R-ET69, R-ET169)", () => {
	it("is one sealed secret credential in the provider scope", () => {
		sealAntigravityLogin(db, SITE, LOGIN, key);
		const row = findCredentialById(db, "provider:antigravity:login");
		expect(ANTIGRAVITY_LOGIN_CREDENTIAL_ID).toBe("provider:antigravity:login");
		expect(row?.kind).toBe("secret");
		expect(row?.scope_type).toBe("provider");
		expect(row?.scope_id).toBe("antigravity");
		expect(row?.ciphertext).not.toContain(LOGIN);
		for (const data of changeLogRowData()) expect(data).not.toContain(LOGIN);
	});

	it("reads back the exact bytes it sealed, uninterpreted", () => {
		sealAntigravityLogin(db, SITE, LOGIN, key);
		expect(readAntigravityLogin(db, resolve)).toBe(LOGIN);
		sealAntigravityLogin(db, SITE, "second", key);
		expect(readAntigravityLogin(db, resolve)).toBe("second");
	});

	it("reads null with no row, no key, or a foreign key", () => {
		expect(readAntigravityLogin(db, resolve)).toBeNull();
		sealAntigravityLogin(db, SITE, LOGIN, key);
		expect(readAntigravityLogin(db, null)).toBeNull();
		expect(readAntigravityLogin(db, () => null)).toBeNull();
	});

	it("delete tombstones the row and a later read is null", () => {
		sealAntigravityLogin(db, SITE, LOGIN, key);
		deleteAntigravityLogin(db, SITE);
		const row = findCredentialById(db, ANTIGRAVITY_LOGIN_CREDENTIAL_ID);
		expect(row?.deleted).toBe(1);
		expect(row?.ciphertext).toBe("");
		expect(readAntigravityLogin(db, resolve)).toBeNull();
		deleteAntigravityLogin(db, SITE);
	});

	it("a seal failure never names the login bytes", () => {
		expect(() => sealAntigravityLogin(db, SITE, LOGIN, null)).toThrow(/no_sealing_key/);
		try {
			sealAntigravityLogin(db, SITE, LOGIN, null);
		} catch (error) {
			expect(String(error)).not.toContain(LOGIN);
		}
	});
});
