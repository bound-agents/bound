import type { Database } from "bun:sqlite";
import {
	clearRolloutTarget,
	getClusterDevMode,
	getHostMetaSiteId,
	loadRolloutView,
	resumeRollout,
	setClusterDevMode,
	setRolloutTarget,
} from "@bound/core";
import { buildReleaseTarget, ROLLOUT_CONTROL_HEADER } from "@bound/shared";
import { Hono } from "hono";
import { z } from "zod";
import { isLoopbackPeer } from "./daemon";

/** `POST /api/rollout` body: the fields of `boundctl rollout set`. */
const setRolloutBody = z
	.object({
		version: z.string().min(1),
		hub_first: z.boolean().optional(),
		hub_only: z.boolean().optional(),
		repo: z.string().min(1).optional(),
		artifact_url_template: z.string().min(1).optional(),
		sha256sums_url: z.string().min(1).optional(),
		sha256sums_sig_url: z.string().min(1).optional(),
		signing_public_key: z.string().min(1).optional(),
	})
	.strict();

const devModeBody = z.object({ enabled: z.boolean() }).strict();

function isJsonContentType(value: string | undefined): boolean {
	return (value ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";
}

function failure(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Staged rollout (#344, #623): `GET /` returns the synced `release.target`,
 * the canary order with each host's state, any `release.halt`, and cluster
 * dev-mode. `POST /` sets a target (the body of `boundctl rollout set`),
 * `POST /resume` lifts a halt, `POST /clear` abandons the rollout, and
 * `GET|PUT /dev-mode` reads and sets the replicated `cluster.dev_mode` flag.
 * Every non-GET request must come from a loopback TCP peer (as `/api/daemon`),
 * carry the {@link ROLLOUT_CONTROL_HEADER} header, and declare
 * `content-type: application/json` when it has a body. Where a target may
 * download from is decided by each host's own `service.rollout` trust, not here.
 */
export function createRolloutRoutes(db: Database, hubSiteId?: string | null) {
	const view = () => loadRolloutView(db, hubSiteId);
	return new Hono()
		.use("*", async (c, next) => {
			const method = c.req.method;
			if (method === "GET" || method === "HEAD") return next();
			if (!isLoopbackPeer(c.env, c.req.raw)) {
				return c.json({ error: "rollout control is loopback-only" }, 403);
			}
			if (c.req.header(ROLLOUT_CONTROL_HEADER) !== "1") {
				return c.json(
					{ error: `rollout control requests need the ${ROLLOUT_CONTROL_HEADER}: 1 header` },
					403,
				);
			}
			const hasBody = c.req.raw.body !== null;
			if (hasBody && !isJsonContentType(c.req.header("content-type"))) {
				return c.json({ error: "rollout control bodies must be application/json" }, 415);
			}
			return next();
		})
		.get("/", (c) => {
			try {
				return c.json(view());
			} catch (error) {
				return c.json({ error: "Failed to read rollout state", details: failure(error) }, 500);
			}
		})
		.post("/", async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Body must be JSON" }, 400);
			}
			const parsed = setRolloutBody.safeParse(body);
			if (!parsed.success) {
				return c.json(
					{
						error: "Invalid rollout target",
						details: parsed.error.issues.map((issue) => issue.message).join("; "),
					},
					400,
				);
			}
			const args = parsed.data;
			let target: ReturnType<typeof buildReleaseTarget>;
			try {
				target = buildReleaseTarget(
					{
						version: args.version,
						hubFirst: args.hub_first,
						hubOnly: args.hub_only,
						repo: args.repo,
						artifactUrlTemplate: args.artifact_url_template,
						sha256sumsUrl: args.sha256sums_url,
						sha256sumsSigUrl: args.sha256sums_sig_url,
						signingPublicKey: args.signing_public_key,
					},
					new Date(),
				);
			} catch (error) {
				return c.json({ error: "Invalid rollout target", details: failure(error) }, 400);
			}
			try {
				setRolloutTarget(db, target, getHostMetaSiteId(db));
				return c.json(view());
			} catch (error) {
				return c.json({ error: "Failed to set rollout target", details: failure(error) }, 500);
			}
		})
		.post("/resume", (c) => {
			try {
				const resumed = resumeRollout(db, getHostMetaSiteId(db));
				return c.json({ resumed, ...view() });
			} catch (error) {
				return c.json({ error: "Failed to resume rollout", details: failure(error) }, 500);
			}
		})
		.post("/clear", (c) => {
			try {
				clearRolloutTarget(db, getHostMetaSiteId(db));
				return c.json(view());
			} catch (error) {
				return c.json({ error: "Failed to clear rollout", details: failure(error) }, 500);
			}
		})
		.get("/dev-mode", (c) => {
			try {
				return c.json({ enabled: getClusterDevMode(db) });
			} catch (error) {
				return c.json({ error: "Failed to read cluster dev-mode", details: failure(error) }, 500);
			}
		})
		.put("/dev-mode", async (c) => {
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "Body must be JSON" }, 400);
			}
			const parsed = devModeBody.safeParse(body);
			if (!parsed.success) {
				return c.json({ error: 'Body must be { "enabled": boolean }' }, 400);
			}
			try {
				setClusterDevMode(db, parsed.data.enabled, getHostMetaSiteId(db));
				return c.json({ enabled: getClusterDevMode(db) });
			} catch (error) {
				return c.json({ error: "Failed to set cluster dev-mode", details: failure(error) }, 500);
			}
		});
}
