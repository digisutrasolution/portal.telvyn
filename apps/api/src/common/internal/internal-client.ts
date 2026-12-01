import { HttpException, Inject, Injectable, InternalServerErrorException, Logger, ServiceUnavailableException } from "@nestjs/common";
import { API_INTERNAL_CONFIG, type ApiInternalConfig } from "@/config/api-env";
import { PROBLEM_CODE_PATTERN, RETRY_AFTER_SECONDS } from "@/common/problem.filter";
import { INTERNAL_ASSERTION_HEADER, signCallerAssertion } from "./caller-assertion";
import { INTERNAL_ROUTE_PREFIX, type AuthnOperation, type FinanceOperation, type InternalErrorBody } from "./operations";

/**
 * A downstream internal service is unavailable (ADR-0025 I9): 503 with
 * Retry-After for the public response. Never converted into success and never
 * retried automatically.
 */
export class UpstreamUnavailableException extends ServiceUnavailableException {
  readonly retryAfterSeconds = RETRY_AFTER_SECONDS;

  constructor(message = "A required service is temporarily unavailable; retry shortly", code = "service_unavailable") {
    super({ message, code });
  }
}

export interface InternalResult {
  status: number;
  body: unknown;
}

/**
 * General API → authn / finance client (ADR-0025 I3/I9). Signs a fresh caller
 * assertion per call (iss = "api", aud = callee, op, SHA-256 of the exact body
 * bytes), per-callee timeout (authn 5 s, finance 15 s), no automatic retry. Transport failures, timeouts and
 * 502/503/504 become `UpstreamUnavailableException` (503 + Retry-After); an upstream 500 stays a generic 500. A 4xx is
 * returned to the caller: `relay()` turns a public-safe business refusal into
 * the same HttpException the in-process service used to throw; a 4xx WITHOUT a
 * public title (an internal-protocol refusal — e.g. key mismatch) is a
 * deployment fault and also surfaces as 503.
 */
@Injectable()
export class InternalServiceClient {
  private readonly logger = new Logger("InternalClient");

  constructor(@Inject(API_INTERNAL_CONFIG) private readonly config: ApiInternalConfig) {}

  callAuthn(op: AuthnOperation, payload: unknown): Promise<InternalResult> {
    return this.call("authn", this.config.authnUrl, op, payload, this.config.authnTimeoutMs);
  }

  callFinance(op: FinanceOperation, payload: unknown): Promise<InternalResult> {
    return this.call("finance", this.config.financeUrl, op, payload, this.config.financeTimeoutMs);
  }

  /** Throw the public error for a non-2xx result. */
  relay(res: InternalResult): never {
    const b = (res.body ?? {}) as InternalErrorBody;
    if (res.status >= 400 && res.status < 500 && typeof b.title === "string" && b.title.length > 0) {
      const problemCode = typeof b.problemCode === "string" && PROBLEM_CODE_PATTERN.test(b.problemCode) ? b.problemCode : undefined;
      throw new HttpException(problemCode ? { message: b.title, code: problemCode } : b.title, res.status);
    }
    this.logger.error(`internal call refused without a public reason (status ${res.status}, code ${typeof b.code === "string" ? b.code.slice(0, 40) : "none"})`);
    throw new UpstreamUnavailableException();
  }

  private async call(service: "authn" | "finance", base: string, op: string, payload: unknown, timeoutMs: number): Promise<InternalResult> {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const assertion = signCallerAssertion({ iss: "api", aud: service, op, body }, this.config.callerSigningKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${base}/${INTERNAL_ROUTE_PREFIX}/${op}`, {
        method: "POST",
        headers: { "content-type": "application/json", [INTERNAL_ASSERTION_HEADER]: assertion },
        body,
        signal: controller.signal,
        redirect: "error",
      });
    } catch (e) {
      clearTimeout(timer);
      this.logger.warn(`${service} ${op}: ${controller.signal.aborted ? "timeout" : "transport failure"} (${e instanceof Error ? e.name : "unknown"})`);
      throw new UpstreamUnavailableException();
    }
    let parsed: unknown = null;
    try {
      const text = await response.text();
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 500) {
      // The callee ran and failed internally (e.g. a mandatory audit write failed and the whole
      // transaction rolled back). That is the same public outcome as before the split: a generic
      // 500, never a retryable 503 and never any upstream detail.
      this.logger.error(`${service} ${op}: upstream 500`);
      throw new InternalServerErrorException();
    }
    if (response.status > 500) {
      const b = (parsed ?? {}) as InternalErrorBody;
      this.logger.warn(`${service} ${op}: upstream ${response.status}`);
      if (response.status === 503 && typeof b.title === "string" && b.title.length > 0) {
        throw new UpstreamUnavailableException(b.title, typeof b.problemCode === "string" && PROBLEM_CODE_PATTERN.test(b.problemCode) ? b.problemCode : "service_unavailable");
      }
      throw new UpstreamUnavailableException();
    }
    return { status: response.status, body: parsed };
  }
}
