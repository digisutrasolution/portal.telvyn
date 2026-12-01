import type { Prisma } from "@prisma/client";

/**
 * The User columns the general runtime (telvyn_app) may read (ADR-0025 I8;
 * migration 20261201090200). The TOTP material — "mfaSecretEnc" and
 * "mfaLastTotpStep" — belongs to the authentication service alone: telvyn_app
 * holds no SELECT on it, so every general-API read of "User" must name its
 * columns (Prisma's default "all scalars" select, and the RETURNING of an
 * update without `select`, would be refused with 42501).
 */
export const GENERAL_USER_SELECT = {
  id: true,
  tenantId: true,
  email: true,
  passwordHash: true,
  fullName: true,
  status: true,
  emailVerifiedAt: true,
  mfaEnabled: true,
  failedLogins: true,
  lockedUntil: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
} as const satisfies Prisma.UserSelect;

/** Minimal RETURNING for a general-runtime write to "User". */
export const USER_ID_ONLY = { id: true } as const satisfies Prisma.UserSelect;
