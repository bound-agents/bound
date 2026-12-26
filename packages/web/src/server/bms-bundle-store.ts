import type { Database } from "bun:sqlite";
import { type MountableFs, persistWorkspaceChanges, snapshotWorkspace } from "@bound/sandbox";
import type { TypedEventEmitter } from "@bound/shared";
import { type BmsBundleFile, DEFAULT_BMS_BUNDLE_LIMITS } from "./bms-bundle";

/** Replace a server directory's contents with an uploaded bundle (#589). */
export type BmsBundleWriter = (dir: string, files: BmsBundleFile[]) => Promise<void>;

/**
 * Write bundle files into the live ClusterFs and persist the difference to the
 * `files` table, so the directory replicates and the next BMS guest boot on
 * any host stages it. Paths already under `dir` that the bundle lacks are
 * removed, making an upload a full replacement.
 *
 * The ClusterFs and the `files` table move together: when persistence fails
 * (OCC conflict, size limit, or a thrown error) the directory is restored to
 * its pre-upload contents before the error propagates.
 */
export function createBmsBundleWriter(
	db: Database,
	siteId: string,
	eventBus: TypedEventEmitter,
	fs: MountableFs,
): BmsBundleWriter {
	return async (dir, files) => {
		const root = `${dir}/`;
		const existing = fs.getAllPaths().filter((path) => path.startsWith(root));
		const before = await snapshotWorkspace(fs, { paths: existing });
		const originals = new Map<string, Uint8Array>();
		for (const path of before.keys()) originals.set(path, await fs.readFileBuffer(path));
		const next = new Set(files.map((file) => `${root}${file.path}`));

		const restore = async () => {
			for (const path of next) {
				if (!originals.has(path)) await fs.rm(path, { force: true });
			}
			for (const [path, data] of originals) await fs.writeFile(path, data);
		};

		let persisted: Awaited<ReturnType<typeof persistWorkspaceChanges>>;
		try {
			for (const path of before.keys()) {
				if (!next.has(path)) await fs.rm(path, { force: true });
			}
			for (const file of files) {
				await fs.writeFile(`${root}${file.path}`, file.data);
			}

			const after = await snapshotWorkspace(fs, { paths: [...next] });
			persisted = await persistWorkspaceChanges(
				db,
				siteId,
				before,
				after,
				eventBus,
				{
					maxFileSizeBytes: DEFAULT_BMS_BUNDLE_LIMITS.maxFileBytes,
					maxTotalSizeBytes: DEFAULT_BMS_BUNDLE_LIMITS.maxTotalBytes,
					allOrNothing: true,
				},
				fs,
			);
		} catch (error) {
			await restore();
			throw error;
		}
		if (!persisted.ok) {
			await restore();
			throw new Error(
				`${persisted.error.message}: ${persisted.error.failedPaths.slice(0, 5).join(", ")}`,
			);
		}
	};
}
