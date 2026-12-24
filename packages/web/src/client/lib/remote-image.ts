/** Resolve the exact HTTP(S) URL the browser would load, for display and opt-in. */
export function remoteImageUrl(src: string, doc: Document): URL | null {
	try {
		const url = new URL(src, doc.baseURI);
		if (!isRemote(url, doc)) return null;
		url.username = "";
		url.password = "";
		return url;
	} catch {
		return null;
	}
}

function isRemote(url: URL, doc: Document): boolean {
	return (
		(url.protocol === "https:" || url.protocol === "http:") && url.origin !== doc.location?.origin
	);
}

const BUTTON_ATTR = "data-bound-remote-image";

/** Strip active image sources before the parsed Markdown is adopted into the page. */
export function prepareMarkdownImages(root: DocumentFragment, doc: Document): void {
	for (const node of root.querySelectorAll(`source, video, audio, style, svg, math, template`)) {
		node.remove();
	}
	for (const node of root.querySelectorAll(`[srcset], [background], [${BUTTON_ATTR}], [style]`)) {
		node.removeAttribute("srcset");
		node.removeAttribute("background");
		node.removeAttribute(BUTTON_ATTR);
		// Shiki and the syntax transformer emit only these presentation properties.
		// Reject URL-bearing declarations and CSS escapes, including custom properties.
		const style = node.getAttribute("style");
		if (style !== null) {
			const safe = style
				.split(";")
				.filter((part) =>
					/^(?:color|background-color|font-style|font-weight|text-decoration)\s*:\s*[\w#.,% ()-]+$/i.test(
						part.trim(),
					),
				);
			if (safe.length > 0) node.setAttribute("style", safe.join(";"));
			else node.removeAttribute("style");
		}
	}
	for (const image of root.querySelectorAll("img[src]")) {
		const src = image.getAttribute("src") ?? "";
		let url: URL;
		try {
			url = new URL(src, doc.baseURI);
		} catch {
			// A base-less document (e.g. unit test) cannot resolve relative URLs.
			continue;
		}
		if (!isRemote(url, doc)) continue;
		const alt = image.getAttribute("alt") ?? "";
		if (url.username || url.password) {
			image.replaceWith(doc.createTextNode(alt));
			continue;
		}
		image.replaceWith(remoteImagePlaceholder(doc, url, alt));
	}
}

export function remoteImagePlaceholder(doc: Document, url: URL, alt = ""): HTMLSpanElement {
	const wrapper = doc.createElement("span");
	const button = doc.createElement("button");
	button.type = "button";
	button.setAttribute(BUTTON_ATTR, url.href);
	button.setAttribute("data-alt", alt);
	button.textContent = `Load image from ${url.hostname}${alt ? `: ${alt}` : ""}`;
	wrapper.append(button);
	return wrapper;
}

/** Svelte owns the wrapper; only replace the button inside it. */
export function bindMarkdownImages(node: HTMLElement): void {
	for (const button of node.querySelectorAll<HTMLButtonElement>(`button[${BUTTON_ATTR}]`)) {
		const doc = button.ownerDocument;
		const url = remoteImageUrl(button.getAttribute(BUTTON_ATTR) ?? "", doc);
		if (!url) continue;
		const alt = button.getAttribute("data-alt") ?? "";
		button.removeAttribute(BUTTON_ATTR);
		button.addEventListener("click", () => {
			const image = doc.createElement("img");
			image.alt = alt;
			image.setAttribute("referrerpolicy", "no-referrer");
			image.addEventListener(
				"error",
				() => {
					button.textContent = `Retry image from ${url.hostname}`;
					image.replaceWith(button);
					button.focus();
				},
				{ once: true },
			);
			image.src = url.href;
			button.replaceWith(image);
		});
	}
}

export function enableMarkdownImages(node: HTMLElement, _html?: unknown) {
	bindMarkdownImages(node);
	return { update: () => bindMarkdownImages(node) };
}
