import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { authenticator } from "otplib";
import { AuthnPrismaService } from "@/infra/trust-prisma.service";
import { randomToken, sha256 } from "@/common/crypto.util";
import { decryptMfaSecret, encryptMfaSecret, MfaDecryptError, type MfaKeys } from "./mfa-crypto";
import { TotpFailureLimiter } from "./totp-failure-limiter";

/** Columns of User the authentication service reads (column-level SELECT, migration 20261201090000). */
const MFA_USER_SELECT = {
  id: true,
  email: true,
  status: true,
  deletedAt: true,
  mfaEnabled: true,
  mfaSecretEnc: true,
} as const;

export interface MfaServiceOptions {
  keys: MfaKeys;
  issuer: string;
}

/**
 * TOTP MFA + one-time recovery codes — authentication service only (ADR-0025
 * I5/I6). Runs as telvyn_authn (the only runtime identity that may change MFA
 * state, guard AZ010/AZ011). TOTP secrets are encrypted with MFA_ENCRYPTION_KEY
 * (`m1:` envelope); legacy ciphertext is accepted only during the migration
 * window and re-encrypted after the next successful proof.
 *
 * Every authenticator proof passes the per-user failure limit and the TOTP
 * replay guard (a time step is accepted at most once, strictly increasing).
 * User reads use explicit column selects (credential columns other than the
 * TOTP secret are not readable by telvyn_authn).
 */
@Injectable()
export class MfaService {
  private readonly logger = new Logger("Mfa");

  constructor(
    private readonly prisma: AuthnPrismaService,
    private readonly options: MfaServiceOptions,
    private readonly limiter: TotpFailureLimiter = new TotpFailureLimiter(),
  ) {
    authenticator.options = { window: 1 };
  }

  /** Begin enrollment: store an encrypted pending secret. Refused while MFA is enabled. */
  async enroll(userId: string): Promise<{ otpauthUri: string }> {
    const user = await this.activeUser(userId);
    if (user.mfaEnabled) throw new ConflictException("MFA is already enabled; disable it before enrolling again");
    const secret = authenticator.generateSecret();
    // Conditional on MFA still being disabled (no race with a concurrent enable).
    const updated = await this.prisma.user.updateMany({
      where: { id: userId, mfaEnabled: false },
      data: { mfaSecretEnc: encryptMfaSecret(secret, this.options.keys.current), mfaEnabled: false },
    });
    if (updated.count !== 1) throw new ConflictException("MFA is already enabled; disable it before enrolling again");
    return { otpauthUri: authenticator.keyuri(user.email, this.options.issuer, secret) };
  }

  /** Prove a code against the pending secret → enable MFA, issue recovery codes (returned once). */
  async enable(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const user = await this.activeUser(userId);
    if (!user.mfaSecretEnc) throw new BadRequestException("No MFA enrollment in progress");
    if (user.mfaEnabled) throw new BadRequestException("MFA is already enabled");
    if (!(await this.acceptTotp(userId, user.mfaSecretEnc, code))) throw new BadRequestException("Invalid code");

    const recoveryCodes = Array.from({ length: 8 }, () => randomToken(10));
    await this.prisma.$transaction([
      this.prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.prisma.mfaRecoveryCode.createMany({ data: recoveryCodes.map((c) => ({ userId, codeHash: sha256(c) })) }),
      this.prisma.user.updateMany({ where: { id: userId, mfaEnabled: false }, data: { mfaEnabled: true } }),
    ]);
    return { recoveryCodes };
  }

  /** Disable MFA after proving a TOTP or recovery code (the password is checked by the general API). */
  async disable(userId: string, code: string): Promise<boolean> {
    if (!(await this.verifyCode(userId, code))) return false;
    await this.prisma.$transaction([
      this.prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.prisma.user.updateMany({ where: { id: userId }, data: { mfaEnabled: false, mfaSecretEnc: null } }),
    ]);
    return true;
  }

  /** Verify a TOTP code or consume a recovery code (login and MFA disable only — never step-up). */
  async verifyCode(userId: string, code: string): Promise<boolean> {
    const user = await this.findUser(userId);
    if (!user || !user.mfaEnabled || !user.mfaSecretEnc) return false;

    if (/^\d{6}$/.test(code)) return this.acceptTotp(userId, user.mfaSecretEnc, code);

    if (!this.limiter.allowed(userId)) return false;
    // Recovery code path — single-use, atomically consumed.
    const consumed = await this.prisma.mfaRecoveryCode.updateMany({
      where: { userId, codeHash: sha256(code), usedAt: null },
      data: { usedAt: new Date() },
    });
    if (consumed.count === 1) {
      this.limiter.recordSuccess(userId);
      return true;
    }
    this.limiter.recordFailure(userId);
    return false;
  }

  /** Verify a TOTP code ONLY (no recovery-code fallback) — financial step-up (BA-15). */
  async verifyTotpOnly(userId: string, code: string): Promise<boolean> {
    if (!/^\d{6}$/.test(code)) return false;
    const user = await this.findUser(userId);
    if (!user || !user.mfaEnabled || !user.mfaSecretEnc) return false;
    return this.acceptTotp(userId, user.mfaSecretEnc, code);
  }

  private async findUser(userId: string) {
    return this.prisma.user.findUnique({ where: { id: userId }, select: MFA_USER_SELECT });
  }

  private async activeUser(userId: string) {
    const user = await this.findUser(userId);
    if (!user || user.deletedAt || user.status !== "ACTIVE") throw new NotFoundException("User not found");
    return user;
  }

  /**
   * TOTP replay guard (ADR-0022 Amendment 5 BA-15) + per-user failure limit. A
   * code is accepted only if its time step is STRICTLY greater than the stored
   * last-accepted step, recorded by one conditional UPDATE (two concurrent
   * presentations cannot both succeed). A legacy ciphertext is re-encrypted with
   * the MFA key after a successful proof (conditional on it being unchanged).
   */
  private async acceptTotp(userId: string, secretEnc: string, code: string): Promise<boolean> {
    if (!this.limiter.allowed(userId)) return false;
    let decrypted: { secret: string; legacy: boolean };
    try {
      decrypted = decryptMfaSecret(secretEnc, this.options.keys);
    } catch (e) {
      if (e instanceof MfaDecryptError) {
        this.logger.warn("an MFA secret could not be decrypted (legacy key absent or ciphertext invalid)");
        this.limiter.recordFailure(userId);
        return false;
      }
      throw e;
    }
    const step = matchTotpStep(decrypted.secret, code);
    if (step === null) {
      this.limiter.recordFailure(userId);
      return false;
    }
    const claimed = await this.prisma.user.updateMany({
      where: { id: userId, OR: [{ mfaLastTotpStep: null }, { mfaLastTotpStep: { lt: step } }] },
      data: { mfaLastTotpStep: step },
    });
    if (claimed.count !== 1) {
      this.limiter.recordFailure(userId);
      return false;
    }
    this.limiter.recordSuccess(userId);
    if (decrypted.legacy) {
      await this.prisma.user.updateMany({
        where: { id: userId, mfaSecretEnc: secretEnc },
        data: { mfaSecretEnc: encryptMfaSecret(decrypted.secret, this.options.keys.current) },
      });
    }
    return true;
  }
}

/** The absolute TOTP time step the code matches (within the ±1 window), or null. */
function matchTotpStep(secret: string, code: string): number | null {
  try {
    // One fixed epoch for both the check and the step arithmetic (no boundary skew).
    const epoch = Date.now();
    const checker = authenticator.clone({ epoch });
    const delta = checker.checkDelta(code, secret);
    if (delta === null) return null;
    const stepSeconds = checker.allOptions().step ?? 30;
    return Math.floor(epoch / 1000 / stepSeconds) + delta;
  } catch {
    return null;
  }
}
