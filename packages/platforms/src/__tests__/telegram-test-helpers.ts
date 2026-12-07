import type { Logger, PlatformConnectorConfig } from "@bound/shared";
import {
	type TelegramApi,
	TelegramApiError,
	type TelegramMessage,
	type TelegramUpdate,
} from "../connectors/telegram-api.js";

export const silentLogger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	isLevelEnabled: () => false,
};

export function telegramConfig(
	overrides: Partial<PlatformConnectorConfig> = {},
): PlatformConnectorConfig {
	return {
		platform: "telegram",
		token: "123:secret-token",
		allowed_users: ["111"],
		leadership: "auto",
		failover_threshold_ms: 30_000,
		...overrides,
	};
}

interface ApiCall {
	method: string;
	params: Record<string, unknown>;
}

type Handler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

/**
 * Scriptable Bot API fake. Long-poll `getUpdates` calls (timeout > 0) block
 * until a batch is queued with `pushUpdates`/`failNextPoll` or the request is
 * aborted, so the poll loop never spins in tests.
 */
export function createMockTelegramApi() {
	const calls: ApiCall[] = [];
	const pollQueue: Array<TelegramUpdate[] | Error> = [];
	const waiters = new Set<() => void>();
	const handlers = new Map<string, Handler>();
	const files = new Map<string, Uint8Array>();
	let nextMessageId = 1000;

	const wake = () => {
		for (const w of Array.from(waiters)) w();
	};

	const api: TelegramApi = {
		async call<T>(
			method: string,
			params: Record<string, unknown> = {},
			options?: { signal?: AbortSignal },
		): Promise<T> {
			calls.push({ method, params });
			const handler = handlers.get(method);
			if (method === "getUpdates" && params.timeout !== 0 && !handler) {
				while (pollQueue.length === 0) {
					if (options?.signal?.aborted) throw new Error("aborted");
					await new Promise<void>((resolve) => {
						const done = () => {
							waiters.delete(done);
							options?.signal?.removeEventListener("abort", done);
							resolve();
						};
						waiters.add(done);
						options?.signal?.addEventListener("abort", done, { once: true });
					});
				}
				const next = pollQueue.shift();
				if (next instanceof Error) throw next;
				return next as T;
			}
			if (handler) return (await handler(params)) as T;
			switch (method) {
				case "getUpdates":
					return [] as T;
				case "getMe":
					return { id: 999, is_bot: true, first_name: "Bound", username: "bound_bot" } as T;
				case "getChat":
					return { id: Number(params.chat_id), type: "private" } as T;
				case "sendMessage":
				case "sendPhoto":
				case "sendDocument":
					return { message_id: nextMessageId++, date: 0, chat: { id: 0, type: "private" } } as T;
				case "getFile":
					return {
						file_id: params.file_id,
						file_unique_id: "u",
						file_path: `path/${params.file_id}`,
					} as T;
				default:
					return true as T;
			}
		},
		async downloadFile(filePath: string): Promise<Uint8Array> {
			const bytes = files.get(filePath);
			if (!bytes) throw new TelegramApiError("downloadFile", 404, "Not Found");
			return bytes;
		},
	};

	return {
		api,
		calls,
		callsTo: (method: string) => calls.filter((c) => c.method === method),
		pushUpdates(updates: TelegramUpdate[]) {
			pollQueue.push(updates);
			wake();
		},
		failNextPoll(err: Error) {
			pollQueue.push(err);
			wake();
		},
		on(method: string, handler: Handler) {
			handlers.set(method, handler);
		},
		setFile(path: string, bytes: Uint8Array) {
			files.set(path, bytes);
		},
	};
}

let updateSeq = 1;

export function messageUpdate(
	overrides: Partial<TelegramMessage> & {
		from_id?: number;
		chat_id?: number;
		update_id?: number;
	} = {},
): TelegramUpdate {
	const { from_id = 111, chat_id, update_id, ...msg } = overrides;
	const chatId = chat_id ?? from_id;
	return {
		update_id: update_id ?? updateSeq++,
		message: {
			message_id: updateSeq++,
			date: 1_700_000_000,
			chat:
				chatId < 0
					? { id: chatId, type: "supergroup", title: "Ops Room" }
					: { id: chatId, type: "private", first_name: "Alice" },
			from: { id: from_id, is_bot: false, first_name: "Alice", last_name: "A", username: "alice" },
			text: "hello",
			...msg,
		},
	};
}

/** Minimal PNG signature: enough for sniffImageMediaType. */
export const PNG_BYTES = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);
