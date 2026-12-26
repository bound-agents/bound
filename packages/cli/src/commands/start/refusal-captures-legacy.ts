import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join, win32 } from "node:path";
import type { RefusalCaptureStore } from "@bound/llm";

// Replaces the entire DACL, including explicit grants; icacls /grant:r alone
// would retain other explicit principals. Verify the effective descriptor after
// applying it. Paths travel as JSON on stdin, never PowerShell source. One
// process handles the whole sweep; failure on one path does not skip the rest.
const OWNER_ONLY_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)",
	"$paths = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())",
	"$failed = $false",
	"foreach ($entry in $paths) { try {",
	"$p = $entry.path",
	"$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User",
	"$item = Get-Item -LiteralPath $p -Force",
	"if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse point refused' }",
	"$s = if ($item.PSIsContainer) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }",
	"$flags = if ($item.PSIsContainer) { 'OICI' } else { '' }",
	"$s.SetSecurityDescriptorSddlForm(('O:' + $sid.Value + 'D:P(A;' + $flags + ';FA;;;' + $sid.Value + ')'))",
	"Set-Acl -LiteralPath $p -AclObject $s",
	"$actual = Get-Acl -LiteralPath $p",
	"$rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))",
	"if (-not $actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1) { throw 'Owner-only ACL verification failed' }",
	"if ($rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl) { throw 'Owner-only ACL verification failed' }",
	"} catch { $failed = $true } }",
	"if ($failed) { exit 1 }; exit 0",
].join("; ");

type CapturePath = { path: string; directory: boolean };

/** Restrict every path to the current user. Continues past a failing path, then throws. */
export async function protectCapturePaths(paths: CapturePath[]): Promise<void> {
	if (process.platform !== "win32") {
		const results = await Promise.allSettled(
			paths.map(({ path, directory }) => chmod(path, directory ? 0o700 : 0o600)),
		);
		if (results.some((result) => result.status === "rejected")) {
			throw new Error("Legacy capture permission enforcement failed");
		}
		return;
	}
	const child = Bun.spawn(
		[
			win32.join(
				process.env.SystemRoot ?? "C:\\Windows",
				"System32",
				"WindowsPowerShell",
				"v1.0",
				"powershell.exe",
			),
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			OWNER_ONLY_SCRIPT,
		],
		{
			stdin: new Blob([JSON.stringify(paths)]),
			stdout: "ignore",
			stderr: "ignore",
			timeout: 10_000,
		},
	);
	if ((await child.exited) !== 0) throw new Error("Legacy capture ACL enforcement failed");
}

/** Cleanup-only access to old private captures. Never publishes or creates one. */
export function legacyCaptureStore(
	dir: string,
	protect?: (path: string, directory: boolean) => Promise<void>,
	warn: () => void = () => {},
	protectBatch: (paths: CapturePath[]) => Promise<void> = protectCapturePaths,
): RefusalCaptureStore {
	const reportFailure = () => {
		try {
			warn();
		} catch {
			/* Diagnostics cannot interrupt cleanup. */
		}
	};
	const protectOrWarn = async (paths: CapturePath[]) => {
		if (protect) {
			for (const { path, directory } of paths) {
				try {
					await protect(path, directory);
				} catch {
					reportFailure();
				}
			}
		} else {
			try {
				await protectBatch(paths);
			} catch {
				reportFailure();
			}
		}
	};
	return {
		async write() {
			throw new Error("Legacy captures are read-only");
		},
		async list() {
			let stat: Awaited<ReturnType<typeof lstat>>;
			try {
				stat = await lstat(dir);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			if (!stat.isDirectory() || stat.isSymbolicLink())
				throw new Error("Unsafe legacy capture directory");
			const paths: CapturePath[] = [{ path: dir, directory: true }];
			const names: string[] = [];
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				if (!/^\d{13}-[A-Za-z0-9-]+\.(body|json)$/.test(entry.name)) continue;
				const path = join(dir, entry.name);
				// Never read a body, and never follow links outside the private directory.
				if (!entry.isFile() || entry.isSymbolicLink()) continue;
				paths.push({ path, directory: false });
				names.push(entry.name);
			}
			await protectOrWarn(paths);
			return names;
		},
		async remove(names) {
			for (const name of names) {
				if (!/^\d{13}-[A-Za-z0-9-]+\.(body|json)$/.test(name))
					throw new Error("Invalid legacy capture name");
				try {
					await rm(join(dir, name), { force: true });
				} catch {
					reportFailure();
				}
			}
		},
	};
}
