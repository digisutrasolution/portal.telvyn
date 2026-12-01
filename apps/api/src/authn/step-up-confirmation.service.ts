import { createHmac, hkdfSync, randomInt, timingSafeEqual } from "node:crypto";
import type { Currency, Prisma } from "@prisma/client";
import { AuthnPrismaService } from "@/infra/trust-prisma.service";
import { normalizeOperationDetails, OperationDetailsError, operationDigest } from "@/common/operation-digest";
import { StepUpError, type StepUpBinding } from "@/common/step-up";
import {
  CONFIRMATION_MAX_ATTEMPTS,
  CONFIRMATION_RATE_LIMIT,
  CONFIRMATION_RATE_WINDOW_SECONDS,
  CONFIRMATION_REQUIRED_PURPOSES,
  CONFIRMATION_TTL_SECONDS,
  FUNDING_APPROVE_OPERATION,
  FUNDING_REQUEST_OPERATION,
  currencyMinorDigits,
  type ConfirmationStarted,
} from "@/billing/prepaid-funding.contract";

/** HKDF info for the confirmation MAC key (ADR-0026 F9) — never reused for anything else. */
export const CONFIRMATION_MAC_INFO = "telvyn/step-up-confirmation/v1";

/** The confirmation MAC key: HKDF-SHA256(MFA_ENCRYPTION_KEY, info) — held only by the authentication service. */
export function deriveConfirmationMacKey(mfaEncryptionKeyB64: string): Buffer {
  const ikm = Buffer.from(mfaEncryptionKeyB64, "base64");
  if (ikm.length !== 32) throw new Error("MFA key must be 32 bytes");
  return Buffer.from(hkdfSync("sha256", ikm, Buffer.alloc(0), CONFIRMATION_MAC_INFO, 32));
}

/** codeMac = HMAC-SHA256(key, "<confirmationId>:<code>") hex. */
export function confirmationCodeMac(key: Buffer, confirmationId: string, code: string): string {
  return createHmac("sha256", key).update(`${confirmationId.toLowerCase()}:${code}`, "utf8").digest("hex");
}

/** 8 decimal digits from the OS CSPRNG (uniform; randomInt uses rejection sampling). */
export function generateConfirmationCode(): string {
  return String(randomInt(0, 100_000_000)).padStart(8, "0");
}

/** "a***@example.com" — enough for the user to recognise the destination, never the full address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** Thrown when a user starts too many confirmations (the general API answers 429). */
export class ConfirmationRateLimited extends Error {
  constructor() {
    super("too many confirmations");
    this.name = "ConfirmationRateLimited";
  }
}

type ViewRow = {
  billing_account_id: string;
  tenant_id: string;
  tenant_name: string;
  account_number: string;
  account_currency: Currency;
  account_mode: string;
  account_status: string;
  request_id: string | null;
  request_status: string | null;
  amount_minor: bigint | null;
  bank_reference: string | null;
  value_date: Date | null;
  details_hash: string | null;
  request_expires_at: Date | null;
};

/** The facts the message states — always read from the database, never from the request. */
interface RenderedOperation {
  heading: string;
  lines: Array<[string, string]>;
}

// eslint-disable-next-line no-control-regex
const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200);

function formatAmount(amountMinor: bigint, currency: Currency): string {
  const digits = currencyMinorDigits(currency);
  if (digits === 0) return `${amountMinor.toString()} ${currency}`;
  const s = amountMinor.toString().padStart(digits + 1, "0");
  const units = s.slice(0, -digits).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${units}.${s.slice(-digits)} ${currency}`;
}

const isoDate = (d: Date) => new Date(d).toISOString().slice(0, 10);

/**
 * Out-of-band transaction confirmation — authentication service only (ADR-0026 F9,
 * RR-TXSIG-001). For the money-moving purposes a TOTP code is not enough: the
 * user must also enter a code that was delivered TOGETHER WITH the operation's
 * real details (read here from the database) over a channel the general API can
 * neither read (no privilege on StepUpConfirmation / AuthnMessageOutbox) nor
 * redirect (an email change revokes every financial assignment, EMAIL_CHANGED).
 *
 * Only the HMAC of the code is stored in StepUpConfirmation; the queued message carries the code
 * until delivery, when the outbox guard redacts it (SC006 path, ADR-0026 F9). A confirmation lives 300 s, allows 5
 * attempts, is superseded by a newer one for the same user and purpose, and is
 * confirmed at most once — in the SAME transaction that inserts the grant (the
 * database refuses the grant otherwise, SG005).
 */
export class StepUpConfirmationService {
  constructor(
    private readonly prisma: AuthnPrismaService,
    private readonly macKey: Buffer,
  ) {}

  /** Start a confirmation: render from the database, queue the message, return the id (never the code). */
  async begin(binding: StepUpBinding, operation: unknown, eligible: (b: StepUpBinding) => Promise<boolean>): Promise<ConfirmationStarted> {
    if (!CONFIRMATION_REQUIRED_PURPOSES.has(binding.purpose)) throw new StepUpError("invalid_purpose");
    let od: string;
    let details: Record<string, unknown>;
    try {
      details = normalizeOperationDetails(binding.purpose, operation);
      od = operationDigest(binding.purpose, operation);
    } catch (e) {
      if (e instanceof OperationDetailsError) throw new StepUpError("invalid_operation");
      throw e;
    }
    if (!(await eligible(binding))) throw new StepUpError("not_eligible");

    const rendered = await this.render(binding, details);
    if (!rendered) throw new StepUpError("invalid_operation");

    // 13-3C-V (TXSIG-DELIVERY-001): only the actor's own VERIFIED address receives a code;
    // the delivery worker re-checks that it is still current and verified when it sends.
    const users = await this.prisma.$queryRaw<Array<{ email: string }>>`
      SELECT "email" FROM "User" WHERE "id" = ${binding.userId}::uuid AND "deletedAt" IS NULL AND "status" = 'ACTIVE'
         AND "emailVerifiedAt" IS NOT NULL`;
    const email = users[0]?.email;
    if (!email) throw new StepUpError("not_eligible");

    const code = generateConfirmationCode();
    const started = await this.prisma.$transaction(async (tx) => {
      // Serialize per user so the rate limit and supersede cannot be raced.
      await tx.$queryRaw`
        SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended('step-up-confirmation:' || ${binding.userId}::text, 0))) l`;
      const recent = await tx.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM "StepUpConfirmation"
         WHERE "userId" = ${binding.userId}::uuid
           AND "createdAt" > now() - make_interval(secs => ${CONFIRMATION_RATE_WINDOW_SECONDS})`;
      if (Number(recent[0]?.n ?? 0) >= CONFIRMATION_RATE_LIMIT) throw new ConfirmationRateLimited();

      await tx.$executeRaw`
        UPDATE "StepUpConfirmation" SET "supersededAt" = now()
         WHERE "userId" = ${binding.userId}::uuid AND "purpose" = ${binding.purpose}
           AND "confirmedAt" IS NULL AND "supersededAt" IS NULL`;

      const ids = await tx.$queryRaw<Array<{ id: string }>>`SELECT uuidv7()::text AS id`;
      const id = ids[0]!.id;
      const rows = await tx.$queryRaw<Array<{ expiresAt: Date }>>`
        INSERT INTO "StepUpConfirmation" ("id", "userId", "sessionId", "tenantId", "purpose", "operationDigest", "codeMac", "expiresAt")
        VALUES (${id}::uuid, ${binding.userId}::uuid, ${binding.sessionId}::uuid, ${binding.tenantId}::uuid, ${binding.purpose},
                ${od}, ${confirmationCodeMac(this.macKey, id, code)}, now() + make_interval(secs => ${CONFIRMATION_TTL_SECONDS}))
        RETURNING "expiresAt"`;
      const expiresAt = new Date(rows[0]!.expiresAt);
      const message = this.message(rendered, code, expiresAt);
      await tx.$executeRaw`
        INSERT INTO "AuthnMessageOutbox" ("userId", "confirmationId", "channel", "toAddress", "subject", "body")
        VALUES (${binding.userId}::uuid, ${id}::uuid, 'EMAIL', ${email}, ${message.subject}, ${message.body})`;
      return { confirmationId: id, expiresAt };
    });
    return {
      confirmationId: started.confirmationId,
      expiresAt: started.expiresAt.toISOString(),
      channel: "EMAIL",
      destinationHint: maskEmail(email),
    };
  }

  /**
   * Check `code` for the confirmation bound to this binding + digest. The attempt is RESERVED
   * atomically before the comparison (one committed UPDATE ... attempts + 1 ... RETURNING), so
   * concurrent guesses can never exceed 5 comparisons; a reserved attempt is never refunded.
   * Returns true when the code is correct; the caller then confirms the confirmation with
   * `confirmInTx` in the grant's transaction.
   */
  async verify(binding: StepUpBinding, od: string, confirmationId: string, code: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ codeMac: string }>>`
      UPDATE "StepUpConfirmation" SET "attempts" = "attempts" + 1
       WHERE "id" = ${confirmationId}::uuid AND "userId" = ${binding.userId}::uuid
         AND "sessionId" = ${binding.sessionId}::uuid AND "tenantId" = ${binding.tenantId}::uuid
         AND "purpose" = ${binding.purpose} AND "operationDigest" = ${od}
         AND "confirmedAt" IS NULL AND "supersededAt" IS NULL AND "expiresAt" > now()
         AND "attempts" < ${CONFIRMATION_MAX_ATTEMPTS}
      RETURNING "codeMac"`;
    const row = rows[0];
    if (!row) return false;
    const expected = Buffer.from(row.codeMac, "hex");
    const presented = Buffer.from(confirmationCodeMac(this.macKey, confirmationId, code), "hex");
    return expected.length === presented.length && timingSafeEqual(expected, presented);
  }

  /** Confirm (confirmedAt; the attempt was reserved by `verify`) inside the grant's transaction; false when no longer open. */
  async confirmInTx(tx: Prisma.TransactionClient, confirmationId: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "StepUpConfirmation" SET "confirmedAt" = now()
       WHERE "id" = ${confirmationId}::uuid AND "confirmedAt" IS NULL AND "supersededAt" IS NULL
         AND "attempts" >= 1 AND "expiresAt" > now()`;
    return n === 1;
  }

  /**
   * Render from the database. The view returns nothing unless the ACTOR (user + tenant of the
   * binding) is an active MFA platform member holding an ACTIVE billing.funding.manual assignment,
   * so no other user learns anything about an account or a request from this endpoint.
   */
  private async render(binding: StepUpBinding, details: Record<string, unknown>): Promise<RenderedOperation | null> {
    const purpose = binding.purpose;
    if (purpose === FUNDING_REQUEST_OPERATION) {
      const rows = await this.prisma.$queryRaw<ViewRow[]>`
        SELECT * FROM billing.funding_confirmation_view(${binding.userId}::uuid, ${binding.tenantId}::uuid, ${details.billingAccountId as string}::uuid, NULL::uuid)`;
      const v = rows[0];
      if (!v || v.account_mode !== "PREPAID" || v.account_currency !== details.currency) return null;
      return {
        heading: "Record a verified bank transfer (funding request)",
        lines: [
          ["Customer", printable(v.tenant_name)],
          ["Billing account", v.account_number],
          ["Amount", formatAmount(BigInt(details.amountMinor as string), v.account_currency)],
          ["Bank reference", details.bankReference as string],
          ["Value date", details.valueDate as string],
        ],
      };
    }
    if (purpose === FUNDING_APPROVE_OPERATION) {
      const rows = await this.prisma.$queryRaw<ViewRow[]>`
        SELECT * FROM billing.funding_confirmation_view(${binding.userId}::uuid, ${binding.tenantId}::uuid, NULL::uuid, ${details.requestId as string}::uuid)`;
      const v = rows[0];
      if (!v || v.request_status !== "PENDING" || v.details_hash !== details.expectedDetailsHash) return null;
      if (v.amount_minor === null || !v.bank_reference || !v.value_date) return null;
      return {
        heading: "APPROVE a funding request — this posts money to the customer's prepaid balance",
        lines: [
          ["Customer", printable(v.tenant_name)],
          ["Billing account", v.account_number],
          ["Amount", formatAmount(BigInt(v.amount_minor), v.account_currency)],
          ["Bank reference", v.bank_reference],
          ["Value date", isoDate(v.value_date)],
          ["Request", v.request_id ?? ""],
        ],
      };
    }
    return null;
  }

  private message(r: RenderedOperation, code: string, expiresAt: Date): { subject: string; body: string } {
    const body = [
      r.heading,
      "",
      ...r.lines.map(([k, v]) => `${k}: ${v}`),
      "",
      `Confirmation code: ${code}`,
      `Valid until: ${expiresAt.toISOString()} (5 minutes, single use).`,
      "",
      "Enter this code together with your authenticator code ONLY if every detail above is what you intend.",
      "If you did not start this action, do not enter the code and report it to the security team.",
    ].join("\n");
    return { subject: "Telvyn: confirm a funding action", body };
  }
}
