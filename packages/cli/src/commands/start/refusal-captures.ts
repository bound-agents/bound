import type { Database } from "bun:sqlite";
import {
	findFileByPathActive,
	findFileIdByPathActive,
	findFileIdContentDeletedByPath,
	insertRow,
	listFileIdPathSizeByPrefixActive,
	listFileTombstonesWithPayloadByPrefix,
	updateRow,
	withTx,
} from "@bound/core";
import { RefusalCaptureRecorder, type RefusalCaptureStore } from "@bound/llm";
import type { IFileSystem } from "@bound/sandbox";
import { REFUSAL_CAPTURE_ROOT } from "@bound/sandbox";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { legacyCaptureStore } from "./refusal-captures-legacy";

export { REFUSAL_CAPTURE_ROOT } from "@bound/sandbox";
export interface CaptureServiceOptions {
	db: Database;
	siteId: string;
	fs?: IFileSystem;
	eventBus?: TypedEventEmitter;
	config?: { enabled: boolean; retention_ms: number; max_files: number };
	clock?: () => number;
	logger?: Pick<Logger, "warn">;
	legacyDir?: string;
	schedule?: (tick: () => Promise<void>) => () => void;
}

/** Uses the same files/outbox and hydration contract as other VFS files. */
export function createRefusalCaptureService(options: CaptureServiceOptions) {
	const { db, siteId, fs } = options;
	if (!/^[A-Za-z0-9-]{1,128}$/.test(siteId)) throw new Error("Invalid capture site ID");
	const dir = `${REFUSAL_CAPTURE_ROOT}/${siteId}`;
	const store: RefusalCaptureStore = {
		async write(stem, body, metadata) {
			const now = new Date().toISOString();
			const bytes = Buffer.from(body);
			const text = bytes.toString("utf8");
			const binary = !Buffer.from(text).equals(bytes);
			const files = [
				{
					path: `${dir}/${stem}.body`,
					content: binary ? bytes.toString("base64") : text,
					is_binary: binary ? 1 : 0,
					size_bytes: bytes.length,
				},
				{
					path: `${dir}/${stem}.json`,
					content: metadata,
					is_binary: 0,
					size_bytes: Buffer.byteLength(metadata),
				},
			] as const;
			withTx(db, () => {
				for (const file of files)
					insertRow(
						db,
						"files",
						{
							id: file.path,
							...file,
							created_at: now,
							modified_at: now,
							deleted: 0,
							// No owner: scoped queries then show captures to the operator only (#865).
							// Naming the requesting user would need their identity carried across the
							// inference relay; the executing host or model is not the request owner.
							created_by: null,
							host_origin: siteId,
						},
						siteId,
					);
			});
			// Publish only to the durable store. Hydration can run during another loop;
			// workspace diffs exclude capture upserts regardless of baseline timing.
			for (const file of files)
				options.eventBus?.emit("file:changed", { path: file.path, operation: "created" });
		},
		async list() {
			// SQLite LIKE ignores ASCII case; only this exact directory is ours.
			return listFileIdPathSizeByPrefixActive(db, `${dir}/%`)
				.filter((file) => file.path.startsWith(`${dir}/`))
				.map((file) => file.path.slice(dir.length + 1));
		},
		async remove(names) {
			withTx(db, () => {
				for (const name of names) {
					const row = findFileByPathActive(db, `${dir}/${name}`);
					// Clear the current payload as well as tombstoning it. Historical outbox
					// entries/backups have their own retention; this is not secure erasure.
					if (row)
						updateRow(db, "files", row.id, { content: null, size_bytes: 0, deleted: 1 }, siteId, {
							modifiedAt: new Date(
								Math.max(Date.now(), (Date.parse(row.modified_at) || 0) + 1),
							).toISOString(),
						});
				}
			});
			if (fs) for (const name of names) await fs.rm(`${dir}/${name}`, { force: true });
			for (const name of names)
				options.eventBus?.emit("file:changed", { path: `${dir}/${name}`, operation: "deleted" });
		},
	};
	const retention = {
		retentionMs: options.config?.retention_ms ?? 7 * 24 * 60 * 60 * 1000,
		maxFiles: options.config?.max_files ?? 50,
		clock: options.clock,
		logger: options.logger,
	};
	const recorder = new RefusalCaptureRecorder({ ...retention, store });
	const legacy = options.legacyDir
		? new RefusalCaptureRecorder({
				...retention,
				store: legacyCaptureStore(options.legacyDir, undefined, () =>
					recorder.warn("[llm] legacy refusal capture permissions or cleanup failed", {}),
				),
			})
		: undefined;
	let stopped = false;
	let pending: Promise<void> | undefined;
	let cancel = () => {};
	const warn = () => recorder.warn("[llm] refusal capture retention failed", {});
	const prune = (): Promise<void> => {
		if (stopped || pending) return pending ?? Promise.resolve();
		// Standalone initInference callers may own the database lifetime directly.
		try {
			void db.inTransaction;
		} catch {
			stopped = true;
			cancel();
			return Promise.resolve();
		}
		pending = Promise.resolve()
			.then(async () => {
				// An ordinary VFS delete preserves content in its tombstone. Scrub
				// captures from every origin, even when capture is disabled here.
				withTx(db, () => {
					for (const row of listFileTombstonesWithPayloadByPrefix(
						db,
						`${REFUSAL_CAPTURE_ROOT}/%`,
					)) {
						if (
							!/^\/home\/user\/\.refusal-captures\/[A-Za-z0-9-]+\/\d{13}-[A-Za-z0-9-]+\.(body|json)$/.test(
								row.path,
							)
						)
							continue;
						// Strictly newer than the deletion, including same-ms writes,
						// so the scrub wins LWW on peers.
						updateRow(db, "files", row.id, { content: null, size_bytes: 0 }, siteId, {
							modifiedAt: new Date(
								Math.max(Date.now(), (Date.parse(row.modified_at) || 0) + 1),
							).toISOString(),
						});
					}
				});
				await recorder.prune().catch(warn);
				await legacy?.prune().catch(warn);
				// Incremental workspace hydration only loads active rows. Remove tombstoned
				// captures from this host's live VFS too, including peer-origin deletions.
				if (fs) {
					for (const path of fs.getAllPaths()) {
						if (
							path.startsWith(`${REFUSAL_CAPTURE_ROOT}/`) &&
							/\/\d{13}-[A-Za-z0-9-]+\.(body|json)$/.test(path) &&
							!findFileIdByPathActive(db, path) &&
							findFileIdContentDeletedByPath(db, path)?.deleted === 1
						) {
							await fs.rm(path, { force: true });
						}
					}
				}
			})
			.catch(warn)
			.finally(() => {
				pending = undefined;
			});
		return pending;
	};
	cancel = (
		options.schedule ??
		((tick) => {
			const timer = setInterval(() => {
				void tick();
			}, 60_000);
			timer.unref();
			return () => clearInterval(timer);
		})
	)(prune);
	void prune();
	return {
		recorder: options.config?.enabled ? recorder : undefined,
		prune,
		async stop() {
			stopped = true;
			cancel();
			await pending;
			await recorder.prune().catch(warn);
		},
	};
}
