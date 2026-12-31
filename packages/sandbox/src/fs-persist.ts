import type Database from "bun:sqlite";
import {
	findFileById,
	findFileByPath,
	findFileByPathActive,
	insertRow,
	isRedactedFilePath,
	softDelete,
	updateRow,
} from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { err, ok, type Result } from "@bound/shared";
import {
	diffWorkspaceAsync,
	type FileChange,
	hashFileRow,
	isCapturePath,
	isStoredVersion,
	recordStoredVersion,
	removeRedactedFiles,
	snapshotWorkspace,
	writeFileRow,
} from "./cluster-fs";
import { addNews, dropNews, type UnsavedEdit, unsavedEditsOf } from "./unsaved-edits";
import type { IFileSystem } from "./vfs";
import { workspaceAuthorOf } from "./workspace-writers";

/** Owner of an unsaved edit no known writer made; it is credited and reported to no one. */
const NOBODY = "";

/** A change that was not stored. The stored version, if any, is untouched. */
interface UnsavedFile {
	path: string;
	reason:
		| "file-too-large"
		| "save-too-large"
		/** A deletion kept back because the content may have moved to a path that is not stored. */
		| "moved-file-unsaved"
		/** A retry kept back because the stored version changed after the edit was made. */
		| "changed-elsewhere"
		| "write-failed";
	sizeBytes?: number;
	limitBytes?: number;
	/** The stored version is not the one this change was made against. */
	conflict?: true;
	error?: string;
}

export interface PersistResult {
	changes: number;
	conflicts: number;
	/** Paths whose active state differs from both the baseline and the requested state. */
	conflictPaths: string[];
	/** Paths whose operations were committed, including deletes. */
	changedPaths: string[];
	/** Changes that were not stored; absent when there are none. */
	unsaved?: UnsavedFile[];
}

export interface PersistError extends Error {
	failedPaths: string[];
	unsaved: UnsavedFile[];
}

export interface PersistOptions {
	maxFileSizeBytes?: number;
	maxTotalSizeBytes?: number;
	/** Store every change or none: a change over a limit fails the whole call. */
	allOrNothing?: boolean;
	/**
	 * Owner to record on every written row (#865); null records "unknown". It may
	 * claim a row with no owner. A row another user owns is left untouched and its
	 * path reported as a conflict. Omit it for a workspace-wide flush, whose diff
	 * can hold other loops' writes: new rows then have no owner and existing rows
	 * keep theirs.
	 */
	createdBy?: string | null;
}

function persistError(message: string, unsaved: UnsavedFile[], cause?: unknown): PersistError {
	return Object.assign(new Error(message, { cause }), {
		failedPaths: unsaved.map(({ path }) => path),
		unsaved,
	});
}

/** What one save did with the file contents it was asked to store. */
interface Outcome {
	stored: Set<string>;
	storedHashes: Set<string | undefined>;
	/** Paths whose content is still only in memory. */
	leftOut: Set<string>;
	/** Paths whose content gave way to a newer stored version. */
	outdated: Set<string>;
	/** Files that were gone when their content was read. */
	vanished: Set<string>;
	/** Postponed deletions given up because the stored version changed meanwhile. */
	abandoned: Set<string>;
	/** Paths left alone because another user owns the stored row (#865). */
	refused: Set<string>;
	/** Paths whose stored content was redacted: never stored again, and removed from memory (#909). */
	redacted: Set<string>;
	/** Hash each path's row now has, as far as this save stored or matched it; undefined when deleted. */
	versions: Map<string, string | undefined>;
}

const emptyOutcome = (): Outcome => ({
	stored: new Set(),
	storedHashes: new Set(),
	leftOut: new Set(),
	outdated: new Set(),
	vanished: new Set(),
	abandoned: new Set(),
	refused: new Set(),
	redacted: new Set(),
	versions: new Map(),
});

interface SavePolicy {
	/** Whether the change was made before this run, so nobody has decided to replace a newer version. */
	isRetry: (path: string) => boolean;
	/** Owner to record; see {@link PersistOptions.createdBy}. */
	createdBy: (path: string) => string | null | undefined;
	/** Paths that must be stored or gone before the deletion of `path` is stored. */
	waitsFor: (path: string, outcome: Outcome) => ReadonlySet<string>;
	/** Whether hydration, not the writer, put the live file in the state being saved (#922). */
	fromHydration?: (path: string) => boolean;
}

/** Hydration must not load this save's own rows again over a later live edit (#922). */
function recordSaved(
	fs: IFileSystem,
	db: Database,
	{ versions }: Outcome,
	after: Map<string, string>,
): void {
	for (const [path, hash] of versions) recordStoredVersion(fs, db, path, hash, after);
}

/** Write the changes in one transaction. Synchronous, so no other save can interleave. */
function commitChanges(input: {
	db: Database;
	siteId: string;
	preSnapshot: Map<string, string>;
	postSnapshot: Map<string, string>;
	changes: FileChange[];
	eventBus: TypedEventEmitter;
	options?: PersistOptions;
	policy: SavePolicy;
}): { result: Result<PersistResult, PersistError>; outcome: Outcome } {
	const { db, siteId, preSnapshot, postSnapshot, changes, options, policy } = input;
	const maxFileSize = options?.maxFileSizeBytes ?? 1024 * 1024; // 1 MiB default
	const maxTotalSize = options?.maxTotalSizeBytes ?? 50 * 1024 * 1024; // 50 MiB default
	const outcome = emptyOutcome();

	if (changes.length === 0) {
		return {
			result: ok({ changes: 0, conflicts: 0, conflictPaths: [], changedPaths: [] }),
			outcome,
		};
	}

	// Smallest first, so the total limit leaves out as few files as possible.
	// Deletions go last, once it is known which contents could not be stored.
	const rank = (change: FileChange) =>
		change.operation === "deleted" ? Number.POSITIVE_INFINITY : (change.sizeBytes ?? 0);
	changes.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));

	const conflictPaths: string[] = [];
	const unsaved: UnsavedFile[] = [];
	let totalSize = 0;

	const pendingEvents: Array<{ path: string; operation: FileChange["operation"] }> = [];

	// Only a transaction opened here may be rolled back here.
	let began = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		began = true;
		for (const change of changes) {
			const active = findFileByPathActive(db, change.path);
			if (isCapturePath(change.path)) {
				// Only removals get here. The run's snapshots may show neither the capture nor
				// its removal, so the checks below would take it for a retry. A capture cannot
				// be moved or edited, so there is no other content or version to protect.
				if (!active) continue;
				// Peers reject a deletion that is not newer than their row, whose writer's clock
				// may have run ahead of this one.
				softDelete(db, "files", active.id, siteId, {
					modifiedAt: new Date(
						Math.max(Date.now(), (Date.parse(active.modified_at) || 0) + 1),
					).toISOString(),
				});
				outcome.versions.set(change.path, undefined);
				pendingEvents.push({ path: change.path, operation: change.operation });
				continue;
			}
			if (!active && change.operation !== "deleted" && isRedactedFilePath(db, change.path)) {
				outcome.redacted.add(change.path);
				continue;
			}
			// Uploads use opaque row IDs. A deterministic workspace ID may already
			// exist as a tombstone; reactivate it rather than inserting it again.
			const existing = active ?? findFileById(db, change.path);
			const owner = existing?.created_by ?? null;
			const createdBy = policy.createdBy(change.path);
			if (createdBy !== undefined && owner !== null && owner !== createdBy) {
				// Not `unsaved`: a retry would be refused every time.
				conflictPaths.push(change.path);
				outcome.refused.add(change.path);
				continue;
			}
			const preSnapshotHash = preSnapshot.get(change.path);
			const postSnapshotHash = postSnapshot.get(change.path);
			const stored = active ?? findFileByPath(db, change.path);
			const deleting = change.operation === "deleted";
			// The file may have changed since the snapshot, so `hash` is of the bytes stored.
			const markStored = (hash: string | undefined) => {
				outcome.versions.set(change.path, hash);
				if (deleting) return;
				outcome.stored.add(change.path);
				outcome.storedHashes.add(hash);
			};
			let conflict = false;
			if (stored) {
				const hasher = new Bun.CryptoHasher("sha256");
				const currentHash = active
					? hasher
							.update(Buffer.from(active.content ?? "", active.is_binary === 1 ? "base64" : "utf8"))
							.digest("hex")
					: undefined;
				// The requested state is already committed. Absence matches a delete, but
				// a tombstone's old bytes cannot satisfy a create or update. This precedes
				// the size limits: an upload over them is already stored.
				if (currentHash === postSnapshotHash) {
					// Another loop's flush may have committed these bytes without an owner. A
					// retry cannot tell whose bytes they are, so it claims nothing.
					if (active && createdBy && owner === null && !policy.isRetry(change.path)) {
						updateRow(db, "files", active.id, { created_by: createdBy }, siteId);
					}
					markStored(currentHash);
					continue;
				}
				conflict = currentHash !== preSnapshotHash;
			}
			// The stored version changed after hydration loaded the live one, so there is no
			// edit to save. The stored version can equal the baseline, so this does not
			// depend on `conflict`.
			if (policy.fromHydration?.(change.path)) continue;

			const sizeBytes = change.sizeBytes ?? 0;
			const leaveOut = (reason: UnsavedFile["reason"], limitBytes?: number) => {
				if (!deleting) outcome.leftOut.add(change.path);
				unsaved.push({
					path: change.path,
					reason,
					...(limitBytes !== undefined && { sizeBytes, limitBytes }),
					...(conflict && { conflict }),
				});
			};
			if (deleting) {
				if (conflict && policy.isRetry(change.path)) {
					outcome.abandoned.add(change.path);
					continue;
				}
				if (policy.waitsFor(change.path, outcome).size > 0) {
					leaveOut("moved-file-unsaved");
					continue;
				}
			} else if (sizeBytes > maxFileSize) {
				leaveOut("file-too-large", maxFileSize);
				continue;
			} else if (totalSize + sizeBytes > maxTotalSize) {
				leaveOut("save-too-large", maxTotalSize);
				continue;
			}

			if (conflict && stored) {
				if (policy.isRetry(change.path)) {
					leaveOut("changed-elsewhere");
					continue;
				}
				conflictPaths.push(change.path);
				if (Date.parse(stored.modified_at) > Date.now()) {
					if (!deleting) outcome.outdated.add(change.path);
					continue;
				}
			}

			if (deleting) {
				if (!active) continue;
				softDelete(db, "files", active.id, siteId);
				markStored(undefined);
			} else {
				if (change.content === undefined) {
					// Moved or removed since the snapshot; its bytes are not stored.
					outcome.leftOut.add(change.path);
					outcome.vanished.add(change.path);
					continue;
				}
				totalSize += sizeBytes;
				const now = new Date().toISOString();
				const body = {
					content: change.content,
					is_binary: change.isBinary ? 1 : 0,
					deleted: 0,
					modified_at: now,
					size_bytes: sizeBytes,
					...(createdBy !== undefined && { created_by: createdBy }),
				};
				if (existing) {
					updateRow(db, "files", existing.id, body, siteId);
				} else {
					insertRow(
						db,
						"files",
						{
							created_by: null,
							...body,
							id: change.path,
							path: change.path,
							created_at: now,
							host_origin: null,
						},
						siteId,
					);
				}
				markStored(hashFileRow(body));
			}
			// Collect events to emit after commit
			pendingEvents.push({
				path: change.path,
				operation: change.operation,
			});
		}

		if (options?.allOrNothing && unsaved.length > 0) {
			throw persistError(
				unsaved.some(({ reason }) => reason === "file-too-large")
					? "Files exceed individual size limit"
					: "Total workspace size exceeds limit",
				unsaved,
			);
		}

		db.exec("COMMIT");
	} catch (error) {
		if (began && db.inTransaction) db.exec("ROLLBACK");
		const nothingStored = emptyOutcome();
		for (const { path, operation } of changes) {
			if (operation !== "deleted") nothingStored.leftOut.add(path);
		}
		if (error instanceof Error && "failedPaths" in error) {
			return { result: err(error as PersistError), outcome: nothingStored };
		}
		const message = error instanceof Error ? error.message : String(error);
		const failed = persistError(
			message,
			changes.map(({ path, sizeBytes }) => ({
				path,
				reason: "write-failed",
				...(sizeBytes !== undefined && { sizeBytes }),
				error: message,
			})),
			error,
		);
		return { result: err(failed), outcome: nothingStored };
	}

	// Emit events AFTER successful commit
	for (const event of pendingEvents) {
		input.eventBus.emit("file:changed", event);
	}

	return {
		result: ok({
			changes: pendingEvents.length,
			conflicts: conflictPaths.length,
			conflictPaths,
			changedPaths: pendingEvents.map(({ path }) => path),
			...(unsaved.length > 0 && { unsaved }),
		}),
		outcome,
	};
}

/**
 * Store the difference between two snapshots. A change over a limit is left out
 * and listed in `unsaved` while the rest commit; a failed transaction stores
 * nothing and returns an error listing every change.
 *
 * A deletion waits while the same save left out any file, unless the deleted
 * bytes were stored at another path: the left-out file may be the deleted one,
 * moved and then edited, and the row its only stored copy. The removal of a
 * refusal capture never waits and never conflicts.
 */
export async function persistWorkspaceChanges(
	db: Database,
	siteId: string,
	preSnapshot: Map<string, string>,
	postSnapshot: Map<string, string>,
	eventBus: TypedEventEmitter,
	options?: PersistOptions,
	fs?: IFileSystem,
): Promise<Result<PersistResult, PersistError>> {
	const changes = await diffWorkspaceAsync(preSnapshot, postSnapshot, fs);
	const { result, outcome } = commitChanges({
		db,
		siteId,
		preSnapshot,
		postSnapshot,
		changes,
		eventBus,
		options,
		policy: {
			isRetry: () => false,
			createdBy: () => options?.createdBy,
			waitsFor: (path, { storedHashes, leftOut, redacted }) =>
				storedHashes.has(preSnapshot.get(path)) ? new Set() : new Set([...leftOut, ...redacted]),
		},
	});
	if (fs) {
		if (result.ok) recordSaved(fs, db, outcome, postSnapshot);
		await removeRedactedFiles(fs, db, { eventBus, paths: outcome.redacted });
	}
	return result;
}

function describeUnsaved(file: UnsavedFile): string {
	const detail = {
		"file-too-large": `${file.sizeBytes} bytes; the limit is ${file.limitBytes} bytes per file`,
		"save-too-large": `${file.sizeBytes} bytes; one save stores at most ${file.limitBytes} bytes in total`,
		"moved-file-unsaved": "deletion postponed",
		"changed-elsewhere":
			"another writer changed or deleted the saved version after this edit was made; change the file again to replace that version",
		"write-failed": `${file.sizeBytes === undefined ? "" : `${file.sizeBytes} bytes; `}the database write failed: ${file.error}`,
	}[file.reason];
	return file.conflict && file.reason !== "changed-elsewhere"
		? `${detail}; another writer has changed the saved version`
		: detail;
}

/** Deletions kept back because the content may have moved to a file that is not saved. */
interface HeldDeletions {
	paths: string[];
	/** The unsaved files they wait for, as far as this writer may know them. */
	waitsFor: string[];
	/** How many more they wait for that belong to other writers. */
	waitsForOthers: number;
}

export interface WorkspaceSave {
	changes: number;
	changedPaths: string[];
	conflictPaths: string[];
	/** This writer's unsaved edits that it has not been told about yet. */
	unsaved: Array<{ path: string; detail: string }>;
	/** This writer's postponed deletions that it has not been told about yet. */
	heldDeletions?: HeldDeletions;
	/** Postponed deletions this writer was told about that gave way to a newer stored version. */
	abandonedDeletions: string[];
	/** Edits this writer was told are unsaved and that a retry has stored since. */
	savedLater: string[];
	/** Record that the writer was told about `paths` and everything outside `unsaved`, so none is repeated. */
	markUnsavedReported: (paths: string[]) => void;
}

const MAX_LOGGED_FILES = 10;
/** State of an edit whose file was gone when its content was read. */
const VANISHED = "vanished";

/**
 * Save a live workspace's edits and keep track of those that could not be
 * stored. Each stays compared with the version it was made against, so any later
 * save of the same filesystem retries it, whichever run or terminal makes it.
 * The edit stays its maker's: a retry never replaces a version stored since, and
 * another writer is neither credited with the edit nor shown its path.
 */
export async function saveWorkspaceEdits(input: {
	db: Database;
	siteId: string;
	fs: IFileSystem;
	before: Map<string, string>;
	after: Map<string, string>;
	eventBus: TypedEventEmitter;
	/** Who is saving: a thread ID, or a terminal session. */
	writer: string;
	/** The thread that dispatched the writer; it is told about the writer's unsaved edits too. */
	dispatchedBy?: string;
	/** User to record on the rows this writer's changes are stored in, now or by a retry. */
	createdBy?: string | null;
	/** A retry stored an edit that belongs to `owner`, not to this writer. */
	onStoredForOwner?: (path: string, owner: string) => void;
	/** The paths the snapshots cover, when that is not the whole workspace. */
	covers?: (path: string) => boolean;
	warn?: (message: string, context: Record<string, unknown>) => void;
}): Promise<WorkspaceSave> {
	const { before, after, writer, covers = () => true } = input;
	const { edits, refetch, savedLater, abandoned } = unsavedEditsOf(input.fs);
	const retried = new Map<string, UnsavedEdit>();
	const baseline = new Map(before);
	for (const [path, edit] of edits) {
		if (!covers(path)) continue;
		retried.set(path, edit);
		if (edit.savedHash === undefined) baseline.delete(path);
		else baseline.set(path, edit.savedHash);
	}

	const changes = await diffWorkspaceAsync(baseline, after, input.fs);
	// Everything below is synchronous: the rows and these records change together.

	const differs = (path: string) => before.get(path) !== after.get(path);
	// A run can overlap the one that made and recorded an edit; the edit is not its own.
	// A caller that names an owner wrote the file itself, so a record without one is
	// an overlapping run's guess and gives way.
	const changedHere = (path: string) => {
		if (!differs(path)) return false;
		const edit = edits.get(path) ?? retried.get(path);
		if (!edit || edit.hash !== after.get(path)) return true;
		return input.createdBy !== undefined && edit.createdBy === undefined;
	};
	// The filesystem records who made each change (#907). A change by another writer,
	// or in a scope with no known author, is saved here as before but is neither
	// credited nor reported to this writer. A change with no record at all (a path
	// written outside every writer scope) keeps the snapshot rule: the saving writer's.
	const authorOf = (path: string) => workspaceAuthorOf(input.fs, path);
	const madeBy = (path: string) => {
		const author = authorOf(path);
		return author === undefined ? writer : (author?.writer ?? NOBODY);
	};
	const editedHere = (path: string) => changedHere(path) && madeBy(path) === writer;
	/** Whose an edit is that a save stores or leaves out; NOBODY when no writer is known. */
	const ownerOf = (path: string) =>
		editedHere(path) ? writer : ((edits.get(path) ?? retried.get(path))?.owner ?? madeBy(path));

	const waitsFor = (path: string, outcome: Outcome): ReadonlySet<string> => {
		const edit = edits.get(path);
		const savedHash = edit ? edit.savedHash : before.get(path);
		const waits = new Set<string>();
		// A refused retry is undone, so its content will never be stored: the deletion
		// waits until this path itself is changed again.
		const waitOn = (holder: string) =>
			waits.add(outcome.refused.has(holder) && !changedHere(holder) ? path : holder);
		if (outcome.storedHashes.has(savedHash)) return waits;
		let mayHaveMoved = differs(path);
		for (const holder of edit?.waitsFor ?? []) {
			// No run will ever see a vanished file go, so its absence settles it.
			const gone = edits.get(holder)?.state === VANISHED && covers(holder) && !after.has(holder);
			// A refused offload is undone, which leaves the holder as it was.
			if (!outcome.refused.has(holder) && (differs(holder) || gone)) mayHaveMoved = true;
			else if (!outcome.stored.has(holder)) waitOn(holder);
		}
		if (mayHaveMoved) {
			for (const candidate of outcome.leftOut) if (differs(candidate)) waits.add(candidate);
			// That content is about to be replaced or removed in memory and will never be
			// stored, so the deletion waits until this path itself is changed again.
			if (outcome.outdated.size > 0 || outcome.redacted.size > 0) waits.add(path);
		}
		if (differs(path)) {
			// An unsaved copy made earlier, perhaps where this save cannot see it.
			for (const [other, { hash }] of edits) {
				if (other === path || hash === undefined || hash !== savedHash) continue;
				if (!covers(other) || after.get(other) === hash) waitOn(other);
			}
		}
		return waits;
	};

	const { result, outcome } = commitChanges({
		db: input.db,
		siteId: input.siteId,
		preSnapshot: baseline,
		postSnapshot: after,
		changes,
		eventBus: input.eventBus,
		policy: {
			// Hydration can settle a record while the contents are read, so its absence
			// does not make the change this run's own.
			isRetry: (path) => !changedHere(path),
			createdBy: (path) =>
				editedHere(path) ? input.createdBy : (edits.get(path) ?? retried.get(path))?.createdBy,
			waitsFor,
			// A caller that names an owner wrote the file itself.
			fromHydration: (path) =>
				input.createdBy === undefined && isStoredVersion(input.fs, input.db, path, after),
		},
	});
	// The live filesystem itself remembers a removed capture until it is stored, so
	// a failed transaction needs no record here.
	const reported = (result.ok ? (result.value.unsaved ?? []) : result.error.unsaved).filter(
		({ path }) => !isCapturePath(path),
	);
	const removedCaptures = changes.filter(({ path }) => isCapturePath(path)).length;
	if (!result.ok && removedCaptures > 0) {
		input.warn?.("Refusal capture removals not saved; they will be retried", {
			count: removedCaptures,
			error: result.error.message,
			writer,
		});
	}
	const unsaved: Array<Omit<UnsavedFile, "reason"> & { reason: string }> = [
		...reported,
		// Tracked, so it is saved if it comes back, but there is nothing to tell yet.
		...[...outcome.vanished].map((path) => ({ path, reason: VANISHED })),
	];
	const changedPaths = result.ok ? result.value.changedPaths : [];
	if (result.ok) recordSaved(input.fs, input.db, outcome, after);
	// A refused edit made here is the caller's to undo, which brings back the edit
	// recorded before it. A refused retry is undone below.
	const refusedHere = new Set([...outcome.refused].filter(changedHere));
	const refusedRetries = [...outcome.refused]
		.filter((path) => !refusedHere.has(path))
		.flatMap((path) => {
			const edit = edits.get(path) ?? retried.get(path);
			return edit ? [{ path, edit }] : [];
		});
	const notForWriter = new Set(
		refusedRetries.filter(({ edit }) => edit.owner !== writer).map(({ path }) => path),
	);
	// A conflict on another writer's edit is not this writer's to hear about.
	const conflictPaths = result.ok
		? result.value.conflictPaths.filter(
				(path) => !notForWriter.has(path) && (!changedHere(path) || editedHere(path)),
			)
		: [];

	// Read every record before changing any: they refer to each other.
	const here = new Set([...changedPaths, ...unsaved.map(({ path }) => path)].filter(editedHere));
	const waits = new Map<string, ReadonlySet<string>>();
	for (const path of new Set([...edits.keys(), ...unsaved.map(({ path }) => path)])) {
		const deletion = covers(path) ? !after.has(path) : edits.get(path)?.hash === undefined;
		if (deletion) waits.set(path, waitsFor(path, outcome));
	}
	for (const [path, edit] of edits) edit.waitsFor = waits.get(path) ?? new Set();

	const stillUnsaved = new Set(unsaved.map(({ path }) => path));
	const committed = new Set(changedPaths);
	for (const [path, edit] of retried) {
		// A concurrent save may have replaced the entry with a newer edit's.
		if (stillUnsaved.has(path) || refusedHere.has(path) || edits.get(path) !== edit) continue;
		edits.delete(path);
		if (outcome.abandoned.has(path)) {
			refetch.add(path);
			addNews(abandoned, edit, path);
			continue;
		}
		if (edit.peerChanged && !committed.has(path)) refetch.add(path);
		if (!committed.has(path) || here.has(path)) continue;
		addNews(savedLater, edit, path);
		if (edit.owner !== writer && edit.owner !== NOBODY) input.onStoredForOwner?.(path, edit.owner);
	}
	// Another writer's fresh edit this save stored is credited to that writer.
	for (const path of changedPaths) {
		if (retried.has(path) || here.has(path)) continue;
		const author = authorOf(path);
		if (author && author.writer !== writer) input.onStoredForOwner?.(path, author.writer);
	}

	const newlyUnsaved = new Set<string>();
	const toTell = new Set<string>();
	for (const file of unsaved) {
		const previous = edits.get(file.path) ?? retried.get(file.path);
		const kept = previous && !here.has(file.path) ? previous : undefined;
		const author = here.has(file.path) ? undefined : authorOf(file.path);
		const state = `${file.reason}${file.conflict ? ":conflict" : ""}`;
		const lastTold = previous?.told.get(writer);
		const edit: UnsavedEdit = {
			savedHash: previous ? previous.savedHash : baseline.get(file.path),
			hash: after.get(file.path),
			owner: kept ? kept.owner : here.has(file.path) ? writer : (author?.writer ?? NOBODY),
			dispatchedBy: kept
				? kept.dispatchedBy
				: here.has(file.path)
					? input.dispatchedBy
					: author?.dispatchedBy,
			createdBy: kept ? kept.createdBy : here.has(file.path) ? input.createdBy : undefined,
			state,
			told: kept?.told ?? new Map(lastTold === undefined ? [] : [[writer, lastTold]]),
			peerChanged: previous?.peerChanged ?? false,
			waitsFor: waits.get(file.path) ?? new Set(),
		};
		edits.set(file.path, edit);
		if (previous?.state !== state) newlyUnsaved.add(file.path);
		const concerned = edit.owner === writer || edit.dispatchedBy === writer;
		if (concerned && edit.told.get(writer) !== state) toTell.add(file.path);
	}
	dropNews(savedLater, stillUnsaved);
	dropNews(abandoned, stillUnsaved);

	const isHeld = ({ reason }: UnsavedFile) => reason === "moved-file-unsaved";
	const toLog = reported.filter((file) => !isHeld(file) && newlyUnsaved.has(file.path));
	for (const file of toLog.slice(0, MAX_LOGGED_FILES)) {
		input.warn?.("Workspace file not saved; it stays in memory and will be retried", {
			...file,
			writer: edits.get(file.path)?.owner,
		});
	}
	if (toLog.length > MAX_LOGGED_FILES) {
		input.warn?.("More workspace files not saved", {
			count: toLog.length - MAX_LOGGED_FILES,
			writer,
		});
	}
	const heldToLog = reported.filter((file) => isHeld(file) && newlyUnsaved.has(file.path));
	if (heldToLog.length > 0) {
		input.warn?.("Workspace deletions postponed; other hosts still see the files", {
			count: heldToLog.length,
			paths: heldToLog.slice(0, MAX_LOGGED_FILES).map(({ path }) => path),
			writer,
		});
	}

	const heldPaths = reported
		.filter((file) => isHeld(file) && toTell.has(file.path))
		.map(({ path }) => path);
	const holders = new Set<string>();
	for (const path of heldPaths) {
		for (const holder of edits.get(path)?.waitsFor ?? []) if (holder !== path) holders.add(holder);
	}
	const waitsForOwn = [...holders].filter((path) => {
		const holder = edits.get(path);
		return holder?.owner === writer || holder?.dispatchedBy === writer;
	});

	const own = changedPaths.filter((path) => here.has(path) || ownerOf(path) === writer);
	const later = [...(savedLater.get(writer) ?? [])];
	const gaveWay = [...(abandoned.get(writer) ?? [])];

	await removeRedactedFiles(input.fs, input.db, {
		eventBus: input.eventBus,
		warn: input.warn,
		paths: outcome.redacted,
	});

	// Left in place, a refused edit could be stored by an ordinary save that
	// overlaps this one. Skip a file changed again since the snapshot.
	for (const { path, edit } of refusedRetries) {
		input.warn?.("Workspace edit discarded; another user owns the stored file", {
			path,
			writer: edit.owner,
		});
		const live = await snapshotWorkspace(input.fs, { paths: [path] });
		if (live.get(path) !== after.get(path) || edits.has(path)) continue;
		const row = findFileByPathActive(input.db, path);
		if (!row) await input.fs.rm(path, { force: true });
		else if (await writeFileRow(input.fs, row)) continue;
		recordStoredVersion(input.fs, input.db, path, row ? hashFileRow(row) : undefined);
	}

	return {
		changes: own.length,
		changedPaths: own,
		conflictPaths,
		unsaved: reported
			.filter((file) => !isHeld(file) && toTell.has(file.path))
			.map((file) => ({ path: file.path, detail: describeUnsaved(file) })),
		...(heldPaths.length > 0 && {
			heldDeletions: {
				paths: heldPaths,
				waitsFor: waitsForOwn,
				waitsForOthers: holders.size - waitsForOwn.length,
			},
		}),
		abandonedDeletions: gaveWay,
		savedLater: later,
		markUnsavedReported: (paths) => {
			for (const path of [...paths, ...heldPaths]) {
				const edit = edits.get(path);
				edit?.told.set(writer, edit.state);
			}
			dropNews(savedLater, later, writer);
			dropNews(abandoned, gaveWay, writer);
		},
	};
}
