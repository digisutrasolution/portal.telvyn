import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { requestContext } from "@/common/request-context";
import { ZodPipe } from "@/common/zod.pipe";
import { Auth, JwtAuthGuard } from "@/auth/jwt-auth.guard";
import type { AccessClaims } from "@/auth/token.service";
import { TenantGuard } from "@/authz/tenant.guard";
import { PermissionGuard } from "@/authz/permission.guard";
import { PlatformGuard } from "@/authz/platform.guard";
import { CurrentTenant, RequirePermissions } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import { FinancialPermissionGovernanceService, type GovernanceCaller } from "./financial-permission-governance.service";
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

const CORRELATION_ID = /^[A-Za-z0-9\-_.:]{1,128}$/;

function caller(auth: AccessClaims, ctx: TenantContext, req: Request, correlationId: string | undefined): GovernanceCaller {
  return {
    ctx,
    // Server-derived session (JWT `sid`) — the step-up grant must be bound to it.
    sessionId: auth.sid,
    req: requestContext(req),
    correlationId: correlationId && CORRELATION_ID.test(correlationId) ? correlationId : null,
  };
}

/**
 * Platform financial permission governance API — maker-checker (Phase 13-3B,
 * ADR-0024).
 *
 * Actions (request / approve / reject / cancel / revoke) are deny-by-default and
 * authorized INSIDE FinancialPermissionGovernanceService (PLATFORM tenant + the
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
  constructor(private readonly governance: FinancialPermissionGovernanceService) {}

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
    const result = await this.governance.createRequest(caller(auth, ctx, req, correlationId), body);
    res.status(result.replayed ? 200 : 201);
    return result;
  }

  @Get("financial-permission-requests")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(GOVERNANCE_READ_PERMISSION)
  list(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListFinancialPermissionRequestsQuery)) q: ListFinancialPermissionRequestsInput,
    @Req() req: Request,
  ) {
    return this.governance.listRequests(caller(auth, ctx, req, undefined), q);
  }

  @Get("financial-permission-requests/:id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(GOVERNANCE_READ_PERMISSION)
  get(@Auth() auth: AccessClaims, @CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.governance.getRequest(caller(auth, ctx, req, undefined), id);
  }

  /** Checker: approve the reviewed request (expectedDetailsHash). 409 `request_expired` when it had expired. */
  @Post("financial-permission-requests/:id/approve")
  @HttpCode(200)
  approve(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(ApproveFinancialPermissionRequestDto)) body: ApproveFinancialPermissionRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.governance.approveRequest(caller(auth, ctx, req, correlationId), id, body);
  }

  @Post("financial-permission-requests/:id/reject")
  @HttpCode(200)
  reject(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(RejectFinancialPermissionRequestDto)) body: RejectFinancialPermissionRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.governance.rejectRequest(caller(auth, ctx, req, correlationId), id, body);
  }

  /** Maker: cancel one's own PENDING request. */
  @Post("financial-permission-requests/:id/cancel")
  @HttpCode(200)
  cancel(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(CancelFinancialPermissionRequestDto)) body: CancelFinancialPermissionRequestInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.governance.cancelRequest(caller(auth, ctx, req, correlationId), id, body);
  }

  @Get("financial-permission-assignments")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(GOVERNANCE_READ_PERMISSION)
  listAssignments(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListFinancialPermissionAssignmentsQuery)) q: ListFinancialPermissionAssignmentsInput,
    @Req() req: Request,
  ) {
    return this.governance.listAssignments(caller(auth, ctx, req, undefined), q);
  }

  /** Emergency revocation: a single authorized actor removes the authority immediately. */
  @Post("financial-permission-assignments/:id/revoke")
  @HttpCode(200)
  revoke(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(RevokeFinancialPermissionAssignmentDto)) body: RevokeFinancialPermissionAssignmentInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
  ) {
    return this.governance.revokeAssignment(caller(auth, ctx, req, correlationId), id, body);
  }
}
