import type { Database } from "bun:sqlite";
import {
	errorPayloadSchema,
	parseJsonSafe,
	resultPayloadSchema,
	SATELLITE_TRANSFER_MAX_BYTES,
	type SatelliteTransferPayload,
	satelliteTransferDataSchema,
} from "@bound/shared";
import { firstValueFrom, TimeoutError } from "rxjs";
import { z } from "zod";
import { readDurableResponseEntry } from "./relay-await-helpers";
import { routeRelayRequest, type TopologyRole } from "./relay-router";
import { fromAbortSignal, pollUntil$ } from "./rx-utils";

const MAX_STAGED_BYTES = 4 * SATELLITE_TRANSFER_MAX_BYTES;
const MAX_STAGES = 64;
const MAX_STAGE_TTL_MS = 5 * 60_000;
const responseSchema = z.strictObject({ data: satelliteTransferDataSchema.optional() });

type Stage = {
	owner: string;
	expiresAt: number;
	timer: ReturnType<typeof setTimeout>;
	bytes?: Uint8Array;
	acceptUpload: boolean;
};

/** Daemon-local staging, separate from the VFS (including its mounts and symlinks). */
export class SatelliteTransferStore {
	private stages = new Map<string, Stage>();
	private bytes = 0;

	private drop(id: string): void {
		const stage = this.stages.get(id);
		if (!stage) return;
		clearTimeout(stage.timer);
		this.bytes -= stage.bytes?.byteLength ?? 0;
		this.stages.delete(id);
	}

	private get(id: string): Stage | undefined {
		const stage = this.stages.get(id);
		if (stage && stage.expiresAt <= Date.now()) {
			this.drop(id);
			return undefined;
		}
		return stage;
	}

	canUpload(id: string): boolean {
		const stage = this.get(id);
		return !!stage?.acceptUpload && !stage.bytes;
	}

	upload(id: string, bytes: Uint8Array): boolean {
		const stage = this.get(id);
		if (!stage?.acceptUpload || stage.bytes) return false;
		this.storeBytes(stage, bytes);
		return true;
	}

	download(id: string): Uint8Array | undefined {
		const stage = this.get(id);
		return stage && !stage.acceptUpload ? stage.bytes : undefined;
	}

	private storeBytes(stage: Stage, bytes: Uint8Array): void {
		if (bytes.byteLength > SATELLITE_TRANSFER_MAX_BYTES) {
			throw new Error("Cross-daemon copy exceeds the 8 MiB file limit");
		}
		if (this.bytes + bytes.byteLength > MAX_STAGED_BYTES) {
			throw new Error("Cross-daemon copy staging is full; retry after other copies finish");
		}
		stage.bytes = bytes;
		this.bytes += bytes.byteLength;
	}

	execute(owner: string, request: SatelliteTransferPayload): { data?: string } {
		const id = request.id;
		const existing = this.get(id);
		if (existing && existing.owner !== owner) throw new Error("Staging owner mismatch");
		if (request.op === "drop") {
			this.drop(id);
			return {};
		}
		const remaining = request.deadline_ms - Date.now();
		if (remaining <= 0 || remaining > MAX_STAGE_TTL_MS) {
			throw new Error("Cross-daemon copy staging deadline expired or invalid");
		}
		if (request.op === "read") {
			if (!existing?.acceptUpload || !existing.bytes) throw new Error("Source staging is empty");
			return { data: Buffer.from(existing.bytes).toString("base64") };
		}
		if (existing) {
			if (existing.acceptUpload !== (request.op === "reserve")) {
				throw new Error("Staging direction mismatch");
			}
			return {};
		}
		if (this.stages.size >= MAX_STAGES) throw new Error("Too many active copy stages");
		const bytes = request.op === "write" ? Buffer.from(request.data, "base64") : undefined;
		const timer = setTimeout(() => this.drop(id), remaining);
		timer.unref();
		const stage: Stage = {
			owner,
			expiresAt: request.deadline_ms,
			timer,
			acceptUpload: request.op === "reserve",
		};
		try {
			if (bytes) this.storeBytes(stage, bytes);
		} catch (error) {
			clearTimeout(timer);
			throw error;
		}
		this.stages.set(id, stage);
		return {};
	}
}

/** A scalar relay for staging commands. Its byte payload never becomes a tool result. */
export async function requestSatelliteTransfer(
	deps: { db: Database; siteId: string; topologyRole?: TopologyRole; signal?: AbortSignal },
	targetSiteId: string,
	request: SatelliteTransferPayload,
	deadline: number,
): Promise<{ data?: string }> {
	const timeoutMs = deadline - Date.now();
	deps.signal?.throwIfAborted();
	if (timeoutMs <= 0) throw new Error("Cross-daemon copy staging timed out");
	const routed = routeRelayRequest(deps.db, {
		kind: "satellite_transfer",
		sourceSiteId: deps.siteId,
		targetSiteId,
		payload: JSON.stringify(request),
		timeoutMs,
		topologyRole: deps.topologyRole,
	});
	if (routed.path === "error") throw new Error(routed.reason);
	const read = () => {
		const entry = readDurableResponseEntry(deps.db, routed.id, deps.siteId);
		if (!entry) return null;
		try {
			if (entry.kind === "error") {
				const parsed = parseJsonSafe(errorPayloadSchema, entry.payload);
				throw new Error(parsed.ok ? parsed.value.error : "Invalid staging error response");
			}
			if (entry.kind === "result") {
				const result = parseJsonSafe(resultPayloadSchema, entry.payload);
				if (result.ok && result.value.exit_code === 0) {
					const parsed = parseJsonSafe(responseSchema, result.value.stdout);
					if (parsed.ok) return parsed.value;
				}
			}
			throw new Error("Invalid staging response");
		} finally {
			entry.settle();
		}
	};
	try {
		const result = await firstValueFrom(
			pollUntil$(read, { pollIntervalMs: 50, timeoutMs, aborted$: fromAbortSignal(deps.signal) }),
			{ defaultValue: null },
		);
		if (!result) throw new Error("Cross-daemon copy cancelled");
		return result;
	} catch (error) {
		if (error instanceof TimeoutError) throw new Error("Cross-daemon copy staging timed out");
		throw error;
	}
}
