export {
  APPLE_COREDATA_EPOCH_MS,
  extractOtpFromMessageText,
  extractTextFromAttributedBody,
  normalizeAppleCoreDataTimestampMs,
  resolveMessageText,
  toAppleCoreDataNanoseconds,
  toAppleCoreDataSeconds,
  type ExtractedOtp,
} from "./code-extractor.js";
export { InMemoryOtpLedger, SqliteOtpLedger, hashOtpCode } from "./ledger.js";
export {
  MACOS_MESSAGES_OTP_ACCOUNT_ID_ENV,
  MACOS_MESSAGES_OTP_ACCOUNT_IDENTIFIERS_ENV,
  MACOS_MESSAGES_OTP_DB_PATH_ENV,
  MACOS_MESSAGES_OTP_OPT_IN_ENV,
  MACOS_MESSAGES_OTP_TRUSTED_SENDERS_ENV,
  MacOsMessagesOtpHelper,
  defaultMacOsMessagesDbPath,
  isMacOsMessagesOtpEnvEnabled,
  isMessagesPermissionError,
  isSqliteBusyError,
  parseTrustedSenderOriginsEnv,
} from "./macos-messages.js";
export {
  MacOsMessagesOtpError,
  type AmbiguousOtpCandidate,
  type BrokerApprovedOtpSelection,
  type MacOsMessagesOtpConfig,
  type MacOsMessagesOtpErrorCode,
  type MacOsMessagesOtpMatch,
  type MacOsMessagesOtpRequest,
  type OtpConsumptionLedger,
  type OtpConsumptionRecord,
  type OtpLedgerClaimInput,
  type OtpLedgerEntryStatus,
} from "./types.js";
