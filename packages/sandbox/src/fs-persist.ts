import type Database from "bun:sqlite";
import {
	findFileById,
	findFileByPath,
	findFileByPathActive,
	insertRow,
	softDelete,
	updateRow,
} from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { err, ok, type Result } from "@bound/shared";
import { diffWorkspaceAsync } from "./cluster-fs";
import type { IFileSystem } from "./vfs";

export interface PersistResult {
	changes: number;
	conflicts: number;
	/** Paths whose active state differs from both the baseline and the requested state. */
	conflictPaths: string[];
	/** Paths whose operations were committed, including deletes. */
	changedPaths: string[];
}

export interface PersistError extends Error {
	failedPaths: string[];
}

export interface PersistOptions {
	maxFileSizeBytes?: number;
	maxTotalSizeBytes?: number;
}

export async function persistWorkspaceChanges(
	db: Database,
	siteId: string,
	preSnapshot: Map<string, string>,
	postSnapshot: Map<string, string>,
	eventBus: TypedEventEmitter,
	options?: PersistOptions,
	fs?: IFileSystem,
): Promise<Result<PersistResult, PersistError>> {
	const maxFileSize = options?.maxFileSizeBytes ?? 1024 * 1024; // 1MB default
	const maxTotalSize = options?.maxTotalSizeBytes ?? 50 * 1024 * 1024; // 50MB default

	// Compute diff
	const changes = await diffWorkspaceAsync(preSnapshot, postSnapshot, fs);

	if (changes.length === 0) {
		return ok({
			changes: 0,
			conflicts: 0,
			conflictPaths: [],
			changedPaths: [],
		});
	}

	const failedPaths: string[] = [];
	for (const change of changes) {
		const sizeBytes = change.sizeBytes ?? 0;
		if (sizeBytes > maxFileSize) {
			failedPaths.push(change.path);
		}
	}

	if (failedPaths.length > 0) {
		const error = new Error("Files exceed individual size limit") as PersistError;
		error.failedPaths = failedPaths;
		return err(error);
	}

	let totalSize = 0;
	for (const change of changes) {
		const sizeBytes = change.sizeBytes ?? 0;
		totalSize += sizeBytes;
	}

	if (totalSize > maxTotalSize) {
		const error = new Error("Total workspace size exceeds limit") as PersistError;
		error.failedPaths = changes.map((c) => c.path);
		return err(error);
	}

	// Persist changes via database
	const conflictPaths: string[] = [];
	let conflictCount = 0;

	db.exec("BEGIN IMMEDIATE");

	const pendingEvents: Array<{ path: string; operation: "created" | "modified" | "deleted" }> = [];

	try {
		for (const change of changes) {
			const active = findFileByPathActive(db, change.path);
			const preSnapshotHash = preSnapshot.get(change.path);
			const stored = active ?? findFileByPath(db, change.path);
			if (stored) {
				const hasher = new Bun.CryptoHasher("sha256");
				const currentHash = active
					? hasher
							.update(Buffer.from(active.content ?? "", active.is_binary === 1 ? "base64" : "utf8"))
							.digest("hex")
					: undefined;
				// The requested state is already committed. Absence matches a delete, but
				// a tombstone's old bytes cannot satisfy a create or update.
				if (currentHash === postSnapshot.get(change.path)) continue;
				if (currentHash !== preSnapshotHash) {
					conflictPaths.push(change.path);
					conflictCount++;
					if (Date.parse(stored.modified_at) > Date.now()) continue;
				}
			}

			if (change.operation === "deleted") {
				if (!active) continue;
				softDelete(db, "files", active.id, siteId);
			} else {
				if (change.content === undefined) continue;
				const now = new Date().toISOString();
				const body = {
					content: change.content,
					is_binary: change.isBinary ? 1 : 0,
					deleted: 0,
					modified_at: now,
					size_bytes: change.sizeBytes ?? 0,
				};
				// Uploads use opaque row IDs. A deterministic workspace ID may already
				// exist as a tombstone; reactivate it rather than inserting it again.
				const existing = active ?? findFileById(db, change.path);
				if (existing) {
					updateRow(db, "files", existing.id, body, siteId);
				} else {
					insertRow(
						db,
						"files",
						{
							...body,
							id: change.path,
							path: change.path,
							created_at: now,
							created_by: null,
							host_origin: null,
						},
						siteId,
					);
				}
			}
			// Collect events to emit after commit
			pendingEvents.push({
				path: change.path,
				operation: change.operation,
			});
		}

		db.exec("COMMIT");
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	}

	// Emit events AFTER successful commit
	for (const event of pendingEvents) {
		eventBus.emit("file:changed", event);
	}

	return ok({
		changes: pendingEvents.length,
		conflicts: conflictCount,
		conflictPaths,
		changedPaths: pendingEvents.map(({ path }) => path),
	});
}
