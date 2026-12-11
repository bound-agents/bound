/**
 * Embedded unkernel kernel image.
 *
 * unkernel's default loader resolves `unkernel.wasm` next to its own entry
 * module. Under `bun build --compile` that entry lives at `/$bunfs/root/`, and
 * nothing tells the bundler the `.wasm` is needed, so a compiled binary boots
 * into `BootError: cannot read /$bunfs/root/unkernel.wasm: ENOENT`.
 *
 * The `with { type: "file" }` import below makes the bundler embed the file
 * and yields its path (the real node_modules path under `bun run`, a
 * `/$bunfs/root/unkernel-<hash>.wasm` path in a compiled binary). The executor
 * reads the bytes and passes them to `createKernel({ kernel })`, so unkernel
 * never consults its own location.
 *
 * The kernel image also carries the root filesystem: unkernel bundles its
 * base initramfs (busybox plus the kw tools) inside `unkernel.wasm`, and the
 * executor boots that base system without a distro image. Embedding this one
 * file is therefore the whole guest.
 */

/// <reference path="./wasm.d.ts" />

import { readFileSync } from "node:fs";
import unkernelPackage from "unkernel/package.json" with { type: "json" };
import unkernelWasmPath from "unkernel/unkernel.wasm" with { type: "file" };

/** Path of the embedded kernel image (Bun's virtual FS inside a compiled binary). */
export const UNKERNEL_WASM_PATH: string = unkernelWasmPath;

/** Installed unkernel package version, inlined at bundle time for compiled binaries. */
export const UNKERNEL_VERSION: string = unkernelPackage.version;

/**
 * Default GitHub release directory for the installed unkernel version.
 *
 * unkernel's `fetchDistro()` reads `<pkg>/package.json` relative to its own
 * module URL to compute this URL. Inside a `bun build --compile` binary that
 * path resolves to `/$bunfs/package.json` (ENOENT), so compiled binaries pass
 * this URL explicitly via `releaseUrl` when no custom URL is configured.
 */
export const UNKERNEL_DEFAULT_RELEASE_URL = `https://github.com/pithings/unkernel/releases/download/v${UNKERNEL_VERSION}/`;

/** True when running inside a `bun build --compile` binary where node_modules is absent. */
export function isCompiledUnkernelRuntime(wasmPath: string = UNKERNEL_WASM_PATH): boolean {
	return wasmPath.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(wasmPath);
}

let cachedKernel: Uint8Array | null = null;

/**
 * A fresh copy of the kernel image bytes. Worker-mode boots transfer the
 * buffer to the worker, which detaches it, so every boot gets its own copy of
 * the bytes read once per process.
 */
export function loadUnkernelKernel(path: string = UNKERNEL_WASM_PATH): Uint8Array {
	if (path !== UNKERNEL_WASM_PATH) return new Uint8Array(readFileSync(path));
	if (cachedKernel === null) cachedKernel = new Uint8Array(readFileSync(path));
	return cachedKernel.slice();
}
