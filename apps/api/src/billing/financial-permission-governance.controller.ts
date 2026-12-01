import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { ZodPipe } from "@/common/zod.pipe";
import { Auth, JwtAuthGuard } from "@/auth/jwt-auth.guard";
import type { AccessClaims } from "@/auth/token.service";
import { TenantGuard } from "@/authz/tenant.guard";
import { PermissionGuard } from "@/authz/permission.guard";
import { PlatformGuard } from "@/authz/platform.guard";
import { CurrentTenant, RequirePermissions } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import { FinanceClient, assertedActor, sanitizeCorrelationId } from "./finance.client";
import {
  ApproveFinancialPermissionRequestDto,
  CancelFinancialPermissionRequestDto,
  CreateFinancialPermissionRequestDto,
  GOVERNANCE_READ_PERMISSION,
  ListFinancialPermissionAssignmentsQuery,
  ListFinancialPermissionRequestsQuery,
  RejectFinancialPermissionRequestDto,
  RevokeFinancialPermissionAssignmentDto,
  type ApproveFinancialPermissionRequestInput,
  type CancelFinancialPermissionRequestInput,
  type CreateFinancialPermissionRequestInput,
  type ListFinancialPermissionAssignmentsInput,
  type ListFinancialPermissionRequestsInput,
  type RejectFinancialPermissionRequestInput,
  type RevokeFinancialPermissionAssignmentInput,
} from "./financial-permission-governance.contract";

/**
 * Platform financial permission governance API — maker-checker (Phase 13-3B,
 * ADR-0024).
 *
 * Executed by the financial service (ADR-0025 I7) — writes AND reads, because
 * the governance tables are readable only by telvyn_finance. This controller
 * forwards the authenticated actor and the strict body (including the step-up
 * attestation) and writes the returned security telemetry.
 *
 * Actions (request / approve / reject / cancel / revoke) are deny-by-default and
 * authorized INSIDE FinancialPermissionGovernanceService in `finance` (PLATFORM tenant + the
 * action's governance key + a fresh single-use step-up grant for the action's
 * purpose) and again by the billing.fin_gov_* definer function — not by the
 * generic PermissionGuard/PlatformGuard — so that every refused attempt by an
 * authenticated member is recorded as a DENIED financial audit event.
 *
 * Reads additionally pass PlatformGuard + PermissionGuard (`billing.governance.read`)
 * and are re-verified against the caller's ACTIVE assignment in the read
 * transaction. Unauthenticated requests and members without an active tenant
 * are refused by JwtAuthGuard / TenantGuard before reaching either path.
 */
@Controller("v1/platform")
@UseGuards(JwtAuthGuard, TenantGuard)
export class FinancialPermissionGovernanceController {
  constructor(private readonly finance: FinanceClient) {}

  /** Maker: 201 a new PENDING request; 200 a replay of an identical earlier request (same idempotencyKey). */
  @Post("financial-permission-requests")
  async create(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(CreateFinancialPermissionRequestDto)) body: CreateFinancialPermissionRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.finance.execute(
      "financial_permission.request",
      { actor: assertedActor(auth, ctx), request: body, correlationId: sanitizeCorrelationId(correlationId) },
      ctx,
      req,
    );
    res.status(out.status);
    return out.result;
  }

  @Get("financial-permission-requests")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(GOVERNANCE_READ_PERMISSION)
  async list(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListFinancialPermissionRequestsQuery)) q: ListFinancialPermissionRequestsInput,
    @Req() req: Request,
  ) {
    const out = await this.finance.execute("financial_permission.list_requests", { actor: assertedActor(auth, ctx), query: q }, ctx, req);
    return out.result;
  }

  @Get("financial-permission-requests/:id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(GOVERNANCE_READ_PERMISSION)
  async get(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ) {
    const out = await this.finance.execute("financial_permission.get_request", { actor: assertedActor(auth, ctx), requestId: id }, ctx, req);
    if (out.result === null) throw new NotFoundException("Financial permission request not found");
    return out.result;
  }

  /** Checker: approve the reviewed request (expectedDetailsHash). 409 `request_expired` when it had expired. */
  @Post("financial-permission-requests/:id/approve")
  @HttpCode(200)
  async approve(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(ApproveFinancialPermissionRequestDto)) body: ApproveFinancialPermissionRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.write("financial_permission.approve", auth, ctx, req, { requestId: id, request: body }, correlationId);
  }

  @Post("financial-permission-requests/:id/reject")
  @HttpCode(200)
  async reject(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(RejectFinancialPermissionRequestDto)) body: RejectFinancialPermissionRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.write("financial_permission.reject", auth, ctx, req, { requestId: id, request: body }, correlationId);
  }

  /** Maker: cancel one's own PENDING request. */
  @Post("financial-permission-requests/:id/cancel")
  @HttpCode(200)
  async cancel(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(CancelFinancialPermissionRequestDto)) body: CancelFinancialPermissionRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.write("financial_permission.cancel", auth, ctx, req, { requestId: id, request: body }, correlationId);
  }

  @Get("financial-permission-assignments")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(GOVERNANCE_READ_PERMISSION)
  async listAssignments(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListFinancialPermissionAssignmentsQuery)) q: ListFinancialPermissionAssignmentsInput,
    @Req() req: Request,
  ) {
    const out = await this.finance.execute("financial_permission.list_assignments", { actor: assertedActor(auth, ctx), query: q }, ctx, req);
    return out.result;
  }

  /** Emergency revocation: a single authorized actor removes the authority immediately. */
  @Post("financial-permission-assignments/:id/revoke")
  @HttpCode(200)
  async revoke(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(RevokeFinancialPermissionAssignmentDto)) body: RevokeFinancialPermissionAssignmentInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.write("financial_permission.revoke", auth, ctx, req, { assignmentId: id, request: body }, correlationId);
  }

  /** A 200-status governance decision forwarded to finance. */
  private async write(
    op: "financial_permission.approve" | "financial_permission.reject" | "financial_permission.cancel" | "financial_permission.revoke",
    auth: AccessClaims,
    ctx: TenantContext,
    req: Request,
    fields: Record<string, unknown>,
    correlationId: string | undefined,
  ): Promise<unknown> {
    const out = await this.finance.execute(
      op,
      { actor: assertedActor(auth, ctx), ...fields, correlationId: sanitizeCorrelationId(correlationId) },
      ctx,
      req,
    );
    return out.result;
  }
}
