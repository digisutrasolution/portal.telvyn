import type { OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { AuthnPrismaService } from "@/infra/trust-prisma.service";

/**
 * One message handed to a transport. `messageId` is the AuthnMessageOutbox id — a
 * transport may use it as its own idempotency key so a retried delivery of the SAME
 * message is recognisable downstream. A retry never carries a new code: the code is
 * fixed when the confirmation is created (ADR-0026 F9).
 */
export interface AuthnMailMessage {
  messageId: string;
  to: string;
  subject: string;
  body: string;
}

/**
 * Delivery transport of the authentication trust domain (TXSIG-DELIVERY-001). Only the
 * authentication service process holds one; the general API never sees a message.
 * `send` resolves once the transport accepted the message and rejects otherwise. It
 * must honour `signal` (the delivery timeout).
 */
export interface AuthnMailTransport {
  readonly name: string;
  send(message: AuthnMailMessage, signal: AbortSignal): Promise<void>;
}

/** Minimal logger seam (Nest's Logger satisfies it). Never receives a message body. */
export interface DeliveryLogger {
  log(message: string): void;
  warn(message: string): void;
}

export interface DeliveryOptions {
  /** Messages per run. */
  batchSize: number;
  /** Per-message transport timeout. */
  sendTimeoutMs: number;
  /** A confirmation closer than this to its expiry is not sent (the user could not use it). */
  minRemainingSeconds: number;
  /** Interval of the background loop (sweep always; delivery only with a transport). */
  intervalMs: number;
}

export const DEFAULT_DELIVERY_OPTIONS: DeliveryOptions = {
  batchSize: 20,
  sendTimeoutMs: 10_000,
  minRemainingSeconds: 15,
  intervalMs: 15_000,
};

export interface DeliveryRun {
  sent: number;
  failed: number;
}

export interface SweepRun {
  /** Unsent messages whose code can no longer be used: code line redacted. */
  redacted: number;
  /** Messages past the 30-day retention: body purged by the outbox guard. */
  purged: number;
}

/** A pending message's code line; mirrors the outbox guard's redaction pattern. */
const CODE_LINE = "(^|\\n)Confirmation code: [0-9]{8}(\\n|$)";

class DeliveryTimeout extends Error {
  constructor() {
    super("delivery timed out");
    this.name = "DeliveryTimeout";
  }
}

/**
 * Authentication-domain delivery of AuthnMessageOutbox (TXSIG-DELIVERY-001, ADR-0026 F9).
 * Runs ONLY in the authentication service, as telvyn_authn — the general API has no
 * privilege on the outbox, so it can neither read a pending code nor change a recipient.
 *
 * deliverDue(): one message per transaction. The row is locked FOR UPDATE SKIP LOCKED
 * (two workers never send the same message concurrently) and is selected only while
 *   - its confirmation is still usable (not confirmed, not superseded, at least
 *     `minRemainingSeconds` before expiry) — a delayed message is never sent late;
 *   - the recipient is still the actor's CURRENT, VERIFIED, ACTIVE address — an email
 *     change after the confirmation started (which also revokes the actor's financial
 *     assignments, EMAIL_CHANGED) stops delivery;
 *   - the body still carries its code (not redacted).
 * After the transport accepts, `sentAt` is stamped in the same transaction; the outbox
 * guard then redacts the code line. A transport failure or timeout rolls the transaction
 * back: the message stays pending and is retried on a later run until its confirmation
 * expires. A crash between acceptance and commit can deliver the SAME message twice —
 * same code, same single confirmation; never a second valid code.
 *
 * sweep(): redacts the code of every unsent message that can no longer be delivered
 * (confirmation expired / superseded / confirmed, recipient changed or unverified) and
 * purges bodies older than 30 days, so a plaintext code is stored at most until its
 * confirmation ends and message content at most 30 days.
 *
 * Logs carry message ids and counts only — never a recipient, body or code.
 */
export class AuthnMessageDeliveryService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: AuthnPrismaService,
    private readonly transport: AuthnMailTransport | null,
    private readonly logger: DeliveryLogger,
    private readonly options: DeliveryOptions = DEFAULT_DELIVERY_OPTIONS,
  ) {}

  onModuleInit(): void {
    if (this.options.intervalMs > 0) {
      this.timer = setInterval(() => void this.tick(), this.options.intervalMs);
      this.timer.unref();
    }
    if (!this.transport) {
      this.logger.warn("authentication message delivery is DISABLED (no transport): money-moving confirmations cannot be delivered");
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One background iteration; never overlaps itself and never throws. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (this.transport) await this.deliverDue();
      await this.sweep();
    } catch (e) {
      this.logger.warn(`authentication message delivery iteration failed (${e instanceof Error ? e.name : "error"})`);
    } finally {
      this.running = false;
    }
  }

  async deliverDue(): Promise<DeliveryRun> {
    const transport = this.transport;
    if (!transport) return { sent: 0, failed: 0 };
    const failedIds: string[] = [];
    let sent = 0;
    for (let i = 0; i < this.options.batchSize; i++) {
      let picked: string | null = null;
      try {
        const done = await this.prisma.$transaction(
          async (tx) => {
            const rows = await tx.$queryRaw<Array<{ id: string; toAddress: string; subject: string; body: string }>>`
              SELECT o."id"::text AS id, o."toAddress", o."subject", o."body"
                FROM "AuthnMessageOutbox" o
                JOIN "StepUpConfirmation" c ON c."id" = o."confirmationId" AND c."userId" = o."userId"
                JOIN "User" u ON u."id" = o."userId"
               WHERE o."sentAt" IS NULL
                 AND o."channel" = 'EMAIL'
                 AND o."body" ~ ${CODE_LINE}
                 AND c."confirmedAt" IS NULL AND c."supersededAt" IS NULL
                 AND c."expiresAt" > clock_timestamp() + make_interval(secs => ${this.options.minRemainingSeconds})
                 AND u."email" = o."toAddress" AND u."emailVerifiedAt" IS NOT NULL
                 AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL
                 AND NOT (o."id" = ANY (${failedIds}::uuid[]))
               ORDER BY o."createdAt", o."id"
               LIMIT 1
               FOR UPDATE OF o SKIP LOCKED`;
            const m = rows[0];
            if (!m) return false;
            picked = m.id;
            const controller = new AbortController();
            let timer: NodeJS.Timeout | undefined;
            const timeout = new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                // Reject BEFORE aborting: a transport that settles on abort must never win the race.
                reject(new DeliveryTimeout());
                controller.abort();
              }, this.options.sendTimeoutMs);
            });
            try {
              await Promise.race([transport.send({ messageId: m.id, to: m.toAddress, subject: m.subject, body: m.body }, controller.signal), timeout]);
            } finally {
              clearTimeout(timer);
            }
            // Acceptance after the deadline is not acceptance: the message stays pending.
            if (controller.signal.aborted) throw new DeliveryTimeout();
            // Only the outbox row is locked during the send (locking the user would block
            // logins and profile changes for up to the send timeout). A supersede or an
            // email change that committed meanwhile is detected here and logged by id; the
            // superseded code is already dead and an email change revokes the actor's
            // financial assignments, so the delivered code cannot authorize a money action.
            const still = await tx.$queryRaw<Array<{ ok: boolean }>>`
              SELECT EXISTS (
                SELECT 1 FROM "AuthnMessageOutbox" o
                  JOIN "StepUpConfirmation" c ON c."id" = o."confirmationId" AND c."userId" = o."userId"
                  JOIN "User" u ON u."id" = o."userId"
                 WHERE o."id" = ${m.id}::uuid
                   AND c."confirmedAt" IS NULL AND c."supersededAt" IS NULL
                   AND u."email" = o."toAddress" AND u."emailVerifiedAt" IS NOT NULL
                   AND u."status" = 'ACTIVE' AND u."deletedAt" IS NULL) AS ok`;
            if (!still[0]?.ok) {
              this.logger.warn(`authentication message ${m.id} was accepted after its confirmation or recipient changed (delivery race)`);
            }
            const n = await tx.$executeRaw`UPDATE "AuthnMessageOutbox" SET "sentAt" = now() WHERE "id" = ${m.id}::uuid AND "sentAt" IS NULL`;
            if (n !== 1) throw new Error("delivery stamp lost");
            return true;
          },
          { timeout: this.options.sendTimeoutMs + 10_000, maxWait: 5_000 },
        );
        if (!done) break;
        sent++;
      } catch (e) {
        if (!picked) throw e;
        failedIds.push(picked);
        this.logger.warn(`authentication message ${picked} not delivered via ${transport.name} (${e instanceof Error ? e.name : "error"}); it stays pending until its confirmation ends`);
      }
    }
    if (sent || failedIds.length) this.logger.log(`authentication messages delivered: ${sent}, failed: ${failedIds.length}`);
    return { sent, failed: failedIds.length };
  }

  async sweep(): Promise<SweepRun> {
    // The update itself changes nothing a writer may set; the outbox guard performs the
    // redaction (code line) and, for messages older than 30 days, the purge.
    const redacted = await this.prisma.$executeRaw`
      UPDATE "AuthnMessageOutbox" o SET "updatedAt" = now()
        FROM "StepUpConfirmation" c, "User" u
       WHERE c."id" = o."confirmationId" AND u."id" = o."userId"
         AND o."sentAt" IS NULL AND o."body" ~ ${CODE_LINE}
         AND (c."expiresAt" <= clock_timestamp() OR c."supersededAt" IS NOT NULL OR c."confirmedAt" IS NOT NULL
              OR u."email" <> o."toAddress" OR u."emailVerifiedAt" IS NULL
              OR u."status" <> 'ACTIVE' OR u."deletedAt" IS NOT NULL)`;
    // The literal (not a bind parameter) lets the planner use the partial retention index.
    const purged = await this.prisma.$executeRaw`
      UPDATE "AuthnMessageOutbox" SET "updatedAt" = now()
       WHERE "id" IN (SELECT "id" FROM "AuthnMessageOutbox"
                       WHERE "createdAt" <= now() - interval '30 days'
                         AND "body" <> '[purged: the 30-day retention period ended]'
                       ORDER BY "createdAt" LIMIT 500)`;
    if (redacted || purged) this.logger.log(`authentication outbox sweep: ${redacted} code(s) redacted, ${purged} body(ies) purged`);
    return { redacted, purged };
  }
}
