/**
 * `import path from "x.wasm" with { type: "file" }` yields the file's path:
 * the real node_modules path under `bun run`, a path into Bun's embedded
 * virtual filesystem inside a `bun build --compile` binary.
 */
declare module "*.wasm" {
	const path: string;
	export default path;
}
