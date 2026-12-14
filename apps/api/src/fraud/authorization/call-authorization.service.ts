import { createHash } from "node:crypto";
import { ConflictException, Injectable, Logger } from "@nestjs/common";
import type { TenantContext } from "@/authz/tenant-context";
import { normalizeE164 } from "@/telecom/dids/e164";
import { VelocityCounterService } from "../counters/velocity-counter.service";
import { SpendReservationService, transitioned, type FinalizeOutcome, type SpendReservationView } from "../reservations/spend-reservation.service";
import { FraudAlertService } from "../alerts/fraud-alert.service";
import { FraudAuthorizationService } from "./fraud-authorization.service";
import type { FraudDecision, FraudDecisionReason } from "./fraud-decision";

/**
 * Call Authorization — the enforcing hook (Phase 12R-8, ADR-0021). The FIRST
 * slice that actually ENFORCES: it runs the toll-fraud decision AND commits the
 * side effects that make the limits real (places a reservation, advances the
 * velocity counters, acquires the concurrent-call gauge) on ALLOW, and records
 * an alert on DENY. It is the single entry point the live call path (an SBC /
 * softswitch, wired later behind the delivery model, TELECOM #2) calls to ask
 * "may this call proceed?".
 *
 * **Policy-only** this slice — kill-switch, geo/destination, spend limits, and
 * velocity. NO wallet/balance gate (that needs the prepaid-vs-postpaid decision,
 * DB-003, + the billing ledger, Phase 13); the hook composes to add it later.
 *
 * **Race-safe** — the authoritative stateful gates are evaluated AFTER the
 * atomic commit, not before: the concurrent-call gauge is checked against the
 * post-`acquire` count, and the period-spend caps against the post-`reserve`
 * reserved total, so simultaneous authorizations cannot each read "under limit"
 * and collectively overshoot. A breach compensates (releases what it took) and
 * denies. (The per-window CALLS_PER_* rate caps are still evaluated pre-commit —
 * a bounded, self-healing overshoot bounded by concurrency; the concurrent gauge
 * is the hard real-time cap.)
 *
 * **Fail-closed** — the commit needs Redis; any outage there propagates (→ 503)
 * after compensation, so the system denies rather than lets a call through
 * unmetered. The deliberate opposite is the alert path (fail-open, 12R-7).
 *
 * **Idempotent** on `callKey`: a retry of an already-authorized call returns the
 * same authorization without taking the side effects twice (the reservation row
 * is the authorization record + retry guard).
 *
 * Lifecycle: the caller reports the call's end so held resources are returned —
 * `completeCall` (settle the actual cost + release the concurrent gauge) or
 * `abandonCall` (release the hold + the gauge). An authorization that is never
 * finalized is swept by the reservation TTL (12R-6), which also returns its
 * concurrent-gauge slot (12R-9).
 *
 * **Gauge ownership (Wave 2, F-BC-05).** Every hold owns exactly one
 * concurrent-gauge slot, and that slot is returned exactly once — by whichever
 * request (or the sweeper) moves the hold out of ACTIVE with a status-guarded
 * update (F-BC-06). To keep that true under retries and races:
 *  - the slot is acquired BEFORE the hold is created, so a hold never exists
 *    without its slot (an abandon racing an in-flight authorization returns a
 *    slot that really was taken);
 *  - a request that acquired a slot but did not create the hold (a concurrent
 *    retry that lost the create race) returns its own slot at once;
 *  - complete / abandon return the slot only when THEIR request transitioned the
 *    hold (never on ALREADY_* / NO_HOLD);
 *  - a hold is ADMITTED only after every cap passed; a replay of an ACTIVE but
 *    un-admitted hold is denied (AUTHORIZATION_IN_PROGRESS), and an in-flight
 *    authorization whose hold was finalized under it denies itself.
 *
 * **Replay safety (F-BC-07).** The hold stores a SHA-256 fingerprint of the
 * canonical request (normalized destination + estimate). A replay with the same
 * callKey and a different fingerprint is 409 `CALL_KEY_REUSED` (alerted), never
 * an ALLOW for the original hold.
 */

/** How long an authorized call holds its reservation before the TTL sweeper returns it (max call duration). */
const CALL_RESERVATION_TTL_SECONDS = 6 * 3600;

export interface AuthorizeCallInput {
  /** Idempotency key for this call attempt — the token used to settle/release it. */
  callKey: string;
  /** Raw dialled destination (normalized to E.164). */
  destinationRaw: string;
  /** Estimated cost of this call in integer micros (held against spend caps). */
  estimatedCostMicros?: number;
}

export interface CallAuthorization {
  decision: "ALLOW" | "DENY";
  /** Empty on ALLOW; the single decisive reason on DENY. */
  reasons: FraudDecisionReason[];
  destinationE164: string | null;
  destinationCountry: string | null;
  /** The token to settle/release this call — set on ALLOW, null on DENY. */
  callKey: string | null;
  /** The reservation holding this call's estimated cost — set on ALLOW, null on DENY. */
  reservationId: string | null;
}

/**
 * SHA-256 (hex) of the canonical authorize request: the normalized destination
 * (or the trimmed raw value when it does not normalize) and the estimate as an
 * integer string. Equivalent spellings of one number fingerprint identically.
 */
export function authorizeFingerprint(destinationRaw: string, estimatedCostMicros: number | undefined): string {
  const norm = normalizeE164(destinationRaw);
  const canonical = JSON.stringify({
    v: 1,
    destination: norm.ok ? norm.value.e164 : `raw:${destinationRaw.trim()}`,
    estimatedCostMicros: String(estimatedCostMicros ?? 0),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

@Injectable()
export class CallAuthorizationService {
  private readonly logger = new Logger(CallAuthorizationService.name);

  constructor(
    private readonly authorization: FraudAuthorizationService,
    private readonly counters: VelocityCounterService,
    private readonly reservations: SpendReservationService,
    private readonly alerts: FraudAlertService,
  ) {}

  /** Authorize a live call: decide, and on ALLOW commit the enforcing side effects. */
  async authorizeCall(ctx: TenantContext, input: AuthorizeCallInput): Promise<CallAuthorization> {
    const fingerprint = authorizeFingerprint(input.destinationRaw, input.estimatedCostMicros);

    // 1. Idempotency — a retry of an already-authorized call takes nothing twice.
    const existing = await this.reservations.find(ctx, input.callKey);
    if (existing) return this.replay(input, existing, fingerprint);

    // 2. Decide (pre-state). A DENY here is a kill-switch / destination / currency /
    // per-call spend / invalid-destination / fail-closed reject — no side effects taken.
    const { decision, velocityLimits, spendLimits, spendCurrency } = await this.authorization.decide(ctx, {
      destinationRaw: input.destinationRaw,
      estimatedCostMicros: input.estimatedCostMicros,
    });
    if (decision.decision === "DENY") {
      await this.alerts.alertOnDecision(decision, { correlationId: input.callKey });
      return this.deny(decision.reasons, decision.destinationE164, decision.destinationCountry);
    }

    // 3. ALLOW (pre-state) — commit the enforcing side effects, race-safe + fail-closed.
    // The gauge slot is taken BEFORE the hold exists (see "Gauge ownership").
    const concurrentNow = await this.counters.acquireConcurrent(ctx.tenantId); // throws → 503, nothing taken
    let hold: SpendReservationView | null = null;
    try {
      const reserved = await this.reservations.reserve(ctx, {
        idempotencyKey: input.callKey,
        amountMicros: input.estimatedCostMicros ?? 0,
        currency: spendCurrency,
        requestFingerprint: fingerprint,
        correlationId: input.callKey,
        ttlSeconds: CALL_RESERVATION_TTL_SECONDS,
      });
      if (!reserved.created) {
        // A concurrent retry created the hold first: it owns the slot, not us.
        await this.counters.releaseConcurrent(ctx.tenantId);
        return this.replay(input, reserved.reservation, fingerprint);
      }
      hold = reserved.reservation;
    } catch (e) {
      await this.counters.releaseConcurrent(ctx.tenantId).catch(() => undefined);
      throw e; // fail closed (→ 503)
    }

    try {
      const concLimit = velocityLimits.find((v) => v.metric === "CONCURRENT_CALLS");
      if (concLimit && concurrentNow > concLimit.limit) {
        return await this.denyAfterCommit(ctx, input.callKey, decision, "velocity", "CONCURRENT_CALLS_EXCEEDED");
      }

      const periodCaps = spendLimits.filter((s) => s.period !== "PER_CALL");
      if (periodCaps.length > 0 && spendCurrency !== null) {
        const reservedTotals = await this.reservations.readReserved(ctx.tenantId, spendCurrency);
        for (const cap of periodCaps) {
          if ((reservedTotals[cap.period] ?? 0) > cap.amountMicros) {
            return await this.denyAfterCommit(ctx, input.callKey, decision, "spend", `${cap.period}_SPEND_EXCEEDED`);
          }
        }
      }

      // Committed within every cap — advance the rate windows, then admit the hold.
      await this.counters.recordCall(ctx.tenantId);
      if (!(await this.reservations.admit(ctx, hold.id))) {
        // An abandon / complete / expiry finalized the hold while we were deciding;
        // it already returned the slot. Never admit a call whose hold is gone.
        return this.deny(
          [{ control: "idempotency", code: "DUPLICATE_CALL_KEY", message: "this call key was finalized before its authorization completed" }],
          decision.destinationE164,
          decision.destinationCountry,
        );
      }
      return this.allow(input.callKey, hold.id, decision.destinationE164, decision.destinationCountry);
    } catch (e) {
      // Compensate (return the hold, and its slot iff we transitioned it), then fail closed.
      await this.releaseHold(ctx, input.callKey).catch(() => undefined);
      throw e;
    }
  }

  /** The call completed: record the actual cost and return the concurrent slot — only if this request settled the hold. Idempotent. */
  async completeCall(ctx: TenantContext, callKey: string, actualCostMicros: number): Promise<FinalizeOutcome> {
    const outcome = await this.reservations.settle(ctx, callKey, actualCostMicros);
    if (transitioned(outcome)) await this.counters.releaseConcurrent(ctx.tenantId);
    else this.logger.log(`complete callKey finalized=${outcome} tenant=${ctx.tenantId} (no resources returned)`);
    return outcome;
  }

  /** The call was never placed / failed: return the hold and the slot — only if this request released the hold. Idempotent. */
  async abandonCall(ctx: TenantContext, callKey: string): Promise<FinalizeOutcome> {
    const outcome = await this.releaseHold(ctx, callKey);
    if (!transitioned(outcome)) this.logger.log(`abandon callKey finalized=${outcome} tenant=${ctx.tenantId} (no resources returned)`);
    return outcome;
  }

  /** Release the hold; return its concurrent slot only when this request performed the transition. */
  private async releaseHold(ctx: TenantContext, callKey: string): Promise<FinalizeOutcome> {
    const outcome = await this.reservations.release(ctx, callKey);
    if (transitioned(outcome)) await this.counters.releaseConcurrent(ctx.tenantId);
    return outcome;
  }

  /** Answer a repeated callKey from its stored hold — never taking a side effect. */
  private async replay(input: AuthorizeCallInput, existing: SpendReservationView, fingerprint: string): Promise<CallAuthorization> {
    if (existing.status !== "ACTIVE") {
      // The key was already used and finalized (settled/released/expired).
      return this.deny([{ control: "idempotency", code: "DUPLICATE_CALL_KEY", message: "this call key was already finalized" }], null, null);
    }
    if (existing.requestFingerprint === null || existing.requestFingerprint !== fingerprint) {
      const denied: FraudDecision = {
        decision: "DENY",
        reasons: [{ control: "idempotency", code: "CALL_KEY_REUSED", message: "this call key was already used for a different call" }],
        destinationE164: null,
        destinationCountry: null,
      };
      await this.alerts.alertOnDecision(denied, { correlationId: input.callKey });
      throw new ConflictException({ message: "this call key was already used for a different call", code: "CALL_KEY_REUSED" });
    }
    if (existing.admittedAt === null) {
      // The original authorization is still in flight (and may yet deny): never report ALLOW for it.
      return this.deny(
        [{ control: "idempotency", code: "AUTHORIZATION_IN_PROGRESS", message: "the original authorization for this call key has not completed" }],
        null,
        null,
      );
    }
    const norm = normalizeE164(input.destinationRaw);
    return this.allow(input.callKey, existing.id, norm.ok ? norm.value.e164 : null, norm.ok ? norm.value.country : null);
  }

  /** Release what the commit took, raise the alert, and return the enforced DENY. */
  private async denyAfterCommit(
    ctx: TenantContext,
    callKey: string,
    base: FraudDecision,
    control: string,
    code: string,
  ): Promise<CallAuthorization> {
    await this.releaseHold(ctx, callKey).catch(() => undefined);
    const denied: FraudDecision = {
      decision: "DENY",
      reasons: [{ control, code, message: `${code} (enforced at commit)` }],
      destinationE164: base.destinationE164,
      destinationCountry: base.destinationCountry,
    };
    await this.alerts.alertOnDecision(denied, { correlationId: callKey });
    return this.deny(denied.reasons, denied.destinationE164, denied.destinationCountry);
  }

  private allow(callKey: string, reservationId: string, e164: string | null, country: string | null): CallAuthorization {
    return { decision: "ALLOW", reasons: [], destinationE164: e164, destinationCountry: country, callKey, reservationId };
  }
  private deny(reasons: FraudDecisionReason[], e164: string | null, country: string | null): CallAuthorization {
    return { decision: "DENY", reasons, destinationE164: e164, destinationCountry: country, callKey: null, reservationId: null };
  }
}
