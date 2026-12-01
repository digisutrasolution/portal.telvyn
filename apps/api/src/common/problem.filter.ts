import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from "@nestjs/common";
import type { Response } from "express";
import { ZodError } from "zod";

/** Stable machine-readable problem code (lower-case identifier), e.g. `request_expired`. */
export const PROBLEM_CODE_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;

/**
 * Database pool / capacity exhaustion (OPS-POOL-001): Prisma P2024 (no pooled
 * connection within pool_timeout), P2028 (transaction could not start in time)
 * or PostgreSQL 53300 (too_many_connections). Surfaced as 503 + Retry-After so a
 * saturated pool never hangs a request and never looks like a server fault.
 */
export function isPoolExhaustion(err: unknown): boolean {
  const e = err as { code?: unknown; meta?: { code?: unknown } } | null | undefined;
  if (e?.code === "P2024" || e?.code === "P2028") return true;
  return e?.code === "P2010" && e.meta?.code === "53300";
}

/** Retry-After seconds for 503 responses (pool exhaustion, an unavailable internal service). */
export const RETRY_AFTER_SECONDS = 5;

/**
 * RFC 7807 problem+json error filter (API.md contract). Never leaks stack
 * traces or internals; unexpected errors are logged server-side and surfaced
 * as a generic 500. An HttpException whose response object carries a `code`
 * matching PROBLEM_CODE_PATTERN (server-defined, Phase 13-3B) exposes it as the
 * problem's `code` member.
 */
@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly logger = new Logger("Problem");

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let title = "Internal server error";
    let detail: string | undefined;
    let issues: unknown[] | undefined;
    let code: string | undefined;
    let retryAfter: number | undefined;

    if (exception instanceof ZodError) {
      status = HttpStatus.BAD_REQUEST;
      title = "Validation failed";
      issues = exception.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const ra = (exception as { retryAfterSeconds?: unknown }).retryAfterSeconds;
      if (typeof ra === "number" && Number.isInteger(ra) && ra > 0) retryAfter = ra;
      const body = exception.getResponse();
      if (typeof body === "string") {
        title = body;
      } else if (typeof body === "object" && body !== null) {
        const b = body as Record<string, unknown>;
        if (typeof b.code === "string" && PROBLEM_CODE_PATTERN.test(b.code)) code = b.code;
        // NestJS shape: { statusCode, message, error }. The meaningful text is
        // `message`; `error` is only the generic HTTP status name. Prefer message.
        if (typeof b.message === "string") {
          title = b.message;
        } else if (Array.isArray(b.message)) {
          title = typeof b.error === "string" ? b.error : title;
          detail = b.message.join("; ");
        } else if (typeof b.error === "string") {
          title = b.error;
        }
      }
    } else if (isPoolExhaustion(exception)) {
      status = HttpStatus.SERVICE_UNAVAILABLE;
      title = "The service is at capacity; retry shortly";
      retryAfter = RETRY_AFTER_SECONDS;
      this.logger.warn("database pool exhausted");
    } else {
      this.logger.error(exception instanceof Error ? exception.stack ?? exception.message : String(exception));
    }
    if (retryAfter !== undefined) res.setHeader("Retry-After", String(retryAfter));

    res
      .status(status)
      .type("application/problem+json")
      .json({ title, status, ...(code ? { code } : {}), ...(detail ? { detail } : {}), ...(issues ? { issues } : {}) });
  }
}
