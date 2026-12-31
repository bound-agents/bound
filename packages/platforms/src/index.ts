// MCP-based platform connector exports
export type {
	CheckExec,
	CheckExecResult,
	CheckRunnerDeps,
	CheckRunResult,
} from "./check-runner.js";
export { CheckRunner } from "./check-runner.js";
export type { ConnectorHandleCreateParams, ConnectorHandleRecord } from "./connector-handle.js";
export {
	createConnectorHandle,
	getAllActiveConnectorHandles,
	getConnectorHandle,
	getConnectorHandlesByServer,
	updateConnectorHandleCursor,
} from "./connector-handle.js";
export { connectorHandleId } from "./connector-handle-id.js";
export type {
	AgentConnectorToolContext,
	ConnectorTaskCancel,
	ConnectorToolContext,
	ConnectorToolDef,
	TrustedConnectorToolContext,
} from "./connector-tool.js";
export { createConnectorTool } from "./connector-tool.js";
export type { DiscordMcpServer, LiveConnectorSettings } from "./connectors/discord-server.js";
export { createDiscordServer } from "./connectors/discord-server.js";
export type { TelegramApi } from "./connectors/telegram-api.js";
export { createTelegramApi, TelegramApiError } from "./connectors/telegram-api.js";
export type { TelegramMcpServer, TelegramServerOptions } from "./connectors/telegram-server.js";
export { createTelegramServer } from "./connectors/telegram-server.js";
export {
	EVENTS_EXTENSION_ID,
	EVENTS_NOTIFICATION_METHODS,
	eventsClientExtension,
	serverAdvertisesEvents,
} from "./events-protocol.js";
export {
	PlatformLeaderElection,
	reconcileElections,
	releaseLeaderSeat,
} from "./leader-election.js";
export type { PlatformsReloadPlan } from "./live-config.js";
export { planPlatformsConfigReload } from "./live-config.js";
export type {
	ExternalEventSource,
	PlatformMcpRegistryDeps,
	PlatformRegisteredTool,
	PlatformServerEntry,
	RemotePlatformRequest,
} from "./mcp-registry.js";
export { PlatformMcpRegistry, registerConnectorEventDelivery } from "./mcp-registry.js";
export type {
	PlatformCommandHandler,
	PlatformCommandInvocation,
	PlatformCommandOption,
	PlatformCommandSpec,
} from "./platform-commands.js";
export type { RssItem, RssPollerDeps } from "./rss-poller.js";
export { MIN_POLL_INTERVAL_SECONDS, RssPoller } from "./rss-poller.js";
export type { DiscordClientFactory, TelegramSetupOptions } from "./setup-platform-servers.js";
export {
	setupDiscordServers,
	setupTelegramServers,
	telegramIdentitiesFromAllowlist,
} from "./setup-platform-servers.js";
export { isSubscriptionRejected } from "./subscription-errors.js";
