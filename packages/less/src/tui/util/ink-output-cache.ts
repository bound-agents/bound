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
/** Only the interactive CLI installs this hook. Ink still executes every
 * transform and owns layout, clipping, cell composition and serialization.
 * Each Output.get (including a static render) advances the generation. */
export function installInkOutputCache(): () => void {
	const original = Output.prototype.get;
	let previous: Map<string, unknown>[] = [];
	function cached(this: Output) {
		const caches = Reflect.get(this, "caches");
		if (
			!caches ||
			!fields.every((field) => caches[field]?.constructor === Map && caches[field].size === 0)
		)
			return original.call(this);
		const maps = fields.map((field, i) => {
			const map = new FrameMap(previous[i]);
			caches[field] = map;
			return map;
		});
		previous = maps.map((map) => map.retained);
		return original.call(this);
	}
	Output.prototype.get = cached;
	return () => {
		if (Output.prototype.get === cached) Output.prototype.get = original;
		previous = [];
	};
}
