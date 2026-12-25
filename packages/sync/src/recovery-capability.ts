// The upgrade hint selects response framing; it is not capability evidence.
export const RECOVERY_CAPABILITY = "change-log-recovery-v1";
export const RECOVERY_UPGRADE_PARAM = "sync_capability";
export const RECOVERY_NOTICE_CAPABILITY = "change-log-recovery-notice-v1";
export const RECOVERY_NOTICE_UPGRADE_PARAM = "sync_recovery_notice";

export type RecoveryCapability = typeof RECOVERY_CAPABILITY | typeof RECOVERY_NOTICE_CAPABILITY;
