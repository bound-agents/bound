import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";

export const TLS_HOST = "tls-fixture.test";

/** Issue throwaway certificates with a CA trusted only inside the test guest. */
export function createTlsFixture() {
	const dir = mkdtempSync(join(tmpdir(), "bound-tls-fixture-"));
	function openssl(...args: string[]) {
		const result = Bun.spawnSync(["openssl", ...args], { cwd: dir });
		if (result.exitCode !== 0) throw new Error(`openssl ${args[0]}: ${result.stderr.toString()}`);
	}
	const read = (file: string) => readFileSync(join(dir, file), "utf8");
	const write = (file: string, content: string) => writeFileSync(join(dir, file), content);
	try {
		const subject = `/CN=${TLS_HOST}`;
		const san = `subjectAltName=DNS:${TLS_HOST}`;
		openssl(
			"req",
			"-new",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:P-256",
			"-nodes",
			"-days",
			"2",
			"-subj",
			"/CN=Bound TLS test CA",
			"-addext",
			"basicConstraints=critical,CA:TRUE",
			"-keyout",
			"ca.key",
			"-out",
			"ca.pem",
		);
		openssl(
			"req",
			"-new",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:P-256",
			"-nodes",
			"-subj",
			subject,
			"-keyout",
			"leaf.key",
			"-out",
			"leaf.csr",
		);
		write("index.txt", "");
		write("serial", "01\n");
		write(
			"ca.cnf",
			`[ca]\ndefault_ca=fixture\n[fixture]\ncertificate=ca.pem\nprivate_key=ca.key\ndatabase=index.txt\nserial=serial\nnew_certs_dir=.\ndefault_md=sha256\ndefault_days=2\npolicy=cn\nunique_subject=no\nx509_extensions=leaf\n[cn]\ncommonName=supplied\n[leaf]\n${san}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n`,
		);
		const sign = ["ca", "-config", "ca.cnf", "-batch", "-notext", "-in", "leaf.csr"];
		openssl(...sign, "-out", "valid.pem");
		openssl(
			...sign,
			"-startdate",
			"200101000000Z",
			"-enddate",
			"210101000000Z",
			"-out",
			"expired.pem",
		);
		openssl(
			"req",
			"-new",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:P-256",
			"-nodes",
			"-days",
			"2",
			"-subj",
			subject,
			"-addext",
			san,
			"-addext",
			"basicConstraints=critical,CA:FALSE",
			"-keyout",
			"untrusted.key",
			"-out",
			"self-signed.pem",
		);
		return {
			ca: read("ca.pem"),
			cases: [
				{ name: "valid", cert: read("valid.pem"), key: read("leaf.key") },
				{ name: "expired", cert: read("expired.pem"), key: read("leaf.key") },
				{ name: "self-signed", cert: read("self-signed.pem"), key: read("untrusted.key") },
			] as const,
		};
	} finally {
		cleanupTmpDirSync(dir);
	}
}
