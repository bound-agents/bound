// Ink doesn't export Output. Resolve the same package-local module in Bun's
// source runner and compiler; the renderToString contract test checks identity.
import Output from "../../../node_modules/ink/build/output.js";

// Keep Ink's per-frame Map semantics, including large entries. Only the subset
// eligible for reuse survives into the next frame. No chain of old frames.
class FrameMap extends Map<string, unknown> {
	readonly retained = new Map<string, unknown>();
	private remaining = 32768;
	constructor(private previous: Map<string, unknown> | undefined) {
		super();
	}
	override get(key: string) {
		const current = super.get(key);
		if (current !== undefined) return current;
		const hit = this.previous?.get(key);
		if (hit !== undefined) this.set(key, hit);
		return hit;
	}
	override set(key: string, value: unknown) {
		if (key.length <= 4096 && key.length <= this.remaining && this.retained.size < 2048) {
			this.remaining -= key.length;
			this.retained.set(key, value);
		}
		return super.set(key, value);
	}
}

const fields = ["widths", "blockWidths", "styledChars"] as const;

class ClipFrame {
	readonly entries = new Map<string, string>();
	private remaining = 32768;

	constructor(
		readonly output: Output,
		private previous: Map<string, string> | undefined,
	) {}

	slice(original: Output["sliceLineToColumns"], line: string, from: number, to: number) {
		if (line.length > 4096 || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
			return original.call(this.output, line, from, to);
		}
		// Delimit the two integer bounds before the raw line, which may contain any text.
		const key = `${from}:${to}:${line}`;
		const current = this.entries.get(key);
		if (current !== undefined) return current;
		const result = this.previous?.get(key) ?? original.call(this.output, line, from, to);
		const size = key.length + result.length;
		if (this.entries.size < 2048 && size <= this.remaining) {
			this.entries.set(key, result);
			this.remaining -= size;
		}
		return result;
	}
}

/** Only the interactive CLI installs this hook. Ink still executes every
 * transform and owns layout, clipping, cell composition and serialization.
 * Each Output.get (including a static render) advances the generation. */
export function installInkOutputCache({ clip = true }: { clip?: boolean } = {}): () => void {
	const prototype = Output.prototype;
	const original = prototype.get;
	const sliceDescriptor = clip
		? Object.getOwnPropertyDescriptor(prototype, "sliceLineToColumns")
		: undefined;
	const originalSlice: Output["sliceLineToColumns"] | undefined =
		sliceDescriptor?.writable && typeof sliceDescriptor.value === "function"
			? sliceDescriptor.value
			: undefined;
	let previous: Map<string, unknown>[] = [];
	let previousClips: Map<string, string> | undefined;
	let activeClip: ClipFrame | undefined;
	let installed = true;

	const cachedSlice =
		originalSlice &&
		function (this: Output, line: string, from: number, to: number) {
			const frame = activeClip;
			return frame?.output === this
				? frame.slice(originalSlice, line, from, to)
				: originalSlice.call(this, line, from, to);
		};

	function cached(this: Output) {
		const prior = previous;
		const priorClips = previousClips;
		const outerClip = activeClip;
		previous = [];
		previousClips = undefined;
		activeClip = undefined;
		try {
			const caches = Reflect.get(this, "caches");
			if (
				!installed ||
				!caches ||
				!fields.every((field) => caches[field]?.constructor === Map && caches[field].size === 0)
			)
				return original.call(this);
			const maps = fields.map((field, i) => {
				const map = new FrameMap(prior[i]);
				caches[field] = map;
				return map;
			});
			const frame =
				originalSlice && this.sliceLineToColumns === cachedSlice
					? new ClipFrame(this, priorClips)
					: undefined;
			activeClip = frame;
			const result = original.call(this);
			if (installed) {
				previous = maps.map((map) => map.retained);
				previousClips = frame?.entries;
			}
			return result;
		} finally {
			if (installed) activeClip = outerClip;
		}
	}

	prototype.get = cached;
	if (cachedSlice) prototype.sliceLineToColumns = cachedSlice;
	return () => {
		installed = false;
		if (prototype.get === cached) prototype.get = original;
		if (originalSlice && prototype.sliceLineToColumns === cachedSlice) {
			prototype.sliceLineToColumns = originalSlice;
		}
		previous = [];
		previousClips = undefined;
		activeClip = undefined;
	};
}
