/**
 * Which secret belongs to which process (ADR-0025 I1/I2). Each process refuses to
 * start when a secret of another process is present in its environment.
 */
export const API_SECRET_NAMES = [
  "DATABASE_URL",
  "REDIS_URL",
  "JWT_ACCESS_SECRET",
  "APP_ENCRYPTION_KEY",
  "API_CALLER_SIGNING_KEY",
] as const;

export const AUTHN_SECRET_NAMES = [
  "AUTHN_DATABASE_URL",
  "MFA_ENCRYPTION_KEY",
  "MFA_LEGACY_DECRYPTION_KEY",
  "ATTESTATION_SIGNING_KEY",
] as const;

export const FINANCE_SECRET_NAMES = ["FINANCE_DATABASE_URL"] as const;

/**
 * Credentials no runtime process may hold: the schema owner / migration
 * identity and the E2E fixture owner. Deploy tooling and the test harness use
 * them; a runtime that receives one refuses to start.
 */
const NON_RUNTIME_SECRETS = ["MIGRATOR_DATABASE_URL", "E2E_FIXTURE_DATABASE_URL"] as const;

/** Secrets the general API must never hold. */
export const API_FOREIGN_SECRETS: readonly string[] = [
  "AUTHN_DATABASE_URL",
  "FINANCE_DATABASE_URL",
  "MFA_ENCRYPTION_KEY",
  "MFA_LEGACY_DECRYPTION_KEY",
  "ATTESTATION_SIGNING_KEY",
  ...NON_RUNTIME_SECRETS,
];

/** Secrets the authentication service must never hold. */
export const AUTHN_FOREIGN_SECRETS: readonly string[] = [
  "DATABASE_URL",
  "FINANCE_DATABASE_URL",
  "REDIS_URL",
  "JWT_ACCESS_SECRET",
  "APP_ENCRYPTION_KEY",
  "API_CALLER_SIGNING_KEY",
  ...NON_RUNTIME_SECRETS,
];

/** Secrets the financial service must never hold. */
export const FINANCE_FOREIGN_SECRETS: readonly string[] = [
  "DATABASE_URL",
  "AUTHN_DATABASE_URL",
  "REDIS_URL",
  "JWT_ACCESS_SECRET",
  "APP_ENCRYPTION_KEY",
  "API_CALLER_SIGNING_KEY",
  "MFA_ENCRYPTION_KEY",
  "MFA_LEGACY_DECRYPTION_KEY",
  "ATTESTATION_SIGNING_KEY",
  ...NON_RUNTIME_SECRETS,
];
