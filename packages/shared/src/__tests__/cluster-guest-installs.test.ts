import { describe, expect, it } from "bun:test";
import {
	GUEST_INSTALL_FAILED_EXIT_CODE,
	guestInstallScript,
	isEmptyGuestInstalls,
	parseClusterGuestInstalls,
} from "../cluster-guest-installs";

describe("cluster guest install declaration (#817)", () => {
	it("parses and normalizes a stored value; rejects malformed ones", () => {
		expect(
			parseClusterGuestInstalls('{"packages":["jq","git","jq"],"runtimes":["node","bun"]}'),
		).toEqual({ packages: ["git", "jq"], runtimes: ["bun", "node"] });
		expect(parseClusterGuestInstalls("not json")).toBe("invalid");
		expect(parseClusterGuestInstalls('{"packages":["$(x)"],"runtimes":[]}')).toBe("invalid");
		expect(parseClusterGuestInstalls('{"packages":[],"runtimes":["ruby"]}')).toBe("invalid");
		expect(parseClusterGuestInstalls('{"packages":[],"runtimes":[],"bin":"x"}')).toBe("invalid");
	});

	it("knows an empty declaration", () => {
		expect(isEmptyGuestInstalls({ packages: [], runtimes: [] })).toBe(true);
		expect(isEmptyGuestInstalls({ packages: ["jq"], runtimes: [] })).toBe(false);
	});

	it("builds a check-then-install script for packages and runtimes", () => {
		const script = guestInstallScript({ packages: ["jq", "git"], runtimes: ["bun"] });
		expect(script).toContain("for p in git jq; do apk info -e");
		expect(script).toContain("apk add --no-cache $m");
		expect(script).toContain("apt-get install -y $m");
		expect(script).toContain('command -v "$r" >/dev/null 2>&1 || /usr/lib/kw/bin/"$r" --version');
		expect(script).toContain(`exit ${GUEST_INSTALL_FAILED_EXIT_CODE}`);
		// Equal declarations give byte-equal scripts (the executor keys reruns on them).
		expect(guestInstallScript({ packages: ["git", "jq", "jq"], runtimes: ["bun"] })).toBe(script);
	});

	it("omits package handling when only runtimes are declared, and drops unsafe names", () => {
		const script = guestInstallScript({ packages: [], runtimes: ["node"] });
		expect(script).not.toContain("apk");
		const unsafe = guestInstallScript({ packages: ["a;b"], runtimes: [] } as never);
		expect(unsafe).not.toContain("a;b");
	});
});
