/**
 * Live wiring of the guest root layer (#817): what the executor calls when a
 * distro VM with a data disk runs a command or stops.
 *
 * - {@link GuestLayerSync.beforeCommand}: when the replicated row names a
 *   manifest newer than `base` and every object is already here, capture the
 *   guest, merge three ways (so newer local installs survive), apply the result
 *   and publish it when it differs from the row. When objects are missing it
 *   only asks the prefetcher and returns: a command never waits on a download.
 *   With nothing to do it costs one row read and an in-memory state lookup.
 * - {@link GuestLayerSync.onStop}: before the VM stops, capture when the data
 *   disk changed since the last clean capture or apply, and publish.
 * - {@link GuestLayerSync.afterStop}: stamp the disk only after a clean
 *   capture, so a capture cut short by the executor's bound runs again at the
 *   next stop.
 *
 * Every failure becomes a warning: the guest keeps running on what it holds,
 * and the warning is appended to the next command's stderr.
 */

import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { applyToGuest, captureFromGuest, type GuestLayerPaths, type GuestRunner } from "./guest";
import {
	describePaths,
	GuestLayerLinkConflictError,
	holdsExcludedPath,
	type LayerEntry,
	type LayerManifest,
	normalizeManifest,
	parseManifest,
	planApply,
	refuseUnsafeLinks,
	serializeManifest,
} from "./manifest";
import type {
	ApplyIntent,
	GuestLayerRowRef,
	GuestLayerState,
	GuestLayerStateFileOps,
	UndoLeftovers,
} from "./state";
import {
	advanceBase,
	changedLeftovers,
	collectGuestLayerGarbage,
	diskChanged,
	heldOnly,
	heldPaths,
	loadManifest,
	narrowIntent,
	noteMergedPublish,
	ownStamps,
	planPublish,
	readGuestLayerState,
	recordIntent,
	resolveApplyIntent,
	undoLeftovers,
	writeGuestLayerState,
} from "./state";
import { type GuestLayerStore, GuestLayerStoreClosedError } from "./store";
import type { GuestLayerPrefetcher } from "./transfer";
import { GuestLayerLimitError, type GuestLayerLimits, GuestLayerPathError } from "./tree";

/** Guest path of the staging mount (a host directory). */
export const GUEST_LAYER_STAGING_MOUNT = "/run/bound/layer";

/** The replicated row as this module reads and writes it. */
export interface GuestLayerRow extends GuestLayerRowRef {
	v: 1;
	origin: string;
	files: number;
	bytes: number;
	arch: string;
	image: string;
}

export interface GuestLayerSyncOptions {
	store: GuestLayerStore;
	/** Host directory mounted at {@link GUEST_LAYER_STAGING_MOUNT}. */
	stagingDir: string;
	siteId: string;
	readRow(distro: string): GuestLayerRow | null;
	publishRow(distro: string, row: GuestLayerRow): void;
	prefetcher?: GuestLayerPrefetcher | null;
	limits?: Partial<GuestLayerLimits>;
	onWarning?(message: string): void;
	/** First wait before retrying a failed apply; doubles to {@link GUEST_LAYER_APPLY_RETRY_MAX_MS}. Default 30 s. */
	retryMinMs?: number;
	/** Elapsed-time clock for that wait; defaults to performance.now, which wall-clock steps do not move. */
	monotonicNow?: () => number;
	/** File calls of the state writer (tests inject failures). */
	stateFileOps?: GuestLayerStateFileOps;
}

const GUEST_LAYER_APPLY_RETRY_MAX_MS = 30 * 60 * 1000;

/**
 * File an operator creates in the store root to drop a stuck apply intent of
 * `distro`, or to release a held state (unusable state file) whose row never
 * applies: `clear-apply-<distro>`. Intent paths then count as local files again.
 */
function guestLayerClearIntentFile(storeRoot: string, distro: string): string {
	return join(storeRoot, `clear-apply-${distro}`);
}

/**
 * Every entry of `row`, plus local entries the row does not name (and that do
 * not lie beneath a row non-directory): what a host whose own state is
 * unknown applies, so the row wins every path it names and nothing local is
 * deleted.
 */
function rowOverLocal(local: LayerManifest, row: LayerManifest): LayerManifest {
	const byPath = new Map<string, LayerEntry>(local.entries.map((e) => [e.path, e]));
	for (const e of row.entries) byPath.set(e.path, e);
	const rowPaths = new Set(row.entries.map((e) => e.path));
	const entries = [...byPath.values()].filter((e) => {
		if (rowPaths.has(e.path)) return true;
		const parts = e.path.split("/");
		for (let i = 1; i < parts.length; i++) {
			const p = byPath.get(parts.slice(0, i).join("/"));
			if (p && p.type !== "dir") return false;
		}
		return true;
	});
	return normalizeManifest({ ...row, entries });
}

/** What the executor hands over for one VM. */
export interface GuestLayerVm {
	/** Release image name (`alpine`, `debian`). */
	distro: string;
	dataDiskPath: string;
	run: GuestRunner;
}

function volumeName(distro: string): string {
	return `guest root layer of ${distro} at /data/distros/${distro}/upper on the bms_bash data disk`;
}

function diskStamp(path: string): { size: number; mtimeMs: number } | null {
	try {
		const st = statSync(path);
		return { size: st.size, mtimeMs: st.mtimeMs };
	} catch {
		return null;
	}
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The guest's wall clock (whole seconds) and monotonic uptime, or null when either cannot be read. */
async function guestClock(run: GuestRunner): Promise<{ wall: number; uptime: number } | null> {
	try {
		const r = await run(["/bin/sh", "-c", "date +%s && cat /proc/uptime"]);
		const [first = "", second = ""] = r.stdout.split("\n");
		const wall = Number(first.trim());
		const uptime = Number.parseFloat(second);
		if (r.exitCode !== 0 || !Number.isSafeInteger(wall) || !Number.isFinite(uptime)) return null;
		return { wall, uptime };
	} catch {
		return null;
	}
}

export class GuestLayerSync {
	private readonly states = new Map<string, GuestLayerState>();
	private readonly warnings: string[] = [];
	/** Distro whose last onStop captured cleanly (or found nothing to capture). */
	private readonly cleanStop = new Set<string>();
	private lock: Promise<void> = Promise.resolve();
	/** Per distro: no apply or undo before `until` (on {@link monotonicNow}) after a failure; `delay` doubles. */
	private readonly retry = new Map<string, { until: number; delay: number }>();
	/** Per distro: what {@link warnHeld} last named. */
	private readonly toldHeld = new Map<string, { paths: string; emptied: Set<string> }>();

	constructor(private readonly options: GuestLayerSyncOptions) {}

	/** Layer limit overrides this sync enforces (the staging quota derives from them). */
	get limits(): Partial<GuestLayerLimits> | undefined {
		return this.options.limits;
	}

	/** Work collection deferred until the store lock is released. */
	private pendingCollect: { state: GuestLayerState; extra: string | null } | null = null;

	/**
	 * Serialize every operation (a capture cut short must finish failing before
	 * the next one starts) and hold the store lock shared while it runs, so
	 * collection cannot race it. Collection runs after the lock is released.
	 * A shut-down store makes the operation a no-op.
	 */
	private locked(task: () => Promise<void>): Promise<void> {
		const run = this.lock
			.then(() => this.options.store.shared(task))
			.catch((error) => {
				if (!(error instanceof GuestLayerStoreClosedError)) throw error;
			})
			.finally(() => this.runCollect());
		this.lock = run.then(
			() => {},
			() => {},
		);
		return run;
	}

	private state(distro: string): GuestLayerState {
		let s = this.states.get(distro);
		if (!s) {
			s = readGuestLayerState(this.options.store, distro);
			// An intent still open on disk belongs to an apply a crash cut short: its
			// end is unknown, so every intent path counts as partial (endedAt null)
			// until a clean apply or the operator's clear file.
			if (s.held) {
				this.warn(
					`bms_bash: the guest layer state file of ${distro} could not be read; nothing is published from this host until the replicated layer applies cleanly once. If it never can, create the file ${guestLayerClearIntentFile(this.options.store.root, distro)} to publish again (a file partly written by an interrupted apply would then be published too)`,
				);
			}
			this.states.set(distro, s);
		}
		return s;
	}

	/**
	 * The capture without an interrupted apply's work (see resolveApplyIntent).
	 * Without a row only {@link revertIntent} may decide what those paths
	 * become, so the capture is returned as it is; an unloadable row is refused
	 * by planPublish.
	 */
	private resolved(
		state: GuestLayerState,
		local: LayerManifest,
		row: GuestLayerRow | null,
	): { manifest: LayerManifest; unsure: string[] } {
		const { store } = this.options;
		const incoming = state.applying && row && loadManifest(store, row.manifest);
		if (!state.applying || !incoming) return { manifest: local, unsure: [] };
		const base = loadManifest(store, state.base);
		return resolveApplyIntent(store, local, state.applying, incoming, base);
	}

	/** Why files an interrupted apply may have written are left alone, and what to do. */
	private keptText(
		distro: string,
		paths: readonly string[],
		emptied: readonly string[] = [],
	): string {
		return `Bound could not tell whether ${paths.length} path(s) hold this guest's own files or what an interrupted apply left there, so they were kept and this host publishes nothing. Check those files, which can be half written, then create the file ${guestLayerClearIntentFile(this.options.store.root, distro)} to keep them as local files: ${describePaths(paths)}${this.emptiedText(emptied)}`;
	}

	/** What the clear file does to other hosts when `emptied` directories are shared as opaque. */
	private emptiedText(emptied: readonly string[]): string {
		if (emptied.length === 0) return "";
		return `. ${emptied.length} director${emptied.length === 1 ? "y shows" : "ies show"} no distro image file; creating that file also removes the image files the layer does not list there on every other host: ${describePaths(emptied)}`;
	}

	/** What an undo left behind (see {@link undoLeftovers}), and what to do. */
	private leftText(
		distro: string,
		left: UndoLeftovers,
		intent: ApplyIntent,
		shares: boolean,
	): string {
		const { paths, emptied } = left;
		const lost = intent.prunedLost
			? " The record of the directories that apply emptied is too long or cannot be read, so every deletion of a distro image file that is not known to be older is listed."
			: "";
		const opaque = this.emptiedText(emptied);
		return `Bound could not undo ${paths.length} path(s) an interrupted apply changed: it never deletes files under /root/.<name>, puts nothing back beneath a file or link it keeps, and cannot bring back a distro image file or make a directory show its image files again. ${shares ? "They are not shared from this host" : "This host publishes nothing until they are settled"}. An image file deleted here by hand since that apply is listed too.${lost} Delete a file you did not put there, or reinstall the package that provides a missing one, then create the file ${guestLayerClearIntentFile(this.options.store.root, distro)} to share what those paths then hold, deletions included: ${describePaths(paths)}${opaque}`;
	}

	/**
	 * Name what earlier applies left behind once nothing is left to complete:
	 * after a restart, and when its paths or the directories that show no image
	 * file changed. Later commands stay quiet (#951, #961). Only a finished apply
	 * (`applied`) knows such directories above a held path, and only it changes any.
	 */
	private warnHeld(
		distro: string,
		held: UndoLeftovers,
		applied: boolean,
		text: () => string,
	): void {
		const paths = held.paths.join("\n");
		const told = this.toldHeld.get(distro);
		if (
			told?.paths === paths &&
			held.emptied.every((d) => told.emptied.has(d)) &&
			(!applied || held.emptied.length === told.emptied.size)
		)
			return;
		this.toldHeld.set(distro, { paths, emptied: new Set(held.emptied) });
		this.warn(text());
	}

	/**
	 * An apply over an earlier interrupted one ran to its end, but what followed
	 * failed. It left nothing half written, so the saved intent takes the earlier
	 * known end back, and an edit made since is still seen as one (#951).
	 */
	private restoreEnd(distro: string, earlier: ApplyIntent | null): void {
		const saved = this.state(distro);
		if (!earlier || earlier.endedAt === null || saved.applying?.endedAt !== null) return;
		try {
			this.save({ ...saved, applying: { ...saved.applying, endedAt: earlier.endedAt } });
		} catch {
			// The end stays unknown, as after a crash; the caller reports its own error.
		}
	}

	/** What the guest holds now. */
	private async recapture(vm: GuestLayerVm, previous: LayerManifest): Promise<LayerManifest> {
		const { manifest } = await captureFromGuest({
			runner: vm.run,
			store: this.options.store,
			paths: this.paths(vm.distro),
			volume: volumeName(vm.distro),
			previous,
			limits: this.options.limits,
		});
		return manifest;
	}

	private save(state: GuestLayerState): void {
		writeGuestLayerState(this.options.store, state, this.options.stateFileOps);
		this.states.set(state.distro, state);
	}

	private warn(text: string): void {
		this.warnings.push(text);
		this.options.onWarning?.(text);
	}

	private warnUnsure(distro: string, paths: readonly string[]): void {
		if (paths.length === 0) return;
		this.warn(
			`bms_bash: Bound could not tell whether ${paths.length} path(s) of the shared guest root layer of ${distro} were deleted on one host or added on another, so they were kept; delete again any that should be gone: ${describePaths(paths)}`,
		);
	}

	private paths(distro: string): GuestLayerPaths {
		return {
			upper: `/data/distros/${distro}/upper`,
			merged: "/",
			staging: GUEST_LAYER_STAGING_MOUNT,
			stagingHost: this.options.stagingDir,
		};
	}

	private readRow(distro: string): GuestLayerRow | null {
		try {
			return this.options.readRow(distro);
		} catch (error) {
			this.warn(
				`bms_bash: reading the replicated guest root layer of ${distro} failed: ${message(error)}`,
			);
			return null;
		}
	}

	/** A row this host has not taken in yet (a merge it published itself still has to be applied). */
	private incoming(distro: string, row: GuestLayerRow | null): row is GuestLayerRow {
		if (!row) return false;
		return row.manifest !== this.state(distro).base;
	}

	/** Start (or keep) a background fetch of `distro`'s row; never waits. */
	refresh(distro: string): void {
		const row = this.readRow(distro);
		if (!this.incoming(distro, row) || row.origin === this.options.siteId) return;
		this.prefetch(distro, row);
	}

	/** The row's totals travel with the request, so a manifest that disagrees is refused before any object is fetched. */
	private prefetch(distro: string, row: GuestLayerRow): void {
		this.options.prefetcher?.request({
			distro,
			manifest: row.manifest,
			origin: row.origin,
			files: row.files,
			bytes: row.bytes,
		});
	}

	private objectsPresent(manifestHash: string): boolean {
		const m = loadManifest(this.options.store, manifestHash);
		if (!m) return false;
		return m.entries.every((e) => e.type !== "file" || this.options.store.has(e.hash));
	}

	/** Warnings for the next command's stderr (taken once). */
	private takeWarnings(): string | null {
		if (this.warnings.length === 0) return null;
		return this.warnings.splice(0).join("\n");
	}

	/**
	 * Operator's clear file: drop the stuck intent and the backoff. Runs under
	 * the layer lock, so an apply still in flight (one the executor gave up on)
	 * has finished saving its intent before the clear is taken: the warning never
	 * reports a clear that apply's failure handler could undo. The released
	 * state is saved before the file is deleted, so a failed save keeps the
	 * request for the next command. Returns false when the save failed; the
	 * caller then skips any apply in this command.
	 */
	private checkClear(distro: string): boolean {
		const file = guestLayerClearIntentFile(this.options.store.root, distro);
		if (!existsSync(file)) return true;
		try {
			const state = this.state(distro);
			const wasHeld = state.held === true;
			const n = state.applying ? state.applying.paths.length : null;
			if (wasHeld || n !== null) this.save({ ...state, held: false, applying: null });
			rmSync(file, { force: true });
			this.retry.delete(distro);
			this.toldHeld.delete(distro);
			if (wasHeld) {
				this.warn(
					`bms_bash: the held state of the ${volumeName(distro)} was released by the clear file; this host publishes its guest's files again from the next stop. The unreadable state file may have recorded an interrupted apply, so a file partly written by it can be published as if it were a local change`,
				);
			}
			if (n !== null) {
				this.warn(
					`bms_bash: the interrupted apply of the ${volumeName(distro)} was cleared; its ${n} path(s) count as local files again`,
				);
			}
			return true;
		} catch (error) {
			this.warn(
				`bms_bash: clearing the guest layer apply intent of ${distro} failed, so no layer is applied in this command: ${message(error)}`,
			);
			return false;
		}
	}

	private pendingWarning(distro: string, retryInMs: number | null, undo = false): void {
		const intent = this.state(distro).applying;
		if (!intent) return;
		const only = undo ? null : heldOnly(this.options.store, intent);
		const clear = guestLayerClearIntentFile(this.options.store.root, distro);
		if (only) {
			this.warnHeld(
				distro,
				only,
				false,
				() =>
					`bms_bash: ${only.paths.length} path(s) still hold what an interrupted apply of the ${volumeName(distro)} left there, and that is not shared from this host. Nothing is left to apply, and changes made there are kept, except at or beneath a path a newer layer lists, where its copy can win. To share what those paths hold, deletions included, create the file ${clear}: ${describePaths(only.paths)}${this.emptiedText(only.emptied)}`,
			);
			return;
		}
		const when = retryInMs === null ? "" : ` The next try is in ${Math.ceil(retryInMs / 1000)} s.`;
		const held = heldPaths(this.options.store, intent);
		const pending = intent.paths.length - held.paths.length;
		const count = pending > 0 ? ` for ${pending} path(s)` : "";
		// Such a path is told apart by its own record, but a pending one beneath it is not,
		// and one the row lists can still take its copy.
		const but = undo
			? ", except at a pending path beneath them, which can become again what it was before that apply"
			: `, except ${pending > 0 ? "at a pending path beneath them, and " : ""}at or beneath a path the incoming layer lists, where its copy can win`;
		const kept =
			held.paths.length > 0
				? ` ${pending > 0 ? "Another " : ""}${held.paths.length} path(s) still hold what an earlier apply left there, and that is not shared from this host; changes made there are kept${but}: ${describePaths(held.paths)}.`
				: "";
		const shares =
			held.paths.length > 0
				? ` That also shares what the paths an earlier apply left hold, deletions included${this.emptiedText(held.emptied) || "."}`
				: "";
		this.warn(
			undo
				? `bms_bash: undoing an interrupted apply of the replicated ${volumeName(distro)}, since removed from the cluster, is pending${count}; until it completes, this host publishes nothing.${when}${kept} To keep those paths as local files instead, create the file ${clear}.${shares}`
				: `bms_bash: an interrupted apply of the replicated ${volumeName(distro)} is pending${count}${pending > 0 ? `; until it completes, local edits or deletions of ${kept ? "the pending" : "those"} paths can give way to the incoming layer.` : "."}${when}${kept} To drop it, create the file ${clear}.${shares}`,
		);
	}

	async beforeCommand(vm: GuestLayerVm): Promise<string | null> {
		// Only a pending clear file takes the lock here; the executor bounds the
		// wait behind a hung apply (it stops that VM, which ends the apply).
		if (existsSync(guestLayerClearIntentFile(this.options.store.root, vm.distro))) {
			let ok = true;
			await this.locked(async () => {
				ok = this.checkClear(vm.distro);
			});
			if (!ok) return this.takeWarnings();
		}
		const row = this.readRow(vm.distro);
		if (!row && this.state(vm.distro).applying) {
			const wait = this.retryWait(vm.distro);
			if (wait > 0) {
				this.pendingWarning(vm.distro, wait, true);
				return this.takeWarnings();
			}
			await this.locked(() => this.revertIntent(vm));
			return this.takeWarnings();
		}
		if (!this.incoming(vm.distro, row)) {
			if (row) this.pendingWarning(vm.distro, null);
			return this.takeWarnings();
		}
		if (!this.objectsPresent(row.manifest)) {
			if (this.options.store.has(row.manifest) && !loadManifest(this.options.store, row.manifest)) {
				this.warn(
					`bms_bash: the shared guest layer manifest of ${vm.distro} is invalid; nothing is applied or published. Upgrade every host, then use boundctl guest-layer remove ${vm.distro} --yes from an operator shell`,
				);
				return this.takeWarnings();
			}
			if (row.origin !== this.options.siteId) this.prefetch(vm.distro, row);
			this.pendingWarning(vm.distro, null);
			return this.takeWarnings();
		}
		const wait = this.retryWait(vm.distro);
		if (wait > 0) {
			this.pendingWarning(vm.distro, wait);
			return this.takeWarnings();
		}
		await this.locked(() => this.apply(vm, row));
		return this.takeWarnings();
	}

	/**
	 * The row was deleted while an apply was pending: put back what the guest
	 * held on the intent's paths before it (removing what the apply added),
	 * publish nothing, and drop the intent. Paths that may hold a local edit are
	 * kept and stay in the intent until the operator's clear file (see
	 * {@link resolveApplyIntent}). When this host had a base and it cannot be
	 * loaded, the undo is refused and nothing changes (#925). An ancestor is no
	 * substitute: it lacks what later layers added.
	 */
	private async revertIntent(vm: GuestLayerVm): Promise<void> {
		const { store } = this.options;
		const state = { ...this.state(vm.distro) };
		const intent = state.applying;
		if (!intent) return;
		const base = loadManifest(store, state.base);
		if (!base && (state.base !== null || state.held)) {
			this.warn(
				`bms_bash: the replicated ${volumeName(vm.distro)} was removed from the cluster while an apply was pending, and this host's last applied copy cannot be loaded, so the apply is not undone: its ${intent.paths.length} path(s) stay as they are and this host publishes nothing. Check those files, which can be half written, then create the file ${guestLayerClearIntentFile(store.root, vm.distro)} to keep them as local files: ${describePaths(intent.paths)}`,
			);
			return;
		}
		let written = false;
		try {
			const captured = await captureFromGuest({
				runner: vm.run,
				store,
				paths: this.paths(vm.distro),
				volume: volumeName(vm.distro),
				previous: loadManifest(store, state.published ?? state.base),
				limits: this.options.limits,
			});
			const resolved = resolveApplyIntent(store, captured.manifest, intent, null, base);
			const { manifest: target, unsure } = resolved;
			const steps = planApply(captured.manifest, target);
			let after = captured.manifest;
			if (steps.writes.length + steps.removals.length > 0) {
				await this.applyWithIntent(vm, state, captured.manifest, target);
				written = true;
				after = await this.recapture(vm, target);
			}
			const before = loadManifest(store, intent.before ?? null) ?? base;
			const rest = undoLeftovers(intent, after, target, unsure, before);
			// Each warning names the directories that go with its own paths.
			const ofUnsure = rest.emptied.filter((d) =>
				unsure.some((p) => p === d || p.startsWith(`${d}/`)),
			);
			const ofLeft = rest.emptied.filter((d) => !ofUnsure.includes(d));
			const left = [...new Set([...rest.paths, ...resolved.lost])]
				.filter((p) => !unsure.includes(p))
				.sort();
			const open = new Set([...unsure, ...left]);
			const n = intent.paths.filter((p) => !open.has(p)).length;
			const held = { paths: [...open], emptied: rest.emptied };
			const settled = {
				...after,
				entries: after.entries.filter((e) => !unsure.includes(e.path)),
			};
			this.save({ ...state, applying: narrowIntent(store, intent, held, target, settled) });
			this.retry.delete(vm.distro);
			if (n > 0) {
				this.warn(
					`bms_bash: the replicated ${volumeName(vm.distro)} was removed from the cluster while an apply was pending; ${n} path(s) hold again what this guest had there before that apply, or a later local edit`,
				);
			}
			if (left.length > 0) {
				this.failed(vm.distro);
				this.warn(
					`bms_bash: the replicated ${volumeName(vm.distro)} was removed from the cluster while an apply was pending. ${this.leftText(vm.distro, { paths: left, emptied: ofLeft }, intent, false)}`,
				);
			}
			if (unsure.length > 0) {
				// Looking again costs a capture, so wait as after a failure.
				this.failed(vm.distro);
				this.warn(
					`bms_bash: the replicated ${volumeName(vm.distro)} was removed from the cluster while an apply was pending. ${this.keptText(vm.distro, unsure, ofUnsure)}`,
				);
			}
		} catch (error) {
			if (written) this.restoreEnd(vm.distro, intent);
			this.failed(vm.distro, error);
			this.warn(
				`bms_bash: undoing the interrupted apply of the ${volumeName(vm.distro)} failed: ${message(error)}`,
			);
			this.pendingWarning(vm.distro, this.retry.get(vm.distro)?.delay ?? null, true);
		}
	}

	/**
	 * Write `target` into the guest over `captured` (what it holds now) with the
	 * intent saved durably first. Every write into the guest layer goes through
	 * here: the intent (its paths merged with any earlier intent's, `endedAt`
	 * null) is saved once every check passed and just before the guest script
	 * starts; a failed save throws before the script runs. If the script fails,
	 * the window's end comes from the guest's clocks (see {@link ApplyIntent};
	 * unknown when the guest could not be read or an earlier end was
	 * unknown). A crash leaves the saved `endedAt` null: every intent path counts
	 * as partial. `state` is updated in place to what was saved.
	 */
	private async applyWithIntent(
		vm: GuestLayerVm,
		state: GuestLayerState,
		captured: LayerManifest,
		target: LayerManifest,
	): Promise<Awaited<ReturnType<typeof applyToGuest>>> {
		const steps = planApply(captured, target);
		const changed = changedLeftovers(this.options.store, state.applying, captured);
		const intentPaths = new Set([
			...(state.applying?.paths ?? []).filter((p) => !changed.has(p)),
			...steps.writes.filter((e) => e.type !== "dir").map((e) => e.path),
			...steps.removals,
		]);
		// A cut `rm -rf` leaves whiteouts too. A path the layer does not hold may be
		// a directory of the image.
		const held = new Map(captured.entries.map((e) => [e.path, e.type]));
		const removedDirs = steps.removals.filter((p) => (held.get(p) ?? "dir") === "dir");
		// Guest clocks: the wall one stamps the files tar writes.
		const start = await guestClock(vm.run);
		const intent: ApplyIntent = {
			paths: [...intentPaths].sort(),
			startedAt: Math.min(state.applying?.startedAt ?? Infinity, (start?.wall ?? 0) - 1),
			endedAt: null,
			...recordIntent(
				this.options.store,
				state.applying,
				captured,
				steps.writes,
				intentPaths,
				[...steps.opaqueDirs, ...removedDirs],
				steps.removals,
			),
		};
		// What a finished apply left is told apart without a window, so an unknown end stops there.
		const prevIntent = heldOnly(this.options.store, state.applying) ? null : state.applying;
		let started = false;
		try {
			return await applyToGuest({
				runner: vm.run,
				store: this.options.store,
				paths: this.paths(vm.distro),
				manifest: target,
				from: captured,
				expect: { distro: captured.distro, arch: captured.arch },
				beforeScript: () => {
					this.save({ ...state, applying: intent });
					state.applying = intent;
					started = true;
				},
			});
		} catch (error) {
			if (started) {
				// No host clock enters the window. An earlier unknown end stays unknown.
				const now = start && (await guestClock(vm.run));
				const end =
					start && now
						? Math.ceil(Math.max(start.wall + now.uptime - start.uptime, now.wall)) + 2
						: null;
				const prevEnd = prevIntent ? prevIntent.endedAt : undefined;
				const known = end !== null && prevEnd !== null;
				state.applying = { ...intent, endedAt: known ? Math.max(end, prevEnd ?? end) : null };
				this.save(state);
			}
			throw error;
		}
	}

	/**
	 * Back off after a failed apply. A refusal the user ends by changing a link
	 * keeps the shortest wait, so the change takes effect soon.
	 */
	private failed(distro: string, error?: unknown): void {
		const min = this.options.retryMinMs ?? 30_000;
		const fixable =
			error instanceof GuestLayerLinkConflictError || error instanceof GuestLayerPathError;
		const prev = fixable ? undefined : this.retry.get(distro);
		const delay = prev ? Math.min(prev.delay * 2, GUEST_LAYER_APPLY_RETRY_MAX_MS) : min;
		this.retry.set(distro, { until: this.monotonicNow() + delay, delay });
	}

	private monotonicNow(): number {
		return (this.options.monotonicNow ?? (() => performance.now()))();
	}

	/** Milliseconds until a failed apply or undo of `distro` may run again; 0 or less when it may now. */
	private retryWait(distro: string): number {
		const retry = this.retry.get(distro);
		return retry ? retry.until - this.monotonicNow() : 0;
	}

	private async apply(vm: GuestLayerVm, row: GuestLayerRow): Promise<void> {
		const { store, siteId } = this.options;
		const state = { ...this.state(vm.distro) };
		const earlierIntent = state.applying;
		let done: "applied" | "shared" | null = null;
		try {
			const previous = loadManifest(store, state.published ?? state.base);
			// Capture first: local changes since the last sync point are merged, never lost.
			const captured = await captureFromGuest({
				runner: vm.run,
				store,
				paths: this.paths(vm.distro),
				volume: volumeName(vm.distro),
				previous,
				limits: this.options.limits,
			});
			const local = this.resolved(state, captured.manifest, row);
			if (local.unsure.length > 0) {
				const before =
					loadManifest(store, earlierIntent?.before ?? null) ?? loadManifest(store, state.base);
				const { emptied } = undoLeftovers(
					{ paths: [], startedAt: 0, endedAt: null },
					captured.manifest,
					local.manifest,
					local.unsure,
					before,
				);
				throw new Error(this.keptText(vm.distro, local.unsure, emptied));
			}
			const rowManifest = loadManifest(store, row.manifest) as LayerManifest;
			// Unknown own state: the row wins every path it names, nothing is published.
			const plan = state.held
				? {
						manifest: null,
						manifestHash: null,
						generation: row.generation,
						conflicts: [],
						unsure: [],
						merged: true,
						seen: {},
						taken: [],
					}
				: planPublish({ store, siteId, state, local: local.manifest, row });
			const target = state.held
				? rowOverLocal(local.manifest, rowManifest)
				: (plan.manifest ?? rowManifest);
			if (state.held) refuseUnsafeLinks(target, rowManifest);
			const targetHash = plan.manifestHash ?? row.manifest;
			const applied = await this.applyWithIntent(vm, state, captured.manifest, target);
			done = "applied";
			this.retry.delete(vm.distro);
			// Paths of an earlier apply cut short that this layer does not list are undone too.
			const after = earlierIntent && (await this.recapture(vm, target));
			const rest =
				earlierIntent && after
					? undoLeftovers(earlierIntent, after, target)
					: { paths: [], emptied: [] };
			const left = rest.paths;
			// Before the save, which can fail: the next merge no longer finds these.
			this.warnUnsure(vm.distro, plan.unsure);
			const wasHeld = state.held === true;
			state.held = false;
			state.applying = earlierIntent && narrowIntent(store, earlierIntent, rest, target, after);
			advanceBase(store, state, {
				manifest: targetHash,
				generation: plan.generation,
				seen: plan.seen,
				taken: plan.taken,
			});
			state.pending = state.pending.filter((h) => h !== row.manifest);
			if (plan.manifestHash && plan.manifest) {
				state.stamped = ownStamps(siteId, plan.manifest.seen ?? {});
				this.publish(vm.distro, plan.manifestHash, plan.manifest, plan.generation);
				done = "shared";
				state.published = plan.manifestHash;
			}
			this.save(state);
			this.cleanStop.delete(vm.distro);
			if (plan.conflicts.length > 0) {
				this.warn(
					`bms_bash: the replicated guest root layer of ${vm.distro} and local changes conflicted at ${plan.conflicts.length} path(s); the newer copy was kept for content conflicts (canonical order on equal times), missing parents needed by retained entries were restored, and paths under non-directory replacements were dropped: ${describePaths(plan.conflicts)}`,
				);
			}
			const deleted = applied.unrestorable.filter(
				(p) => !holdsExcludedPath(p) && !left.includes(p),
			);
			if (deleted.length > 0) {
				this.warn(
					`bms_bash: ${deleted.length} path(s) the replicated layer no longer lists were deleted here (a distro image file there is not restored): ${describePaths(deleted)}`,
				);
			}
			if (earlierIntent && left.length > 0)
				this.warnHeld(
					vm.distro,
					rest,
					true,
					() => `bms_bash: ${this.leftText(vm.distro, rest, earlierIntent, true)}`,
				);
			else this.toldHeld.delete(vm.distro);
			const kept = applied.unrestorable.filter((p) => holdsExcludedPath(p) && !left.includes(p));
			if (kept.length > 0) {
				this.warn(
					`bms_bash: ${kept.length} path(s) the replicated layer no longer lists were kept here, because files that are never shared can lie there, and are shared again from the next stop unless deleted by hand: ${describePaths(kept)}`,
				);
			}
			this.collect(state, row.manifest);
			if (wasHeld) {
				this.warn(
					`bms_bash: the replicated ${volumeName(vm.distro)} was applied over this guest's files after an unreadable state file; nothing was published, and local changes publish again from the next stop`,
				);
			}
		} catch (error) {
			if (done) this.restoreEnd(vm.distro, earlierIntent);
			this.failed(vm.distro, error);
			const layer = `the replicated ${volumeName(vm.distro)}`;
			let what = `applying ${layer} failed; this guest keeps its current files`;
			if (done === "shared") {
				what = `${layer} was applied here and shared with this guest's own changes, but this host could not record that, so it is applied again`;
			} else if (done === "applied") {
				what = `${layer} was applied here, but this host could not finish sharing or recording that, so it is applied again`;
			} else if (state.applying !== earlierIntent) {
				what = `applying ${layer} was cut short; files it was writing can be half written or missing`;
			}
			this.warn(`bms_bash: ${what}: ${message(error)}`);
			this.pendingWarning(vm.distro, this.retry.get(vm.distro)?.delay ?? null);
		}
	}

	private publish(distro: string, hash: string, manifest: LayerManifest, generation: number): void {
		// Last boundary for every publisher, including future merge paths.
		parseManifest(serializeManifest(manifest));
		if (!loadManifest(this.options.store, hash)) {
			throw new Error("guest layer publication manifest cannot be loaded; nothing was published");
		}
		let files = 0;
		let bytes = 0;
		for (const e of manifest.entries) {
			if (e.type !== "file") continue;
			files++;
			bytes += e.size;
		}
		// The stamp is used up from here on, even if the state after the publish is never saved.
		const stamped = ownStamps(this.options.siteId, manifest.seen ?? {});
		this.save({ ...this.state(distro), stamped });
		this.options.publishRow(distro, {
			v: 1,
			generation,
			manifest: hash,
			origin: this.options.siteId,
			files,
			bytes,
			arch: manifest.arch,
			image: manifest.image,
		});
	}

	private collect(state: GuestLayerState, extra: string | null): void {
		this.pendingCollect = { state, extra };
	}

	private runCollect(): void {
		const job = this.pendingCollect;
		this.pendingCollect = null;
		if (!job) return;
		try {
			collectGuestLayerGarbage(this.options.store, [job.state], [job.extra]);
		} catch (error) {
			this.options.onWarning?.(`guest layer garbage collection failed: ${message(error)}`);
		}
	}

	/** Capture and publish before the VM stops. The executor bounds how long it waits. */
	onStop(vm: GuestLayerVm): Promise<void> {
		this.cleanStop.delete(vm.distro);
		return this.locked(() => this.capture(vm));
	}

	private async capture(vm: GuestLayerVm): Promise<void> {
		const { store, siteId } = this.options;
		const state = { ...this.state(vm.distro) };
		const stamp = diskStamp(vm.dataDiskPath);
		let shared = false;
		if (stamp && !diskChanged(state, stamp)) {
			this.cleanStop.add(vm.distro);
			return;
		}
		try {
			const row = this.readRow(vm.distro);
			if (row && row.manifest !== state.base && !store.has(row.manifest)) {
				// Cannot merge without the row's manifest: keep the local changes on the
				// disk and capture again at a later stop, once the prefetcher has it.
				this.refresh(vm.distro);
				return;
			}
			const captured = await captureFromGuest({
				runner: vm.run,
				store,
				paths: this.paths(vm.distro),
				volume: volumeName(vm.distro),
				previous: loadManifest(store, state.published ?? state.base),
				limits: this.options.limits,
			});
			const local = this.resolved(state, captured.manifest, row);
			if ((state.held && row) || (!row && state.applying) || local.unsure.length > 0) {
				// Own state unknown, a pending apply's files not told apart from local
				// ones, or the row vanished mid-apply (the next command undoes it):
				// publish nothing yet.
				this.cleanStop.add(vm.distro);
				return;
			}
			state.held = false;
			const plan = planPublish({ store, siteId, state, local: local.manifest, row });
			if (plan.manifest && plan.manifestHash) {
				// A merge holds remote changes the disk lacks, so it is not the base
				// until the next command applies it.
				if (plan.merged) noteMergedPublish(store, state, plan);
				// With an apply pending `base` stays what an undo restores.
				else if (!state.applying) {
					advanceBase(store, state, {
						manifest: plan.manifestHash,
						generation: plan.generation,
						seen: plan.seen,
						taken: plan.taken,
					});
				}
				state.stamped = ownStamps(siteId, plan.manifest.seen ?? {});
				this.publish(vm.distro, plan.manifestHash, plan.manifest, plan.generation);
				shared = true;
				state.published = plan.manifestHash;
			}
			this.warnUnsure(vm.distro, plan.unsure);
			if (plan.conflicts.length > 0) {
				this.warn(
					`bms_bash: guest layer merge conflicts at ${plan.conflicts.length} path(s) (content winners, restored directories or dropped descendants): ${describePaths(plan.conflicts)}`,
				);
			}
			this.save(state);
			this.cleanStop.add(vm.distro);
			this.collect(state, row?.manifest ?? null);
		} catch (error) {
			if (shared) {
				this.warn(
					`bms_bash: the ${volumeName(vm.distro)} was shared, but this host could not record that; the guest's files are unchanged: ${message(error)}`,
				);
			} else if (error instanceof GuestLayerLimitError) {
				this.warn(`bms_bash: the guest root layer was not replicated: ${error.message}`);
			} else if (error instanceof GuestLayerLinkConflictError) {
				this.warn(`bms_bash: the ${volumeName(vm.distro)} was not shared: ${error.message}`);
			} else {
				this.warn(
					`bms_bash: capturing the ${volumeName(vm.distro)} failed; nothing was published and the guest's files are unchanged: ${message(error)}`,
				);
			}
		}
	}

	/** After the VM exited: stamp the disk when this stop's capture was clean. */
	afterStop(vm: Pick<GuestLayerVm, "distro" | "dataDiskPath">): void {
		if (!this.cleanStop.delete(vm.distro)) return;
		const stamp = diskStamp(vm.dataDiskPath);
		if (!stamp) return;
		try {
			this.save({ ...this.state(vm.distro), disk: stamp });
		} catch (error) {
			this.options.onWarning?.(`guest layer state write failed: ${message(error)}`);
		}
	}
}
