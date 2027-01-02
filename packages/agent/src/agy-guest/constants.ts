/**
 * Per-release declarations of the Antigravity harness guest
 * (2026-12-29-antigravity-external-turns.md R-ET43, R-ET49, R-ET51, R-ET53, R-ET56).
 */
import type { UnkernelNetworkPolicy } from "@bound/sandbox";

/** Memory one harness of the pinned `agy` needs to start, in MiB (R-ET53). */
export const AGY_HARNESS_MEMORY_MIB = 256;
/** Memory the guest system keeps for itself, in MiB. */
export const AGY_GUEST_OVERHEAD_MIB = 512;
/** Default guest memory: the guest system and four harnesses (R-ET51). */
export const AGY_DEFAULT_GUEST_MEMORY_MIB = AGY_GUEST_OVERHEAD_MIB + 4 * AGY_HARNESS_MEMORY_MIB;

/** How long a harness may sit without an open prompt or a running command (R-ET49). */
export const AGY_HARNESS_IDLE_MS = 10 * 60_000;
/** How long a turn waits for guest memory before it fails (R-ET56). */
export const AGY_MEMORY_WAIT_MS = 60_000;

/** Vendor hosts the harness needs for sign-in and model requests, by exact name (R-ET43). */
export const AGY_VENDOR_HOSTS: readonly string[] = [
	"accounts.google.com",
	"oauth2.googleapis.com",
	"www.googleapis.com",
	"cloudcode-pa.googleapis.com",
	"daily-cloudcode-pa.googleapis.com",
	"antigravity.google",
];

/** The `bms_bash` policy of this host plus the vendor hosts (R-ET43). */
export function agyGuestNetworkPolicy(bmsBash: UnkernelNetworkPolicy): UnkernelNetworkPolicy {
	if (bmsBash === "allow") return "allow";
	const base = bmsBash === "deny" ? [] : bmsBash.allowedHosts;
	return { allowedHosts: [...new Set([...base, ...AGY_VENDOR_HOSTS])] };
}
