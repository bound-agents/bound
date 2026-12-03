/**
 * stdin proxy for fullscreen mode (#322). Ink 8 discards complete CSI
 * sequences that map to no key (focus reports, cursor replies, mouse) before
 * `useInput`, so SGR wheel reports never reach a component. This proxy sits
 * between the real stdin and Ink: it strips mouse reports out of every chunk,
 * publishes them through `emitFullscreenMouse`, and forwards the remaining
 * bytes untouched, so typing and keybinds behave exactly as without it.
 */

import { PassThrough } from "node:stream";
import { emitFullscreenMouse, splitSgrMouseReports } from "./fullscreen";

type TtyLike = NodeJS.ReadableStream & {
	isTTY?: boolean;
	setRawMode?: (mode: boolean) => unknown;
	ref?: () => unknown;
	unref?: () => unknown;
	pause: () => unknown;
	resume: () => unknown;
};

export type FullscreenStdin = PassThrough & {
	isTTY: boolean;
	setRawMode: (mode: boolean) => FullscreenStdin;
	/** Detach from the source stream. */
	dispose: () => void;
};

export function createFullscreenStdin(
	source: TtyLike,
	emit: typeof emitFullscreenMouse = emitFullscreenMouse,
): FullscreenStdin {
	const proxy = new PassThrough() as FullscreenStdin;
	proxy.isTTY = Boolean(source.isTTY);
	let carry = "";
	const onData = (chunk: Buffer | string) => {
		const split = splitSgrMouseReports(
			typeof chunk === "string" ? chunk : chunk.toString("utf8"),
			carry,
		);
		carry = split.carry;
		emit(split.events);
		if (split.rest.length > 0) proxy.write(split.rest);
	};
	let attached = false;
	const attach = () => {
		if (attached) return;
		attached = true;
		source.on("data", onData);
		source.resume();
	};
	const detach = () => {
		if (!attached) return;
		attached = false;
		source.off("data", onData);
		source.pause();
	};
	proxy.setRawMode = (mode: boolean) => {
		source.setRawMode?.(mode);
		// Ink toggles raw mode with its input lifecycle; follow it so the
		// process can exit once Ink stops listening.
		if (mode) attach();
		else detach();
		return proxy;
	};
	// PassThrough has no ref/unref; Ink calls them on stdin, so delegate to the source.
	Object.assign(proxy, {
		ref: () => {
			source.ref?.();
			return proxy;
		},
		unref: () => {
			source.unref?.();
			return proxy;
		},
	});
	proxy.dispose = () => {
		detach();
		proxy.end();
	};
	return proxy;
}
