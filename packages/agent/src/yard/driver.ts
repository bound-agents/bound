import { isReasoningEffortLevel, REASONING_EFFORT_LEVELS } from "@bound/shared";
import RELEASE_SYNC from "@jitl/quickjs-singlefile-cjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSHandle } from "quickjs-emscripten-core";
import { AUX_DISPATCH_REJECTED_KEY, type AuxFatalKey } from "../tools/aux-dispatch-rejection";

// One singleton module per daemon process, matching getQuickJS()'s old
// behavior while using a bundle-safe variant. Individual Yard invocations
// still receive fresh runtimes + contexts below.
let bundleSafeQuickJSPromise: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;
function getBundleSafeQuickJS(): ReturnType<typeof newQuickJSWASMModuleFromVariant> {
	bundleSafeQuickJSPromise ??= newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
	return bundleSafeQuickJSPromise;
}

/**
 * Yard driver — slice 1 of the Yard design plan (/home/user VFS:
 * yard-design-plan.md): QuickJS runtime lifecycle, guest bootstrap with
 * branded effect constructors, and the yield → validate → dispatch → resume
 * generator loop.
 *
 * The unit boundary is the `YardHost` seam: the driver knows how to run a
 * bounded guest program and hand validated effect payloads outward, but has no
 * knowledge of Bound's tool registry, model router, aux system, or trace
 * persistence. Those arrive in the wiring slice (native `yard` tool), which
 * implements `YardHost` over the existing dispatch paths.
 *
 * Guest execution model (see the design plan, "Execution"):
 * - fresh runtime + context per run; no ambient I/O, module, or process APIs
 *   (QuickJS bare context provides none; dynamic code compilation is refused
 *   by the bootstrap hardening below);
 * - the program must define `function* main(input)`;
 * - constructors (`tool`, `infer`, `decide`, `aux`, `all`, `sequence`) build immutable
 *   branded effect descriptions — a private Symbol captured only by the
 *   bootstrap closure marks them, so plain effect-shaped objects are rejected
 *   at the yield boundary;
 * - every value crossing the boundary rides the strict JSON bridge, both
 *   directions;
 * - guest CPU is interrupt-limited per entry (`cpuSliceMs`) — host awaits
 *   between entries don't count against the guest.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

export interface YardInferenceRequest {
	prompt: string;
	input?: JsonValue;
	schema?: JsonValue;
	max_tokens?: number;
	/**
	 * Bounded schema-repair re-asks after a JSON-parse or schema violation
	 * (only meaningful with `schema`). Default 1; 0 opts out. Capped at
	 * MAX_SCHEMA_RETRIES.
	 */
	schema_retries?: number;
	/**
	 * Per-invocation reasoning effort (one of `REASONING_EFFORT_LEVELS`). Highest
	 * runtime precedence; the executing host still applies the model's
	 * reasoning gates and ladder clamp.
	 */
	effort?: string;
}

/** Ceiling on `infer()` schema-repair re-asks per effect. */
const MAX_SCHEMA_RETRIES = 2;

/** Decision question types `decide()` accepts. */
const DECISION_QUESTION_TYPES = ["noul", "choice", "score"] as const;
/** Rubric length bounds for a `score` question. */
const MIN_SCORE_LEVELS = 2;
const MAX_SCORE_LEVELS = 10;

/**
 * One typed question for a decision model:
 * - `noul`: probability (0–1) that the condition in `instructions` holds;
 *   optional `criteria: { true?, false? }` describes each side.
 * - `choice`: one key of `criteria` (two or more options), with a
 *   probability per option.
 * - `score`: a level on the ordered `criteria` rubric (2–10 entries).
 * `instructions` and criteria entries are strings or JSON objects/arrays.
 */
type YardDecisionQuestion =
	| { type: "noul"; instructions: JsonValue; criteria?: { true?: JsonValue; false?: JsonValue } }
	| { type: "choice"; instructions: JsonValue; criteria: Record<string, JsonValue> }
	| { type: "score"; instructions: JsonValue; criteria: JsonValue[] };

export interface YardDecisionRequest {
	/** Shared context every question is answered over: a string, object, or array. */
	state: JsonValue;
	/** Questions keyed by caller-chosen ids; answers come back under the same ids. */
	questions: Record<string, YardDecisionQuestion>;
}

function isDecisionContent(value: unknown): boolean {
	if (typeof value === "string") return value.length > 0;
	return value !== null && typeof value === "object";
}

/**
 * Shape check for a `decide()` request, shared by the host-side payload
 * validation. Returns the first violation, or null. The guest constructor
 * mirrors these rules so a malformed request fails at construction.
 */
function decisionRequestViolation(request: unknown): string | null {
	if (request === null || typeof request !== "object" || Array.isArray(request)) {
		return "decide() requires a request object { state, questions }";
	}
	const record = request as Record<string, unknown>;
	if (!isDecisionContent(record.state)) {
		return "decide() state must be a non-empty string, an object, or an array";
	}
	const questions = record.questions;
	if (questions === null || typeof questions !== "object" || Array.isArray(questions)) {
		return "decide() questions must be an object mapping question ids to questions";
	}
	const entries = Object.entries(questions as Record<string, unknown>);
	if (entries.length === 0) return "decide() requires at least one question";
	for (const [id, question] of entries) {
		const where = `decide() question "${id}"`;
		if (question === null || typeof question !== "object" || Array.isArray(question)) {
			return `${where} must be an object`;
		}
		const q = question as Record<string, unknown>;
		if (!(DECISION_QUESTION_TYPES as readonly unknown[]).includes(q.type)) {
			return `${where} type must be one of: ${DECISION_QUESTION_TYPES.join(", ")}`;
		}
		if (!isDecisionContent(q.instructions)) {
			return `${where} requires instructions (a non-empty string, an object, or an array)`;
		}
		const criteria = q.criteria;
		if (q.type === "noul") {
			if (criteria === undefined) continue;
			if (criteria === null || typeof criteria !== "object" || Array.isArray(criteria)) {
				return `${where} criteria must be an object { true?, false? }`;
			}
			const extra = Object.keys(criteria).filter((key) => key !== "true" && key !== "false");
			if (extra.length > 0) return `${where} criteria accepts only "true" and "false" keys`;
			continue;
		}
		if (q.type === "choice") {
			if (criteria === null || typeof criteria !== "object" || Array.isArray(criteria)) {
				return `${where} criteria must be an object mapping option keys to descriptions`;
			}
			if (Object.keys(criteria).length < 2) return `${where} criteria needs at least two options`;
			continue;
		}
		if (
			!Array.isArray(criteria) ||
			criteria.length < MIN_SCORE_LEVELS ||
			criteria.length > MAX_SCORE_LEVELS
		) {
			return `${where} criteria must be an ordered array of ${MIN_SCORE_LEVELS}-${MAX_SCORE_LEVELS} rubric levels`;
		}
		if (!criteria.every(isDecisionContent)) {
			return `${where} rubric levels must be non-empty strings, objects, or arrays`;
		}
	}
	return null;
}

/**
 * The dispatch seam. The wiring slice implements this over the unified tool
 * registry (tool effects) and the ModelRouter (inference effects). Rejections
 * are thrown back into the guest generator as sanitized structured errors.
 */
export interface YardHost {
	dispatchTool(name: string, args: JsonValue): Promise<unknown>;
	dispatchInference(model: string, request: YardInferenceRequest): Promise<unknown>;
	/**
	 * Run one decision-model call. Resolves to the answers keyed by question id
	 * (a question the model declined is absent).
	 */
	dispatchDecision(model: string, request: YardDecisionRequest): Promise<unknown>;
	/**
	 * Optional observation seam around an `all()` / `sequence()` compound. The
	 * host must call `run` exactly once and return its outcome; it may wrap it
	 * (e.g. in a lifecycle span) so the compound's leaves bind under it.
	 */
	dispatchCompound?(kind: "all" | "sequence", run: () => Promise<unknown>): Promise<unknown>;
}

/**
 * Implementation safety ceilings — NOT Yard tool parameters (design plan,
 * "Execution"). Overridable in tests; the shipped tool uses the defaults.
 */
interface YardLimits {
	memoryLimitBytes: number;
	stackSizeBytes: number;
	/** Max uninterrupted guest CPU per entry into the VM. */
	cpuSliceMs: number;
	maxSourceBytes: number;
	/** Max bytes for any single JSON value crossing the guest boundary. */
	maxBridgeBytes: number;
}

const DEFAULT_YARD_LIMITS: YardLimits = {
	memoryLimitBytes: 128 * 1024 * 1024,
	stackSizeBytes: 1024 * 1024,
	cpuSliceMs: 2_000,
	maxSourceBytes: 512 * 1024,
	maxBridgeBytes: 4 * 1024 * 1024,
};

interface YardUsage {
	tool_calls: number;
	inference_calls: number;
	/** Populated by the wiring slice once inference dispatch reports usage. */
	inference_tokens: number;
	/** `decide()` effects dispatched. */
	decision_calls: number;
	/** Input tokens billed by decision calls (decision models bill input only). */
	decision_tokens: number;
	elapsed_ms: number;
}

export interface YardRunResult {
	result: JsonValue;
	usage: YardUsage;
}

export interface RunYardProgramOptions {
	/** Complete `function* main(input) { ... }` definition. */
	program: string;
	/** JSON-compatible value exposed to the program as `input`. */
	input?: JsonValue;
	host: YardHost;
	limits?: Partial<YardLimits>;
	/**
	 * When set, aux() is structurally unavailable in this run (e.g. the Yard is
	 * executing inside an auxiliary agent, whose toolset excludes `aux`). The
	 * guest constructor throws this reason AT CONSTRUCTION — before anything
	 * dispatches — so a program written around aux() fails at its first aux(
	 * call site instead of discovering the boundary mid-graph at dispatch and
	 * degrading into a serial tool() grind.
	 */
	auxUnavailableReason?: string;
}

/** Validated effect payload copied out of the guest (known fields only). */
type YardEffectPayload =
	| { kind: "tool"; name: string; args: JsonValue }
	| { kind: "inference"; model: string; request: YardInferenceRequest }
	| { kind: "decision"; model: string; request: YardDecisionRequest }
	| {
			kind: "all";
			children: YardEffectPayload[];
			options?: { concurrency?: number; errors?: "fail-fast" | "settled" };
	  }
	| { kind: "sequence"; children: YardEffectPayload[] };

/**
 * Guest bootstrap. Evaluated once per context, before the program. Returns the
 * step function the host drives the generator through. The effect brand is a
 * private Symbol captured only by this closure — never exposed on globalThis —
 * so effects can only be constructed through the injected constructors.
 */
const BOOTSTRAP_SOURCE = `(() => {
	"use strict";
	const BRAND = Symbol("yard.effect");

	// Host-injected before this bootstrap evaluates, then removed from the
	// global: when set, aux() is structurally unavailable in this run and the
	// constructor throws the reason AT CONSTRUCTION (see
	// RunYardProgramOptions.auxUnavailableReason).
	const auxUnavailableReason =
		typeof globalThis.__YARD_AUX_UNAVAILABLE__ === "string"
			? globalThis.__YARD_AUX_UNAVAILABLE__
			: null;
	try { delete globalThis.__YARD_AUX_UNAVAILABLE__; } catch (e) {}

	// Dynamic code compilation is disabled (design plan, "Execution").
	// Best-effort within the guest realm; the JSON bridge and host-side
	// payload validation remain the actual boundary.
	const refuse = function () { throw new Error("dynamic code compilation is disabled in Yard"); };
	try { globalThis.eval = refuse; } catch (e) {}
	try { globalThis.Function = refuse; } catch (e) {}
	try { Object.defineProperty(Object.getPrototypeOf(function () {}), "constructor", { value: refuse }); } catch (e) {}
	try { Object.defineProperty(Object.getPrototypeOf(function* () {}), "constructor", { value: refuse }); } catch (e) {}

	// No ambient clock or randomness (design plan, "Execution"). QuickJS ships
	// Date and Math.random in a bare context; remove the clock, make the RNG
	// refuse. Both run BEFORE the freeze pass below locks Math and the global
	// bindings.
	try { delete globalThis.Date; } catch (e) {}
	if (typeof globalThis.Date !== "undefined") {
		try { Object.defineProperty(globalThis, "Date", { value: undefined, writable: false, configurable: false }); } catch (e) {}
	}
	try { Math.random = function () { throw new Error("randomness is disabled in Yard"); }; } catch (e) {}

	// Freeze intrinsic prototypes and constructors (design plan, "Execution").
	// This is what makes the bridge trustworthy from inside the realm: shared
	// prototypes cannot be polluted across the program's own modules, JSON (the
	// serialization the step reply rides) cannot be swapped or monkey-patched,
	// and a toJSON planted on Object.prototype cannot rewrite a validated
	// effect payload between the brand check and the bridge copy. Sloppy-mode
	// guest writes to frozen targets fail SILENTLY (no throw), so ordinary
	// programs are unaffected; only the pollution itself stops taking effect.
	// globalThis stays extensible — the program must still define main() and
	// its own top-level bindings; guest-created objects and prototypes stay
	// fully writable.
	// Implicit object-to-string coercion is always data loss in an
	// orchestration program: a template literal embedding a plain object
	// produces the literal "[object Object]" and the receiving agent gets
	// nothing (live incident: two review objects handed to a remediation
	// agent this way; it saw no findings and no-oped). Defining
	// Symbol.toPrimitive on Object.prototype replaces the default
	// OrdinaryToPrimitive for every object that lacks its own hook, so this
	// reimplements the spec algorithm faithfully and throws ONLY where the
	// default would have landed on Object.prototype.toString. Errors, dates
	// (own hook), and custom toString() implementations coerce exactly as
	// before; an array of plain objects throws from the element coercion
	// inside join(). Must run BEFORE the intrinsic freeze below.
	const plainObjectToString = Object.prototype.toString;
	Object.defineProperty(Object.prototype, Symbol.toPrimitive, {
		value: function (hint) {
			const order = hint === "string" ? ["toString", "valueOf"] : ["valueOf", "toString"];
			for (const name of order) {
				const method = this[name];
				if (typeof method === "function") {
					if (method === plainObjectToString) {
						throw new TypeError(
							"implicit object-to-string coercion would embed '[object Object]' and lose the value - JSON.stringify() it (or extract the fields you need) before building the string",
						);
					}
					const result = method.call(this);
					if (result === null || typeof result !== "object") return result;
				}
			}
			throw new TypeError("Cannot convert object to primitive value");
		},
		writable: false,
		enumerable: false,
		configurable: false,
	});

	const intrinsicNames = [
		"Object", "Array", "Function", "String", "Number", "Boolean", "Symbol", "BigInt",
		"Math", "JSON", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
		"ReferenceError", "EvalError", "URIError", "AggregateError", "InternalError",
		"Promise", "Map", "Set", "WeakMap", "WeakSet", "WeakRef", "FinalizationRegistry",
		"ArrayBuffer", "SharedArrayBuffer", "DataView", "Int8Array", "Uint8Array",
		"Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
		"Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
		"Reflect", "Proxy", "eval", "isFinite", "isNaN", "parseInt", "parseFloat",
		"decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent",
	];
	for (const name of intrinsicNames) {
		const value = globalThis[name];
		if (value === undefined || value === null || value === globalThis) continue;
		try {
			if (typeof value === "function" || typeof value === "object") {
				if (value.prototype) Object.freeze(value.prototype);
				Object.freeze(value);
			}
		} catch (e) {}
		try { Object.defineProperty(globalThis, name, { value: value, writable: false, configurable: false }); } catch (e) {}
	}
	// The real %Function.prototype% is no longer reachable via the (replaced)
	// Function binding; freeze it directly, plus the generator machinery the
	// step loop itself depends on.
	try { Object.freeze(Object.getPrototypeOf(function () {})); } catch (e) {}
	try {
		const genFnProto = Object.getPrototypeOf(function* () {});
		Object.freeze(genFnProto.prototype);
		Object.freeze(genFnProto);
	} catch (e) {}

	const deepFreeze = (value) => {
		if (value === null || typeof value !== "object") return value;
		Object.freeze(value);
		for (const key of Object.getOwnPropertyNames(value)) {
			const child = value[key];
			if (child !== null && typeof child === "object" && !Object.isFrozen(child)) deepFreeze(child);
		}
		return value;
	};

	// First JSON-incompatible value as { kind, path segments }, or null. Path
	// segments accumulate on a shared stack and render only on failure, so the
	// happy path over large payloads stays allocation-free. Messages name the
	// kind and path, never the value: payloads can carry secrets.
	const jsonViolation = (value, segs) => {
		const t = typeof value;
		if (value === null || t === "boolean" || t === "string") return null;
		if (t === "number") return isFinite(value) ? null : "non-finite number";
		if (Array.isArray(value)) {
			for (let i = 0; i < value.length; i++) {
				segs.push(i);
				const found = jsonViolation(value[i], segs);
				if (found !== null) return found;
				segs.pop();
			}
			return null;
		}
		if (t === "object") {
			for (const key of Object.keys(value)) {
				// JSON.stringify (and detach()) drop undefined-valued properties, so
				// they are not a compatibility hazard on objects. An undefined ARRAY
				// element is (it would silently become null).
				if (value[key] === undefined) continue;
				segs.push(key);
				const found = jsonViolation(value[key], segs);
				if (found !== null) return found;
				segs.pop();
			}
			return null;
		}
		return t;
	};
	const jsonPathOf = (segs) => {
		let out = "$";
		for (const s of segs) {
			if (typeof s === "number") out += "[" + s + "]";
			else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s)) out += "." + s;
			else out += "[" + JSON.stringify(s) + "]";
		}
		return out;
	};
	const jsonCompatibilityError = (value, what) => {
		const segs = [];
		const kind = jsonViolation(value, segs);
		return kind === null ? null : what + " must be JSON-compatible: found " + kind + " at " + jsonPathOf(segs);
	};
	const assertJsonCompatible = (value, what) => {
		const message = jsonCompatibilityError(value, what);
		if (message !== null) throw new Error(message);
	};

	const brand = (payload) => {
		Object.defineProperty(payload, BRAND, {
			value: true,
			enumerable: false,
			writable: false,
			configurable: false,
		});
		return deepFreeze(payload);
	};
	const isEffect = (value) => value !== null && typeof value === "object" && value[BRAND] === true;

	// Detach caller-owned data before it enters a branded payload. brand()
	// deep-freezes the whole payload graph, and without a copy that freeze
	// reaches back into the CALLER'S objects: a planner loop that passes its
	// mutable state as tool()/infer() args finds that state frozen after the
	// first construction, and the next round's decoration dies with
	// "object is not extensible" / silent no-op writes (observed live in run
	// 5e0834de, where it derailed a two-day migration's orchestration and was
	// misdiagnosed as settled results crossing the boundary frozen — settled
	// results were always fresh JSON). Args are asserted JSON-compatible
	// first, so the JSON round-trip is lossless; the copy also gives the
	// dispatched effect snapshot semantics — later caller mutations cannot
	// retroactively change what was dispatched.
	const detach = (value) => (value === null || typeof value !== "object" ? value : JSON.parse(JSON.stringify(value)));

	const toolCtor = (name, args) => {
		if (typeof name !== "string" || name.length === 0) {
			throw new TypeError("tool() requires a tool name string");
		}
		const a = args === undefined ? {} : args;
		assertJsonCompatible(a, "tool() args");
		return brand({ kind: "tool", name: name, args: detach(a) });
	};

	const inferCtor = (model, request) => {
		if (typeof model !== "string" || model.length === 0) {
			throw new TypeError("infer() requires an explicit model id string");
		}
		if (request === null || typeof request !== "object" || Array.isArray(request)) {
			throw new TypeError("infer() requires a request object");
		}
		if (typeof request.prompt !== "string") {
			throw new TypeError("infer() request requires a prompt string");
		}
		if (
			request.schema_retries !== undefined &&
			!(
				Number.isInteger(request.schema_retries) &&
				request.schema_retries >= 0 &&
				request.schema_retries <= ${MAX_SCHEMA_RETRIES}
			)
		) {
			throw new TypeError("infer() schema_retries must be an integer from 0 to ${MAX_SCHEMA_RETRIES}");
		}
		if (request.effort !== undefined && !${JSON.stringify(REASONING_EFFORT_LEVELS)}.includes(request.effort)) {
			throw new TypeError("infer() effort must be one of: ${REASONING_EFFORT_LEVELS.join(", ")}");
		}
		assertJsonCompatible(request, "infer() request");
		return brand({ kind: "inference", model: model, request: detach(request) });
	};

	// Mirrors decisionRequestViolation() host-side: a malformed decide()
	// request fails here, at construction, before anything dispatches.
	const isDecisionContent = (value) =>
		typeof value === "string" ? value.length > 0 : value !== null && typeof value === "object";
	const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	const decisionTypes = ${JSON.stringify(DECISION_QUESTION_TYPES)};
	const decideCtor = (model, request) => {
		if (typeof model !== "string" || model.length === 0) {
			throw new TypeError("decide() requires an explicit model id string");
		}
		if (!isPlainObject(request)) {
			throw new TypeError("decide() requires a request object { state, questions }");
		}
		if (!isDecisionContent(request.state)) {
			throw new TypeError("decide() state must be a non-empty string, an object, or an array");
		}
		if (!isPlainObject(request.questions)) {
			throw new TypeError("decide() questions must be an object mapping question ids to questions");
		}
		const ids = Object.keys(request.questions);
		if (ids.length === 0) throw new TypeError("decide() requires at least one question");
		for (const id of ids) {
			const q = request.questions[id];
			const where = 'decide() question "' + id + '"';
			if (!isPlainObject(q)) throw new TypeError(where + " must be an object");
			if (!decisionTypes.includes(q.type)) {
				throw new TypeError(where + " type must be one of: " + decisionTypes.join(", "));
			}
			if (!isDecisionContent(q.instructions)) {
				throw new TypeError(where + " requires instructions (a non-empty string, an object, or an array)");
			}
			if (q.type === "noul") {
				if (q.criteria === undefined) continue;
				if (!isPlainObject(q.criteria)) throw new TypeError(where + " criteria must be an object { true?, false? }");
				for (const key of Object.keys(q.criteria)) {
					if (key !== "true" && key !== "false") {
						throw new TypeError(where + ' criteria accepts only "true" and "false" keys');
					}
				}
			} else if (q.type === "choice") {
				if (!isPlainObject(q.criteria)) {
					throw new TypeError(where + " criteria must be an object mapping option keys to descriptions");
				}
				if (Object.keys(q.criteria).length < 2) throw new TypeError(where + " criteria needs at least two options");
			} else {
				if (
					!Array.isArray(q.criteria) ||
					q.criteria.length < ${MIN_SCORE_LEVELS} ||
					q.criteria.length > ${MAX_SCORE_LEVELS}
				) {
					throw new TypeError(where + " criteria must be an ordered array of ${MIN_SCORE_LEVELS}-${MAX_SCORE_LEVELS} rubric levels");
				}
				if (!q.criteria.every(isDecisionContent)) {
					throw new TypeError(where + " rubric levels must be non-empty strings, objects, or arrays");
				}
			}
		}
		assertJsonCompatible(request, "decide() request");
		return brand({
			kind: "decision",
			model: model,
			request: detach({ state: request.state, questions: request.questions }),
		});
	};

	const auxCtor = (name, instructions, options) => {
		if (auxUnavailableReason !== null) {
			throw new Error(auxUnavailableReason);
		}
		if (typeof name !== "string" || name.length === 0) {
			throw new TypeError("aux() requires an identity name string");
		}
		if (typeof instructions !== "string" || instructions.length === 0) {
			throw new TypeError("aux() requires instructions");
		}
		const extra = options === undefined ? {} : options;
		return toolCtor("aux", Object.assign({ action: "invoke", name: name, instructions: instructions }, extra));
	};

	// Name what a rejected non-effect actually is, without dumping it. The
	// commonest mistake is mapping over function* callbacks, which hands
	// all()/sequence() generator iterators instead of effects.
	const isGeneratorIterator = (value) =>
		value !== null &&
		typeof value === "object" &&
		typeof value.next === "function" &&
		typeof value.throw === "function" &&
		typeof value.return === "function";
	const describeNonEffect = (value) => {
		if (value === undefined) return "undefined";
		if (value === null) return "null";
		if (typeof value === "function") return "a function";
		if (typeof value !== "object") return "a " + typeof value;
		if (isGeneratorIterator(value)) return "a generator iterator";
		if (Array.isArray(value)) return "an array";
		if (typeof value.kind === "string") return "a plain object with kind " + JSON.stringify(value.kind.slice(0, 40));
		return "a plain object";
	};
	const nonEffectHint = (value) =>
		isGeneratorIterator(value)
			? " (calling a function* returns a generator, not an effect: delegate with yield*, or build effects in a plain function)"
			: "";

	const validateChildren = (effects, ctor) => {
		if (!Array.isArray(effects)) {
			throw new TypeError(ctor + " requires an array of effects (got " + describeNonEffect(effects) + ")");
		}
		for (let i = 0; i < effects.length; i++) {
			const e = effects[i];
			if (!isEffect(e)) {
				throw new TypeError(
					ctor + " child [" + i + "] is " + describeNonEffect(e) + "; " + ctor +
						" accepts only branded effects created by tool()/infer()/decide()/aux()/all()/sequence()" +
						nonEffectHint(e),
				);
			}
		}
	};

	const allCtor = (effects, options) => {
		validateChildren(effects, "all()");
		const opts = options === undefined ? {} : options;
		if (opts.errors !== undefined && opts.errors !== "fail-fast" && opts.errors !== "settled") {
			throw new TypeError('all() errors option must be "fail-fast" or "settled"');
		}
		if (opts.concurrency !== undefined && (typeof opts.concurrency !== "number" || opts.concurrency < 1)) {
			throw new TypeError("all() concurrency must be a number >= 1");
		}
		return brand({
			kind: "all",
			children: effects.slice(),
			options: { concurrency: opts.concurrency, errors: opts.errors },
		});
	};

	const sequenceCtor = (effects) => {
		validateChildren(effects, "sequence()");
		return brand({ kind: "sequence", children: effects.slice() });
	};

	for (const entry of [
		["tool", toolCtor],
		["infer", inferCtor],
		["decide", decideCtor],
		["aux", auxCtor],
		["all", allCtor],
		["sequence", sequenceCtor],
	]) {
		Object.defineProperty(globalThis, entry[0], {
			value: entry[1],
			writable: false,
			configurable: false,
			enumerable: false,
		});
	}

	// Copy only the known payload fields outward (design plan, "Effects").
	const serializeEffect = (value) => {
		if (!isEffect(value)) {
			throw new Error(
				"yielded value is " + describeNonEffect(value) +
					", not a branded effect — construct effects with tool()/infer()/decide()/aux()/all()/sequence()" +
					nonEffectHint(value),
			);
		}
		if (value.kind === "tool") return { kind: "tool", name: value.name, args: value.args };
		if (value.kind === "inference") return { kind: "inference", model: value.model, request: value.request };
		if (value.kind === "decision") return { kind: "decision", model: value.model, request: value.request };
		if (value.kind === "all") {
			return { kind: "all", children: value.children.map(serializeEffect), options: value.options };
		}
		if (value.kind === "sequence") {
			return { kind: "sequence", children: value.children.map(serializeEffect) };
		}
		throw new Error("unknown effect kind: " + value.kind);
	};

	// Validation failures of the yielded effect or the final return value come
	// back as typed replies, not throws, so the host can tell them apart from
	// errors raised by program code (which carry a program line).
	const advance = (r) => {
		if (r.done) {
			const result = r.value === undefined ? null : r.value;
			const invalid = jsonCompatibilityError(result, "return value");
			if (invalid !== null) return JSON.stringify({ done: true, invalid: "result", message: invalid });
			return JSON.stringify({ done: true, result: result });
		}
		let effect;
		try {
			effect = serializeEffect(r.value);
		} catch (e) {
			return JSON.stringify({ done: false, invalid: "effect", message: e.message });
		}
		return JSON.stringify({ done: false, effect: effect });
	};

	let gen = null;
	return (op, json) => {
		if (op === "start") {
			const main = globalThis.main;
			if (typeof main !== "function") {
				throw new Error('program must define "function* main(input)" at top level');
			}
			const inputValue = json === undefined ? undefined : deepFreeze(JSON.parse(json));
			try {
				Object.defineProperty(globalThis, "input", { value: inputValue, enumerable: false });
			} catch (e) {}
			gen = main(inputValue);
			if (gen === null || typeof gen !== "object" || typeof gen.next !== "function" || typeof gen.throw !== "function") {
				throw new Error('"main" must be a generator function: function* main(input) { ... }');
			}
			return advance(gen.next());
		}
		if (op === "next") return advance(gen.next(json === undefined ? undefined : JSON.parse(json)));
		if (op === "throw") {
			const info = JSON.parse(json);
			const err = new Error(info.message);
			// defineProperty, not assignment: Error.prototype is frozen by the
			// hardening pass above, so under "use strict" a plain assignment to
			// err.name hits the override mistake (assignment through a
			// non-writable prototype property throws) - defineProperty creates
			// the own property without consulting the prototype.
			Object.defineProperty(err, "name", {
				value: info.name || "YardEffectError",
				writable: true,
				configurable: true,
			});
			return advance(gen.throw(err));
		}
		throw new Error("unknown step op: " + op);
	};
})()`;

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return String(err);
}

/** Innermost stack frame inside the program source (the bootstrap is a separate file). */
const PROGRAM_FRAME = /yard-program\.js:(\d+):(\d+)/;

/**
 * Host-facing message for an error the guest threw: an effect failure the
 * program let escape is named as such; anything else carries the innermost
 * program line and column when the stack has one.
 */
function describeGuestError(dumped: unknown, stage: string): string {
	const record =
		dumped !== null && typeof dumped === "object" ? (dumped as Record<string, unknown>) : null;
	const message = record && "message" in record ? String(record.message) : String(dumped);
	if (record?.name === "YardEffectError") {
		return `Yard effect failed and the program did not catch it: ${message}`;
	}
	const frame = typeof record?.stack === "string" ? PROGRAM_FRAME.exec(record.stack) : null;
	const where = frame ? ` (at program line ${frame[1]}, column ${frame[2]})` : "";
	return `Yard ${stage} failed: ${message}${where}`;
}

/**
 * Host-side defense-in-depth over the guest-serialized payload. The guest
 * bootstrap already constructs these shapes, but the host must not trust guest
 * memory — schema/capability/model validation beyond shape belongs to the
 * wiring slice's YardHost implementation.
 */
function validateEffectPayload(value: unknown, depth = 0): YardEffectPayload {
	if (depth > 8) throw new Error("effect nesting exceeds the supported depth");
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("effect payload must be an object");
	}
	const record = value as Record<string, unknown>;
	switch (record.kind) {
		case "tool": {
			if (typeof record.name !== "string" || record.name.length === 0) {
				throw new Error("tool effect requires a name");
			}
			return { kind: "tool", name: record.name, args: (record.args ?? {}) as JsonValue };
		}
		case "inference": {
			if (typeof record.model !== "string" || record.model.length === 0) {
				throw new Error("inference effect requires an explicit model id");
			}
			const request = record.request;
			if (request === null || typeof request !== "object" || Array.isArray(request)) {
				throw new Error("inference effect requires a request object");
			}
			if (typeof (request as Record<string, unknown>).prompt !== "string") {
				throw new Error("inference request requires a prompt string");
			}
			const effort = (request as Record<string, unknown>).effort;
			if (effort !== undefined && !isReasoningEffortLevel(effort)) {
				throw new Error(
					`inference request effort must be one of: ${REASONING_EFFORT_LEVELS.join(", ")}`,
				);
			}
			return {
				kind: "inference",
				model: record.model,
				request: request as unknown as YardInferenceRequest,
			};
		}
		case "decision": {
			if (typeof record.model !== "string" || record.model.length === 0) {
				throw new Error("decision effect requires an explicit model id");
			}
			const violation = decisionRequestViolation(record.request);
			if (violation !== null) throw new Error(violation);
			const request = record.request as Record<string, unknown>;
			return {
				kind: "decision",
				model: record.model,
				request: {
					state: request.state as JsonValue,
					questions: request.questions as Record<string, YardDecisionQuestion>,
				},
			};
		}
		case "all": {
			if (!Array.isArray(record.children)) throw new Error("all effect requires children");
			const options = (record.options ?? {}) as Record<string, unknown>;
			const errors = options.errors;
			if (errors !== undefined && errors !== "fail-fast" && errors !== "settled") {
				throw new Error('all effect errors option must be "fail-fast" or "settled"');
			}
			const concurrency = options.concurrency;
			if (concurrency !== undefined && (typeof concurrency !== "number" || concurrency < 1)) {
				throw new Error("all effect concurrency must be a number >= 1");
			}
			return {
				kind: "all",
				children: record.children.map((c) => validateEffectPayload(c, depth + 1)),
				options: { concurrency: concurrency as number | undefined, errors },
			};
		}
		case "sequence": {
			if (!Array.isArray(record.children)) throw new Error("sequence effect requires children");
			return {
				kind: "sequence",
				children: record.children.map((c) => validateEffectPayload(c, depth + 1)),
			};
		}
		default:
			throw new Error(`unknown effect kind: ${String(record.kind)}`);
	}
}

/**
 * A dispatch failure that ends the Yard run instead of entering the guest as a
 * catchable YardEffectError. Hosts throw it when no further effect in the run
 * can succeed (e.g. an aux() rejected because the parent's client session
 * cannot be bound). The driver stops `all()` — including `errors: "settled"` —
 * and `sequence()` at the first one and rejects `runYardProgram` with it.
 */
export class YardFatalDispatchError extends Error {
	constructor(
		message: string,
		/** The aux metadata marker that triggered it, re-stamped by a nested run. */
		readonly key: AuxFatalKey = AUX_DISPATCH_REJECTED_KEY,
	) {
		super(message);
		this.name = "YardFatalDispatchError";
	}
}

/** Run children with a concurrency cap, preserving input order in the results. */
async function mapWithConcurrency(
	items: YardEffectPayload[],
	limit: number,
	run: (item: YardEffectPayload) => Promise<unknown>,
	settled: boolean,
): Promise<unknown[]> {
	const results: unknown[] = new Array(items.length);
	let nextIndex = 0;
	let failed = false;
	let fatal = false;
	let failure: unknown;
	const workerCount = Math.max(1, Math.min(limit, items.length));
	const workers = Array.from({ length: workerCount }, async () => {
		for (;;) {
			if (failed && (!settled || fatal)) return;
			const i = nextIndex++;
			if (i >= items.length) return;
			try {
				const value = await run(items[i] as YardEffectPayload);
				results[i] = settled ? { status: "fulfilled", value } : value;
			} catch (err) {
				if (err instanceof YardFatalDispatchError) {
					// Fatal ends the whole run even under errors: "settled" —
					// no sibling may be folded into a status entry or dispatched.
					if (!fatal) {
						fatal = true;
						failed = true;
						failure = err;
					}
					return;
				}
				if (settled) {
					results[i] = { status: "rejected", reason: errorMessage(err) };
				} else if (!failed) {
					failed = true;
					failure = err;
					return;
				}
			}
		}
	});
	await Promise.all(workers);
	if (fatal) throw failure;
	if (failed && !settled) {
		throw failure instanceof Error ? failure : new Error(String(failure));
	}
	return results;
}

/** Dispatch a validated effect. Leaf effects touch the host seam; compounds may be observed by it. */
async function dispatchEffect(
	payload: YardEffectPayload,
	host: YardHost,
	usage: YardUsage,
): Promise<unknown> {
	switch (payload.kind) {
		case "tool":
			usage.tool_calls += 1;
			return host.dispatchTool(payload.name, payload.args);
		case "inference":
			usage.inference_calls += 1;
			return host.dispatchInference(payload.model, payload.request);
		case "decision":
			usage.decision_calls += 1;
			return host.dispatchDecision(payload.model, payload.request);
		case "all": {
			const settled = payload.options?.errors === "settled";
			const limit = payload.options?.concurrency ?? payload.children.length;
			const run = () =>
				mapWithConcurrency(
					payload.children,
					limit,
					(child) => dispatchEffect(child, host, usage),
					settled,
				);
			return host.dispatchCompound ? host.dispatchCompound("all", run) : run();
		}
		case "sequence": {
			const run = async () => {
				const out: unknown[] = [];
				for (const child of payload.children) {
					out.push(await dispatchEffect(child, host, usage));
				}
				return out;
			};
			return host.dispatchCompound ? host.dispatchCompound("sequence", run) : run();
		}
	}
}

interface StepReply {
	done: boolean;
	result?: JsonValue;
	effect?: unknown;
	/** Set when the yielded effect or the return value failed guest-side validation. */
	invalid?: "effect" | "result";
	message?: string;
}

/**
 * Execute a Yard guest program to completion against the supplied host seam.
 * Fresh QuickJS runtime + context per call; everything is disposed on the way
 * out regardless of outcome.
 */
export async function runYardProgram(options: RunYardProgramOptions): Promise<YardRunResult> {
	const limits: YardLimits = { ...DEFAULT_YARD_LIMITS, ...options.limits };
	const sourceBytes = Buffer.byteLength(options.program, "utf8");
	if (sourceBytes > limits.maxSourceBytes) {
		throw new Error(
			`program source is ${sourceBytes} bytes; the limit is ${limits.maxSourceBytes} bytes`,
		);
	}

	const startedAt = Date.now();
	const usage: YardUsage = {
		tool_calls: 0,
		inference_calls: 0,
		inference_tokens: 0,
		decision_calls: 0,
		decision_tokens: 0,
		elapsed_ms: 0,
	};

	// The default quickjs-emscripten RELEASE_SYNC variant loads a separate
	// emscripten-module.wasm at runtime. That works from node_modules but fails
	// in the standalone bound binary (`/$bunfs/root/emscripten-module.wasm`
	// ENOENT). Memoize the published single-file release-sync variant instead:
	// its WASM bytes are embedded in the JS module, so Bun bundles the complete
	// runtime into the executable with no sidecar.
	const QuickJS = await getBundleSafeQuickJS();
	const runtime = QuickJS.newRuntime();
	runtime.setMemoryLimit(limits.memoryLimitBytes);
	runtime.setMaxStackSize(limits.stackSizeBytes);

	// Guest CPU deadline: armed only while guest code runs; host awaits between
	// entries don't count. The interrupt handler is polled by QuickJS during
	// guest execution.
	let deadlineAt = Number.POSITIVE_INFINITY;
	runtime.setInterruptHandler(() => Date.now() > deadlineAt);

	const vm = runtime.newContext();
	let stepFn: QuickJSHandle | undefined;

	const unwrapGuest = (
		result: { value: QuickJSHandle } | { error: QuickJSHandle },
		stage: string,
	): QuickJSHandle => {
		if ("error" in result) {
			const dumped: unknown = vm.dump(result.error);
			result.error.dispose();
			throw new Error(describeGuestError(dumped, stage));
		}
		return result.value;
	};

	const enterGuest = <T>(fn: () => T): T => {
		deadlineAt = Date.now() + limits.cpuSliceMs;
		try {
			return fn();
		} finally {
			deadlineAt = Number.POSITIVE_INFINITY;
		}
	};

	const callStep = (op: string, json: string | undefined, stage: string): StepReply => {
		if (json !== undefined && Buffer.byteLength(json, "utf8") > limits.maxBridgeBytes) {
			throw new Error(`value crossing the Yard boundary exceeds ${limits.maxBridgeBytes} bytes`);
		}
		const opHandle = vm.newString(op);
		const jsonHandle = json === undefined ? vm.undefined : vm.newString(json);
		try {
			const fn = stepFn;
			if (!fn) throw new Error("Yard bootstrap is not initialized");
			const replyHandle = unwrapGuest(
				enterGuest(() => vm.callFunction(fn, vm.undefined, opHandle, jsonHandle)),
				stage,
			);
			const replyJson = vm.getString(replyHandle);
			replyHandle.dispose();
			if (Buffer.byteLength(replyJson, "utf8") > limits.maxBridgeBytes) {
				throw new Error(`value crossing the Yard boundary exceeds ${limits.maxBridgeBytes} bytes`);
			}
			return JSON.parse(replyJson) as StepReply;
		} finally {
			opHandle.dispose();
			if (jsonHandle !== vm.undefined) jsonHandle.dispose();
		}
	};

	try {
		// Host-side injection for the bootstrap's aux() availability check. Set
		// BEFORE the bootstrap evaluates (it captures and deletes the global) so
		// the constructor can fail at construction, not at dispatch.
		if (options.auxUnavailableReason !== undefined) {
			const reasonHandle = vm.newString(options.auxUnavailableReason);
			vm.setProp(vm.global, "__YARD_AUX_UNAVAILABLE__", reasonHandle);
			reasonHandle.dispose();
		}
		stepFn = unwrapGuest(vm.evalCode(BOOTSTRAP_SOURCE, "yard-bootstrap.js"), "bootstrap");

		const programResult = unwrapGuest(
			enterGuest(() => vm.evalCode(options.program, "yard-program.js")),
			"program evaluation",
		);
		programResult.dispose();

		// Top-level effects that dispatched and resumed the program, so a bad
		// return after expensive work reads as result validation, not a tool error.
		let completedEffects = 0;
		const rejectInvalid = (r: StepReply): void => {
			if (r.invalid === "effect") {
				throw new Error(`Yard effect validation failed: ${r.message}`);
			}
			if (r.invalid === "result") {
				const after =
					completedEffects > 0
						? ` after ${completedEffects} completed effect${completedEffects === 1 ? "" : "s"}`
						: "";
				throw new Error(`Yard result validation failed${after}: ${r.message}`);
			}
		};

		let reply = callStep(
			"start",
			options.input === undefined ? undefined : JSON.stringify(options.input),
			"program",
		);
		rejectInvalid(reply);

		while (!reply.done) {
			let payload: YardEffectPayload;
			try {
				payload = validateEffectPayload(reply.effect);
			} catch (err) {
				throw new Error(`Yard effect validation failed: ${errorMessage(err)}`);
			}
			let op: "next" | "throw";
			let json: string;
			try {
				const value = await dispatchEffect(payload, options.host, usage);
				const serialized = JSON.stringify(value === undefined ? null : value);
				if (serialized === undefined) {
					throw new Error("dispatched result is not JSON-compatible");
				}
				op = "next";
				json = serialized;
				completedEffects += 1;
			} catch (err) {
				// A fatal dispatch error ends the run host-side; it is never
				// handed to the guest, so no try/catch can keep the program going.
				if (err instanceof YardFatalDispatchError) throw err;
				op = "throw";
				json = JSON.stringify({ message: errorMessage(err), name: "YardEffectError" });
			}
			reply = callStep(op, json, "program");
			rejectInvalid(reply);
		}

		usage.elapsed_ms = Date.now() - startedAt;
		return { result: (reply.result ?? null) as JsonValue, usage };
	} finally {
		stepFn?.dispose();
		vm.dispose();
		runtime.dispose();
	}
}
