import { Inject, Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "@/infra/prisma.service";
import { RedisService } from "@/infra/redis.service";
import { normalizeE164 } from "@/telecom/dids/e164";
import { RATING_ADMISSION_CONFIG, type RatingAdmissionConfig, type RatingAdmissionMode } from "@/config/rating-admission-config";
import { deny, estimateAdmission, type EstimateResult, type RatingSnapshot } from "./admission-estimate";

interface ResolveRow {
  resolved_at: Date;
  default_account_count: number;
  billing_account_id: string | null;
  billing_account_currency: string | null;
  tariff_id: string | null;
  tariff_currency: string | null;
  tariff_usable: boolean | null;
  tariff_version_id: string | null;
  rating_policy_id: string | null;
  rating_policy_status: string | null;
  minimum_billed_seconds: number | null;
  initial_increment_seconds: number | null;
  subsequent_increment_seconds: number | null;
  matched_prefix: string | null;
  rate_per_minute_micros: bigint | null;
  connect_fee_micros: bigint | null;
}

/** Retention of the per-tenant daily outcome counter (operational, not commercial). */
const OUTCOME_COUNTER_TTL_SECONDS = 8 * 86_400;

/**
 * ENGINEERING DEFAULT, not a commercial value (AGENT-12 Low-1). Latency budget for the tariff
 * resolution on the call-setup path: pool wait, `SET LOCAL statement_timeout` and an outer
 * hard ceiling all use it. The read is one call to a STABLE definer doing a handful of indexed
 * single-row lookups (milliseconds on a healthy database); the budget only bounds a degraded
 * database so admission never waits on it unboundedly. Exceeding it is
 * `estimate_unavailable / store_unavailable`: DENY in enforce (fail-closed), recorded only in
 * shadow. It is deliberately below the 5 s financial-read budgets because it sits in front of
 * every call. Changing it is a code change through review.
 */
export const RATING_RESOLVE_TIMEOUT_MS = 1_000;

/**
 * ENGINEERING DEFAULT, not a commercial value (AGENT-12 Low-1). Ceiling for the best-effort
 * outcome counter write, so a slow Redis can never delay an admission decision. On expiry the
 * write is abandoned (fail-open; the log line is still written).
 */
export const RATING_OUTCOME_RECORD_TIMEOUT_MS = 250;

class RatingDeadline extends Error {
  constructor() {
    super("rating deadline exceeded");
    this.name = "RatingDeadline";
  }
}

/** Race `op` against a timer that is always cleared; the timer rejects with RatingDeadline. */
async function withDeadline<T>(op: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RatingDeadline()), ms);
  });
  try {
    return await Promise.race([op, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** `fraud:rating:{tenant}:{yyyymmdd}` — tenant-scoped like every fraud key (run-owned cleanup in E2E). */
export function ratingOutcomeKey(tenantId: string, at: Date = new Date()): string {
  return `fraud:rating:${tenantId}:${at.toISOString().slice(0, 10).replace(/-/g, "")}`;
}

/**
 * The I/O shell around the pure estimator (Step 14 slice 4). Reads the tariff chain ONLY through
 * the read-only definer `billing.rating_admission_resolve` (EXECUTE telvyn_app only; the runtime
 * identity holds no privilege on any tariff table), resolving at the database's own time.
 *
 * Fail-closed: a read error, a timeout (RATING_RESOLVE_TIMEOUT_MS) or a malformed row is
 * `estimate_unavailable` / `store_unavailable` (in enforce that DENIES; in shadow it is only
 * recorded). Outcome recording is fail-OPEN, bounded (RATING_OUTCOME_RECORD_TIMEOUT_MS) and
 * never changes a decision (the 12R-7 alert precedent). Neither method throws.
 */
@Injectable()
export class RatingAdmissionService {
  private readonly logger = new Logger(RatingAdmissionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    @Inject(RATING_ADMISSION_CONFIG) private readonly config: RatingAdmissionConfig,
  ) {}

  get mode(): RatingAdmissionMode {
    return this.config.mode;
  }

  /** The server estimate for an OUTBOUND call by `tenantId` to `destinationRaw`. Never throws. */
  async estimate(tenantId: string, destinationRaw: string): Promise<EstimateResult> {
    let digits: string;
    try {
      const norm = normalizeE164(destinationRaw);
      if (!norm.ok) return deny("estimate_unavailable", "invalid_destination");
      digits = norm.value.e164.replace(/^\+/, "");
    } catch {
      return deny("estimate_unavailable", "invalid_destination");
    }
    try {
      const row = await withDeadline(this.resolve(tenantId, digits), RATING_RESOLVE_TIMEOUT_MS);
      if (!row) return deny("estimate_unavailable", "store_unavailable");
      return estimateAdmission(toSnapshot(row), this.config.estimateWindowSeconds);
    } catch (e) {
      this.logger.warn(`rating_admission resolve failed tenant=${tenantId}: ${e instanceof Error ? e.name : "error"}`);
      return deny("estimate_unavailable", "store_unavailable");
    }
  }

  /** One READ ONLY transaction, bounded by the statement timeout and the pool wait. */
  private async resolve(tenantId: string, digits: string): Promise<ResolveRow | undefined> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${RATING_RESOLVE_TIMEOUT_MS}`);
        const rows = await tx.$queryRaw<ResolveRow[]>`
          SELECT * FROM billing.rating_admission_resolve(${tenantId}::uuid, ${digits}, 'OUTBOUND'::"TariffDirection")`;
        return Array.isArray(rows) ? rows[0] : undefined;
      },
      { maxWait: RATING_RESOLVE_TIMEOUT_MS, timeout: RATING_RESOLVE_TIMEOUT_MS * 2 },
    );
  }

  /**
   * Record one evaluated outcome with bounded labels only: a structured log line and a per-tenant
   * daily Redis hash (`{mode}:{code}:{detail}` / `{mode}:ok`, plus `{mode}:caller_estimate_divergent`).
   * Fail-open: a Redis error is swallowed — recording never affects admission.
   */
  async recordOutcome(tenantId: string, result: EstimateResult, callerEstimateMicros: number | undefined): Promise<void> {
    try {
      const mode = this.config.mode;
      const label = result.ok ? `${mode}:ok` : `${mode}:${result.code}:${result.detail}`;
      const divergent =
        result.ok && callerEstimateMicros !== undefined && !(Number.isSafeInteger(callerEstimateMicros) && BigInt(callerEstimateMicros) === result.amountMicros);
      this.logger.log(
        `rating_admission mode=${mode} tenant=${tenantId} outcome=${result.ok ? "ok" : result.code} detail=${result.ok ? "-" : result.detail}` +
          ` caller_estimate=${callerEstimateMicros === undefined ? "absent" : divergent ? "divergent" : result.ok ? "equal" : "unrated"}`,
      );
      const key = ratingOutcomeKey(tenantId);
      const m = this.redis.client.multi().hincrby(key, label, 1);
      if (divergent) m.hincrby(key, `${mode}:caller_estimate_divergent`, 1);
      const write = m.expire(key, OUTCOME_COUNTER_TTL_SECONDS).exec();
      // A write abandoned at the deadline must not surface later as an unhandled rejection.
      write.catch(() => undefined);
      await withDeadline(write, RATING_OUTCOME_RECORD_TIMEOUT_MS);
    } catch {
      // fail-open: recording never affects admission
    }
  }
}

function toSnapshot(r: ResolveRow): RatingSnapshot {
  return {
    resolvedAt: r.resolved_at,
    defaultAccountCount: Number(r.default_account_count ?? 0),
    billingAccountId: r.billing_account_id,
    billingAccountCurrency: r.billing_account_currency,
    tariffId: r.tariff_id,
    tariffCurrency: r.tariff_currency,
    tariffUsable: r.tariff_usable,
    tariffVersionId: r.tariff_version_id,
    ratingPolicyId: r.rating_policy_id,
    ratingPolicyStatus: r.rating_policy_status,
    minimumBilledSeconds: r.minimum_billed_seconds,
    initialIncrementSeconds: r.initial_increment_seconds,
    subsequentIncrementSeconds: r.subsequent_increment_seconds,
    matchedPrefix: r.matched_prefix,
    ratePerMinuteMicros: r.rate_per_minute_micros === null ? null : BigInt(r.rate_per_minute_micros),
    connectFeeMicros: r.connect_fee_micros === null ? null : BigInt(r.connect_fee_micros),
  };
}
