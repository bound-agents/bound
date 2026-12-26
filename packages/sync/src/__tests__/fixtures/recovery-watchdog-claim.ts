import {
	DEADLINE,
	DEADLINE_SLOTS,
	LAST_TICK,
	startRecoveryWatchdog,
	WALL_DEADLINE,
} from "../../recovery-verification-watchdog.js";

// Completion claims the deadline right after the watchdog reads it as live and
// expired. The next tick's read proves the watchdog neither reported nor killed.
const SECOND_TICK = DEADLINE_SLOTS;
const race = `
const load = Atomics.load.bind(Atomics);
let reads = 0;
Atomics.load = (array, index) => {
	const value = load(array, index);
	if (index === ${DEADLINE}) {
		if (++reads === 1) Atomics.store(array, ${DEADLINE}, 0n);
		else Atomics.store(array, ${SECOND_TICK}, 1n);
	}
	return value;
};
`;
const NativeBlob = globalThis.Blob;
globalThis.Blob = class extends NativeBlob {
	constructor(parts: BlobPart[], options?: BlobPropertyBag) {
		super([race, ...parts], options);
	}
} as typeof Blob;

const deadline = new BigInt64Array(
	new SharedArrayBuffer((DEADLINE_SLOTS + 1) * BigInt64Array.BYTES_PER_ELEMENT),
);
deadline[WALL_DEADLINE] = 1n;
deadline[LAST_TICK] = BigInt(Math.floor(performance.timeOrigin + performance.now()));
deadline[DEADLINE] = 1n;
await startRecoveryWatchdog(deadline);
while (Atomics.load(deadline, SECOND_TICK) === 0n) await Bun.sleep(5);
process.stdout.write("survived", () => process.exit(0));
