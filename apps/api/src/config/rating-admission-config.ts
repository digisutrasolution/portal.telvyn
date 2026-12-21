import { z } from "zod";
import type { EnvSource } from "./secrets";

/**
 * Step 14 slice 4 rollout switch for the server-computed admission estimate (ADR-0033 Q2 / Q14;
 * docs/telecom/RESERVATION-RENEWAL-DESIGN.md §12 row 4). Owner authorization 2026-12-22:
 * "Authorize, default-off".
 *
 *   off      (DEFAULT) today's behaviour, byte-for-byte: the caller's optional estimate is held and
 *            fingerprinted exactly as before; the tariff reader is never called.
 *   shadow   the server estimate and the would-be outcome are computed and recorded (log line +
 *            bounded Redis counter); the decision, the hold, the fingerprint and the response are
 *            unchanged.
 *   enforce  the server estimate is held; missing / invalid / stale pricing or no tariff DENIES;
 *            the replay fingerprint no longer binds the caller's estimate (R4). Owner-only
 *            activation; never set in a shipped config.
 *
 * An unknown mode is a boot failure (strict enum, no case folding).
 *
 * `RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS` is the admission window the estimate is sized for.
 * Its value is OWNER-UNDECIDED (ADR-0033 Q3 / Q10: "No production duration is approved"), so it
 * has NO default: unset, every estimate fails closed with `estimate_unavailable` /
 * `window_undecided`. The bound is structural, not commercial: a window can never outlive the
 * fraud hold that carries it (CALL_RESERVATION_TTL_SECONDS, 6 h).
 */
export const RATING_ADMISSION_MODES = ["off", "shadow", "enforce"] as const;
export type RatingAdmissionMode = (typeof RATING_ADMISSION_MODES)[number];

/** = CALL_RESERVATION_TTL_SECONDS (call-authorization.service.ts); asserted equal in the unit test. */
export const MAX_ESTIMATE_WINDOW_SECONDS = 6 * 3600;

/** The env fields, shared with ApiEnvSchema so the API boot validates them. */
export const RatingAdmissionEnvShape = {
  RATING_ADMISSION_MODE: z.enum(RATING_ADMISSION_MODES).default("off"),
  RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS: z.coerce.number().int().min(1).max(MAX_ESTIMATE_WINDOW_SECONDS).optional(),
};
const RatingAdmissionEnvSchema = z.object(RatingAdmissionEnvShape);

export interface RatingAdmissionConfig {
  readonly mode: RatingAdmissionMode;
  /** null = not set (owner-undecided) → every estimate fails closed. Never defaulted. */
  readonly estimateWindowSeconds: number | null;
}

/** DI token for the rating-admission configuration (FraudModule). */
export const RATING_ADMISSION_CONFIG = Symbol("RATING_ADMISSION_CONFIG");

/** Parse and validate; throws on an unknown mode or an out-of-range window. Empty values count as unset. */
export function parseRatingAdmissionConfig(source: EnvSource): RatingAdmissionConfig {
  const raw: Record<string, string | undefined> = {};
  for (const k of Object.keys(RatingAdmissionEnvShape)) {
    const v = source[k];
    if (v !== undefined && v !== "") raw[k] = v;
  }
  const parsed = RatingAdmissionEnvSchema.parse(raw);
  return Object.freeze({
    mode: parsed.RATING_ADMISSION_MODE,
    estimateWindowSeconds: parsed.RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS ?? null,
  });
}
