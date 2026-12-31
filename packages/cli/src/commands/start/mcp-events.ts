import type { Database } from "bun:sqlite";
import type { MCPClient } from "@bound/agent";
import {
	PlatformLeaderElection,
	type PlatformMcpRegistry,
	releaseLeaderSeat,
} from "@bound/platforms";
import type { Logger } from "@bound/shared";
import { DEFAULT_FAILOVER_THRESHOLD_MS } from "@bound/shared";

/** Leader-election seat for one external MCP Events server (`platform_leader:<key>`). */
export function mcpEventsLeaderPlatform(serverName: string): string {
	return `mcp-events:${serverName}`;
}

interface LeaderElectionLike {
	start(): Promise<void>;
	stop(): void;
}

type ElectionFactory = (
	connector: { platform: string; connect: () => Promise<void>; disconnect: () => Promise<void> },
	deps: { db: Database; siteId: string; logger: Logger },
) => LeaderElectionLike;

const defaultElectionFactory: ElectionFactory = (connector, deps) =>
	new PlatformLeaderElection(
		connector,
		{
			platform: connector.platform,
			allowed_users: [],
			leadership: "auto",
			failover_threshold_ms: DEFAULT_FAILOVER_THRESHOLD_MS,
		},
		deps.db,
		deps.siteId,
		undefined,
		deps.logger,
	);

interface Tracked {
	client: MCPClient;
	election: LeaderElectionLike;
}

/**
 * Keeps the platform registry's external Events servers in step with the
 * live MCP client map (#517). Every connected client whose server advertises
 * `io.modelcontextprotocol/events` is registered for discovery and gets its own
 * `mcp-events:<name>` leader election, so exactly one host holding the server
 * runs its subscriptions — a host-local mcp.json server is the sole candidate,
 * while a cluster-registered server is contended by every host. Call
 * {@link sync} after boot and after every MCP reload or reconnect.
 */
export class McpEventServerSync {
	private readonly tracked = new Map<string, Tracked>();
	private queue: Promise<void> = Promise.resolve();

	constructor(
		private readonly deps: {
			registry: PlatformMcpRegistry;
			db: Database;
			siteId: string;
			logger: Logger;
			createElection?: ElectionFactory;
		},
	) {}

	/** Reconcile against `clients`; serialized so overlapping reloads never race. */
	sync(clients: Map<string, MCPClient>): Promise<void> {
		const run = this.queue.then(() => this.reconcile(clients));
		this.queue = run.catch((error) => {
			this.deps.logger.warn("[mcp-events] reconcile failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		});
		return this.queue;
	}

	/** Stop every election and drop every registered external server. */
	stop(): void {
		for (const name of Array.from(this.tracked.keys())) this.drop(name);
	}

	private async reconcile(clients: Map<string, MCPClient>): Promise<void> {
		for (const [name, tracked] of this.tracked) {
			const current = clients.get(name);
			if (current === undefined) {
				// The server left this host's configuration: it is no longer a
				// candidate, so a seat that still names this host is cleared (R-ET59).
				this.drop(name);
				releaseLeaderSeat(this.deps.db, this.deps.siteId, mcpEventsLeaderPlatform(name));
			} else if (current !== tracked.client || !current.supportsEvents()) {
				this.drop(name);
			}
		}
		for (const [name, client] of clients) {
			if (this.tracked.has(name) || !client.supportsEvents()) continue;
			const registered = this.deps.registry.registerExternalEventServer(name, {
				getClient: () => client.getSdkClient(),
				onEventsNotification: (listener) => client.onEventsNotification(listener),
			});
			if (!registered) continue;
			const { registry, db, siteId, logger } = this.deps;
			const election = (this.deps.createElection ?? defaultElectionFactory)(
				{
					platform: mcpEventsLeaderPlatform(name),
					connect: () => registry.setExternalEventLeadership(name, true),
					disconnect: () => registry.setExternalEventLeadership(name, false),
				},
				{ db, siteId, logger },
			);
			this.tracked.set(name, { client, election });
			try {
				await election.start();
				logger.info("[mcp-events] events leader election started", { server: name });
			} catch (error) {
				logger.warn("[mcp-events] events leader election failed to start", {
					server: name,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	private drop(name: string): void {
		const tracked = this.tracked.get(name);
		if (!tracked) return;
		this.tracked.delete(name);
		tracked.election.stop();
		this.deps.registry.unregisterExternalEventServer(name);
	}
}
