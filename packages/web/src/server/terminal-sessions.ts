/**
 * Daemon-owned interactive terminal tabs (#613).
 *
 * Each session wraps one live PTY backend (in production an unkernel VM of
 * its own, see `createUnkernelPtySession`). Sessions live in memory until a
 * client closes them or the daemon stops; a browser refresh or WebSocket
 * reconnect reattaches by session id and replays a bounded scrollback ring.
 * A session whose shell exited stays listed (status `exited`) until closed,
 * so the tab can show how it ended.
 */

/** How a terminal backend's program ended. */
export interface TerminalEnd {
	kind: string;
	exitCode: number | null;
}

/** The live PTY a session drives. */
export interface TerminalBackend {
	readonly output: ReadableStream<Uint8Array>;
	write(data: string): Promise<void>;
	resize(cols: number, rows: number): void;
	close(): Promise<void>;
	readonly ended: Promise<TerminalEnd>;
}

export type TerminalSpawner = (
	size: { cols: number; rows: number },
	reportNotice: (message: string) => void,
) => Promise<TerminalBackend>;

export interface TerminalSessionInfo {
	id: string;
	title: string;
	cols: number;
	rows: number;
	created_at: string;
	status: "running" | "exited";
	exit_code: number | null;
}

export interface TerminalListener {
	onOutput(data: string): void;
	onNotice?(message: string): void;
	onExit(info: TerminalSessionInfo): void;
}

export interface TerminalAttachment {
	info: TerminalSessionInfo;
	/** Recent output (at most the scrollback cap), oldest first. */
	replay: string;
	/** Latest notice issued with no attached listener, consumed on attach. */
	notice?: string;
	detach(): void;
}

export class TerminalSessionError extends Error {
	constructor(
		readonly code: "not_found" | "limit" | "spawn_failed" | "invalid_size",
		message: string,
	) {
		super(message);
		this.name = "TerminalSessionError";
	}
}

const DEFAULT_SCROLLBACK_CHARS = 256 * 1024;
const DEFAULT_MAX_SESSIONS = 16;
const MAX_COLS = 1000;
const MAX_ROWS = 500;

/** Bounded text ring: keeps the newest `capacity` characters across chunks. */
export class ScrollbackRing {
	private chunks: string[] = [];
	private size = 0;

	constructor(readonly capacity: number) {}

	push(chunk: string): void {
		if (chunk.length === 0 || this.capacity <= 0) return;
		if (chunk.length >= this.capacity) {
			this.chunks = [chunk.slice(chunk.length - this.capacity)];
			this.size = this.capacity;
			return;
		}
		this.chunks.push(chunk);
		this.size += chunk.length;
		while (this.size > this.capacity) {
			const head = this.chunks[0] as string;
			const over = this.size - this.capacity;
			if (head.length <= over) {
				this.chunks.shift();
				this.size -= head.length;
			} else {
				this.chunks[0] = head.slice(over);
				this.size -= over;
			}
		}
		if (this.chunks.length > 512) this.chunks = [this.chunks.join("")];
	}

	get length(): number {
		return this.size;
	}

	toString(): string {
		return this.chunks.join("");
	}
}

export function validTerminalSize(cols: unknown, rows: unknown): boolean {
	return (
		Number.isInteger(cols) &&
		Number.isInteger(rows) &&
		(cols as number) >= 1 &&
		(cols as number) <= MAX_COLS &&
		(rows as number) >= 1 &&
		(rows as number) <= MAX_ROWS
	);
}

interface Session {
	info: TerminalSessionInfo;
	backend: TerminalBackend;
	ring: ScrollbackRing;
	listeners: Set<TerminalListener>;
	pump: Promise<void>;
	pendingNotice?: string;
}

export interface TerminalSessionManagerOptions {
	spawn: TerminalSpawner;
	/** Characters of scrollback replayed on attach. Default 256 KiB. */
	scrollbackChars?: number;
	/** Most sessions (running or exited) held at once. Default 16. */
	maxSessions?: number;
	newId?: () => string;
	now?: () => Date;
	logger?: { warn(message: string, context?: Record<string, unknown>): void };
}

export class TerminalSessionManager {
	private readonly sessions = new Map<string, Session>();
	private readonly changeListeners = new Set<(sessions: TerminalSessionInfo[]) => void>();
	private readonly scrollbackChars: number;
	private readonly maxSessions: number;
	private readonly newId: () => string;
	private readonly now: () => Date;
	private counter = 0;
	private stopped = false;

	constructor(private readonly options: TerminalSessionManagerOptions) {
		this.scrollbackChars = options.scrollbackChars ?? DEFAULT_SCROLLBACK_CHARS;
		this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
		this.newId = options.newId ?? (() => crypto.randomUUID());
		this.now = options.now ?? (() => new Date());
	}

	/** Start a new terminal; rejects with {@link TerminalSessionError}. */
	async create(request: {
		cols: number;
		rows: number;
		title?: string;
	}): Promise<TerminalSessionInfo> {
		if (this.stopped)
			throw new TerminalSessionError("spawn_failed", "terminal sessions are stopped");
		if (!validTerminalSize(request.cols, request.rows)) {
			throw new TerminalSessionError("invalid_size", "cols/rows out of range");
		}
		if (this.sessions.size >= this.maxSessions) {
			throw new TerminalSessionError("limit", `at most ${this.maxSessions} terminal sessions`);
		}
		let backend: TerminalBackend;
		let session: Session | undefined;
		let pendingNotice: string | undefined;
		try {
			backend = await this.options.spawn({ cols: request.cols, rows: request.rows }, (message) => {
				if (!session) {
					pendingNotice = message;
					return;
				}
				let delivered = false;
				for (const listener of session.listeners) {
					if (!listener.onNotice) continue;
					delivered = true;
					listener.onNotice(message);
				}
				if (!delivered) session.pendingNotice = message;
			});
		} catch (error) {
			throw new TerminalSessionError(
				"spawn_failed",
				error instanceof Error ? error.message : String(error),
			);
		}
		if (this.stopped) {
			await backend.close().catch(() => {});
			throw new TerminalSessionError("spawn_failed", "terminal sessions are stopped");
		}
		this.counter++;
		const info: TerminalSessionInfo = {
			id: this.newId(),
			title: request.title?.trim() || `shell ${this.counter}`,
			cols: request.cols,
			rows: request.rows,
			created_at: this.now().toISOString(),
			status: "running",
			exit_code: null,
		};
		session = {
			info,
			backend,
			ring: new ScrollbackRing(this.scrollbackChars),
			listeners: new Set(),
			pump: Promise.resolve(),
			pendingNotice,
		};
		const liveSession = session;
		this.sessions.set(info.id, liveSession);
		liveSession.pump = this.pump(liveSession);
		void backend.ended.then(
			(end) => this.markExited(liveSession, end.exitCode),
			() => this.markExited(liveSession, null),
		);
		this.notifyChanged();
		return { ...info };
	}

	private async pump(session: Session): Promise<void> {
		const decoder = new TextDecoder();
		const reader = session.backend.output.getReader();
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				const textChunk = decoder.decode(value, { stream: true });
				if (textChunk.length > 0) this.emitOutput(session, textChunk);
			}
		} catch (error) {
			this.options.logger?.warn("terminal output stream failed", {
				session: session.info.id,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			const tail = decoder.decode();
			if (tail.length > 0) this.emitOutput(session, tail);
			reader.releaseLock();
		}
	}

	private emitOutput(session: Session, data: string): void {
		session.ring.push(data);
		for (const listener of session.listeners) listener.onOutput(data);
	}

	private async markExited(session: Session, exitCode: number | null): Promise<void> {
		await session.pump;
		if (session.info.status === "exited") return;
		session.info.status = "exited";
		session.info.exit_code = exitCode;
		const info = { ...session.info };
		for (const listener of session.listeners) listener.onExit(info);
		if (this.sessions.get(session.info.id) === session) this.notifyChanged();
	}

	list(): TerminalSessionInfo[] {
		return [...this.sessions.values()].map((s) => ({ ...s.info }));
	}

	get(id: string): TerminalSessionInfo | null {
		const s = this.sessions.get(id);
		return s ? { ...s.info } : null;
	}

	/** Attach a listener and get the scrollback; null for an unknown id. */
	attach(id: string, listener: TerminalListener): TerminalAttachment | null {
		const session = this.sessions.get(id);
		if (!session) return null;
		session.listeners.add(listener);
		const notice = listener.onNotice ? session.pendingNotice : undefined;
		if (notice !== undefined) session.pendingNotice = undefined;
		return {
			info: { ...session.info },
			replay: session.ring.toString(),
			...(notice !== undefined && { notice }),
			detach: () => {
				session.listeners.delete(listener);
			},
		};
	}

	write(id: string, data: string): boolean {
		const session = this.sessions.get(id);
		if (session?.info.status !== "running") return false;
		session.backend.write(data).catch(() => {});
		return true;
	}

	resize(id: string, cols: number, rows: number): boolean {
		const session = this.sessions.get(id);
		if (!session || !validTerminalSize(cols, rows)) return false;
		session.info.cols = cols;
		session.info.rows = rows;
		if (session.info.status === "running") {
			try {
				session.backend.resize(cols, rows);
			} catch {
				// A pty that ended between the check and the call has nothing to resize.
			}
		}
		return true;
	}

	/** Hang up and forget a session. */
	async close(id: string): Promise<boolean> {
		const session = this.sessions.get(id);
		if (!session) return false;
		this.sessions.delete(id);
		await session.backend.close().catch(() => {});
		session.listeners.clear();
		this.notifyChanged();
		return true;
	}

	/** Close every session (daemon shutdown); later creates fail. */
	async closeAll(): Promise<void> {
		this.stopped = true;
		const all = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.all(
			all.map(async (s) => {
				s.listeners.clear();
				await s.backend.close().catch(() => {});
			}),
		);
		if (all.length > 0) this.notifyChanged();
	}

	/** Hear every change to the session list. */
	onChange(listener: (sessions: TerminalSessionInfo[]) => void): () => void {
		this.changeListeners.add(listener);
		return () => {
			this.changeListeners.delete(listener);
		};
	}

	private notifyChanged(): void {
		const sessions = this.list();
		for (const listener of this.changeListeners) listener(sessions);
	}
}
