// Production-bundle guards for compiled binaries (#660).
//
// React, react-reconciler, and scheduler ship CJS entry points that pick their
// `.development.js` build whenever `process.env.NODE_ENV !== "production"`.
// `Bun.build` leaves `process.env.NODE_ENV` as a runtime read unless it is
// defined, so without PRODUCTION_DEFINE every compiled binary bundles (and
// runs) the development reconciler: extra validation, dev warnings, and a
// slower render path in boundless. Source runs (`bun packages/less/src/...`)
// keep development semantics because only the compile step applies the define.

import { readFileSync } from "node:fs";

/** `define` map for `Bun.build` that dead-codes every NODE_ENV dev branch. */
export const PRODUCTION_DEFINE: Record<string, string> = {
	"process.env.NODE_ENV": '"production"',
};

/** Module-path fragments that only appear when a development React build is bundled. */
const DEVELOPMENT_REACT_MARKERS = [
	"react-reconciler.development",
	"react.development",
	"react-jsx-runtime.development",
	"scheduler.development",
] as const;

/** Return every development React marker present in `text`, in marker order. */
export function findDevelopmentReactMarkers(text: string): string[] {
	return DEVELOPMENT_REACT_MARKERS.filter((marker) => text.includes(marker));
}

/**
 * Fail the build when a compiled binary embeds a development React build.
 * Reads the binary as latin1 so module-path strings survive byte-for-byte.
 */
export function assertProductionReactBundle(binaryPath: string): void {
	const found = findDevelopmentReactMarkers(readFileSync(binaryPath, "latin1"));
	if (found.length > 0) {
		throw new Error(
			`${binaryPath} bundles development React builds (${found.join(", ")}). ` +
				"compileBinary() must pass PRODUCTION_DEFINE so NODE_ENV branches resolve to production.",
		);
	}
}
