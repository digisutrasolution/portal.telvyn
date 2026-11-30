import { BadRequestException, ForbiddenException, ServiceUnavailableException, type HttpException } from "@nestjs/common";

/**
 * Error mapping for the restricted financial reads (Phase 13-2B S8; ADR-0022
 * Amendment 7, S8-R8).
 *
 * - `RD001` → 403; `RD002` / `RD003` → 400 (raised by the read functions).
 * - Capacity exhaustion → 503, so callers can tell "busy, retry later" from a
 *   server fault. Reads are side-effect free, so a retry is always safe:
 *     P2024  Prisma could not get a pooled connection in time;
 *     P2028  Prisma could not start (or keep) the interactive read transaction
 *            within its wait / timeout;
 *     57014  the 5 s statement timeout cancelled the read (query_canceled);
 *     53300  PostgreSQL refused a new connection (too_many_connections).
 * - Anything else is not mapped (the caller logs it and lets it surface as 500).
 */

/** SQLSTATEs from a raw read that mean "out of capacity", not "wrong request". */
export const FINANCIAL_READ_OVERLOAD_SQLSTATES: ReadonlySet<string> = new Set(["57014", "53300"]);
/** Prisma client error codes that mean "out of capacity". */
export const FINANCIAL_READ_OVERLOAD_PRISMA_CODES: ReadonlySet<string> = new Set(["P2024", "P2028"]);

/** PostgreSQL SQLSTATE from a Prisma raw-query error (P2010). */
export function sqlstateOf(err: unknown): string | undefined {
  const e = err as { code?: string; meta?: { code?: string } } | null | undefined;
  return e?.code === "P2010" && typeof e.meta?.code === "string" ? e.meta.code : undefined;
}

/** Short, non-sensitive classification for logs (an error code or class name — never a message). */
export function financialReadErrorKind(err: unknown): string {
  const sqlstate = sqlstateOf(err);
  if (sqlstate) return sqlstate;
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (typeof code === "string" && /^P\d{4}$/.test(code)) return code;
  return err instanceof Error ? err.name : "unknown";
}

/** The HTTP error a failed read maps to, or `undefined` to surface it unchanged (500). */
export function financialReadHttpError(err: unknown): HttpException | undefined {
  const sqlstate = sqlstateOf(err);
  if (sqlstate === "RD001") return new ForbiddenException("Missing the financial read authority required for this request");
  if (sqlstate === "RD002" || sqlstate === "RD003") return new BadRequestException("Invalid financial read request");
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if ((sqlstate && FINANCIAL_READ_OVERLOAD_SQLSTATES.has(sqlstate)) || (typeof code === "string" && FINANCIAL_READ_OVERLOAD_PRISMA_CODES.has(code))) {
    return new ServiceUnavailableException("Financial reads are temporarily at capacity; retry shortly");
  }
  return undefined;
}
