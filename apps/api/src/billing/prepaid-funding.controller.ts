import { Body, Controller, Get, Headers, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { ZodPipe } from "@/common/zod.pipe";
import { Auth, JwtAuthGuard } from "@/auth/jwt-auth.guard";
import type { AccessClaims } from "@/auth/token.service";
import { TenantGuard } from "@/authz/tenant.guard";
import { PermissionGuard } from "@/authz/permission.guard";
import { PlatformGuard } from "@/authz/platform.guard";
import { CurrentTenant, RequirePermissions } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import type { FinanceOperation } from "@/common/internal/operations";
import { FinanceClient, assertedActor, sanitizeCorrelationId } from "./finance.client";
import {
  ApproveFundingRequestDto,
  CancelFundingRequestDto,
  CreateFundingRequestDto,
  ListFundingRequestsQuery,
  PREPAID_FUNDING_PERMISSION,
  RejectFundingRequestDto,
  type ApproveFundingRequestInput,
  type CancelFundingRequestInput,
  type CreateFundingRequestInput,
  type ListFundingRequestsInput,
  type RejectFundingRequestInput,
} from "./prepaid-funding.contract";

/**
 * Prepaid manual funding API — maker-checker (Phase 13-3C, ADR-0026 F11).
 *
 * Executed by the financial service (writes and reads: telvyn_app holds no
 * privilege on PrepaidFundingRequest). Writes are authorized INSIDE
 * PrepaidFundingService in `finance` (PLATFORM tenant + billing.funding.manual +
 * a fresh single-use step-up grant — confirmed out of band for request/approve —
 * whose digest matches this request) and again by the billing.prepaid_funding_*
 * definer, not by the generic guards, so every refused attempt by an
 * authenticated member is recorded as a DENIED financial audit event. Reads pass
 * PlatformGuard + PermissionGuard and are re-verified in the read transaction.
 */
@Controller("v1/billing/funding-requests")
@UseGuards(JwtAuthGuard, TenantGuard)
export class PrepaidFundingController {
  constructor(private readonly finance: FinanceClient) {}

  /** Maker: 201 a new PENDING request; 200 a replay of an identical earlier request (same idempotencyKey). */
  @Post()
  async create(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(CreateFundingRequestDto)) body: CreateFundingRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.finance.execute(
      "prepaid_funding.request",
      { actor: assertedActor(auth, ctx), request: body, correlationId: sanitizeCorrelationId(correlationId) },
      ctx,
      req,
    );
    res.status(out.status);
    return out.result;
  }

  @Get()
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(PREPAID_FUNDING_PERMISSION)
  async list(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListFundingRequestsQuery)) q: ListFundingRequestsInput,
    @Req() req: Request,
  ) {
    const out = await this.finance.execute("prepaid_funding.list", { actor: assertedActor(auth, ctx), query: q }, ctx, req);
    return out.result;
  }

  @Get(":id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(PREPAID_FUNDING_PERMISSION)
  async get(@Auth() auth: AccessClaims, @CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    const out = await this.finance.execute("prepaid_funding.get", { actor: assertedActor(auth, ctx), requestId: id }, ctx, req);
    if (out.result === null) throw new NotFoundException("Funding request not found");
    return out.result;
  }

  /** Checker: approve the reviewed request (expectedDetailsHash) — posts ONE ledger transaction. */
  @Post(":id/approve")
  @HttpCode(200)
  approve(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(ApproveFundingRequestDto)) body: ApproveFundingRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.write("prepaid_funding.approve", auth, ctx, req, id, body, correlationId);
  }

  @Post(":id/reject")
  @HttpCode(200)
  reject(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(RejectFundingRequestDto)) body: RejectFundingRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.write("prepaid_funding.reject", auth, ctx, req, id, body, correlationId);
  }

  /** Maker: cancel one's own PENDING request. */
  @Post(":id/cancel")
  @HttpCode(200)
  cancel(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(CancelFundingRequestDto)) body: CancelFundingRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.write("prepaid_funding.cancel", auth, ctx, req, id, body, correlationId);
  }

  private async write(
    op: Extract<FinanceOperation, "prepaid_funding.approve" | "prepaid_funding.reject" | "prepaid_funding.cancel">,
    auth: AccessClaims,
    ctx: TenantContext,
    req: Request,
    requestId: string,
    request: unknown,
    correlationId: string | undefined,
  ): Promise<unknown> {
    const out = await this.finance.execute(
      op,
      { actor: assertedActor(auth, ctx), requestId, request, correlationId: sanitizeCorrelationId(correlationId) },
      ctx,
      req,
    );
    return out.result;
  }
}
