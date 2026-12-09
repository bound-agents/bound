import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, insertRow, updateRow } from "@bound/core";
import { DEFAULT_BACKEND_CAPABILITIES, ModelRouter, makeRouteId } from "@bound/llm";
import { ROUTING_MODEL_ROLES_KEY } from "@bound/shared";
import fc from "fast-check";
import { resolveModel } from "../model-resolution";

const site = "local";
const model = "common-model";
const local = makeRouteId(site, "bedrock", model);
const peers = ["0", "1", "-1"];
const routes = [local, ...peers.map((peer) => makeRouteId(peer, "bedrock", model))];
const backend = {
	async *chat() {
		yield { type: "text", content: "ok" } as const;
	},
	capabilities: () => ({ ...DEFAULT_BACKEND_CAPABILITIES, max_context: 100_000 }),
};
const orders = fc.shuffledSubarray([...routes, makeRouteId("missing", "bedrock", model)]);
const roleRaw = fc.constantFrom(
	null,
	"",
	"{",
	"[]",
	'{"default":7}',
	'{"default":""}',
	'{"default":"common-model"}',
	'{"default":"other"}',
	'{"default":"missing"}',
);
const op = fc.record({
	kind: fc.constantFrom("order", "order", "roles", "drain", "fresh", "fail", "recover", "query"),
	index: fc.integer({ min: 0, max: 3 }),
	when: fc.boolean(),
	order: orders,
	raw: roleRaw,
});

it("ranks eligible routes across live order, role, drain and cooldown changes", () => {
	fc.assert(
		fc.property(
			orders,
			fc.array(op, { minLength: 3, maxLength: 12 }),
			fc.boolean(),
			(base, ops, eager) => {
				using db = new Database(":memory:");
				applySchema(db);
				const clock = Date.now();
				const at = new Date(clock).toISOString();
				const router = new ModelRouter(
					new Map([
						[model, backend],
						["other", backend],
					]),
					model,
					undefined,
					undefined,
					undefined,
					() => clock,
					new Map([[model, { routeId: local, reasoningOrigin: `${site}:bedrock` }]]),
				);
				for (const [index, peer] of peers.entries())
					insertRow(
						db,
						"hosts",
						{
							site_id: peer,
							host_name: peer,
							models: JSON.stringify([
								{
									id: model,
									logical_model: model,
									route_id: routes[index + 1],
									capabilities: { max_context: 100_000 },
								},
							]),
							online_at: at,
							modified_at: at,
							deleted: 0,
						},
						site,
					);
				for (const id of routes)
					insertRow(
						db,
						"route_drains",
						{ route_id: id, drained_at: at, modified_at: at, deleted: 1 },
						site,
					);
				insertRow(
					db,
					"cluster_config",
					{ key: ROUTING_MODEL_ROLES_KEY, value: "{}", modified_at: at, deleted: 0 },
					site,
				);
				insertRow(
					db,
					"model_routing_rules",
					{ logical_model: model, route_order: JSON.stringify(base), modified_at: at, deleted: 0 },
					site,
				);
				const drained = new Set<string>();
				const stale = new Set<string>();
				let order = base;
				let defaultTarget = model;
				let cooled = false;
				function check(hint?: string) {
					const target = hint && hint !== "default" ? hint : defaultTarget;
					const candidates = routes.filter(
						(id) => !drained.has(id) && !stale.has(id) && (id !== local || !cooled),
					);
					const winner =
						target === "other"
							? "other"
							: target === model
								? [...order, local, ...routes.slice(1).sort()].find((id) => candidates.includes(id))
								: undefined;
					const resolved = resolveModel(hint, router, db, site);
					const chosen =
						resolved.kind === "remote"
							? resolved.hosts[0]?.routeId
							: resolved.kind === "local"
								? resolved.modelId === model
									? local
									: resolved.modelId
								: undefined;
					expect(chosen).toBe(winner);
					if (!winner && resolved.kind === "error")
						expect(resolved.reason).toBe(
							target === model ? "transient-unavailable" : "unknown-model",
						);
				}
				function setOrder(value: string[]) {
					order = value;
					updateRow(db, "model_routing_rules", model, { route_order: JSON.stringify(value) }, site);
				}
				check(model);
				setOrder([]);
				check(model);
				for (const { kind, index, when, order: replacement, raw } of ops) {
					const id = routes[index];
					if (kind === "order") setOrder(replacement);
					if (kind === "roles") {
						defaultTarget =
							raw === '{"default":"other"}'
								? "other"
								: raw === '{"default":"missing"}'
									? "missing"
									: model;
						updateRow(
							db,
							"cluster_config",
							ROUTING_MODEL_ROLES_KEY,
							{ value: raw ?? "{}", deleted: Number(raw === null) },
							site,
						);
					}
					if (kind === "drain") {
						if (when) drained.add(id);
						else drained.delete(id);
						updateRow(db, "route_drains", id, { deleted: Number(!when) }, site);
					}
					if (kind === "fresh" && index > 0) {
						if (when) stale.add(id);
						else stale.delete(id);
						const heartbeat = new Date(clock - (when ? 600_000 : index * 30_000)).toISOString();
						db.run("UPDATE hosts SET online_at = ?, modified_at = ? WHERE site_id = ?", [
							heartbeat,
							heartbeat,
							peers[index - 1],
						]);
					}
					if (kind === "fail") {
						router.recordRouteFailure(model, { errorKind: "rate_limit", retryAfterMs: 1000 });
						cooled = true;
					}
					if (kind === "recover") {
						router.recordRouteSuccess(model);
						cooled = false;
					}
					if (eager || kind === "query") check(when ? undefined : model);
				}
				check();
				check("default");
				check(model);
			},
		),
		{
			numRuns: 36,
			examples: [
				[
					[routes[1]],
					[
						{ kind: "query", index: 0, when: false, order: [], raw: null },
						{ kind: "query", index: 0, when: false, order: [], raw: null },
						{ kind: "query", index: 0, when: false, order: [], raw: null },
					],
					false,
				],
			],
		},
	);
});
