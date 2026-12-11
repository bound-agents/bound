/**
 * Isolated unkernel executor probe for compiled-binary smoke tests — the
 * unkernel analogue of `mxc-sandbox-probe.ts`. Compiled with
 * `bun build --compile`, it proves that the embedded `unkernel.wasm` (kernel
 * plus bundled base initramfs) resolves from Bun's virtual filesystem and boots
 * a guest inside a binary with NO node_modules on disk — the condition that
 * failed with `BootError: cannot read /$bunfs/root/unkernel.wasm: ENOENT`.
 *
 * It runs through the real `createUnkernelExecutor()` path: a ClusterFs
 * `/home/user` + `/tmp` round trip, a default-deny network check, and a
 * watchdog teardown of a spinning guest followed by a fresh boot. Exit 0 =
 * executor works; non-zero = a boot, sync, containment, or teardown failure.
 *
 * This file is NOT a test and NOT imported by the product.
 */
import { createClusterFs } from "../packages/sandbox/src/cluster-fs";
import {
	isCompiledUnkernelRuntime,
	UNKERNEL_DEFAULT_RELEASE_URL,
	UNKERNEL_VERSION,
	UNKERNEL_WASM_PATH,
} from "../packages/sandbox/src/unkernel/assets";
import {
	checkUnkernelSupport,
	createUnkernelExecutor,
	UNKERNEL_TIMEOUT_EXIT_CODE,
} from "../packages/sandbox/src/unkernel/executor";

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
	const support = checkUnkernelSupport();
	console.log("checkUnkernelSupport:", JSON.stringify(support));
	console.log("kernel image:", UNKERNEL_WASM_PATH);
	if (!support.supported) throw new Error(`unkernel unsupported here: ${support.reason}`);

	const fs = createClusterFs({ hostName: "unkernel-probe", syncEnabled: false });
	await fs.writeFile("/home/user/in.txt", "from-cluster-fs\n");
	await fs.mkdir("/tmp", { recursive: true });
	await fs.writeFile("/tmp/seed.txt", "seed\n");
	const executor = createUnkernelExecutor({ clusterFs: fs, timeoutMs: 30_000 });

	// 1. Boot + exec + ClusterFs round trip.
	const run = await executor.exec(
		"cat in.txt /tmp/seed.txt; uname -m; echo guest > out.txt; echo t > /tmp/out.txt",
	);
	assert(run.exitCode === 0, `exec failed: ${JSON.stringify(run)}`);
	assert(
		run.stdout.includes("from-cluster-fs") &&
			run.stdout.includes("seed") &&
			run.stdout.includes("aarch64"),
		`unexpected stdout: ${JSON.stringify(run.stdout)}`,
	);
	assert(
		(await fs.readFile("/home/user/out.txt")) === "guest\n",
		"/home/user write did not sync back",
	);
	assert((await fs.readFile("/tmp/out.txt")) === "t\n", "/tmp write did not sync back");
	console.log("boot + exec + ClusterFs round trip: OK");

	// 2. Default-deny networking: the guest has no interface but loopback.
	const net = await executor.exec("ls /sys/class/net");
	assert(net.stdout.trim() === "lo", `guest has a network device: ${JSON.stringify(net.stdout)}`);
	console.log("network: OK (loopback only)");

	// 3. Watchdog: a spinning guest is torn down, and the next exec boots clean.
	const spin = await executor.exec("while :; do :; done", { timeoutMs: 1_500 });
	assert(
		spin.timedOut && spin.exitCode === UNKERNEL_TIMEOUT_EXIT_CODE,
		`watchdog did not fire: ${JSON.stringify(spin)}`,
	);
	const after = await executor.exec("echo alive");
	assert(after.stdout === "alive\n", `post-watchdog exec failed: ${JSON.stringify(after)}`);
	console.log("watchdog teardown: OK");

	// 4. Compiled-binary named distro resolution: must supply releaseUrl from
	//    the inlined unkernel version instead of reading `/$bunfs/package.json`.
	assert(
		isCompiledUnkernelRuntime(UNKERNEL_WASM_PATH),
		`expected compiled runtime path, got ${UNKERNEL_WASM_PATH}`,
	);
	assert(
		UNKERNEL_DEFAULT_RELEASE_URL.includes(`v${UNKERNEL_VERSION}/`),
		`unexpected default release URL: ${UNKERNEL_DEFAULT_RELEASE_URL}`,
	);
	const alpineExecutor = createUnkernelExecutor({
		clusterFs: fs,
		timeoutMs: 60_000,
		distro: { kind: "named", name: "alpine", offlineFallback: true },
	});
	try {
		const alpineRun = await alpineExecutor.exec("echo distro-ok");
		assert(
			alpineRun.exitCode === 0 && alpineRun.stdout === "distro-ok\n",
			`named distro exec failed: ${JSON.stringify(alpineRun)}`,
		);
		console.log(
			"named distro resolution:",
			alpineExecutor.activeDistro
				? `OK (${alpineExecutor.activeDistro.path})`
				: `OK (offline fallback: ${alpineExecutor.distroFallback?.reason ?? "builtin"})`,
		);
	} finally {
		await alpineExecutor.dispose();
	}

	console.log("unkernel executor booted from the compiled binary (embedded unkernel.wasm)");
}

main().then(
	() => process.exit(0),
	(err) => {
		console.error(
			"unkernel-sandbox-probe FAILED:",
			err instanceof Error ? err.message : String(err),
		);
		process.exit(1);
	},
);
