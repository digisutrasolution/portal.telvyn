import { createHash } from "node:crypto";
import { ConflictException, Injectable, Logger } from "@nestjs/common";
import type { TenantContext } from "@/authz/tenant-context";
import { normalizeE164 } from "@/telecom/dids/e164";
import { VelocityCounterService } from "../counters/velocity-counter.service";
import { SpendReservationService, type FinalizeOutcome, type SpendReservationView } from "../reservations/spend-reservation.service";
import { FraudAlertService } from "../alerts/fraud-alert.service";
import { FraudAuthorizationService } from "./fraud-authorization.service";
import type { FraudDecision, FraudDecisionReason } from "./fraud-decision";
import { RatingAdmissionService } from "@/rating/rating-admission.service";
import { checkHoldCurrency, type EstimateDeny, type EstimateResult } from "@/rating/admission-estimate";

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
 * **Slot ownership (Wave 2, F-BC-05).** The concurrent-gauge slot is returned
 * exactly once, by exactly one owner:
 *  - only the request that CREATED the hold takes a slot (after the create), so
 *    concurrent retries of one call never take extra slots;
 *  - until the hold is ADMITTED (every cap passed) the slot belongs to that
 *    request, which returns it itself on any DENY / failure — including when an
 *    abandon / complete / expiry finalized the hold under it;
 *  - once admitted the slot belongs to the hold, and is returned only by the
 *    request (or sweep) that moves the admitted hold out of ACTIVE with a
 *    status-guarded update (F-BC-06) — never on ALREADY_* / NO_HOLD, never for an
 *    un-admitted hold;
 *  - a replay of an ACTIVE but un-admitted hold is denied
 *    (AUTHORIZATION_IN_PROGRESS), never reported as ALLOW.
 *
 * **Replay safety (F-BC-07).** The hold stores a SHA-256 fingerprint of the
 * canonical request (normalized destination + estimate). A replay with the same
 * callKey and a different fingerprint is 409 `call_key_reused` (alerted), never
 * an ALLOW for the original hold.
 *
 * **Server-computed estimate (Step 14 slice 4; ADR-0033 Q2 / Q14; owner "Authorize, default-off").**
 * `RATING_ADMISSION_MODE` (rating-admission-config.ts) selects:
 *  - `off` (default): exactly the behaviour above — the caller's optional estimate is evaluated,
 *    held and fingerprinted (v1); the tariff reader is never called.
 *  - `shadow`: additionally computes the server estimate and records the would-be outcome
 *    (bounded labels); decision, hold, fingerprint and response are unchanged.
 *  - `enforce`: the server estimate replaces the caller's for the spend checks and the hold, in
 *    the tariff currency; any rating DENY (no tariff, no rate, unpublished policy, currency
 *    mismatch, overflow, estimate unavailable) denies with a lowercase `rating` reason, after the
 *    fraud controls (kill switch, destination, spend, velocity), which always run first. A hold is
 *    never zero. The fingerprint (v2) binds only the destination (R4); the caller's
 *    `estimatedCostMicros` is still accepted on the wire but ignored, and a divergence is recorded.
 * Switching modes changes the fingerprint version of new holds → a call-admission contract change
 * that is NOT mixed-version safe (RUNBOOK_DEPLOY_ROLLBACK.md §5A drain / §7A rollback).
 */

/** How long an authorized call holds its reservation before the TTL sweeper returns it (max call duration). */
export const CALL_RESERVATION_TTL_SECONDS = 6 * 3600;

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

/**
 * Enforce-mode fingerprint (R4, Step 14 slice 4): the hold is sized by the server, so the replay
 * fingerprint binds only the normalized destination — never the caller's estimate. Versioned (v2)
 * so it can never equal a v1 fingerprint.
 */
export function serverEstimateFingerprint(destinationRaw: string): string {
  const norm = normalizeE164(destinationRaw);
  const canonical = JSON.stringify({
    v: 2,
    destination: norm.ok ? norm.value.e164 : `raw:${destinationRaw.trim()}`,
    estimate: "server",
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
    private readonly rating: RatingAdmissionService,
  ) {}

  /** Authorize a live call: decide, and on ALLOW commit the enforcing side effects. */
  async authorizeCall(ctx: TenantContext, input: AuthorizeCallInput): Promise<CallAuthorization> {
    const mode = this.rating.mode;
    const enforce = mode === "enforce";
    const fingerprint = enforce
      ? serverEstimateFingerprint(input.destinationRaw)
      : authorizeFingerprint(input.destinationRaw, input.estimatedCostMicros);

    // 1. Idempotency — a retry of an already-authorized call takes nothing twice.
    const existing = await this.reservations.find(ctx, input.callKey);
    if (existing) return this.replay(input, existing, fingerprint);

    // 1b. Server estimate (slice 4). off: never computed. shadow: computed and recorded only.
    // enforce: replaces the caller's estimate for the spend checks and the hold.
    // Defensive (AGENT-12 Low-2): the service never throws by contract; if it ever did, shadow
    // continues exactly as off, and enforce fails closed (store_unavailable → DENY below).
    let estimate: EstimateResult | null = null;
    if (mode !== "off") {
      try {
        estimate = await this.rating.estimate(ctx.tenantId, input.destinationRaw);
      } catch {
        estimate = { ok: false, code: "estimate_unavailable", detail: "store_unavailable" };
      }
      if (mode === "shadow") await this.recordRating(ctx.tenantId, estimate, input.estimatedCostMicros);
    }
    const evaluatedEstimate = enforce ? (estimate?.ok ? Number(estimate.amountMicros) : undefined) : input.estimatedCostMicros;

    // 2. Decide (pre-state). A DENY here is a kill-switch / destination / currency /
    // per-call spend / invalid-destination / fail-closed reject — no side effects taken.
    const { decision, velocityLimits, spendLimits, spendCurrency } = await this.authorization.decide(ctx, {
      destinationRaw: input.destinationRaw,
      estimatedCostMicros: evaluatedEstimate,
    });
    if (decision.decision === "DENY") {
      // A concurrent retry of this same call may have created (and counted) the hold
      // after our idempotency lookup — e.g. its slot is what breached the concurrent
      // cap here. Answer from that hold so every retry of one call gets one answer.
      const raced = await this.reservations.find(ctx, input.callKey);
      if (raced) return this.replay(input, raced, fingerprint);
      await this.alerts.alertOnDecision(decision, { correlationId: input.callKey });
      return this.deny(decision.reasons, decision.destinationE164, decision.destinationCountry);
    }

    // 2b. enforce: the fraud controls passed; now the rating outcome decides (fail closed, never zero).
    let holdMicros = input.estimatedCostMicros ?? 0;
    let holdCurrency = spendCurrency;
    if (enforce) {
      const final = estimate === null ? null : estimate.ok ? checkHoldCurrency(estimate, spendCurrency) : estimate;
      if (final === null || !final.ok) {
        const d: EstimateDeny = final ?? { ok: false, code: "estimate_unavailable", detail: "store_unavailable" };
        await this.recordRating(ctx.tenantId, d, input.estimatedCostMicros);
        const raced = await this.reservations.find(ctx, input.callKey);
        if (raced) return this.replay(input, raced, fingerprint);
        return this.denyRating(input.callKey, d, decision);
      }
      await this.recordRating(ctx.tenantId, final, input.estimatedCostMicros);
      holdMicros = Number(final.amountMicros);
      holdCurrency = final.currency as typeof spendCurrency;
    }

    // 3. ALLOW (pre-state) — commit the enforcing side effects, race-safe + fail-closed.
    // The hold is created first (it claims the callKey); only its creator takes a slot.
    const reserved = await this.reservations.reserve(ctx, {
      idempotencyKey: input.callKey,
      amountMicros: holdMicros,
      currency: holdCurrency,
      requestFingerprint: fingerprint,
      correlationId: input.callKey,
      ttlSeconds: CALL_RESERVATION_TTL_SECONDS,
    }); // throws → 503 with nothing left counted
    if (!reserved.created) return this.replay(input, reserved.reservation, fingerprint);
    const hold = reserved.reservation;

    let concurrentNow: number;
    try {
      concurrentNow = await this.counters.acquireConcurrent(ctx.tenantId);
    } catch (e) {
      await this.reservations.release(ctx, input.callKey).catch(() => undefined); // un-admitted: returns spend only
      throw e; // fail closed (→ 503)
    }

    // From here this request owns one slot until the hold is admitted.
    try {
      const concLimit = velocityLimits.find((v) => v.metric === "CONCURRENT_CALLS");
      if (concLimit && concurrentNow > concLimit.limit) {
        return await this.denyAfterCommit(ctx, input.callKey, decision, "velocity", "CONCURRENT_CALLS_EXCEEDED");
      }

      const periodCaps = spendLimits.filter((s) => s.period !== "PER_CALL");
      // enforce: holdCurrency === spendCurrency whenever spend limits exist (checkHoldCurrency).
      if (periodCaps.length > 0 && spendCurrency !== null) {
        // Read the windows this hold was counted in (its recorded createdAt), so a
        // commit that straddles 00:00 UTC is checked against the totals that include it (F-S13-RR-01).
        const reservedTotals = await this.reservations.readReserved(ctx.tenantId, spendCurrency, hold.createdAt);
        for (const cap of periodCaps) {
          if ((reservedTotals[cap.period] ?? 0) > cap.amountMicros) {
            return await this.denyAfterCommit(ctx, input.callKey, decision, "spend", `${cap.period}_SPEND_EXCEEDED`);
          }
        }
      }

      // Committed within every cap — advance the rate windows, then admit the hold
      // (the slot passes to the hold).
      await this.counters.recordCall(ctx.tenantId);
      if (!(await this.reservations.admit(ctx, hold.id))) {
        // An abandon / complete / expiry finalized the un-admitted hold under us
        // (and returned its spend). The slot is still ours: return it and deny.
        await this.counters.releaseConcurrent(ctx.tenantId);
        return this.deny(
          [{ control: "idempotency", code: "DUPLICATE_CALL_KEY", message: "this call key was finalized before its authorization completed" }],
          decision.destinationE164,
          decision.destinationCountry,
        );
      }
      return this.allow(input.callKey, hold.id, decision.destinationE164, decision.destinationCountry);
    } catch (e) {
      // Compensate, then fail closed. Return our slot only once the hold is known to be
      // finalized: if `release` itself fails, the row may even have been admitted by an
      // ambiguous admit — the sweeper then returns the slot for it, so returning it here
      // too could double-return. Leaving it is the fail-safe direction (over-count).
      const released = await this.reservations.release(ctx, input.callKey).catch(() => null);
      if (released !== null) {
        // Ours to return unless the hold had been admitted and another finalizer already returned it.
        const after = released.returnsSlot ? null : await this.reservations.find(ctx, input.callKey).catch(() => undefined);
        if (released.returnsSlot || (after !== undefined && after?.admittedAt == null)) {
          await this.counters.releaseConcurrent(ctx.tenantId).catch(() => undefined);
        }
      }
      throw e;
    }
  }

  /** The call completed: record the actual cost; return the slot only if this request settled an admitted hold. Idempotent. */
  async completeCall(ctx: TenantContext, callKey: string, actualCostMicros: number): Promise<FinalizeOutcome> {
    const f = await this.reservations.settle(ctx, callKey, actualCostMicros);
    if (f.returnsSlot) await this.counters.releaseConcurrent(ctx.tenantId);
    else this.logger.log(`complete callKey finalized=${f.outcome} tenant=${ctx.tenantId} (no slot returned)`);
    return f.outcome;
  }

  /** The call was never placed / failed: return the hold; return the slot only if this request released an admitted hold. Idempotent. */
  async abandonCall(ctx: TenantContext, callKey: string): Promise<FinalizeOutcome> {
    const f = await this.reservations.release(ctx, callKey);
    if (f.returnsSlot) await this.counters.releaseConcurrent(ctx.tenantId);
    else this.logger.log(`abandon callKey finalized=${f.outcome} tenant=${ctx.tenantId} (no slot returned)`);
    return f.outcome;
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
      throw new ConflictException({ message: "this call key was already used for a different call", code: "call_key_reused" });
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

  /** Release what the commit took (the un-admitted hold's spend + our own slot), raise the alert, and return the enforced DENY. */
  private async denyAfterCommit(
    ctx: TenantContext,
    callKey: string,
    base: FraudDecision,
    control: string,
    code: string,
  ): Promise<CallAuthorization> {
    await this.reservations.release(ctx, callKey).catch(() => undefined);
    await this.counters.releaseConcurrent(ctx.tenantId).catch(() => undefined);
    const denied: FraudDecision = {
      decision: "DENY",
      reasons: [{ control, code, message: `${code} (enforced at commit)` }],
      destinationE164: base.destinationE164,
      destinationCountry: base.destinationCountry,
    };
    await this.alerts.alertOnDecision(denied, { correlationId: callKey });
    return this.deny(denied.reasons, denied.destinationE164, denied.destinationCountry);
  }

  /** Outcome recording is observability only: a failure can never change an admission outcome (Low-2). */
  private async recordRating(tenantId: string, result: EstimateResult, callerEstimateMicros: number | undefined): Promise<void> {
    try {
      await this.rating.recordOutcome(tenantId, result, callerEstimateMicros);
    } catch {
      // fail-open
    }
  }

  /** enforce: a rating DENY after the fraud controls passed — nothing was committed; alert and deny (lowercase code). */
  private async denyRating(callKey: string, d: EstimateDeny, base: FraudDecision): Promise<CallAuthorization> {
    const denied: FraudDecision = {
      decision: "DENY",
      reasons: [{ control: "rating", code: d.code, message: `server estimate unavailable: ${d.code} (${d.detail})` }],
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
