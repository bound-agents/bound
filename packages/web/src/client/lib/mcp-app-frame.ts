// The app is an opaque-origin iframe. A dedicated document response gives it
// a CSP independent of the parent SPA's policy.
import { buildAllowAttribute } from "@modelcontextprotocol/ext-apps/app-bridge";

export const APP_FRAME_SANDBOX = "allow-scripts";

/**
 * Opaque-origin compatibility for callers that pass `location.origin` to
 * postMessage. In a sandbox without allow-same-origin that value is the literal
 * string `"null"`, which browsers reject as an invalid target origin. Normalize
 * only that impossible target to `"*"`; source-window validation in the MCP Apps
 * transports remains the security boundary, and the frame stays opaque.
 *
 * The shim also covers browser content scripts injected into the frame. Those
 * run before the app handshake and otherwise throw exactly the same exception.
 */
const POST_MESSAGE_SHIM = `<script>(function(){var p=Window.prototype.postMessage;Window.prototype.postMessage=function(message,targetOrigin,transfer){return p.call(this,message,targetOrigin==="null"?"*":targetOrigin,transfer);};})();</script>`;

/**
 * In-memory `localStorage`/`sessionStorage` shim injected into every app frame.
 *
 * The app frame runs at an opaque (null) origin (no `allow-same-origin`), where
 * accessing `window.localStorage` throws a SecurityError. Many app bundles
 * (e.g. anything built on jotai/React state persistence) read storage at import
 * time and crash or log loudly on that throw. We can't grant same-origin
 * without dissolving the isolation boundary, so instead we shadow the throwing
 * native accessors with an own-property in-memory store BEFORE any app code
 * runs. Storage is per-render and non-persistent — which is the correct
 * semantics for a sandboxed app frame anyway. The IIFE is self-contained and
 * contains no characters that need escaping inside a srcdoc document.
 */
const STORAGE_SHIM = `<script>(function(){try{var s={},api={getItem:function(k){return Object.prototype.hasOwnProperty.call(s,String(k))?s[String(k)]:null;},setItem:function(k,v){s[String(k)]=String(v);},removeItem:function(k){delete s[String(k)];},clear:function(){s={};},key:function(i){var ks=Object.keys(s);return i<ks.length?ks[i]:null;},get length(){return Object.keys(s).length;}};Object.defineProperty(window,"localStorage",{value:api,configurable:true});Object.defineProperty(window,"sessionStorage",{value:api,configurable:true});}catch(e){}})();</script>`;

/** Install both shims before any app markup, preserving standards mode. */
export function buildAppFrameHtml(html: string): string {
	const body = html.replace(/^\uFEFF?\s*<!doctype\s+html\s*>/i, "");
	return `<!doctype html>${POST_MESSAGE_SHIM}${STORAGE_SHIM}${body}`;
}

/** Submit into the actual frame, preserving the WindowProxy used by AppBridge. */
export function navigateAppFrame(iframe: HTMLIFrameElement, html: string, csp: unknown): void {
	const doc = iframe.ownerDocument;
	const form = doc.createElement("form");
	form.hidden = true;
	form.method = "post";
	form.action = "/mcp-app-frame";
	form.target = iframe.name;
	for (const [name, value] of Object.entries({
		html: buildAppFrameHtml(html),
		csp: JSON.stringify(csp ?? {}),
	})) {
		const input = doc.createElement("input");
		input.type = "hidden";
		input.name = name;
		input.value = value;
		form.append(input);
	}
	doc.body.append(form);
	try {
		form.submit();
	} finally {
		form.remove();
	}
}

/**
 * Permission-Policy `allow` attribute value for the app iframe, derived from
 * the resource's requested permissions. Thin re-export of ext-apps
 * `buildAllowAttribute` so the iframe wiring imports a single frame module.
 */
export const frameAllowAttribute = buildAllowAttribute;
