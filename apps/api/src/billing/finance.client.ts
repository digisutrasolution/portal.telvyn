import { Injectable } from "@nestjs/common";
import type { Request } from "express";
import { requestContext } from "@/common/request-context";
import { InternalServiceClient } from "@/common/internal/internal-client";
import type { FinanceOperation, FinanceResult, AssertedActor } from "@/common/internal/operations";
import type { AccessClaims } from "@/auth/token.service";
import type { TenantContext } from "@/authz/tenant-context";
import { AuditService } from "@/authz/audit.service";

const CORRELATION_ID = /^[A-Za-z0-9\-_.:]{1,128}$/;

/** Accept a client correlation id only in the documented shape; otherwise none. */
export function sanitizeCorrelationId(value: string | undefined): string | null {
  return value && CORRELATION_ID.test(value) ? value : null;
}

/** The actor the general API asserts to finance: token subject + session and the server-built tenant context. */
export function assertedActor(auth: AccessClaims, ctx: TenantContext): AssertedActor {
  return { userId: auth.sub, sessionId: auth.sid, tenantId: ctx.tenantId };
}

/**
 * The general API's view of the financial service (ADR-0025 I7). The API holds
 * no telvyn_finance credential: every step-up-protected financial write and the
 * governance reads execute in `finance`, which re-derives the actor's authority
 * from the database and verifies the step-up attestation. The operational audit
 * (security telemetry) the finance service returns is written HERE, with this
 * request's network context, through the tenant-scoped AuditService.
 *
 * Transport failure / timeout / 5xx → 503 + Retry-After (never success, never
 * retried); public-safe business refusals are relayed unchanged.
 */
@Injectable()
export class FinanceClient {
  constructor(
    private readonly client: InternalServiceClient,
    private readonly audit: AuditService,
  ) {}

  async execute<T>(op: FinanceOperation, payload: unknown, ctx: TenantContext, req: Request): Promise<FinanceResult<T>> {
    const res = await this.client.callFinance(op, payload);
    if (res.status !== 200) this.client.relay(res);
    const out = res.body as FinanceResult<T>;
    if (out.telemetry) {
      await this.audit.log({
        ctx,
        req: requestContext(req),
        action: out.telemetry.action,
        resource: out.telemetry.resource,
        resourceId: out.telemetry.resourceId,
        metadata: out.telemetry.metadata,
      });
    }
    return out;
  }
}
