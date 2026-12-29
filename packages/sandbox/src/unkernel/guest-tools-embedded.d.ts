/**
 * Ambient declarations for the guest baseline importer (#1030).
 *
 * `./_guest-tools/embedded.ts` and the `*.guestbin` and `*.notice` files it
 * imports are written by `scripts/stage-guest-tools.ts` at install and build
 * time and are gitignored. These declarations let typecheck pass before that
 * script runs.
 */

declare module "*.guestbin" {
	/** Path into Bun's embedded filesystem (compiled) or the staged file (dev). */
	const path: string;
	export default path;
}

declare module "*.notice" {
	/** Path into Bun's embedded filesystem (compiled) or the staged file (dev). */
	const path: string;
	export default path;
}

declare module "./_guest-tools/embedded" {
	export const GUEST_TOOL_FILES: ReadonlyArray<{
		readonly name: string;
		readonly path: string;
		readonly notices: ReadonlyArray<{ readonly file: string; readonly path: string }>;
	}>;
}

declare module "*/_guest-tools/embedded" {
	export const GUEST_TOOL_FILES: ReadonlyArray<{
		readonly name: string;
		readonly path: string;
		readonly notices: ReadonlyArray<{ readonly file: string; readonly path: string }>;
	}>;
}
