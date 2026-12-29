/**
 * The guest baseline (#1030): tools Bound supplies in every unkernel guest,
 * whatever its root filesystem (alpine, debian, a local image, or the
 * embedded base system), for `bms_bash` and BMS-hosted MCP servers alike.
 *
 * Bound builds each tool itself from pinned upstream sources with a pinned
 * toolchain, as a static aarch64 Linux executable linked against musl, since
 * the guest may have no dynamic loader at all. Each entry pins the source
 * archive, the toolchain archive for every build host, the built executable's
 * size and SHA-256, and the licence notices that must travel with every copy,
 * each taken from inside a pinned archive and pinned by digest too.
 * `scripts/stage-guest-tools.ts` downloads, checks, builds and stages them at
 * install and build time; `bun build --compile` embeds the staged bytes; the
 * executor serves the tool read-only at `/run/bound/bin` with its notices under
 * `/run/bound/bin/LICENSES/<tool>/`, and `bound --licenses` and
 * `boundctl --licenses` print the notices.
 *
 * A tool is shipped only with all of its notices: a build missing one leaves
 * the tool out. Updating a tool means changing its pins, rebuilding, and
 * re-reading the licences of everything the executable links.
 */

/** A downloadable archive, pinned by URL, size and SHA-256. */
export interface PinnedArchive {
	readonly url: string;
	readonly size: number;
	readonly sha256: string;
	/** Top-level directory the archive unpacks to. */
	readonly dir: string;
}

/** A licence text that must accompany every copy of a pinned tool. */
interface GuestToolNotice {
	/** File name under `/run/bound/bin/LICENSES/<tool>/`. */
	readonly file: string;
	/** What in the tool binary the text covers. */
	readonly covers: string;
	/** The archive holding the text, and its path inside that archive's directory. */
	readonly from: "source" | "toolchain";
	readonly path: string;
	readonly size: number;
	readonly sha256: string;
}

export interface GuestToolPin {
	/** Program name on the guest PATH. */
	readonly name: string;
	readonly version: string;
	/** One line naming the sources and toolchain the executable is built from. */
	readonly builtFrom: string;
	/** The upstream source release. */
	readonly source: PinnedArchive;
	/** The compiler, one archive per build host (`<arch>-<os>`, Zig's naming). */
	readonly toolchain: {
		readonly name: string;
		readonly version: string;
		readonly target: string;
		readonly hosts: Readonly<Record<string, PinnedArchive>>;
	};
	/** The built executable: identical on every build host. */
	readonly size: number;
	readonly sha256: string;
	/** Licences of everything in the executable, as an SPDX-style expression. */
	readonly license: string;
	readonly notices: readonly GuestToolNotice[];
}

const ZIG = "0.17.1";

function zig(host: string, sha256: string, size: number, ext = "tar.xz"): PinnedArchive {
	return {
		url: `https://ziglang.org/download/${ZIG}/zig-${host}-${ZIG}.${ext}`,
		size,
		sha256,
		dir: `zig-${host}-${ZIG}`,
	};
}
export const GUEST_TOOL_PINS: readonly GuestToolPin[] = [
	{
		name: "jq",
		version: "1.8.1",
		builtFrom:
			"jq-1.8.1.tar.gz (with its bundled Oniguruma 6.9.10), compiled by Zig 0.17.1 for aarch64-linux-musl against Zig's bundled musl 1.2.5, statically linked and stripped",
		source: {
			url: "https://github.com/jqlang/jq/releases/download/jq-1.8.1/jq-1.8.1.tar.gz",
			size: 2_026_798,
			sha256: "2be64e7129cecb11d5906290eba10af694fb9e3e7f9fc208a311dc33ca837eb0",
			dir: "jq-1.8.1",
		},
		toolchain: {
			name: "zig",
			version: ZIG,
			target: "aarch64-linux-musl",
			hosts: {
				"aarch64-macos": zig(
					"aarch64-macos",
					"75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d",
					54_001_240,
				),
				"x86_64-macos": zig(
					"x86_64-macos",
					"9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7",
					59_496_824,
				),
				"aarch64-linux": zig(
					"aarch64-linux",
					"a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795",
					52_977_364,
				),
				"x86_64-linux": zig(
					"x86_64-linux",
					"3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a",
					57_411_036,
				),
				"x86_64-windows": zig(
					"x86_64-windows",
					"b03f477a1943673e02aca0f570e8030dffd536ce1f45cbc4d3326ec31159562e",
					100_343_666,
					"zip",
				),
				"aarch64-windows": zig(
					"aarch64-windows",
					"4789895bdb1e312a2ea73b2a7c0a0cc8d2ab62ba6976e834a7c54cf443377c15",
					96_063_469,
					"zip",
				),
			},
		},
		size: 877_424,
		sha256: "c8392c12b548fc6d19320094c74e96bf0fa25c76fcd3179732c1a12067e37ad3",
		// jq; David M. Gay's dtoa.c and g_fmt.c (Lucent notice); decNumber (ICU);
		// Heimdal and NetBSD portions and the built-in Oniguruma (BSD-2-Clause);
		// musl, whose COPYRIGHT also carries the permissive notices of code it
		// incorporates; Zig's compiler-rt and libc code (MIT).
		license:
			"MIT AND LicenseRef-Lucent-dtoa AND ICU AND BSD-2-Clause AND LicenseRef-musl-COPYRIGHT",
		notices: [
			{
				file: "COPYING",
				covers: "jq, dtoa.c and g_fmt.c, decNumber, Heimdal portions, NetBSD strptime",
				from: "source",
				path: "COPYING",
				size: 7_887,
				sha256: "ad2b4a266b2268939c1446979759706077421cf906a203aa188c6f396e8cfd74",
			},
			{
				file: "oniguruma-COPYING",
				covers: "Oniguruma 6.9.10 (jq-1.8.1 vendor/oniguruma, built in)",
				from: "source",
				path: "vendor/oniguruma/COPYING",
				size: 1_340,
				sha256: "70ba5469ea0bab6e18a32d7009068f996503168d27be57747e08da34337ff26f",
			},
			{
				file: "musl-COPYRIGHT",
				covers: "musl 1.2.5 C library (statically linked)",
				from: "toolchain",
				path: "lib/libc/musl/COPYRIGHT",
				size: 6_204,
				sha256: "f9bc4423732350eb0b3f7ed7e91d530298476f8fec0c6c427a1c04ade22655af",
			},
			{
				file: "zig-LICENSE",
				covers: "Zig compiler-rt and Zig's libc code (statically linked)",
				from: "toolchain",
				path: "LICENSE",
				size: 1_080,
				sha256: "5c537d6853e005298a285d508cff9ac7192cea23576c840d485b2b586a7ff177",
			},
		],
	},
];
