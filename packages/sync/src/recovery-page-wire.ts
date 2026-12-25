import type { RecoveryObligation } from "./recovery-obligation.js";

export const RECOVERY_TRANSFER_BODY_BYTES = 1_048_576;
export const RECOVERY_PAGE_PACE_MS = 125;
export const RECOVERY_PAGE_DEADLINE_MS = 10_000;

export type RecoveryPageRequest = RecoveryObligation & {
	kind: "recovery-page-request";
	sequence: number;
};

export const RECOVERY_PAGE_FAILURES = [
	"busy",
	"stale-gap",
	"invalid-sequence",
	"not-admitted",
	"row-too-large",
	"invalid-row-image",
	"schema-mismatch",
	"read-failed",
] as const;
export type RecoveryPageFailure = (typeof RECOVERY_PAGE_FAILURES)[number];

export type RecoveryPageReply = RecoveryObligation & {
	kind: "recovery-page-reply";
	sequence: number;
} & ({ status: "page"; page: unknown } | { status: RecoveryPageFailure });
