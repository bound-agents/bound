/**
 * Zod schemas for relay payload types. Use with parseJsonSafe() to validate
 * relay payloads at trust boundaries (incoming relay messages, sync responses).
 */
import { z } from "zod";
import { durationStringSchema } from "./durations.js";
import { REASONING_EFFORT_LEVELS } from "./reasoning-effort.js";
import { SATELLITE_TRANSFER_ID_PATTERN, SATELLITE_TRANSFER_MAX_BYTES } from "./satellite-ref.js";

const transferId = z.string().regex(SATELLITE_TRANSFER_ID_PATTERN);
const transferDeadline = z.number().int().positive();
export const satelliteTransferDataSchema = z
	.base64()
	.max(4 * Math.ceil(SATELLITE_TRANSFER_MAX_BYTES / 3));
export const satelliteTransferPayloadSchema = z.discriminatedUnion("op", [
	z.strictObject({ op: z.literal("reserve"), id: transferId, deadline_ms: transferDeadline }),
	z.strictObject({ op: z.literal("read"), id: transferId, deadline_ms: transferDeadline }),
	z.strictObject({
		op: z.literal("write"),
		id: transferId,
		deadline_ms: transferDeadline,
		data: satelliteTransferDataSchema,
	}),
	z.strictObject({ op: z.literal("drop"), id: transferId }),
]);
export type SatelliteTransferPayload = z.infer<typeof satelliteTransferPayloadSchema>;

export const toolCallPayloadSchema = z.object({
	tool: z.string().min(1),
	args: z.record(z.string(), z.unknown()),
	timeout_ms: z.number().int().positive(),
});

export const resourceReadPayloadSchema = z.object({
	resource_uri: z.string().min(1),
	timeout_ms: z.number().int().positive(),
	/**
	 * Owning MCP server on the target host. When present the target reads from
	 * exactly that client and answers with a {@link resourceReadResultSchema}
	 * JSON envelope in `stdout`, so binary (`blob`) resources survive the hop.
	 * When absent the target scans every client and answers with the raw
	 * content string. A host that does not recognise `server_name` strips it
	 * and answers with the raw content too, so readers accept both shapes.
	 */
	server_name: z.string().min(1).optional(),
});

/**
 * Versioned sentinel field carried by every {@link resourceReadResultSchema}
 * envelope. A host that predates named reads answers with the raw resource
 * content instead, which may itself be a JSON document; the sentinel is what
 * separates an envelope from such a resource, so a reader never mistakes one
 * for the other.
 */
export const RESOURCE_READ_ENVELOPE_MARKER = "__bound_resource_envelope";

/**
 * `stdout` envelope of a `resource_read` result for a request that named its
 * `server_name`. `content` is UTF-8 text when `isBinary` is false and base64
 * bytes when it is true — the same split as the MCP wire's `text` / `blob`.
 * Strict: a document carrying the sentinel plus unknown keys is not an
 * envelope.
 */
export const resourceReadResultSchema = z.strictObject({
	[RESOURCE_READ_ENVELOPE_MARKER]: z.literal(1),
	uri: z.string(),
	content: z.string(),
	isBinary: z.boolean(),
	mimeType: z.string().optional(),
});

export const promptInvokePayloadSchema = z.object({
	prompt_name: z.string().min(1),
	prompt_args: z.record(z.string(), z.unknown()),
	timeout_ms: z.number().int().positive(),
});

export const cancelPayloadSchema = z.object({
	ref_id: z.string().min(1),
	reason: z.string().optional(),
});

// Notification wakeup routed to the thread's live WS-session host (#91
// regression under unified delegation). `payload` is the dispatch
// notification body (proactive/introspect/task_complete shapes) — opaque to
// the relay; the receiving host enqueues it verbatim into its LOCAL
// dispatch spool and wakes the thread beside its session. A wake for a user
// message already stored in a background aux's thread carries `message_id`
// instead, and the aux's owner queues that message (#970).
export const notifyWakeupPayloadSchema = z
	.object({
		thread_id: z.string().min(1),
		payload: z.record(z.string(), z.unknown()).optional(),
		message_id: z.string().min(1).optional(),
		notification_id: z.string().min(1).optional(),
		idempotency_key: z.string().min(1).optional(),
	})
	.refine((wire) => (wire.payload === undefined) !== (wire.message_id === undefined), {
		message: "exactly one of payload and message_id",
	});

/**
 * `mcp_auth_handoff` payload (MCP OAuth RFC §8, R-MO19). Carries a resolver's
 * caught authorize-leg outcome to the owning host, which alone performs the
 * code-for-token exchange (R-MO20). Exactly one of `code` (success) or `error`
 * (authorize-leg error, RFC 6749 §4.1.2.1) is set. NEVER a token, NEVER a
 * client_secret (R-MO29/R-MO30). All fields byte-replayed on the owner's token
 * POST; the owner re-derives nothing (R-MO19/R-MO20).
 */
export const mcpAuthHandoffPayloadSchema = z.object({
	/** The deterministic challenge id this outcome resolves (R-MO6). */
	challenge_id: z.string().min(1),
	/** The MCP server name (owner keys its config + token bundle by this). */
	server_name: z.string().min(1),
	/** Per-attempt CSRF state the resolver awaited; carried for owner-side traceability. */
	state: z.string().min(1),
	/** Authorization code on the success path; absent on the error path. */
	code: z.string().min(1).optional(),
	/** PKCE verifier that produced the authorize challenge; present with `code`. */
	code_verifier: z.string().min(1).optional(),
	/** Exact redirect_uri string used at /authorize; byte-replayed on the token POST. */
	redirect_uri: z.string().min(1).optional(),
	/** Canonical RFC 8707 resource used at /authorize; byte-replayed and owner-confirmed. */
	resource: z.string().optional(),
	/** Authorization-server issuer the resolver discovered; owner independently re-validates. */
	issuer: z.string().min(1).optional(),
	/**
	 * RFC 9207 §2.4 `iss` echoed on the authorize-leg redirect, carried verbatim so the
	 * owner's token POST re-validates it against the issuer it independently discovered. An
	 * AS that advertises `authorization_response_iss_parameter_supported` (e.g. Sentry) sends
	 * `iss` on the callback; dropping it makes the SDK's exchange throw IssuerMismatchError.
	 */
	iss: z.string().min(1).optional(),
	/** Registration client_id used (config-declared or DCR result); NEVER a secret. */
	client_id: z.string().min(1).optional(),
	/** Authorize-leg error code (RFC 6749 §4.1.2.1) on the error path; owner classifies it. */
	error: z.string().min(1).optional(),
	/** Optional authorize-leg error_description for the failure_reason surface. */
	error_description: z.string().optional(),
});

export const clientToolPayloadSchema = z.object({
	thread_id: z.string().min(1),
	call_id: z.string().min(1),
	tool_name: z.string().min(1),
	args: z.record(z.string(), z.unknown()),
	timeout_ms: z.number().int().positive(),
	/**
	 * Workspace reference (`name` or `name@host`) the session thread is bound to
	 * (#342/#421). Lets the workspace host attach the thread on demand when the
	 * call arrives before the binding row has synced.
	 */
	workspace: z.string().min(1).optional(),
	/**
	 * Satellite ref (`name@host`, #547) the call must run on. The session host
	 * delivers it only to the connection holding that ref.
	 */
	target: z.string().min(1).optional(),
	/** The `tool_call` message that made the call (#1016). Older producers omit it. */
	call_message: z.string().min(1).optional(),
});

/**
 * `mcp_app_proxy` payload (MCP OAuth RFC §11, R-MO27b). Carries a browser MCP-App
 * proxy request from the SERVING web host to the OWNING host of an app-bearing
 * http server, so the owner resolves the upstream URL + credential from ITS OWN
 * config/token store and attaches the token at its own edge (tokens never move,
 * R-MO24). The serving host forwards only the JSON-RPC request body and an
 * ALLOW-LISTED subset of MCP protocol headers — NEVER a browser cookie or
 * Authorization header (the owner mints its own). The transport the browser
 * drives is Streamable HTTP request/response POST (verified against
 * mcp-app-host.ts `StreamableHTTPClientTransport` + mcp-apps-bootstrap.ts
 * `listTools`/`callTool`); there is no standalone server→client GET SSE stream to
 * carry, so this kind is request/response only. A POST whose response is
 * `text/event-stream` returns its framed body in `body_base64` verbatim.
 */
export const mcpAppProxyPayloadSchema = z.object({
	/** The MCP server name the owner keys its config + token bundle by. */
	server_name: z.string().min(1),
	/** HTTP method the browser issued (POST for JSON-RPC; GET/DELETE for session ops). */
	method: z.string().min(1),
	/** Allow-listed request headers only (accept, content-type, mcp-session-id, mcp-protocol-version). */
	headers: z.record(z.string(), z.string()),
	/** Base64-encoded request body (JSON-RPC), or empty for a bodyless method. */
	body_base64: z.string(),
});

/**
 * `route_health` request payload. Empty: the owner reports every route it serves.
 * Strict so an unexpected field from a newer requester fails loudly rather than
 * being silently ignored.
 */
export const routeHealthRequestPayloadSchema = z.object({}).strict();

/**
 * `thread_cancel` request payload (#1077). `boundary` is the cancelling client's
 * last numbered message (#993); without one, `issued_at` (the sender's clock)
 * bounds what the stop covers. `deadline` is when the stop stops meaning
 * anything: a receiver past it does nothing. Not strict: a newer sender may add
 * fields an older receiver can ignore.
 */
export const threadCancelPayloadSchema = z.object({
	cancel_id: z.string().min(1).max(200),
	thread_id: z.string().min(1).max(200),
	boundary: z
		.object({ client_id: z.string().min(1).max(100), last_seq: z.number().int().nonnegative() })
		.optional(),
	issued_at: z.string().datetime().optional(),
	deadline: z.string().datetime(),
	/**
	 * Piece 13 step 7 (R-ET73): stop only this external wake's turn, never the rest of the
	 * thread. An older receiver strips the field and stops the whole thread, so a sender may
	 * set it only for a route host at or above EXTERNAL_WAKE_MIN_VERSION.
	 */
	wake_id: z.string().min(1).max(200).optional(),
	/**
	 * With `wake_id`: void the wake only if it has not started; a running turn is left alone
	 * and reported `run_stopped: false` with `wake: "running"`. A receiver that predates the
	 * field strips it and applies a full stop of that wake (its provider hook included), so a
	 * sender may set it only for a route host at or above EXTERNAL_WAKE_MIN_VERSION, which
	 * must name a release containing this field.
	 */
	only_if_unstarted: z.boolean().optional(),
});
export type ThreadCancelPayload = z.infer<typeof threadCancelPayloadSchema>;

/** `thread_cancel` answer, carried as the JSON `stdout` of a `result` (#1077). */
export const threadCancelAnswerSchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("applied"),
		run_stopped: z.boolean(),
		/** A run that began after the stop was left running: a turn still runs there. */
		run_spared: z.boolean().optional(),
		stopped: z.array(z.string()),
		/** Answer to `only_if_unstarted`: what the wake is on the route host. */
		wake: z.enum(["void", "ended", "refused", "running"]).optional(),
	}),
	z.object({ status: z.literal("expired") }),
	z.object({ status: z.literal("failed"), error: z.string() }),
]);
export type ThreadCancelAnswer = z.infer<typeof threadCancelAnswerSchema>;

/**
 * `external_wake_probe` request payload (#1085 R-ET178): a host about to evict a running task
 * whose record names an external wake asks the host of the wake's route what became of it.
 * Not strict: a newer sender may add fields an older receiver can ignore.
 */
export const externalWakeProbePayloadSchema = z.object({
	wake_id: z.string().min(1).max(200),
	task_id: z.string().min(1).max(200),
});
export type ExternalWakeProbePayload = z.infer<typeof externalWakeProbePayloadSchema>;

/**
 * `external_wake_probe` answer, carried as the JSON `stdout` of a `result` (#1085 R-ET179 to
 * R-ET181). `running`: the wake is claimed or its turn runs, left alone (R-ET191). `voided`: it
 * had not started and now never starts (R-ET180). `refused`: refused or stopped before it
 * started. `ended`: the turn's ID, status and final message (R-ET181). `declined`: the route
 * host does not answer this asker (R-ET179); the asker treats it as not answered (R-ET200).
 */
export const externalWakeProbeAnswerSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("running") }),
	z.object({ status: z.literal("voided") }),
	z.object({ status: z.literal("refused") }),
	z.object({ status: z.literal("declined") }),
	z.object({
		status: z.literal("ended"),
		turn_id: z.string().nullable(),
		turn_status: z.string().nullable(),
		final_message_id: z.string().nullable(),
	}),
]);
export type ExternalWakeProbeAnswer = z.infer<typeof externalWakeProbeAnswerSchema>;

/**
 * `oauth_callback_listen` payload (#329). Asks a capture host — the machine the
 * operator's browser runs on — to bind (`start`) or release (`stop`) a temporary
 * `127.0.0.1:1455` ChatGPT OAuth callback listener for one web-UI login session
 * that lives on the requesting host. The PKCE verifier never leaves the
 * requester: the capture host only learns the session id, the CSRF `state` it
 * must match, and how long to listen.
 */
export const oauthCallbackListenPayloadSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("start"),
		session_id: z.string().min(1),
		state: z.string().min(1),
		ttl_ms: z.number().int().positive(),
	}),
	z.strictObject({
		action: z.literal("stop"),
		session_id: z.string().min(1),
	}),
]);

export type OAuthCallbackListenPayload = z.infer<typeof oauthCallbackListenPayloadSchema>;

/**
 * `oauth_callback_listen` answer, carried as the JSON `stdout` of a `result`
 * response. `listening: false` carries the reason (port busy, no capture
 * support wired) so the requester falls back to the paste-redirect path.
 */
export const oauthCallbackListenResultSchema = z.strictObject({
	listening: z.boolean(),
	error: z.string().optional(),
});

export type OAuthCallbackListenResult = z.infer<typeof oauthCallbackListenResultSchema>;

/**
 * `oauth_callback_deliver` payload (#329). The capture host relays the caught
 * authorize-leg outcome back to the host that owns the login session, which
 * alone holds the PKCE verifier and performs the code-for-token exchange.
 * Exactly one of `code` (success) or `error` (authorize-leg error) is set.
 * NEVER a token.
 */
export const oauthCallbackDeliverPayloadSchema = z
	.strictObject({
		session_id: z.string().min(1),
		state: z.string().min(1),
		code: z.string().min(1).optional(),
		error: z.string().min(1).optional(),
	})
	.refine((p) => (p.code === undefined) !== (p.error === undefined), {
		message: "exactly one of code or error must be set",
	});

export type OAuthCallbackDeliverPayload = z.infer<typeof oauthCallbackDeliverPayloadSchema>;

/**
 * `oauth_provider_request` payload (#448). Relays one web-UI model provider
 * OAuth login action (list / start / complete / status / cancel) to the host
 * that declares the backend. The owner runs the login against its OWN token
 * store and backend, so the PKCE verifier, the device code, and every token
 * stay on the owner — the same split MCP OAuth uses (tokens never move). The
 * pasted redirect URL (`complete`) carries a one-time code, never a token.
 *
 * Antigravity sign-in (2026-12-29-antigravity-external-turns.md R-ET67,
 * R-ET68, R-ET69) runs on the Antigravity leader: `complete` carries the
 * operator's `code` (fed to `agy login` on stdin, never logged), `confirm`
 * names the `account` the operator saw, and `sign_out` tombstones the login.
 *
 * `capture_host` names where a ChatGPT localhost:1455 callback is caught: the
 * owner's own site id, a peer's site id (normally the requester, where the
 * operator's browser runs), or `none` for the paste-only path.
 */
export const oauthProviderRequestPayloadSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("list") }),
	z.strictObject({
		action: z.literal("start"),
		backend_id: z.string().min(1),
		capture_host: z.string().min(1).optional(),
	}),
	z.strictObject({
		action: z.literal("complete"),
		backend_id: z.string().min(1),
		session_id: z.string().min(1),
		redirect_url: z.string().optional(),
		code: z.string().min(1).optional(),
	}),
	z.strictObject({
		action: z.literal("confirm"),
		backend_id: z.string().min(1),
		session_id: z.string().min(1),
		account: z.string().min(1),
	}),
	z.strictObject({
		action: z.literal("sign_out"),
		backend_id: z.string().min(1),
	}),
	z.strictObject({
		action: z.literal("status"),
		backend_id: z.string().min(1),
		session_id: z.string().min(1),
	}),
	z.strictObject({
		action: z.literal("cancel"),
		backend_id: z.string().min(1),
		session_id: z.string().min(1).optional(),
	}),
]);

export type OAuthProviderRequestPayload = z.infer<typeof oauthProviderRequestPayloadSchema>;

/**
 * `oauth_provider_request` answer, carried as the JSON `stdout` of a `result`
 * response: the HTTP status and JSON body the owner's own
 * `/api/oauth/providers` route produced for the action.
 */
export const oauthProviderRequestResultSchema = z.strictObject({
	status: z.number().int().min(100).max(599),
	body: z.unknown(),
});

export type OAuthProviderRequestResult = z.infer<typeof oauthProviderRequestResultSchema>;

/**
 * One route in a `route_health` snapshot. `next_trial_in_ms` is RELATIVE to the
 * moment the owner built the snapshot, so the requester converts it against its
 * own receipt clock instead of trusting a peer's wall clock (clock skew between
 * hosts would otherwise shift the backoff countdown).
 */
export const routeHealthEntrySchema = z.object({
	route_id: z.string().min(1),
	status: z.enum(["healthy", "backoff", "half_open"]),
	next_trial_in_ms: z.number().nonnegative().nullable(),
});

/**
 * `route_health` response snapshot, carried as the JSON `stdout` of a `result`
 * response (the same envelope `platform_request` uses).
 */
export const routeHealthSnapshotSchema = z.object({
	routes: z.array(routeHealthEntrySchema),
});

export type RouteHealthSnapshot = z.infer<typeof routeHealthSnapshotSchema>;

export const clientResultPayloadSchema = z.object({
	call_id: z.string().min(1),
	content: z.string(),
	is_error: z.boolean(),
});

/**
 * First release that honours `sender_metadata` on a `range` segment. An older
 * consumer ignores the flag and renders the range without sender metadata, so a
 * producer sets it only when every candidate host is at least this release.
 */
export const SENDER_METADATA_MIN_VERSION = "0.0.346";

/**
 * First release whose hub forwards a relayed `intake` under its own key (#995).
 * Older hubs acknowledge the relay and then drop the forward, so a leading spoke
 * keeps waking the bound task for them. Must name a release that contains #995.
 */
export const INTAKE_FORWARD_MIN_VERSION = "0.0.357";

/**
 * The single delegation wire representation (R-UD3). Mirrors the `ContextSegment`
 * type in types.ts. A delegated inference payload carries `segments` instead of
 * raw `messages`: zero or more `inline` segments plus AT MOST ONE `range` segment
 * over the confirmed-synced history prefix. There is no `messages_file_ref` — a
 * range-pointer is kilobytes regardless of token count, so the >2MB files-table
 * offload race is removed, not relocated.
 */
export const contextSegmentSchema = z.union([
	z.object({ kind: z.literal("inline"), message: z.unknown() }),
	z.object({
		kind: z.literal("range"),
		thread_id: z.string().min(1),
		anchor_created_at: z.string().min(1),
		count: z.number().int().nonnegative(),
		sender_metadata: z.boolean().optional(),
	}),
]);

/**
 * The external form of `notify_wakeup` (Antigravity RFC §4.3, R-ET75 to R-ET79):
 * a wake that a starting host sends to the host of an external route, with the
 * context it assembled. Every field is required; the route host refuses a wake
 * that lacks one and substitutes no default (R-ET76). Unknown extra fields are
 * ignored, so a newer sender's additions do not refuse the wake.
 */
/**
 * The key an erasure matches for repeated text (R-ET106, R-ET113): `thread:<id>` is a
 * thread's summary or title, `memory:<id>` a semantic_memory row. Shared by the
 * context assembler (agent), the queued-wake erasure (core) and the wake schema.
 */
export function repeatedSourceKey(kind: "thread" | "memory", id: string): string {
	return `${kind}:${id}`;
}

const REPEATED_SOURCE_KEY = /^(thread|memory):.+$/;

/** The hashes one repeated key carries; only the fields its kind allows (checked below). */
const repeatedHashEntrySchema = z.strictObject({
	summary: z.string().min(1).optional(),
	title: z.string().min(1).optional(),
	value: z.string().min(1).optional(),
});
export type RepeatedHashEntry = z.infer<typeof repeatedHashEntrySchema>;

/**
 * Step 5: `repeated.hashes` is required. Every key has an entry with at least one hash;
 * a `thread:` key carries only `summary`/`title`, a `memory:` key only `value`; no entry
 * without a key. Issues name the path `repeated.hashes` only, never a key or a hash.
 */
function repeatedHashesProblem(
	keys: readonly string[],
	hashes: Record<string, unknown>,
): string | null {
	const listed = new Set(keys);
	if (Object.keys(hashes).some((key) => !listed.has(key))) return "entry without a key";
	for (const key of keys) {
		if (!Object.hasOwn(hashes, key)) return "key without an entry";
		const entry = repeatedHashEntrySchema.safeParse(hashes[key]);
		if (!entry.success) return "malformed entry";
		const { summary, title, value } = entry.data;
		if (key.startsWith("thread:")) {
			if (value !== undefined || (summary === undefined && title === undefined))
				return "thread entry needs summary or title only";
		} else if (value === undefined || summary !== undefined || title !== undefined) {
			return "memory entry needs value only";
		}
	}
	return null;
}

export const externalNotifyWakeupPayloadSchema = z
	.object({
		thread_id: z.string().min(1),
		model: z.string().min(1),
		route_id: z.string().min(1),
		/** One of the native effort values; anything else is refused (D4). */
		thinking_level: z.enum(REASONING_EFFORT_LEVELS),
		/** Each triggering message, with the sending client's ID and sequence where they exist. */
		triggers: z.array(
			z.object({
				message_id: z.string().min(1),
				client_id: z.string().min(1).optional(),
				sequence: z.number().int().nonnegative().optional(),
			}),
		),
		/** How many triggers the wake was built with; erasure may later drop some (D7). */
		trigger_count: z.number().int().nonnegative(),
		/**
		 * The summaries and memories whose text the context repeats (R-ET106), as
		 * {@link repeatedSourceKey} keys. A context whose repeated sources are unknown
		 * cannot be erased precisely and is refused (R-ET113, D7).
		 */
		repeated: z
			.object({
				known: z.literal(true),
				keys: z.array(z.string().regex(REPEATED_SOURCE_KEY)),
				/**
				 * Step 5: per key, the hash ({@link hashSystemPromptString} of the text) of each
				 * field whose text the context repeats: `summary` and/or `title` for a
				 * `thread:` key, `value` for a `memory:` key (see {@link repeatedHashesProblem}).
				 */
				hashes: z.record(z.string(), z.unknown()),
			})
			.superRefine((r, ctx) => {
				const problem = repeatedHashesProblem(r.keys, r.hashes);
				if (problem) ctx.addIssue({ code: "custom", path: ["hashes"], message: problem });
			})
			.transform((r) => ({
				known: r.known,
				keys: r.keys,
				hashes: r.hashes as Record<string, RepeatedHashEntry>,
			})),
		owner_user_id: z.string().min(1),
		/** The main agent is named as such; an aux agent by its ID. */
		agent: z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("main") }),
			z.object({ kind: z.literal("aux"), id: z.string().min(1) }),
		]),
		/** The tools the loop has, as tool definitions. */
		tools: z.array(z.looseObject({ name: z.string().min(1) })),
		/**
		 * `all` for the system/operator principal, else the user IDs it reads for, stored
		 * sorted and without duplicates. An empty list reads shared files only, as an empty
		 * scope does for `canUserReadFile` (D3).
		 */
		file_read_scope: z.union([
			z.literal("all"),
			z.array(z.string().min(1)).transform((ids) => [...new Set(ids)].sort()),
		]),
		/** The assembled context, its parts kept separate (R-ET77, R-ET78). */
		context: z.object({
			identity: z.string(),
			stable: z.string(),
			/** Null when the session supplied no project instructions. */
			project: z
				.object({ text: z.string(), satellite: z.string().min(1), directory: z.string().min(1) })
				.nullable(),
			history: z.array(contextSegmentSchema),
			/**
			 * The stored rows the history was made from, oldest first (R-ET79), ids unique,
			 * each with how the history used it (`AssembledHistorySource.use`). A source
			 * without a use counts as `message`.
			 */
			history_sources: z
				.array(
					z.object({
						id: z.string().min(1),
						content_hash: z.string().min(1),
						use: z.enum(["message", "folded", "purged", "purge-record", "not-shown"]).optional(),
					}),
				)
				.refine((sources) => new Set(sources.map((s) => s.id)).size === sources.length, {
					message: "duplicate id",
				}),
			varying: z.union([z.string(), z.array(z.unknown())]),
		}),
		idempotency_key: z.string().min(1).optional(),
		/** #1085 R-ET176: the task a task run's wake runs; other wakes carry none. */
		task_id: z.string().min(1).optional(),
		/** R-ET108: the run uses no thread history; absent means false. */
		no_history: z.boolean().optional(),
		/** Only an erased stub kept for its fence carries this; a wake never does. */
		erased: z.never().optional(),
	})
	.refine((wake) => wake.trigger_count >= wake.triggers.length, {
		path: ["trigger_count"],
		message: "below the triggers carried",
	});
export type ExternalNotifyWakeupPayload = z.infer<typeof externalNotifyWakeupPayloadSchema>;
export type LegacyNotifyWakeupPayload = z.infer<typeof notifyWakeupPayloadSchema>;

/**
 * Whether a decoded `notify_wakeup` payload is the external form: an object naming
 * any of {@link EXTERNAL_WAKE_FIELDS}, whatever else it carries.
 */
export function isExternalNotifyWakeup(raw: unknown): boolean {
	return (
		typeof raw === "object" &&
		raw !== null &&
		EXTERNAL_WAKE_FIELDS.some((field) => Object.hasOwn(raw, field))
	);
}

/** Fields that make a `notify_wakeup` the external form; any one of them suffices. */
export const EXTERNAL_WAKE_FIELDS = [
	"model",
	"route_id",
	"thinking_level",
	"triggers",
	"trigger_count",
	"repeated",
	"owner_user_id",
	"agent",
	"tools",
	"file_read_scope",
	"context",
] as const;

/**
 * #1085 piece 14d (R-ET36, §4.3): the continuation form of `notify_wakeup`, sent by
 * a route host back to the starting host when an external turn's work continues on a
 * native route. `continues` is the turn, `wake_id` the starting host's wake being
 * continued, `records` the rows the turn recorded, each keeping its ID so storing
 * them again changes nothing. A `system` role is never carried (invariant #19).
 */
export const continuationRecordSchema = z.object({
	id: z.string().min(1),
	role: z.enum(["assistant", "tool_call", "tool_result"]),
	content: z.string(),
	created_at: z.string().datetime({ offset: true }),
	tool_name: z.string().min(1).nullable().optional(),
	model_id: z.string().min(1).nullable().optional(),
	exit_code: z.number().int().nullable().optional(),
	metadata: z.string().nullable().optional(),
});
export type ContinuationRecord = z.infer<typeof continuationRecordSchema>;

export const continuationNotifyWakeupPayloadSchema = z.object({
	thread_id: z.string().min(1),
	continues: z.string().min(1),
	wake_id: z.string().min(1),
	records: z
		.array(continuationRecordSchema)
		.refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length, {
			message: "duplicate id",
		}),
	idempotency_key: z.string().min(1).optional(),
});
export type ContinuationNotifyWakeupPayload = z.infer<typeof continuationNotifyWakeupPayloadSchema>;

/** A decoded `notify_wakeup` is the continuation form when it names `continues`. */
export function isContinuationNotifyWakeup(raw: unknown): boolean {
	return typeof raw === "object" && raw !== null && Object.hasOwn(raw, "continues");
}

export type ParsedNotifyWakeup =
	| { form: "legacy"; value: LegacyNotifyWakeupPayload }
	| { form: "legacy-invalid"; error: string }
	| { form: "external"; value: ExternalNotifyWakeupPayload }
	| { form: "external-invalid"; error: string }
	| { form: "continuation"; value: ContinuationNotifyWakeupPayload }
	| { form: "continuation-invalid"; error: string };

/**
 * Classify and validate a `notify_wakeup` payload. A payload naming none of
 * {@link EXTERNAL_WAKE_FIELDS} is the legacy form and validates exactly as
 * before. A payload naming any of them is external and must be complete; it
 * never falls back to the legacy form.
 */
export function parseNotifyWakeup(json: string): ParsedNotifyWakeup {
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch (e) {
		return { form: "legacy-invalid", error: `JSON parse failed: ${(e as Error).message}` };
	}
	if (isContinuationNotifyWakeup(raw)) {
		const parsed = continuationNotifyWakeupPayloadSchema.safeParse(raw);
		// Paths and codes only: a record's content is turn text.
		return parsed.success
			? { form: "continuation", value: parsed.data }
			: {
					form: "continuation-invalid",
					error: parsed.error.issues
						.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.code}`)
						.join("; "),
				};
	}
	if (isExternalNotifyWakeup(raw)) {
		const parsed = externalNotifyWakeupPayloadSchema.safeParse(raw);
		// Name the failing fields and checks only: a value can hold context text.
		return parsed.success
			? { form: "external", value: parsed.data }
			: {
					form: "external-invalid",
					error: parsed.error.issues
						.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.code}`)
						.join("; "),
				};
	}
	const parsed = notifyWakeupPayloadSchema.safeParse(raw);
	return parsed.success
		? { form: "legacy", value: parsed.data }
		: { form: "legacy-invalid", error: parsed.error.message };
}

export const inferenceRequestPartPayloadSchema = z.object({
	version: z.literal(1),
	request_id: z.string().min(1),
	index: z.number().int().nonnegative(),
	count: z.number().int().positive(),
	data: z.string(),
});

export const inferenceRequestPayloadSchema = z.object({
	threadId: z.string().min(1).max(256).optional(),
	/** Task identity used with the thread to resolve file read scope (#912). */
	taskId: z.string().min(1).max(256).optional(),
	model: z.string().min(1),
	// Exact executor route selected for this attempt, not a provider model override.
	// Absent for legacy peers and advertisements that have no route identity.
	route_id: z.string().min(1).optional(),
	/**
	 * The delegated context as segments (R-UD3). The consumer resolves these via
	 * `resolveSegments` and NEVER re-assembles — it has no AssemblyAuthority.
	 */
	segments: z.array(contextSegmentSchema),
	/**
	 * The producer's AssemblyClock instant (epoch ms). The consumer threads this
	 * into the annotator when resolving range segments so the `<user-message
	 * sent="…">` year branch reproduces the producer's bytes exactly (R-UD4).
	 */
	nowMs: z.number().int().nonnegative(),
	tools: z.array(z.unknown()).optional(),
	system: z.string().optional(),
	max_tokens: z.number().int().positive().optional(),
	temperature: z.number().optional(),
	// Mirrors ChatParams.top_p — nucleus-sampling cutoff, forwarded verbatim.
	top_p: z.number().optional(),
	// Mirrors ChatParams.tool_choice — AI-SDK-neutral tool-selection strategy.
	// Only meaningful alongside `tools`; the executing driver omits it when no
	// tools are present.
	tool_choice: z
		.union([
			z.literal("auto"),
			z.literal("none"),
			z.literal("required"),
			z.object({ type: z.literal("tool"), toolName: z.string() }),
		])
		.optional(),
	// Mirrors ChatParams.thinking in @bound/llm — both the legacy
	// `{type:"enabled", budget_tokens}` shape (pre-4.7) and the adaptive
	// shape (Opus 4.6+, required on 4.7) are supported over the wire.
	thinking: z
		.union([
			z.object({
				type: z.literal("enabled"),
				budget_tokens: z.number().int().positive(),
			}),
			z.object({
				type: z.literal("adaptive"),
				display: z.enum(["omitted", "summarized"]).optional(),
			}),
			z.object({ type: z.literal("disabled") }),
		])
		.optional(),
	// Free-form, provider-validated (see ChatParams.effort) — forwarded verbatim
	// over the relay so a hub-delegated turn carries whatever level the caller
	// chose; the executing host's driver validates/maps it.
	effort: z.string().min(1).optional(),
	cache_ttl: durationStringSchema().optional(),
	// Resolved refusal-fallback chain for the turn (R-RT18, Invariant #16). The
	// loop host resolves the effective policy and ordered candidate list and
	// ships them so a remote inference host knows what to do on a refusal. Both
	// optional: an older inference host that never sets them (and an older peer
	// that receives them) stays valid — the host simply returns the refusal
	// unchanged. `fallback_models` is an ordered `LogicalModelId[]` already
	// filtered by the turn's CapabilityRequirements.
	fallback_policy: z
		.object({
			mode: z.enum(["auto", "never", "custom"]),
		})
		.optional(),
	fallback_models: z.array(z.string()).optional(),
	// Mirrors ChatParams.outputSchema (R-ET12, §4.3): the JSON schema of the
	// answer. The prompt still states it, so an older host that ignores the
	// field returns an answer the caller can check.
	output_schema: z.record(z.string(), z.unknown()).optional(),
	/**
	 * A relayed decision call (`decide()`): the shared `state` plus the question
	 * map. When present the executing host calls its decision backend instead
	 * of `chat()`, `segments` is empty, and the single `done` chunk carries the
	 * answers. Absent on every chat request; an older peer ignores it.
	 */
	decision: z
		.object({
			state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
			questions: z.record(z.string(), z.object({ type: z.string() }).passthrough()),
		})
		.optional(),
});

export const intakePayloadSchema = z.object({
	platform: z.string().min(1),
	platform_event_id: z.string(),
	/**
	 * Owner-specific connector handle the event was delivered for. Absent for
	 * owner-less (legacy/system) handles and from older spokes; the hub then
	 * keys on (platform, event) alone.
	 */
	handle_id: z.string().min(1).optional(),
	thread_id: z.string().min(1),
	message_id: z.string().min(1),
	content: z.string(),
	attachments: z
		.array(
			z.object({
				filename: z.string(),
				content_type: z.string(),
				size: z.number(),
				url: z.string(),
				description: z.string().optional(),
			}),
		)
		.optional(),
});

export const resultPayloadSchema = z.object({
	stdout: z.string(),
	stderr: z.string(),
	exit_code: z.number().int(),
	execution_ms: z.number(),
});

export const errorPayloadSchema = z.object({
	error: z.string(),
	retriable: z.boolean(),
	// Request-scoped rejection: neither the relay nor the calling loop should retry it.
	// `unsupported_relay_kind`: the target's build has no consumer for the request kind.
	// A code this build does not know decodes as absent rather than failing the whole
	// payload, so a newer peer's rejection still reaches the caller (#756).
	code: z
		.enum(["inference_modality_mismatch", "unsupported_relay_kind", "external_wake_refused"])
		.optional()
		.catch(undefined),
	// With `external_wake_refused`: `erased` when the wake's text was erased (R-ET113);
	// `stale` when its context no longer matches the route host's rows (assemble again,
	// never resend as is). Both forbid sending the same content to another host.
	// Older hosts strip the key and read a plain refusal; an unknown value decodes as absent.
	// `task_wake_live` (#1085 R-ET177, R-ET193): another wake of the task is live on the route
	// host; the starting host gives its run up and never redirects it.
	reason: z.enum(["erased", "stale", "task_wake_live"]).optional().catch(undefined),
	// True when the hub or originator can attest that the target tool DEFINITELY
	// did not execute (e.g. hub fast-fail because target spoke was offline). The
	// agent loop uses this to retry safely regardless of tool idempotency.
	// Defaults to undefined/false — full timeouts and target-side errors leave
	// it unset because the target may have started executing before the failure.
	definitely_not_executed: z.boolean().optional(),
	// A session host's answer to a relay `cancel` for a client_tool request (#1089): the
	// call was expired; `definitely_not_executed` says whether it ever reached the client.
	cancelled: z.boolean().optional(),
	// Typed provider-error metadata for relayed inference failures, mirrored
	// from the executor's LLMError so the requester can classify and park on
	// it. `resets_at` is the absolute epoch-ms the executor already resolved;
	// it is never re-derived from a relative duration after transit. All
	// optional: peers that omit them yield a plain Error on the requester.
	provider: z.string().optional(),
	status_code: z.number().int().optional(),
	retry_after_ms: z.number().optional(),
	resets_at: z.number().optional(),
	// The message only repeats limit or context-length wording (#984). Older peers
	// omit or drop it and class the error by its wording.
	wording_ignored: z.boolean().optional(),
	// A model refusal the executor classified from an error response (#1067), so the
	// requester rebuilds an LLMRefusalError and walks the fallback chain. Older peers
	// omit it; a malformed value decodes as absent.
	declined: z
		.object({
			kind: z.literal("model-declined"),
			vendor: z.enum(["anthropic", "openai", "google", "other"]),
			category: z.string().nullable(),
			raw_reason: z.string(),
			explanation: z.string().optional(),
			substitutable: z.boolean(),
		})
		.optional()
		.catch(undefined),
});

export const streamChunkPayloadSchema = z.object({
	content: z.string().optional(),
	thinking: z.string().optional(),
	reasoning_origin: z.string().optional(),
	tool_use_start: z
		.object({
			id: z.string(),
			name: z.string(),
		})
		.optional(),
	tool_use_args: z.string().optional(),
	tool_use_end: z.boolean().optional(),
});

export const statusForwardPayloadSchema = z.object({
	thread_id: z.string(),
	status: z.string(),
	detail: z.string().nullable(),
	tokens: z.number(),
});

export const hostModelsSchema = z.union([
	z.array(z.string()),
	z.array(
		z.object({
			id: z.string().min(1),
			// R-RT2 route advertisement fields. This union member is non-strict, so
			// unknown keys from other peers are ignored rather than rejected.
			route_id: z.string().optional(),
			logical_model: z.string().optional(),
			display_name: z.string().optional(),
			provider_model_id: z.string().optional(),
			max_output_tokens: z.number().int().optional(),
			cache_ttl: z.string().optional(),
			thinking_mode: z.literal("tool").optional(),
			// R-ET2. Absent means `native`; an unknown value from a newer peer decodes
			// as absent rather than rejecting the host's whole advertisement.
			turn_mode: z.enum(["native", "external"]).optional().catch(undefined),
			reasoning: z
				.object({
					supported: z.boolean(),
					effort_values: z.array(z.string()).optional(),
				})
				.optional(),
			capabilities: z
				.object({
					streaming: z.boolean().optional(),
					tool_use: z.boolean().optional(),
					system_prompt: z.boolean().optional(),
					prompt_caching: z.boolean().optional(),
					vision: z.boolean().optional(),
					max_context: z.number().int().positive().optional(),
					modality: z.enum(["chat", "decision"]).optional(),
				})
				.optional(),
		}),
	),
]);

export const hostMcpToolsSchema = z.array(z.string());

export const platformRequestPayloadSchema = z.object({
	server_name: z.string().min(1),
	method: z.string().min(1),
	params: z.record(z.string(), z.unknown()),
	timeout_ms: z.number().int().positive(),
});

// Discriminated union matching StreamChunk from @bound/llm. Heartbeats are
// filtered upstream and never reach the WS.

export const wsStreamChunkSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("text"), content: z.string() }),
	z.object({
		type: z.literal("thinking"),
		content: z.string(),
		signature: z.string().optional(),
		redacted_data: z.string().optional(),
		reasoning_origin: z.string().optional(),
	}),
	z.object({ type: z.literal("tool_use_start"), id: z.string(), name: z.string() }),
	z.object({ type: z.literal("tool_use_args"), id: z.string(), partial_json: z.string() }),
	z.object({ type: z.literal("tool_use_end"), id: z.string() }),
	// A precommitted (#604/#622) call finished while the turn may still be
	// streaming; its tool_result row persists when the round settles.
	z.object({ type: z.literal("tool_use_complete"), id: z.string(), is_error: z.boolean() }),
	z.object({
		type: z.literal("done"),
		usage: z.object({
			input_tokens: z.number(),
			output_tokens: z.number(),
			cache_write_tokens: z.number().nullable(),
			cache_write_1h_tokens: z.number().nullable().optional(),
			cache_read_tokens: z.number().nullable(),
			estimated: z.boolean(),
		}),
		cost_usd: z.number().optional(),
		// Optional per-component cost split stamped alongside cost_usd (Copilot
		// catalog pricing, or relayed from a hub). Optional on the wire: an older
		// peer that never sets it, and an older peer that receives it, both stay
		// valid — the discriminated union strips it on parse when the field is
		// absent from this schema version. Mirrors cache_write_1h_tokens.
		cost_breakdown: z
			.object({
				input: z.number(),
				output: z.number(),
				cacheRead: z.number(),
				cacheWrite: z.number(),
			})
			.optional(),
	}),
	z.object({ type: z.literal("error"), error: z.string() }),
]);

export type WsStreamChunk = z.infer<typeof wsStreamChunkSchema>;

export type ToolCallPayload = z.infer<typeof toolCallPayloadSchema>;
export type ResourceReadPayload = z.infer<typeof resourceReadPayloadSchema>;
export type ResourceReadResult = z.infer<typeof resourceReadResultSchema>;
export type PromptInvokePayload = z.infer<typeof promptInvokePayloadSchema>;
export type PlatformRequestPayload = z.infer<typeof platformRequestPayloadSchema>;
export type ResultPayload = z.infer<typeof resultPayloadSchema>;
export type ErrorPayload = z.infer<typeof errorPayloadSchema>;
export type StatusForwardPayload = z.infer<typeof statusForwardPayloadSchema>;
