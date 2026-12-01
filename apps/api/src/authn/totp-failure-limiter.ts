/**
 * Per-user TOTP failure limit (ADR-0025 I4 step 2). After
 * `TOTP_FAILURE_LIMIT` failed authenticator proofs within
 * `TOTP_FAILURE_WINDOW_MS`, further proofs for that user are refused WITHOUT
 * being checked until the window passes; a success clears the counter.
 *
 * Deliberately simple and documented: the state is per authn process, in memory.
 * It complements (does not replace) the general API's Redis rate limits per IP
 * and per user (login, MFA verify, step-up). With several authn replicas the
 * effective limit is per replica; a shared store is a deployment follow-up
 * recorded with the cross-replica jti cache (ADR-0025 Open).
 */
export const TOTP_FAILURE_LIMIT = 5;
export const TOTP_FAILURE_WINDOW_MS = 5 * 60_000;
const MAX_TRACKED_USERS = 50_000;

export class TotpFailureLimiter {
  private readonly failures = new Map<string, { count: number; since: number }>();

  constructor(
    private readonly limit = TOTP_FAILURE_LIMIT,
    private readonly windowMs = TOTP_FAILURE_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when the user may present another code now. */
  allowed(userId: string): boolean {
    const f = this.failures.get(userId);
    if (!f) return true;
    if (this.now() - f.since >= this.windowMs) {
      this.failures.delete(userId);
      return true;
    }
    return f.count < this.limit;
  }

  recordFailure(userId: string): void {
    const t = this.now();
    const f = this.failures.get(userId);
    if (!f || t - f.since >= this.windowMs) {
      if (!f && this.failures.size >= MAX_TRACKED_USERS) this.sweep(t);
      this.failures.set(userId, { count: 1, since: t });
    } else {
      f.count += 1;
    }
  }

  recordSuccess(userId: string): void {
    this.failures.delete(userId);
  }

  private sweep(t: number): void {
    for (const [k, f] of this.failures) if (t - f.since >= this.windowMs) this.failures.delete(k);
  }
}
