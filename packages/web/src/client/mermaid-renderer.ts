import mermaid from "mermaid";

// Mermaid 12.4 measures image nodes with new Image().decode() before emitting
// their real href. Give that measurement a fixed local bitmap; the isolated
// document's CSP also denies network access from the temporary SVG and labels.
const measurementImage =
	"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=";
const NativeImage = window.Image;
window.Image = new Proxy(NativeImage, {
	construct(target, args) {
		const image: HTMLImageElement = Reflect.construct(target, args);
		Object.defineProperty(image, "src", {
			set: () => image.setAttribute("src", measurementImage),
		});
		return image;
	},
});

// Only the fixed same-origin parent can call this entry point. Do not install
// callbacks from Mermaid output or pass DOM nodes across the frame boundary.
Object.assign(window, {
	boundMermaid: {
		initialize: mermaid.initialize,
		render: async (id: string, source: string) => {
			try {
				const { svg } = await mermaid.render(id, source);
				return { svg };
			} finally {
				document.getElementById(`d${id}`)?.remove();
			}
		},
	},
});
