/**
 * Self-contained HTML for the built-in document viewer MCP App (#167a).
 *
 * Speaks the MCP Apps (`io.modelcontextprotocol/ui`) postMessage JSON-RPC
 * protocol directly: `ui/initialize` → apply host styles → `ui/notifications/
 * initialized`, then render each `ui/notifications/tool-result`. Colors come
 * only from the host's `styles.variables` (`--color-*`), which the web UI maps
 * onto its own palette tokens, so the viewer matches the rest of the UI; the
 * fallbacks are neutral and only show outside bound.
 */
export const DOCUMENT_VIEWER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Document viewer</title>
<style>
:root {
	color-scheme: light dark;
	--bg: var(--color-background-primary, Canvas);
	--bg-2: var(--color-background-secondary, Canvas);
	--bg-3: var(--color-background-tertiary, Canvas);
	--fg: var(--color-text-primary, CanvasText);
	--fg-2: var(--color-text-secondary, CanvasText);
	--fg-3: var(--color-text-tertiary, GrayText);
	--rule: var(--color-border-primary, GrayText);
	--rule-2: var(--color-border-secondary, GrayText);
	--err: var(--color-text-danger, #c00);
	--hl: var(--color-text-warning, #c80);
	--mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
	--sans: var(--font-sans, system-ui, sans-serif);
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--fg); font-family: var(--sans); }
header {
	display: flex; gap: 12px; align-items: baseline; padding: 8px 12px;
	border-bottom: 1px solid var(--rule); background: var(--bg-2);
	position: sticky; top: 0; z-index: 1;
}
header .path { font-family: var(--mono); font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
header .meta { font-size: 12px; color: var(--fg-3); margin-left: auto; white-space: nowrap; }
#doc { max-height: 480px; overflow: auto; font-family: var(--mono); font-size: 12.5px; line-height: 1.55; }
table { border-collapse: collapse; width: 100%; }
td { padding: 0 10px; vertical-align: top; }
td.n { text-align: right; color: var(--fg-3); user-select: none; width: 1%; white-space: nowrap; }
td.h { color: var(--fg-3); user-select: none; width: 1%; white-space: nowrap; opacity: .7; }
td.t { white-space: pre-wrap; overflow-wrap: anywhere; }
tr.hl td { background: color-mix(in srgb, var(--hl) 18%, transparent); }
tr.hl td.n { box-shadow: inset 3px 0 0 var(--hl); color: var(--fg); }
tr.focus td.t { background: color-mix(in srgb, var(--fg) 7%, transparent); }
tr.hl.focus td.t { background: color-mix(in srgb, var(--hl) 26%, transparent); }
.empty, .error { padding: 16px 12px; font-size: 13px; color: var(--fg-2); }
.error { color: var(--err); }
</style>
</head>
<body>
<header><span class="path" id="path">Waiting for document…</span><span class="meta" id="meta"></span></header>
<div id="doc"><div class="empty">The document appears when the tool result arrives.</div></div>
<script>
(function () {
	var nextId = 1;
	var pending = {};
	function post(msg) { window.parent.postMessage(msg, "*"); }
	function request(method, params) {
		var id = nextId++;
		post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
		return new Promise(function (resolve, reject) { pending[id] = { resolve: resolve, reject: reject }; });
	}
	function notify(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }

	function applyHostContext(ctx) {
		var vars = ctx && ctx.styles && ctx.styles.variables;
		if (!vars) return;
		for (var key in vars) {
			if (Object.prototype.hasOwnProperty.call(vars, key) && typeof vars[key] === "string") {
				document.documentElement.style.setProperty(key, vars[key]);
			}
		}
	}

	function reportSize() {
		var el = document.documentElement;
		notify("ui/notifications/size-changed", { width: el.scrollWidth, height: el.scrollHeight });
	}

	function inRanges(line, ranges) {
		for (var i = 0; i < ranges.length; i++) {
			if (line >= ranges[i].startLine && line <= ranges[i].endLine) return true;
		}
		return false;
	}

	function render(result) {
		var doc = document.getElementById("doc");
		var data = result && result.structuredContent;
		if (result && result.isError) {
			var text = (result.content || []).map(function (c) { return c.text || ""; }).join("\\n");
			doc.innerHTML = "";
			var err = document.createElement("div");
			err.className = "error";
			err.textContent = text || "The document could not be opened.";
			doc.appendChild(err);
			reportSize();
			return;
		}
		if (!data || !Array.isArray(data.lines)) return;
		document.getElementById("path").textContent = data.path;
		var meta = data.lineCount + (data.lineCount === 1 ? " line" : " lines");
		if (data.focus) meta += " · lines " + data.focus.startLine + "–" + data.focus.endLine;
		document.getElementById("meta").textContent = meta;
		var highlights = data.highlights || [];
		var focus = data.focus ? [data.focus] : [];
		var table = document.createElement("table");
		var first = null;
		for (var i = 0; i < data.lines.length; i++) {
			var l = data.lines[i];
			var tr = document.createElement("tr");
			tr.id = "L" + l.line;
			tr.dataset.anchor = l.line + ":" + l.hash;
			if (inRanges(l.line, highlights)) tr.className += " hl";
			if (inRanges(l.line, focus)) {
				tr.className += " focus";
				if (!first) first = tr;
			}
			var n = document.createElement("td"); n.className = "n"; n.textContent = String(l.line);
			var h = document.createElement("td"); h.className = "h"; h.textContent = l.hash;
			var t = document.createElement("td"); t.className = "t"; t.textContent = l.text;
			tr.appendChild(n); tr.appendChild(h); tr.appendChild(t);
			table.appendChild(tr);
		}
		doc.innerHTML = "";
		if (data.lines.length === 0) {
			doc.innerHTML = '<div class="empty">This file is empty.</div>';
		} else {
			doc.appendChild(table);
		}
		reportSize();
		if (first) {
			var top = first.offsetTop - doc.clientHeight / 3;
			doc.scrollTop = top > 0 ? top : 0;
		}
	}

	window.addEventListener("message", function (event) {
		var msg = event.data;
		if (!msg || msg.jsonrpc !== "2.0") return;
		if (msg.id !== undefined && pending[msg.id] && !msg.method) {
			var p = pending[msg.id];
			delete pending[msg.id];
			if (msg.error) p.reject(msg.error); else p.resolve(msg.result);
			return;
		}
		if (msg.method === "ui/notifications/tool-result") render(msg.params);
		else if (msg.method === "ui/notifications/host-context-changed") applyHostContext(msg.params);
		else if (msg.method === "ui/resource-teardown" && msg.id !== undefined) {
			post({ jsonrpc: "2.0", id: msg.id, result: {} });
		} else if (msg.id !== undefined && msg.method) {
			post({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
		}
	});

	request("ui/initialize", {
		protocolVersion: "2026-01-26",
		appInfo: { name: "bound-document-viewer", version: "1.0.0" },
		appCapabilities: {},
	}).then(function (result) {
		applyHostContext(result && result.hostContext);
		notify("ui/notifications/initialized", {});
		reportSize();
	}, function () {
		notify("ui/notifications/initialized", {});
	});
})();
</script>
</body>
</html>
`;
