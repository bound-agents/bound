/**
 * Minimal Telegram Bot API client.
 *
 * Every Bot API method is `POST https://api.telegram.org/bot<token>/<method>`
 * with a JSON body, answering `{ ok: true, result }` or
 * `{ ok: false, error_code, description, parameters? }`. The bot token is part
 * of the URL, so nothing here ever logs or rethrows a URL: errors carry only
 * the method name, Telegram's `error_code`, and its `description`.
 */

const TELEGRAM_API_BASE_URL = "https://api.telegram.org";

/** Subset of Telegram's `User` object the connector reads. */
export interface TelegramUser {
	id: number;
	is_bot: boolean;
	first_name: string;
	last_name?: string;
	username?: string;
}

/** Subset of Telegram's `Chat` object the connector reads. */
export interface TelegramChat {
	id: number;
	type: "private" | "group" | "supergroup" | "channel";
	title?: string;
	username?: string;
	first_name?: string;
	last_name?: string;
}

interface TelegramPhotoSize {
	file_id: string;
	file_unique_id: string;
	width: number;
	height: number;
	file_size?: number;
}

interface TelegramFileDescriptor {
	file_id: string;
	file_unique_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

/** Subset of Telegram's `Message` object the connector reads. */
export interface TelegramMessage {
	message_id: number;
	date: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
	photo?: TelegramPhotoSize[];
	document?: TelegramFileDescriptor;
	audio?: TelegramFileDescriptor;
	video?: TelegramFileDescriptor;
	voice?: TelegramFileDescriptor;
	sticker?: TelegramFileDescriptor & { emoji?: string };
	reply_to_message?: { message_id: number };
	message_thread_id?: number;
}

export interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
}

export interface TelegramFile {
	file_id: string;
	file_unique_id: string;
	file_size?: number;
	file_path?: string;
}

/** A Bot API call that Telegram answered with `ok: false` (or a non-JSON body). */
export class TelegramApiError extends Error {
	readonly method: string;
	readonly errorCode: number;
	/** Seconds to wait before retrying, from `parameters.retry_after` on HTTP 429. */
	readonly retryAfter: number | undefined;

	constructor(method: string, errorCode: number, description: string, retryAfter?: number) {
		super(`Telegram ${method} failed (${errorCode}): ${description}`);
		this.name = "TelegramApiError";
		this.method = method;
		this.errorCode = errorCode;
		this.retryAfter = retryAfter;
	}
}

interface TelegramCallOptions {
	signal?: AbortSignal;
	/** Per-request timeout; defaults to 30 s. Long polls pass their poll timeout plus slack. */
	timeoutMs?: number;
}

export interface TelegramApi {
	call<T>(
		method: string,
		params?: Record<string, unknown>,
		options?: TelegramCallOptions,
	): Promise<T>;
	/** Downloads a file by the `file_path` returned from `getFile`. */
	downloadFile(filePath: string, options?: TelegramCallOptions): Promise<Uint8Array>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 30_000;

function requestSignal(options: TelegramCallOptions | undefined): AbortSignal {
	const timeout = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	return options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

export function createTelegramApi(
	token: string,
	fetchImpl: FetchLike = fetch,
	baseUrl: string = TELEGRAM_API_BASE_URL,
): TelegramApi {
	return {
		async call<T>(
			method: string,
			params: Record<string, unknown> = {},
			options?: TelegramCallOptions,
		): Promise<T> {
			const response = await fetchImpl(`${baseUrl}/bot${token}/${method}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(params),
				signal: requestSignal(options),
			});
			let body: {
				ok?: boolean;
				result?: unknown;
				error_code?: number;
				description?: string;
				parameters?: { retry_after?: number };
			};
			try {
				body = (await response.json()) as typeof body;
			} catch {
				throw new TelegramApiError(method, response.status, "non-JSON response");
			}
			if (!body.ok) {
				throw new TelegramApiError(
					method,
					body.error_code ?? response.status,
					body.description ?? "unknown error",
					body.parameters?.retry_after,
				);
			}
			return body.result as T;
		},

		async downloadFile(filePath: string, options?: TelegramCallOptions): Promise<Uint8Array> {
			const response = await fetchImpl(`${baseUrl}/file/bot${token}/${filePath}`, {
				signal: requestSignal(options),
			});
			if (!response.ok) {
				throw new TelegramApiError(
					"downloadFile",
					response.status,
					response.statusText || "HTTP error",
				);
			}
			return new Uint8Array(await response.arrayBuffer());
		},
	};
}
