import type { Database } from "bun:sqlite";
import type { ChatParams, LLMBackend, ModelRouter, StreamChunk } from "@bound/llm";
import { isModelOutputChunk } from "@bound/llm";
import { classifyRouteError, isRouteFailure } from "@bound/loop";
import {
	resolveModel,
	withRouteTrialSettlement,
	wrapLocalBackendLazyTrialClaim,
} from "./model-resolution";
import { type EligibleHost, relayHostRouteKey } from "./relay-router";
import {
	getRelayAttemptInfo,
	getRelayRouteOutcomes,
	type RelayMetadataRef,
	recordRemoteRouteOutcomes,
	servedRelayRouteKey,
} from "./relay-stream$";

/** One route to try: a local backend, or remote routes reached over the relay. */
type SummaryRoute =
	| { kind: "local"; backend: LLMBackend; modelId: string }
	| { kind: "remote"; hosts: EligibleHost[]; modelId: string };

type RemoteRoute = Extract<SummaryRoute, { kind: "remote" }>;

interface RelayHandle {
	relay: LLMBackend;
	ref: RelayMetadataRef;
}

interface SummaryFailoverDeps {
	db: Database;
	siteId: string;
	logger: { warn: (msg: string, meta?: Record<string, unknown>) => void };
	modelRouter: ModelRouter;
	/** Builds the relay for remote routes; `ref` receives the route that served. */
	createRelay: (route: RemoteRoute, ref: RelayMetadataRef) => LLMBackend;
	/**
	 * Also move on from a local route that fails before output, and start each later
	 * call on the route that last served. The startup catch-up sets it. Extraction
	 * after a run leaves it off: there a local route only settles its half-open
	 * trial, and every call starts on the resolved route.
	 */
	localFailover: boolean;
}

/**
 * A summary backend that walks the remaining routes of one logical model after a
 * route fails before any output (§7.1). Each attempt opens its own `RouteRequest`
 * and records its outcome through it, so later resolutions skip a refused route;
 * a local half-open trial is claimed only when a stream runs. The walk never
 * crosses to another model (`sameLogicalModelOnly`) and never replays after
 * output reached the caller. With no route left, the last route's error is
 * thrown. Shared by extraction after a run and the startup summary catch-up
 * (#1073).
 */
export function createSummaryFailoverBackend(
	deps: SummaryFailoverDeps,
	modelId: string,
	start: SummaryRoute,
	initial?: RelayHandle,
): LLMBackend {
	const { modelRouter } = deps;
	const newRelay = (route: RemoteRoute): RelayHandle => {
		const ref: RelayMetadataRef = {};
		return { relay: deps.createRelay(route, ref), ref };
	};
	const startRelay = start.kind === "remote" ? (initial ?? newRelay(start)) : null;
	// The route the next call starts on: `start`, or the last one that served.
	let first: { route: SummaryRoute; relay: RelayHandle | null } = {
		route: start,
		relay: startRelay,
	};

	const chat = (params: ChatParams): AsyncIterable<StreamChunk> => ({
		async *[Symbol.asyncIterator]() {
			const consumed = new Set<string>();
			const nextRoute = (error: unknown): SummaryRoute => {
				const next = resolveModel(modelId, modelRouter, deps.db, deps.siteId, undefined, {
					excludeRouteIds: consumed,
					sameLogicalModelOnly: true,
				});
				if (next.kind === "error") throw error;
				return next;
			};
			let current = first.route;
			let relay = first.relay;
			const served = () => {
				if (deps.localFailover) first = { route: current, relay };
			};
			while (true) {
				if (current.kind === "local") {
					const id = current.modelId;
					const backend = current.backend;
					if (!deps.localFailover) {
						yield* wrapLocalBackendLazyTrialClaim(backend, modelRouter, id).chat(params);
						return;
					}
					const claimed =
						!params.signal?.aborted &&
						modelRouter.getRouteHealthState(id).status === "half_open" &&
						modelRouter.canTrialRoute(id, { coldOrNewThread: true, claim: true });
					const request = modelRouter.openRouteRequest({
						keys: [id],
						trialKey: claimed ? id : null,
						backend,
					});
					let delivered = false;
					try {
						// Inside a generator, a synchronous chat() throw still settles the request.
						const stream = (async function* () {
							yield* backend.chat(params);
						})();
						for await (const chunk of withRouteTrialSettlement(stream, request, id, {
							signal: params.signal,
						})) {
							if (isModelOutputChunk(chunk)) delivered = true;
							yield chunk;
						}
						if (!params.signal?.aborted) served();
						return;
					} catch (error) {
						if (params.signal?.aborted || !isRouteFailure(error) || delivered) throw error;
						consumed.add(id);
						consumed.add(modelRouter.getRouteId(id) ?? id);
						current = nextRoute(error);
						relay = null;
						continue;
					}
				}
				const hosts = current.hosts;
				relay ??= newRelay(current);
				const { relay: backend, ref } = relay;
				let delivered = false;
				const request = modelRouter.openRouteRequest({ keys: hosts.map(relayHostRouteKey) });
				try {
					let sawDone = false;
					for await (const chunk of backend.chat(params)) {
						if (isModelOutputChunk(chunk)) delivered = true;
						if (chunk.type === "done") sawDone = true;
						yield chunk;
					}
					if (sawDone && !params.signal?.aborted) {
						recordRemoteRouteOutcomes(request, ref.failedAttempts ?? []);
						const servedKey = servedRelayRouteKey(hosts, ref);
						if (servedKey !== null) request.recordRouteSuccess(servedKey);
						served();
					}
					return;
				} catch (error) {
					if (params.signal?.aborted || !isRouteFailure(error)) throw error;
					const attempt = getRelayAttemptInfo(error);
					recordRemoteRouteOutcomes(request, getRelayRouteOutcomes(error, hosts));
					if (delivered || attempt?.delivered) throw error;
					for (const key of attempt?.attemptedRouteKeys ?? hosts.map(relayHostRouteKey))
						consumed.add(key);
					const next = nextRoute(error);
					if (next.kind === "local") {
						deps.logger.warn("[agent-loop] Summary relay failed pre-output; serving locally", {
							from: [...consumed].join(","),
							to: next.modelId,
							errorKind: classifyRouteError(error),
						});
					}
					current = next;
					relay = null;
				}
			}
		},
	});

	// A Proxy keeps every other member (`capabilities`, `readiness`, ...) of the first route.
	const base = start.kind === "local" ? start.backend : (startRelay as RelayHandle).relay;
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop === "chat") return chat;
			return Reflect.get(target, prop, receiver);
		},
	});
}
