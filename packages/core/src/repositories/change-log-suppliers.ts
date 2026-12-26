import type { Database } from "bun:sqlite";
import { HLC_ZERO } from "@bound/shared";
import { getAll, getOne, queryBuilder } from "../query-builder";
import { getHostMetaValue } from "./host-meta";

/**
 * Which peer supplied the remote-authored part of `change_log`, as a list of
 * stretches in HLC order. Host-local bookkeeping for a spoke that changes hubs
 * (#916): an entry has to be sent to every hub except the one it came from.
 */
interface SupplierStretch {
	/** The stretch covers entries strictly after this HLC, up to the next stretch. */
	after: string;
	/** Null when no single hub is known to hold every remote entry in the stretch. */
	hub: string | null;
}

const SUPPLIERS_KEY = "change_log_suppliers";

/** Past this, the oldest stretches merge into an unknown one, which goes to every hub. */
const MAX_STRETCHES = 64;

function readStretches(db: Database): SupplierStretch[] | null {
	const raw = getHostMetaValue(db, SUPPLIERS_KEY);
	return raw === null ? null : (JSON.parse(raw) as SupplierStretch[]);
}

function changeLogBound(db: Database, direction: "asc" | "desc"): string | null {
	const row = getOne(
		db,
		queryBuilder.selectFrom("change_log").select("hlc").orderBy("hlc", direction).limit(1),
	);
	return row?.hlc ?? null;
}

/** Entries logged before suppliers were recorded came from `hub` only if no other peer ever sent any. */
function initialStretches(db: Database, hub: string | null): SupplierStretch[] {
	const other = getOne(
		db,
		queryBuilder
			.selectFrom("sync_state")
			.select("peer_site_id")
			.where("last_received", ">", HLC_ZERO)
			.where("peer_site_id", "!=", hub ?? "")
			.limit(1),
	);
	return [{ after: HLC_ZERO, hub: other ? null : hub }];
}

/**
 * Record that remote entries logged from now on come from `hub`. Pass null on a
 * host serving as a hub, whose entries come from many spokes. Call it before
 * replaying a push and before reading the outbound log for that hub.
 */
export function recordChangeLogSupplier(db: Database, hub: string | null): void {
	if (readStretches(db)?.at(-1)?.hub === hub) return;
	const record = () => {
		let stretches = readStretches(db) ?? initialStretches(db, hub);
		const tip = changeLogBound(db, "desc") ?? HLC_ZERO;
		const oldest = changeLogBound(db, "asc");
		// Drop stretches with no retained entry: those pruned away, and an empty last one.
		stretches = stretches.filter((stretch, i) => {
			const end = stretches[i + 1]?.after ?? tip;
			return oldest !== null && end >= oldest && stretch.after < end;
		});
		if (stretches.at(-1)?.hub !== hub) {
			stretches.push({ after: stretches.length === 0 ? HLC_ZERO : tip, hub });
		}
		if (stretches.length > MAX_STRETCHES) {
			const merged = stretches.splice(0, stretches.length - MAX_STRETCHES + 1);
			stretches.unshift({ after: merged[0]?.after ?? HLC_ZERO, hub: null });
		}
		db.run("INSERT OR REPLACE INTO host_meta (key, value) VALUES (?, ?)", [
			SUPPLIERS_KEY,
			JSON.stringify(stretches),
		]);
	};
	if (db.inTransaction) record();
	else db.transaction(record).immediate();
}

/** Stretches after `afterHlc` that `hub` did not supply, as `(after, through]` ranges. */
function rangesFromOthers(
	db: Database,
	hub: string,
	afterHlc: string,
): Array<{ after: string; through: string | null }> {
	const stretches = readStretches(db) ?? initialStretches(db, hub);
	return stretches
		.map((stretch, i) => ({ ...stretch, through: stretches[i + 1]?.after ?? null }))
		.filter(({ hub: from, through }) => from !== hub && (through === null || through > afterHlc));
}

/**
 * Whether a spoke has to send this entry to `hub`: its own writes, and remote
 * writes `hub` neither authored nor supplied.
 */
export function isSpokeEntryOutbound(
	db: Database,
	entry: { hlc: string; site_id: string },
	siteId: string,
	hub: string,
): boolean {
	if (entry.site_id === siteId) return true;
	if (entry.site_id === hub) return false;
	return rangesFromOthers(db, hub, HLC_ZERO).some(
		({ after, through }) => entry.hlc > after && (through === null || entry.hlc <= through),
	);
}

/**
 * Page through the entries after `afterHlc` that a spoke has to send to `hub`,
 * by HLC ascending. The same selection as {@link isSpokeEntryOutbound}.
 */
export function listSpokeChangeLogEntriesAfterHlc<T>(
	db: Database,
	afterHlc: string,
	siteId: string,
	hub: string,
	limit: number,
): T[] {
	const ranges = rangesFromOthers(db, hub, afterHlc);
	return getAll(
		db,
		queryBuilder
			.selectFrom("change_log")
			.select(["hlc", "table_name", "row_id", "site_id", "timestamp", "row_data"])
			.where("hlc", ">", afterHlc)
			.where((eb) =>
				eb.or([
					eb("site_id", "=", siteId),
					...ranges.map(({ after, through }) =>
						eb.and([
							eb("site_id", "!=", hub),
							eb("hlc", ">", after),
							...(through === null ? [] : [eb("hlc", "<=", through)]),
						]),
					),
				]),
			)
			.orderBy("hlc", "asc")
			.limit(limit),
	) as T[];
}
