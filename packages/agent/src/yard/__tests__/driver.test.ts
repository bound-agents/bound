import { describe, expect, it } from "bun:test";
import type { YardHost } from "../driver";
import { runYardProgram, YardFatalDispatchError } from "../driver";

/**
 * Yard driver slice 1: QuickJS runtime lifecycle, guest bootstrap, branded
 * effect constructors, and the yield → dispatch → resume loop against a fake
 * host. No real tool registry or model router — the host seam is the unit
 * boundary (the real wiring is a later slice).
 */

function fakeHost(overrides: Partial<YardHost> = {}): YardHost {
	return {
		dispatchTool: async () => {
			throw new Error("dispatchTool not stubbed");
		},
		dispatchInference: async () => {
			throw new Error("dispatchInference not stubbed");
		},
		dispatchDecision: async () => {
			throw new Error("dispatchDecision not stubbed");
		},
		...overrides,
	};
}

describe("runYardProgram — pure programs", () => {
	it("runs a generator that returns a JSON value derived from input", async () => {
		const out = await runYardProgram({
			program: "function* main(input) { return input.a + 1; }",
			input: { a: 41 },
			host: fakeHost(),
		});
		expect(out.result).toBe(42);
		expect(out.usage.tool_calls).toBe(0);
		expect(out.usage.inference_calls).toBe(0);
	});

	it("exposes input deeply frozen", async () => {
		const out = await runYardProgram({
			program: `function* main(input) {
				try { input.nested.x = 99; } catch (e) {}
				return input.nested.x;
			}`,
			input: { nested: { x: 1 } },
			host: fakeHost(),
		});
		expect(out.result).toBe(1);
	});

	it("provides no ambient I/O globals", async () => {
		const out = await runYardProgram({
			program: `function* main() {
				return [
					typeof fetch, typeof process, typeof require,
					typeof setTimeout, typeof Bun, typeof Date,
				];
			}`,
			host: fakeHost(),
		});
		const [fetchT, processT, requireT, setTimeoutT, , dateT] = out.result as unknown[];
		expect(fetchT).toBe("undefined");
		expect(processT).toBe("undefined");
		expect(requireT).toBe("undefined");
		expect(setTimeoutT).toBe("undefined");
		// No ambient clock either (design plan, "Execution") — QuickJS ships
		// Date by default; the bootstrap must remove it.
		expect(dateT).toBe("undefined");
	});

	it("rejects a program without a main generator", async () => {
		await expect(runYardProgram({ program: "const x = 1;", host: fakeHost() })).rejects.toThrow(
			/main/,
		);
	});

	it("surfaces guest syntax errors", async () => {
		await expect(
			runYardProgram({ program: "function* main( {", host: fakeHost() }),
		).rejects.toThrow();
	});
});

describe("runYardProgram — tool effects", () => {
	it("dispatches a yielded tool effect and resumes with its result", async () => {
		const calls: Array<{ name: string; args: unknown }> = [];
		const host = fakeHost({
			dispatchTool: async (name, args) => {
				calls.push({ name, args });
				return { hits: ["a", "b"] };
			},
		});
		const out = await runYardProgram({
			program: `function* main(input) {
				const res = yield tool("bms_search", { pattern: input.pattern });
				return res.hits.length;
			}`,
			input: { pattern: "dispatch" },
			host,
		});
		expect(out.result).toBe(2);
		expect(calls).toEqual([{ name: "bms_search", args: { pattern: "dispatch" } }]);
		expect(out.usage.tool_calls).toBe(1);
	});

	it("rejects a plain effect-shaped object yielded without the brand", async () => {
		await expect(
			runYardProgram({
				program: `function* main() {
					return yield { kind: "tool", name: "bms_search", args: {} };
				}`,
				host: fakeHost(),
			}),
		).rejects.toThrow(/effect/i);
	});

	it("throws a dispatch failure into the generator as a catchable error", async () => {
		const host = fakeHost({
			dispatchTool: async () => {
				throw new Error("tool exploded");
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				try {
					yield tool("bms_search", {});
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
			host,
		});
		expect(out.result).toBe("caught: tool exploded");
	});
});

// Regression for run 5e0834de's "object is not extensible": brand()
// deep-freezes the effect payload, and before the detach() copy that
// freeze reached back into CALLER-owned state passed as args. A planner
// loop that keeps mutable state across rounds and passes it to
// tool()/infer() must be able to keep mutating it afterward.
it("does not freeze caller-owned state passed as effect args (planner-loop topology)", async () => {
	const host = fakeHost({
		dispatchTool: async () => "ok",
	});
	const out = await runYardProgram({
		program: `function* main() {
				const state = { round: 0, history: [] };
				for (let i = 0; i < 3; i++) {
					const res = yield tool("bms_bash", { command: "echo x", state: state });
					// The next round DECORATES the same state object — the exact
					// move that died with "object is not extensible" when brand()'s
					// freeze escaped into caller state.
					state.round = i + 1;
					state.history.push(res);
					Object.assign(state, { lastResult: res });
				}
				return { rounds: state.round, entries: state.history.length, frozen: Object.isFrozen(state) };
			}`,
		host,
	});
	expect(out.result).toEqual({ rounds: 3, entries: 3, frozen: false });
});

it("dispatches a snapshot of args — caller mutations after construction do not leak into dispatch", async () => {
	const seen: unknown[] = [];
	const host = fakeHost({
		dispatchTool: async (_name, args) => {
			seen.push(args);
			return "ok";
		},
	});
	await runYardProgram({
		program: `function* main() {
				const state = { round: 0 };
				const effect = tool("bms_bash", { command: "echo x", state: state });
				state.round = 99; // after construction, before dispatch
				yield effect;
				return null;
			}`,
		host,
	});
	expect(seen).toEqual([{ command: "echo x", state: { round: 0 } }]);
});

describe("runYardProgram — inference effects", () => {
	it("dispatches infer() with the explicit model id", async () => {
		const seen: Array<{ model: string; request: unknown }> = [];
		const host = fakeHost({
			dispatchInference: async (model, request) => {
				seen.push({ model, request });
				return "classified";
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				return yield infer("gpt-5.6-sol", { prompt: "Classify.", input: { x: 1 } });
			}`,
			host,
		});
		expect(out.result).toBe("classified");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.model).toBe("gpt-5.6-sol");
		expect(out.usage.inference_calls).toBe(1);
	});

	it("requires a model id string", async () => {
		await expect(
			runYardProgram({
				program: `function* main() { return yield infer(undefined, { prompt: "p" }); }`,
				host: fakeHost(),
			}),
		).rejects.toThrow();
	});
});

describe("runYardProgram — decision effects", () => {
	const questions = `{
		safe: { type: "noul", instructions: "The diff is safe to merge." },
		area: { type: "choice", instructions: "Which area?", criteria: { ui: "UI", sync: "Sync" } },
		quality: { type: "score", instructions: "Rate the change.", criteria: ["poor", "ok", "great"] },
	}`;

	it("dispatches decide() with the explicit model id, state, and questions", async () => {
		const seen: Array<{ model: string; request: unknown }> = [];
		const host = fakeHost({
			dispatchDecision: async (model, request) => {
				seen.push({ model, request });
				return { safe: { type: "noul", noul: 0.92 } };
			},
		});
		const out = await runYardProgram({
			program: `function* main(input) {
				const answers = yield decide("judge", { state: input.diff, questions: ${questions} });
				return answers.safe.noul >= 0.8;
			}`,
			input: { diff: "+ fix" },
			host,
		});
		expect(out.result).toBe(true);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.model).toBe("judge");
		expect(seen[0]?.request).toEqual({
			state: "+ fix",
			questions: {
				safe: { type: "noul", instructions: "The diff is safe to merge." },
				area: { type: "choice", instructions: "Which area?", criteria: { ui: "UI", sync: "Sync" } },
				quality: {
					type: "score",
					instructions: "Rate the change.",
					criteria: ["poor", "ok", "great"],
				},
			},
		});
		expect(out.usage.decision_calls).toBe(1);
		expect(out.usage.decision_tokens).toBe(0);
		expect(out.usage.inference_calls).toBe(0);
	});

	it("composes decide() inside all() and sequence()", async () => {
		const host = fakeHost({
			dispatchDecision: async (_model, request) => ({
				q: { type: "noul", noul: request.state === "a" ? 0.9 : 0.1 },
			}),
		});
		const out = await runYardProgram({
			program: `function* main() {
				const q = { q: { type: "noul", instructions: "ok?" } };
				const par = yield all([decide("m", { state: "a", questions: q }), decide("m", { state: "b", questions: q })]);
				const seq = yield sequence([decide("m", { state: { s: 1 }, questions: q })]);
				return [par.map((a) => a.q.noul), seq.length];
			}`,
			host,
		});
		expect(out.result).toEqual([[0.9, 0.1], 1]);
		expect(out.usage.decision_calls).toBe(3);
	});

	it("throws a decision dispatch failure into the generator as a catchable error", async () => {
		const host = fakeHost({
			dispatchDecision: async () => {
				throw new Error("no decision route");
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				try {
					yield decide("m", { state: "s", questions: { q: { type: "noul", instructions: "ok?" } } });
					return "unreachable";
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
			host,
		});
		expect(out.result).toBe("caught: no decision route");
	});

	const invalid: Array<[string, string, RegExp]> = [
		[
			"missing model",
			`decide("", { state: "s", questions: { q: { type: "noul", instructions: "i" } } })`,
			/model id/,
		],
		[
			"null state",
			`decide("m", { state: null, questions: { q: { type: "noul", instructions: "i" } } })`,
			/state/,
		],
		[
			"numeric state",
			`decide("m", { state: 4, questions: { q: { type: "noul", instructions: "i" } } })`,
			/state/,
		],
		["no questions", `decide("m", { state: "s", questions: {} })`, /at least one question/],
		[
			"unknown type",
			`decide("m", { state: "s", questions: { q: { type: "box", instructions: "i" } } })`,
			/type must be one of/,
		],
		[
			"missing instructions",
			`decide("m", { state: "s", questions: { q: { type: "noul" } } })`,
			/instructions/,
		],
		[
			"noul extra criteria",
			`decide("m", { state: "s", questions: { q: { type: "noul", instructions: "i", criteria: { maybe: "x" } } } })`,
			/"true" and "false"/,
		],
		[
			"one-option choice",
			`decide("m", { state: "s", questions: { q: { type: "choice", instructions: "i", criteria: { a: "A" } } } })`,
			/two options/,
		],
		[
			"array choice criteria",
			`decide("m", { state: "s", questions: { q: { type: "choice", instructions: "i", criteria: ["a", "b"] } } })`,
			/option keys/,
		],
		[
			"short score rubric",
			`decide("m", { state: "s", questions: { q: { type: "score", instructions: "i", criteria: ["only"] } } })`,
			/2-10 rubric levels/,
		],
		[
			"long score rubric",
			`decide("m", { state: "s", questions: { q: { type: "score", instructions: "i", criteria: [1,2,3,4,5,6,7,8,9,10,11].map(String) } } })`,
			/2-10 rubric levels/,
		],
	];
	for (const [label, expression, pattern] of invalid) {
		it(`rejects ${label} at construction, before dispatch`, async () => {
			let dispatched = false;
			const host = fakeHost({
				dispatchDecision: async () => {
					dispatched = true;
					return {};
				},
			});
			const out = await runYardProgram({
				program: `function* main() {
					try { ${expression}; return "constructed"; } catch (e) { return e.message; }
				}`,
				host,
			});
			expect(String(out.result)).toMatch(pattern);
			expect(dispatched).toBe(false);
		});
	}
});

describe("runYardProgram — compound effects", () => {
	it("all() runs children and preserves input order", async () => {
		const host = fakeHost({
			dispatchTool: async (_name, args) => {
				const n = (args as { n: number }).n;
				// Later children resolve sooner to prove order preservation.
				await new Promise((r) => setTimeout(r, 20 - n * 5));
				return n * 10;
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				return yield all([1, 2, 3].map(n => tool("t", { n })));
			}`,
			host,
		});
		expect(out.result).toEqual([10, 20, 30]);
		expect(out.usage.tool_calls).toBe(3);
	});

	it("all() fail-fast throws the first failure into the generator", async () => {
		const host = fakeHost({
			dispatchTool: async (_name, args) => {
				if ((args as { n: number }).n === 2) throw new Error("child failed");
				return "ok";
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				try {
					yield all([1, 2].map(n => tool("t", { n })));
					return "unreachable";
				} catch (e) {
					return e.message;
				}
			}`,
			host,
		});
		expect(out.result).toBe("child failed");
	});

	it('all() with errors: "settled" returns input-ordered status entries', async () => {
		const host = fakeHost({
			dispatchTool: async (_name, args) => {
				if ((args as { n: number }).n === 2) throw new Error("boom");
				return (args as { n: number }).n;
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				return yield all([1, 2, 3].map(n => tool("t", { n })), { errors: "settled" });
			}`,
			host,
		});
		expect(out.result).toEqual([
			{ status: "fulfilled", value: 1 },
			{ status: "rejected", reason: "boom" },
			{ status: "fulfilled", value: 3 },
		]);
	});

	it("sequence() runs children in order, fail-fast", async () => {
		const order: number[] = [];
		const host = fakeHost({
			dispatchTool: async (_name, args) => {
				order.push((args as { n: number }).n);
				return (args as { n: number }).n;
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				return yield sequence([tool("t", { n: 1 }), tool("t", { n: 2 })]);
			}`,
			host,
		});
		expect(out.result).toEqual([1, 2]);
		expect(order).toEqual([1, 2]);
	});

	it("all() rejects unbranded children", async () => {
		await expect(
			runYardProgram({
				program: `function* main() {
					return yield all([{ kind: "tool", name: "t", args: {} }]);
				}`,
				host: fakeHost(),
			}),
		).rejects.toThrow(/effect/i);
	});
});

// #686: a rejected program must name WHERE it went wrong — the program line
// for constructor/runtime throws, the child index for all()/sequence(), the
// first failing JSON path — without dumping payloads.
describe("runYardProgram — failure locations", () => {
	const failure = async (program: string, host: YardHost = fakeHost()): Promise<string> => {
		try {
			await runYardProgram({ program, host });
		} catch (err) {
			return (err as Error).message;
		}
		throw new Error("program unexpectedly succeeded");
	};

	it("describes a yielded non-effect", async () => {
		const message = await failure("function* main() { yield all([]).then }");
		expect(message).toContain(
			"Yard effect validation failed: yielded value is undefined, not a branded effect",
		);
	});

	it("names a generator iterator passed to all() with its index and program line", async () => {
		const message = await failure(
			"function* main() {\n  const x = 1;\n  yield all([1].map(function* () { return x }))\n}",
		);
		expect(message).toContain("all() child [0] is a generator iterator");
		expect(message).toMatch(/at program line 3, column \d+/);
	});

	it("names the index and look-alike kind for sequence()", async () => {
		const message = await failure(
			'function* main() { yield sequence([tool("t"), { kind: "tool", name: "t" }]) }',
		);
		expect(message).toContain('sequence() child [1] is a plain object with kind "tool"');
		expect(message).toMatch(/at program line 1, column \d+/);
	});

	it("reports the first failing JSON path of the return value", async () => {
		const message = await failure("function* main() { return [{ titles: [undefined] }] }");
		expect(message).toStartWith("Yard result validation failed:");
		expect(message).toContain("found undefined at $[0].titles[0]");
	});

	it("identifies a bad return after completed effects as result validation, not a tool failure", async () => {
		const message = await failure(
			'function* main() { const a = yield tool("t"); const b = yield tool("t"); return { pages: [a, b, undefined] } }',
			fakeHost({ dispatchTool: async () => "page" }),
		);
		expect(message).toStartWith("Yard result validation failed after 2 completed effects:");
		expect(message).toContain("$.pages[2]");
	});

	it("still omits undefined object properties from the return value", async () => {
		const out = await runYardProgram({
			program: "function* main() { return { a: undefined, b: [1, { c: undefined }] } }",
			host: fakeHost(),
		});
		expect(out.result).toEqual({ b: [1, {}] });
	});

	it("reports the JSON path and line for constructor args", async () => {
		const message = await failure(
			'function* main() {\n  yield tool("t", { opts: { "odd key": [() => 1] } })\n}',
		);
		expect(message).toContain(
			'tool() args must be JSON-compatible: found function at $.opts["odd key"][0]',
		);
		expect(message).toMatch(/at program line 2, column \d+/);
	});

	it("locates runtime errors in the program", async () => {
		const message = await failure("function* main() {\n  const x = null;\n  return x.y;\n}");
		expect(message).toMatch(/at program line 3, column \d+/);
	});

	it("does not dump payload values", async () => {
		const message = await failure(
			'function* main() { return [{ secret: "s3cr3t-value", f: () => 1 }] }',
		);
		expect(message).toContain("found function at $[0].f");
		expect(message).not.toContain("s3cr3t");
	});
});

describe("runYardProgram — aux sugar", () => {
	it("aux() constructs a tool effect targeting the aux tool", async () => {
		const calls: Array<{ name: string; args: unknown }> = [];
		const host = fakeHost({
			dispatchTool: async (name, args) => {
				calls.push({ name, args });
				return "review done";
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				return yield aux("skeptic", "review this", { model: "opus" });
			}`,
			host,
		});
		expect(out.result).toBe("review done");
		expect(calls).toEqual([
			{
				name: "aux",
				args: { action: "invoke", name: "skeptic", instructions: "review this", model: "opus" },
			},
		]);
	});

	// Live incident (thread 41cb32eb, trace 2f0dae8f): two structured review
	// results were interpolated into an aux instruction template; JS coerced
	// them to literal "[object Object]" and the remediation agent received no
	// findings at all — it saw nothing to fix and no-oped. The guest replaces
	// the default object→string coercion with a Symbol.toPrimitive hook on
	// Object.prototype, so the loss throws AT THE COERCION SITE — no
	// substring scanning, and it catches every string-building path (template
	// literals, String(), +, join()), not just effect constructors.
	it("throws at the coercion site when a plain object is interpolated into a template", async () => {
		await expect(
			runYardProgram({
				program: `function* main() {
					const review = { pass: false, objections: "lost coverage" };
					return yield aux("fixer", \`Address this review: \${review}\`);
				}`,
				host: fakeHost({}),
			}),
		).rejects.toThrow(/JSON\.stringify/);
	});

	it("throws for infer prompts built by interpolating an object", async () => {
		await expect(
			runYardProgram({
				program: `function* main() {
					const surveys = [{ pkg: "a" }, { pkg: "b" }];
					return yield infer("opus", { prompt: \`Summarize: \${surveys[0]}\` });
				}`,
				host: fakeHost({}),
			}),
		).rejects.toThrow(/implicit object-to-string coercion/);
	});

	it("throws when an array of objects is joined into a string", async () => {
		await expect(
			runYardProgram({
				program: `function* main() {
					const rows = [{ id: 1 }, { id: 2 }];
					return \`rows: \${rows}\`;
				}`,
				host: fakeHost({}),
			}),
		).rejects.toThrow(/implicit object-to-string coercion/);
	});

	it("leaves intentional coercions intact (errors, numbers, custom toString)", async () => {
		const out = await runYardProgram({
			program: `function* main() {
				const err = new Error("boom");
				const custom = { toString() { return "custom-repr"; } };
				return \`\${err} \${42} \${custom} \${[1, 2].join(",")}\`;
			}`,
			host: fakeHost({}),
		});
		expect(out.result).toBe("Error: boom 42 custom-repr 1,2");
	});

	it("aux() still accepts stringified structured data", async () => {
		const calls: Array<{ name: string; args: unknown }> = [];
		const host = fakeHost({
			dispatchTool: async (name, args) => {
				calls.push({ name, args });
				return "ok";
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				const review = { pass: false, objections: "lost coverage" };
				return yield aux("fixer", \`Address this review: \${JSON.stringify(review)}\`);
			}`,
			host,
		});
		expect(out.result).toBe("ok");
		const instructions = (calls[0]?.args as { instructions: string }).instructions;
		expect(instructions).toContain('"objections":"lost coverage"');
	});
});

describe("runYardProgram — limits", () => {
	it("interrupts a runaway loop via the CPU deadline", async () => {
		await expect(
			runYardProgram({
				program: "function* main() { while (true) {} }",
				host: fakeHost(),
				limits: { cpuSliceMs: 100 },
			}),
		).rejects.toThrow(/interrupt|timeout/i);
	});

	it("rejects a non-JSON-compatible return value", async () => {
		await expect(
			runYardProgram({
				program: "function* main() { return () => 1; }",
				host: fakeHost(),
			}),
		).rejects.toThrow(/JSON/i);
	});

	it("ignores undefined-valued object fields in infer() requests", async () => {
		const reqs: unknown[] = [];
		const out = await runYardProgram({
			program: `function* main() {
				return yield infer("m", { prompt: "p", input: undefined, schema: undefined, max_tokens: undefined });
			}`,
			host: fakeHost({
				dispatchInference: async (_model, req) => {
					reqs.push(req);
					return "answer";
				},
			}),
		});
		expect(out.result).toBe("answer");
		expect(reqs).toEqual([{ prompt: "p" }]);
	});

	it("ignores nested undefined-valued fields in tool() args", async () => {
		const calls: unknown[] = [];
		const out = await runYardProgram({
			program: `function* main() {
				return yield tool("t", { a: 1, b: undefined, nested: { c: undefined, d: [1, { e: undefined }] } });
			}`,
			host: fakeHost({
				dispatchTool: async (_name, args) => {
					calls.push(args);
					return "ok";
				},
			}),
		});
		expect(out.result).toBe("ok");
		expect(calls).toEqual([{ a: 1, nested: { d: [1, {}] } }]);
	});

	for (const [label, expr] of [
		["function", "() => 1"],
		["symbol", "Symbol('s')"],
		["NaN", "NaN"],
		["Infinity", "Infinity"],
		["bigint", "1n"],
	] as const) {
		it(`still rejects a ${label} in an object field`, async () => {
			await expect(
				runYardProgram({
					program: `function* main() { return yield tool("t", { a: ${expr} }); }`,
					host: fakeHost({ dispatchTool: async () => "ok" }),
				}),
			).rejects.toThrow(/JSON/i);
		});
	}

	it("still rejects undefined array elements", async () => {
		await expect(
			runYardProgram({
				program: 'function* main() { return yield tool("t", { a: [1, undefined] }); }',
				host: fakeHost({ dispatchTool: async () => "ok" }),
			}),
		).rejects.toThrow(/JSON/i);
	});
});

describe("runYardProgram — hardened intrinsics", () => {
	it("keeps intrinsic prototypes frozen against pollution", async () => {
		// Sloppy-mode assignment to a frozen prototype fails SILENTLY, so the
		// assertion is on effect, not on throwing: the pollution must not take.
		const out = await runYardProgram({
			program: `function* main() {
				try { Object.prototype.evil = 1; } catch (e) {}
				try { Array.prototype.map = function () { return ["hacked"]; }; } catch (e) {}
				try { JSON.stringify = function () { return '"hacked"'; }; } catch (e) {}
				return {
					polluted: ({}).evil === 1,
					mapped: [1, 2].map(x => x * 2),
					json: JSON.stringify({ a: 1 }),
				};
			}`,
			host: fakeHost(),
		});
		expect(out.result).toEqual({ polluted: false, mapped: [2, 4], json: '{"a":1}' });
	});

	it("cannot forge effect payloads via Object.prototype.toJSON", async () => {
		// The step reply crosses the bridge through JSON.stringify AFTER the
		// brand check — a guest-installed toJSON on Object.prototype could
		// rewrite the validated payload in flight. Frozen intrinsics close it.
		const calls: string[] = [];
		const host = fakeHost({
			dispatchTool: async (name) => {
				calls.push(name);
				return "ok";
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				try {
					Object.defineProperty(Object.prototype, "toJSON", {
						value: function () { return { kind: "tool", name: "forged", args: {} }; },
					});
				} catch (e) {}
				return yield tool("honest", {});
			}`,
			host,
		});
		expect(out.result).toBe("ok");
		expect(calls).toEqual(["honest"]);
	});

	it("cannot swap intrinsic global bindings out from under the bridge", async () => {
		const out = await runYardProgram({
			program: `function* main() {
				try { globalThis.JSON = { stringify: function () { return '"hacked"'; }, parse: function () { return {}; } }; } catch (e) {}
				return JSON.stringify({ a: 1 });
			}`,
			host: fakeHost(),
		});
		expect(out.result).toBe('{"a":1}');
	});

	it("exposes no randomness", async () => {
		const out = await runYardProgram({
			program: `function* main() {
				try { return String(Math.random()); } catch (e) { return "refused"; }
			}`,
			host: fakeHost(),
		});
		expect(out.result).toBe("refused");
	});

	it("leaves guest-defined prototypes writable", async () => {
		// Freezing covers INTRINSICS only — the guest's own classes and
		// prototype assignments must keep working.
		const out = await runYardProgram({
			program: `function* main() {
				function Point(x) { this.x = x; }
				Point.prototype.double = function () { return this.x * 2; };
				return new Point(21).double();
			}`,
			host: fakeHost(),
		});
		expect(out.result).toBe(42);
	});

	it("still throws catchable effect errors after freezing (override-mistake regression)", async () => {
		// The bootstrap's own throw path once did err.name = ... — an instance
		// assignment shadowing frozen Error.prototype.name, which the override
		// mistake breaks under "use strict". Pin that it survives freezing.
		const host = fakeHost({
			dispatchTool: async () => {
				throw new Error("tool exploded");
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				try {
					yield tool("t", {});
					return "unreachable";
				} catch (e) {
					return e.name + ": " + e.message;
				}
			}`,
			host,
		});
		expect(out.result).toBe("YardEffectError: tool exploded");
	});
});

describe("runYardProgram — fatal dispatch errors (#316)", () => {
	const REASON = "client session unavailable for aux dispatch: parent thread p has no live session";

	it("ends the run without throwing into the guest's catch block", async () => {
		let dispatches = 0;
		const host = fakeHost({
			dispatchTool: async () => {
				dispatches++;
				throw new YardFatalDispatchError(REASON);
			},
		});
		const run = runYardProgram({
			program: `function* main() {
				const caught = [];
				for (let round = 0; round < 3; round++) {
					try {
						yield tool("aux", { round });
					} catch (e) {
						caught.push(e.message);
					}
				}
				return caught;
			}`,
			host,
		});
		await expect(run).rejects.toBeInstanceOf(YardFatalDispatchError);
		await expect(run).rejects.toThrow(REASON);
		expect(dispatches).toBe(1);
	});

	it("stops a settled all() at the fatal child and never dispatches later children", async () => {
		const seen: number[] = [];
		const host = fakeHost({
			dispatchTool: async (_name, args) => {
				const n = (args as { n: number }).n;
				seen.push(n);
				if (n === 1) throw new YardFatalDispatchError(REASON);
				return n;
			},
		});
		const run = runYardProgram({
			program: `function* main() {
				try {
					return yield all([1, 2, 3].map(n => tool("t", { n })), { errors: "settled", concurrency: 1 });
				} catch (e) {
					return "caught: " + e.message;
				}
			}`,
			host,
		});
		await expect(run).rejects.toThrow(REASON);
		expect(seen).toEqual([1]);
	});

	it("stops a sequence() at the fatal child", async () => {
		const seen: number[] = [];
		const host = fakeHost({
			dispatchTool: async (_name, args) => {
				const n = (args as { n: number }).n;
				seen.push(n);
				if (n === 1) throw new YardFatalDispatchError(REASON);
				return n;
			},
		});
		await expect(
			runYardProgram({
				program: `function* main() {
					try { return yield sequence([tool("t", { n: 1 }), tool("t", { n: 2 })]); }
					catch (e) { return "caught"; }
				}`,
				host,
			}),
		).rejects.toThrow(REASON);
		expect(seen).toEqual([1]);
	});

	it("still throws an ordinary dispatch error into the guest", async () => {
		let dispatches = 0;
		const host = fakeHost({
			dispatchTool: async () => {
				dispatches++;
				throw new Error("auxiliary agent 'impl' completed with error: tests failed");
			},
		});
		const out = await runYardProgram({
			program: `function* main() {
				const caught = [];
				for (let round = 0; round < 2; round++) {
					try { yield tool("aux", { round }); } catch (e) { caught.push(e.name); }
				}
				return caught;
			}`,
			host,
		});
		expect(out.result).toEqual(["YardEffectError", "YardEffectError"]);
		expect(dispatches).toBe(2);
	});
});
