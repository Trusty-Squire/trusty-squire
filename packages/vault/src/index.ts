export type {
  CredentialRecord,
  CredentialStore,
  CredentialType,
  VaultAuditEventInput,
  VaultAuditAttribution,
  VaultAuditListOptions,
  VaultAuditPayload,
  VaultAuditRecord,
  VaultProxyDailyTotal,
  VaultAuditStore,
  VaultAuditType,
  VaultRequester,
} from "./types.js";

export {
  VAULT_AUDIT_TYPES,
  attributedVaultAuditPayload,
  unattributedVaultAuditAttribution,
} from "./types.js";
export { CredentialConcurrentModificationError, CredentialSlotConflictError } from "./types.js";

export {
  CredentialVault,
  VAULT_REVEAL_PURPOSE,
  coerceFieldMap,
  proxyErrorClass,
  hostAllowedByCredential,
  isRegistrableDomain,
  deriveRegistrableOrigin,
  normalizeCredentialHosts,
  normalizeCredentialLabel,
  CredentialAlreadyExistsError,
  CredentialNotFoundError,
  CredentialFieldsChangedError,
  FieldExistsError,
  StaleAssertionError,
  VaultRateLimitError,
  AllowlistViolationError,
  RestoreConflictError,
  CAPTURE_CREATION_DIGEST_KEY,
  DEFAULT_LABEL,
  MAX_CREDENTIAL_LABEL_LENGTH,
  type CredentialVaultDeps,
  type VaultEntry,
  type VaultStoreInput,
  type RotateResult,
  type VaultHealthResult,
  type VaultAccountExport,
  type VaultCredentialExport,
  type DeviceAssertion,
  type ProxyHttpTemplate,
  type ProxyBodyOutcome,
  type ProxyResponse,
  type ProxyExecutor,
} from "./credential-vault.js";

export { KNOWN_SERVICE_HOSTS, deriveAllowedHosts } from "./service-hosts.js";

export { type KMSClient, LocalKMS, LocalKMSConfigError } from "./kms-client.js";

export {
  EncryptionError,
  aadForDek,
  aadForValue,
  decryptAesGcm,
  encryptAesGcm,
  generateKey,
} from "./encryption.js";

export {
  InMemoryCredentialStore,
  InMemoryVaultAuditStore,
  type InMemoryAuditEvent,
} from "./in-memory-stores.js";

export { decryptCard, encryptCard, type E2EBlob } from "./e2e.js";

export {
  TOTP_FIELD_NAMES,
  decodeBase32,
  generateTotp,
  generateTotpCode,
  hasTotpField,
  isTotpFieldName,
  parseTotpConfig,
  validateTotpSecret,
  type GeneratedTotp,
  type ParsedTotpConfig,
  type TotpAlgorithm,
  type TotpFieldName,
  type TotpValidationResult,
} from "./totp.js";
