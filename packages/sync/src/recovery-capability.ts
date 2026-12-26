// The upgrade hint selects response framing; it is not capability evidence.
export const RECOVERY_CAPABILITY = "change-log-recovery-v1";
export const RECOVERY_UPGRADE_PARAM = "sync_capability";
export const RECOVERY_NOTICE_CAPABILITY = "change-log-recovery-notice-v1";
export const RECOVERY_NOTICE_UPGRADE_PARAM = "sync_recovery_notice";

export const RECOVERY_PAGE_CAPABILITY = "change-log-recovery-page-v1";
export const RECOVERY_PAGE_UPGRADE_PARAM = "sync_recovery_page";

export const RECOVERY_PROOF_CAPABILITY = "change-log-recovery-proof-v1";
export const RECOVERY_PROOF_UPGRADE_PARAM = "sync_recovery_proof";

export type RecoveryCapability =
	| typeof RECOVERY_CAPABILITY
	| typeof RECOVERY_NOTICE_CAPABILITY
	| typeof RECOVERY_PAGE_CAPABILITY
	| typeof RECOVERY_PROOF_CAPABILITY;
