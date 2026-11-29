/**
 * Pure string transform that wires stdio into just-bash's `js-exec` QuickJS
 * guest. Factored out of the rewrite plugin so it is unit-testable in
 * isolation (no build side effects on import) and so one drift guard covers
 * both the `bound` binary path (build.ts chunk rewrite) and `bun test`
 * (test-preload runtime plugin).
 *
 * THE BUG (bound-agents/bound#157): just-bash 3.x runs `js-exec` on the `run`
 * package's QuickJS runtime, with a hand-written Node-compat shim evaluated in
 * the guest. That shim defines `console.log` / `console.error` over the host's
 * `stdout` / `stderr` sync host functions but leaves `process.stdout`,
 * `process.stderr`, and `process.stdin` undefined, and its `fs.readFileSync`
 * forwards fd `0` to the host as a path (`t.startsWith is not a function`).
 * Piped stdin never crosses into the guest at all: the command reads
 * `ctx.stdin` only to pick the script source. (The python3 face of #157 is
 * fixed upstream: just-bash 3.x forwards stdin to its CPython worker.)
 *
 * THE FIX is two cooperating edits on the js-exec command chunk, each
 * anchored on a stable upstream call site that throws on drift:
 *   1. Host side: add a `stdinRead` sync host function next to the existing
 *      `stdout` / `stderr` writers. It returns the piped bytes as a string,
 *      or EOF ("") when stdin itself was the program (`scriptPath:
 *      "<stdin>"`), matching real `node`, which leaves fd 0 exhausted after
 *      reading the script from it.
 *   2. Guest side: before the shim's `console.log` definition, serve fd `0` /
 *      `/dev/stdin` / `/proc/self/fd/0` from `fs.readFileSync`, and define
 *      `process.stdout` / `process.stderr` (minimal Node-shaped writables over
 *      the same host writers `console.log` uses, minus the newline) and
 *      `process.stdin` (a minimal readable over the buffered string).
 *
 * The guest edit lands inside a template literal that upstream evaluates in
 * the guest, so the injected source avoids backticks, `${...}`, and
 * backslashes (they would be interpreted at template-construction time).
 */

const HOST_WRITERS = /stdout:(\w+)=>(\w+)\("stdout",\1\),stderr:(\w+)=>\2\("stderr",\3\),/;
const RUNNER_SIGNATURE =
	/async function \w+\((\w+),(\w+),\w+,\w+,\w+\)\{let \w+=Math\.min\(\2\.limits\.maxWorkerMessageBytes/;
const STDIN_COERCE = /else if\((\w+)\((\w+)\.stdin\)\.trim\(\)\)/;
const GUEST_ANCHOR = "  console.log = function() {";

/** Guest-side stdio graft (see module doc). Exported for the stream behavior test. */
export const JS_EXEC_GUEST_STDIO = [
	"  var __boundStdinRaw = null;",
	"  function __boundStdin() {",
	"    if (__boundStdinRaw === null) {",
	"      var __v = unwrap(host.stdinRead());",
	"      __boundStdinRaw = typeof __v === 'string' ? __v : '';",
	"    }",
	"    return __boundStdinRaw;",
	"  }",
	"  var __boundReadFileSync = fs.readFileSync;",
	"  fs.readFileSync = function(path, opts) {",
	"    if (path === 0 || path === '/dev/stdin' || path === '/proc/self/fd/0') {",
	"      var __se = typeof opts === 'string' ? opts : (opts && opts.encoding);",
	"      var __sd = __boundStdin();",
	"      return __se ? __sd : Buffer.from(__sd);",
	"    }",
	"    return __boundReadFileSync.apply(this, arguments);",
	"  };",
	"  function __mkWritable(__hostWrite, __fd) {",
	"    var s = {",
	"      fd: __fd, writable: true, readable: false, isTTY: false,",
	"      write: function (chunk, enc, cb) {",
	"        var str;",
	"        if (typeof chunk === 'string') str = chunk;",
	"        else if (chunk && typeof chunk.toString === 'function') str = chunk.toString(typeof enc === 'string' ? enc : undefined);",
	"        else str = String(chunk);",
	"        if (typeof __hostWrite === 'function') __hostWrite(str);",
	"        var done = typeof enc === 'function' ? enc : cb;",
	"        if (typeof done === 'function') Promise.resolve().then(done);",
	"        return true;",
	"      },",
	"      end: function (chunk, enc, cb) {",
	"        if (chunk != null && typeof chunk !== 'function') s.write(chunk, typeof enc === 'function' ? undefined : enc);",
	"        var done = typeof chunk === 'function' ? chunk : (typeof enc === 'function' ? enc : cb);",
	"        if (typeof done === 'function') Promise.resolve().then(done);",
	"        return s;",
	"      },",
	"      on: function () { return s; }, once: function () { return s; },",
	"      addListener: function () { return s; }, removeListener: function () { return s; }, off: function () { return s; },",
	"      removeAllListeners: function () { return s; }, emit: function () { return false; },",
	"      cork: function () {}, uncork: function () {}, setDefaultEncoding: function () { return s; },",
	"      ref: function () { return s; }, unref: function () { return s; }, destroy: function () { return s; },",
	"    };",
	"    return s;",
	"  }",
	"  globalThis.process.stdout = __mkWritable(function (str) { unwrap(host.stdout(str)); }, 1);",
	"  globalThis.process.stderr = __mkWritable(function (str) { unwrap(host.stderr(str)); }, 2);",
	"  globalThis.process.stdin = (function () {",
	"    var __enc = null, __ls = {}, __flushed = false;",
	"    function __payload() { var r = __boundStdin(); return __enc ? r : Buffer.from(r); }",
	"    function __emit(ev, arg) { var fns = __ls[ev]; if (fns) for (var i = 0; i < fns.length; i++) fns[i](arg); }",
	"    function __flush() {",
	"      if (__flushed) return; __flushed = true;",
	"      if (__boundStdin().length) __emit('data', __payload());",
	"      __emit('end'); __emit('close');",
	"    }",
	"    var s = {",
	"      fd: 0, readable: true, writable: false, isTTY: false,",
	"      setEncoding: function (e) { __enc = e; return s; },",
	"      on: function (ev, fn) { (__ls[ev] = __ls[ev] || []).push(fn); if (ev === 'data' || ev === 'end' || ev === 'readable') Promise.resolve().then(__flush); return s; },",
	"      addListener: function (ev, fn) { return s.on(ev, fn); },",
	"      once: function (ev, fn) { var w = function (a) { s.removeListener(ev, w); fn(a); }; return s.on(ev, w); },",
	"      removeListener: function (ev, fn) { var fns = __ls[ev]; if (fns) { var i = fns.indexOf(fn); if (i >= 0) fns.splice(i, 1); } return s; },",
	"      off: function (ev, fn) { return s.removeListener(ev, fn); },",
	"      emit: function (ev, arg) { __emit(ev, arg); return true; },",
	"      resume: function () { Promise.resolve().then(__flush); return s; },",
	"      pause: function () { return s; },",
	"      read: function () { if (__flushed) return null; __flushed = true; return __boundStdin().length ? __payload() : null; },",
	"      pipe: function (dest) { Promise.resolve().then(function () { if (__boundStdin().length && dest && dest.write) dest.write(__payload()); if (dest && dest.end) dest.end(); }); return dest; },",
	"      ref: function () { return s; }, unref: function () { return s; }, destroy: function () { return s; },",
	"    };",
	"    if (typeof Symbol !== 'undefined' && Symbol.asyncIterator) {",
	"      s[Symbol.asyncIterator] = function () {",
	"        var done = false;",
	"        return {",
	"          next: function () { if (done) return Promise.resolve({ done: true, value: undefined }); done = true; return Promise.resolve(__boundStdin().length ? { done: false, value: __payload() } : { done: true, value: undefined }); },",
	"          return: function () { done = true; return Promise.resolve({ done: true, value: undefined }); },",
	"        };",
	"      };",
	"    }",
	"    return s;",
	"  })();",
	"",
].join("\n");

function drift(what: string): Error {
	return new Error(
		`just-bash js-exec command chunk no longer ${what}; upstream layout changed — cannot wire js-exec stdio (see bound#157)`,
	);
}

/** Wire piped stdin and process.stdout/stderr/stdin into the js-exec guest (see module doc). */
export function injectJsExecStdio(chunkSrc: string): string {
	const writers = HOST_WRITERS.exec(chunkSrc);
	if (!writers)
		throw drift('exposes `stdout` / `stderr` sync host functions via `ee("stdout", …)`');
	const runner = RUNNER_SIGNATURE.exec(chunkSrc);
	if (!runner) throw drift("defines the runtime runner `(request, ctx, …)` reading ctx.limits");
	const coerce = STDIN_COERCE.exec(chunkSrc);
	if (!coerce) throw drift("coerces ctx.stdin to a string when choosing the script source");
	if (!chunkSrc.includes(GUEST_ANCHOR)) throw drift("defines console.log in the guest shim");

	const [, requestVar, ctxVar] = runner;
	const stdinRead = `stdinRead:()=>({ok:!0,value:${requestVar}.scriptPath==="<stdin>"?"":${coerce[1]}(${ctxVar}.stdin)}),`;
	return chunkSrc
		.replace(writers[0], `${writers[0]}${stdinRead}`)
		.replace(GUEST_ANCHOR, `${JS_EXEC_GUEST_STDIO}${GUEST_ANCHOR}`);
}
