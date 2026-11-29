import type { Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import { SUBSCRIPTION_ID_META } from "../events-protocol.js";

/** One `notifications/events/*` message as received by a test client. */
interface StreamNotification {
	method: string;
	params: Record<string, unknown>;
}

/** Handle on an open `events/stream` request in a test. */
export interface OpenedStream {
	/** Params of the confirming `notifications/events/active`. */
	active: Record<string, unknown>;
	streamId: string | number;
	/** Every `notifications/events/*` message tagged with this stream's id, in arrival order. */
	notifications: StreamNotification[];
	/** Cancels the request (`notifications/cancelled`), ending the subscription server-side. */
	close: () => void;
}

const STREAM_METHODS = [
	"notifications/events/active",
	"notifications/events/event",
	"notifications/events/heartbeat",
	"notifications/events/error",
	"notifications/events/terminated",
] as const;

type Listener = (notification: StreamNotification) => void;
const listenersByClient = new WeakMap<Client, Set<Listener>>();

function listenersFor(client: Client): Set<Listener> {
	let listeners = listenersByClient.get(client);
	if (listeners) return listeners;
	const created = new Set<Listener>();
	listenersByClient.set(client, created);
	for (const method of STREAM_METHODS) {
		client.setNotificationHandler(method, { params: z.object({}).passthrough() }, (params) => {
			for (const listener of created) {
				listener({ method, params: params as Record<string, unknown> });
			}
		});
	}
	listeners = created;
	return listeners;
}

/**
 * Opens an `events/stream` request and resolves once the server confirms it
 * with `notifications/events/active`. Rejects with the JSON-RPC error when the
 * server refuses the subscription. Streams must be opened one at a time per
 * client: the first unclaimed `active` belongs to the pending request.
 */
export function openStream(client: Client, params: Record<string, unknown>): Promise<OpenedStream> {
	const listeners = listenersFor(client);
	const controller = new AbortController();
	return new Promise<OpenedStream>((resolve, reject) => {
		let opened: OpenedStream | null = null;
		const listener: Listener = (notification) => {
			const id = (notification.params._meta as Record<string, unknown> | undefined)?.[
				SUBSCRIPTION_ID_META
			] as string | number | undefined;
			if (id === undefined) return;
			if (!opened) {
				if (notification.method !== "notifications/events/active") return;
				opened = {
					active: notification.params,
					streamId: id,
					notifications: [notification],
					close: () => {
						listeners.delete(listener);
						controller.abort();
					},
				};
				resolve(opened);
				return;
			}
			if (id === opened.streamId) opened.notifications.push(notification);
		};
		listeners.add(listener);
		client
			.request({ method: "events/stream", params }, z.object({}).passthrough(), {
				signal: controller.signal,
				timeout: 2_147_483_647,
			})
			.then(
				() => listeners.delete(listener),
				(err: unknown) => {
					listeners.delete(listener);
					if (!opened) reject(err);
				},
			);
	});
}

/** Resolves when `predicate` holds, polling every 5 ms up to `timeoutMs`. */
export async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitUntil: condition not met in time");
		await new Promise((r) => setTimeout(r, 5));
	}
}
