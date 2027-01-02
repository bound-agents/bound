/**
 * The files a harness session has on the host that holds it (R-ET91, R-ET106,
 * §4.1, §4.4): the rendered session where the harness loads it, and the ledger
 * of R-ET106 beside it.
 *
 * The session goes to the layer's upper copy of
 * `/root/.gemini/antigravity-cli/conversations/<id>.db`. The ledger goes to
 * `<layer dir>/ledgers/<id>.json`, outside the overlay, so neither the harness
 * nor a command in the namespace can read or change it. It is not synchronized.
 * A ledger that is missing, unreadable, behind a link, of another session, or
 * not of its full shape reads as null, and a session without a ledger is never
 * resumed.
 */

import type { UnkernelExecResult } from "@bound/sandbox";
import { type AgyLayerPaths, agyWriteLayerFileScript } from "../agy-guest/namespace";
import {
	type AgySessionLedger,
	isValidLedger,
	type LedgerMessage,
	ledgerAppend,
	ledgerFromRender,
} from "./ledger";
import type { AgyRenderedSession } from "./render";

/** Where the harness loads sessions from, as the namespace sees it. */
const AGY_CONVERSATIONS_DIR = "/root/.gemini/antigravity-cli/conversations";

/** Runs a script in the guest's root namespace; {@link AgyHarnessGuest} satisfies it. */
export interface AgySessionExec {
	exec(
		command: string,
		options?: { stdin?: string },
	): Promise<Pick<UnkernelExecResult, "exitCode" | "stdout">>;
}

/** Session IDs are path components and shell words. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function assertSessionId(id: string): void {
	if (!SESSION_ID.test(id)) throw new Error(`invalid harness session ID ${JSON.stringify(id)}`);
}

export type AgyRenderLedgerInfo = Omit<Parameters<typeof ledgerFromRender>[0], "sessionId">;

export class AgySessionStore {
	constructor(
		private readonly exec: AgySessionExec,
		private readonly paths: AgyLayerPaths,
	) {}

	private ledgerDir(): string {
		return `${this.paths.dir}/ledgers`;
	}

	private ledgerFile(sessionId: string): string {
		assertSessionId(sessionId);
		return `${this.ledgerDir()}/${sessionId}.json`;
	}

	private async run(what: string, script: string, stdin?: string): Promise<void> {
		const r = await this.exec.exec(script, stdin === undefined ? {} : { stdin });
		if (r.exitCode !== 0) throw new Error(`${what} failed (exit ${r.exitCode})`);
	}

	/** The session's ledger, or null when it cannot be trusted (§4.1). */
	async readLedger(sessionId: string): Promise<AgySessionLedger | null> {
		const file = this.ledgerFile(sessionId);
		const dir = this.ledgerDir();
		let text: string;
		try {
			const r = await this.exec.exec(
				[
					`[ ! -L '${this.paths.dir}' ] && [ ! -L '${dir}' ] || exit 3`,
					`[ -f '${file}' ] && [ ! -L '${file}' ] || exit 3`,
					`cat -- '${file}'`,
				].join("\n"),
			);
			if (r.exitCode !== 0) return null;
			text = r.stdout;
		} catch {
			return null;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return null;
		}
		if (!isValidLedger(parsed) || parsed.sessionId !== sessionId) return null;
		return parsed;
	}

	/** Replaces the ledger in one rename, so a reader sees the old one or the new one. */
	private async writeLedger(ledger: AgySessionLedger): Promise<void> {
		const file = this.ledgerFile(ledger.sessionId);
		const dir = this.ledgerDir();
		const tmp = `${file}.tmp`;
		await this.run(
			`writing the ledger of session ${ledger.sessionId}`,
			[
				"set -eu",
				"umask 077",
				`[ ! -L '${this.paths.dir}' ] || exit 1`,
				`[ ! -L '${dir}' ] || exit 1`,
				`[ -d '${dir}' ] || mkdir '${dir}'`,
				`rm -f -- '${tmp}'`,
				`cat > '${tmp}'`,
				`chmod 0600 '${tmp}'`,
				`mv -f -- '${tmp}' '${file}'`,
			].join("\n"),
			JSON.stringify(ledger),
		);
	}

	/** Removes the session's ledger, so the session is never resumed. */
	async deleteLedger(sessionId: string): Promise<void> {
		const file = this.ledgerFile(sessionId);
		const dir = this.ledgerDir();
		await this.run(
			`removing the ledger of session ${sessionId}`,
			[
				`[ ! -L '${this.paths.dir}' ] || exit 1`,
				`[ ! -L '${dir}' ] || exit 1`,
				`rm -f -- '${file}'`,
			].join("\n"),
		);
	}

	/**
	 * Deletes the session (R-ET112): its ledger first, so a deletion that fails
	 * part way still leaves nothing to resume, then every per-session file the
	 * harness derives in the layer's upper copy of `/root/.gemini/antigravity-cli`
	 * (agy 1.6.5): the database `conversations/<id>.db` with its `-wal`, `-shm`,
	 * and `-journal` files, `annotations/<id>.pbtxt`, and the directory
	 * `brain/<id>` with its transcripts. The layer's shared
	 * `conversation_summaries.db` and its `-wal`, `-shm`, and `-journal` files
	 * go too, since their rows hold the session's turn text; the harness makes a
	 * new one on its next start. No directory on the way may be a symbolic link,
	 * nor may `brain/<id>`; a missing one means there is nothing to delete there.
	 * `rm` removes a linked summaries file as the link, never what it points to.
	 */
	async deleteSession(sessionId: string): Promise<void> {
		const file = this.ledgerFile(sessionId);
		const dir = this.ledgerDir();
		const steps = ["root", ".gemini", "antigravity-cli"];
		const guards: string[] = [`[ ! -L '${this.paths.upper}' ] || exit 1`];
		let at = this.paths.upper;
		guards.push(`[ -d '${at}' ] || exit 0`);
		for (const step of steps) {
			at = `${at}/${step}`;
			guards.push(`[ ! -L '${at}' ] || exit 1`, `[ -d '${at}' ] || exit 0`);
		}
		const conversations = `${at}/conversations`;
		const annotations = `${at}/annotations`;
		const brain = `${at}/brain`;
		const db = `${conversations}/${sessionId}.db`;
		const summaries = `${at}/conversation_summaries.db`;
		await this.run(
			`deleting session ${sessionId}`,
			[
				"set -eu",
				`[ ! -L '${this.paths.dir}' ] || exit 1`,
				`[ ! -L '${dir}' ] || exit 1`,
				`rm -f -- '${file}'`,
				...guards,
				...[conversations, annotations, brain].map((d) => `[ ! -L '${d}' ] || exit 1`),
				`[ -L '${brain}/${sessionId}' ] && exit 1`,
				`if [ -d '${conversations}' ]; then rm -f -- '${db}' '${db}-wal' '${db}-shm' '${db}-journal'; fi`,
				`if [ -d '${annotations}' ]; then rm -f -- '${annotations}/${sessionId}.pbtxt'; fi`,
				`if [ -d '${brain}' ]; then rm -rf -- '${brain}/${sessionId}'; fi`,
				`rm -f -- '${summaries}' '${summaries}-wal' '${summaries}-shm' '${summaries}-journal'`,
				"exit 0",
			].join("\n"),
		);
	}

	/**
	 * Every session of the layer that has a ledger file, with the ledger or null
	 * when it cannot be trusted. Throws when the listing itself cannot be trusted.
	 */
	async listLedgers(): Promise<{ sessionId: string; ledger: AgySessionLedger | null }[]> {
		const dir = this.ledgerDir();
		const r = await this.exec.exec(
			[
				`[ ! -L '${this.paths.dir}' ] && [ ! -L '${dir}' ] || exit 3`,
				`[ -d '${dir}' ] || exit 0`,
				`for f in '${dir}'/*.json; do`,
				'\t[ -f "$f" ] && [ ! -L "$f" ] && basename -- "$f" .json',
				"done",
				"exit 0",
			].join("\n"),
		);
		if (r.exitCode !== 0) throw new Error(`listing the ledgers failed (exit ${r.exitCode})`);
		const ids = [
			...new Set(
				r.stdout
					.split("\n")
					.map((s) => s.trim())
					.filter((s) => SESSION_ID.test(s)),
			),
		].sort();
		const out: { sessionId: string; ledger: AgySessionLedger | null }[] = [];
		for (const sessionId of ids) out.push({ sessionId, ledger: await this.readLedger(sessionId) });
		return out;
	}

	/**
	 * Every session database in the layer's upper copy, by session ID: each
	 * regular `<id>.db` where the harness loads sessions. Throws when the listing
	 * cannot be trusted, such as a link on the way.
	 */
	async listSessionFiles(): Promise<string[]> {
		const steps = ["root", ".gemini", "antigravity-cli", "conversations"];
		const guards: string[] = [
			`[ ! -L '${this.paths.dir}' ] && [ ! -L '${this.paths.upper}' ] || exit 3`,
			`[ -d '${this.paths.upper}' ] || exit 0`,
		];
		let at = this.paths.upper;
		for (const step of steps) {
			at = `${at}/${step}`;
			guards.push(`[ ! -L '${at}' ] || exit 3`, `[ -d '${at}' ] || exit 0`);
		}
		const r = await this.exec.exec(
			[
				...guards,
				`for f in '${at}'/*.db; do`,
				'\t[ -f "$f" ] && [ ! -L "$f" ] && basename -- "$f" .db',
				"done",
				"exit 0",
			].join("\n"),
		);
		if (r.exitCode !== 0) throw new Error(`listing the sessions failed (exit ${r.exitCode})`);
		return [
			...new Set(
				r.stdout
					.split("\n")
					.map((s) => s.trim())
					.filter((s) => SESSION_ID.test(s)),
			),
		].sort();
	}

	/**
	 * Writes a rendered session where the harness loads it, then its ledger
	 * (R-ET91, R-ET106). An earlier ledger of the ID goes first, so a write that
	 * fails part way leaves nothing to resume from.
	 */
	async writeRenderedSession(
		session: AgyRenderedSession,
		info: AgyRenderLedgerInfo,
	): Promise<AgySessionLedger> {
		const id = session.sessionId;
		assertSessionId(id);
		await this.deleteLedger(id);
		await this.run(
			`writing session ${id}`,
			agyWriteLayerFileScript(this.paths, `${AGY_CONVERSATIONS_DIR}/${id}.db`, "0600", "base64"),
			Buffer.from(session.bytes).toString("base64"),
		);
		const ledger = ledgerFromRender({ sessionId: id, ...info });
		await this.writeLedger(ledger);
		return ledger;
	}

	/**
	 * Records the messages a completed turn sent to or produced in the session.
	 * Returns the new ledger, or null when the session has no usable ledger, in
	 * which case none is written and the session is rendered again.
	 */
	async appendToLedger(
		sessionId: string,
		added: readonly LedgerMessage[],
	): Promise<AgySessionLedger | null> {
		const ledger = await this.readLedger(sessionId);
		if (!ledger) return null;
		const next = ledgerAppend(ledger, added);
		await this.writeLedger(next);
		return next;
	}
}
