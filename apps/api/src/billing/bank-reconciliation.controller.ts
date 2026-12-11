import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { ZodPipe } from "@/common/zod.pipe";
import { requestContext } from "@/common/request-context";
import { Auth, JwtAuthGuard } from "@/auth/jwt-auth.guard";
import type { AccessClaims } from "@/auth/token.service";
import { TenantGuard } from "@/authz/tenant.guard";
import { PermissionGuard } from "@/authz/permission.guard";
import { PlatformGuard } from "@/authz/platform.guard";
import { CurrentTenant, RequirePermissions } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import type { FinanceOperation } from "@/common/internal/operations";
import { FinanceClient, assertedActor, sanitizeCorrelationId } from "./finance.client";
import { BankReconciliationReadService } from "./bank-reconciliation-read.service";
import {
  DecideMatchDto,
  DecideReceivingAccountDto,
  DecideReopenDto,
  DecideResolutionDto,
  ImportStatementDto,
  ListBankTransactionsQuery,
  ListExceptionsQuery,
  ListImportsQuery,
  ListMatchesQuery,
  ListReconFundingsQuery,
  OpenExceptionDto,
  ProposeMatchDto,
  ProposeReceivingAccountDto,
  ProposeReopenDto,
  ProposeResolutionDto,
  RECON_READ_PERMISSION,
  ReconHistoryQuery,
  SearchReceivingAccountsQuery,
  type ImportStatementInput,
  type ListBankTransactionsInput,
  type ListExceptionsInput,
  type ListImportsInput,
  type ListMatchesInput,
  type ListReconFundingsInput,
  type ReconHistoryInput,
  type SearchReceivingAccountsInput,
} from "./bank-reconciliation.contract";

/**
 * Bank reconciliation and financial exception management API (Phase 13-3E, ADR-0028).
 * PLATFORM only: no tenant route, no tenant filter.
 *
 * Reads: PlatformGuard + PermissionGuard (`billing.recon.read`), then the definer read
 * function re-verifies the actor in the database (general API, telvyn_app).
 *
 * Writes: executed by the financial service (telvyn_finance). They are authorized INSIDE
 * BankReconciliationService (PLATFORM tenant + the operation's governed key + — for
 * proposals and decisions — a fresh single-use step-up grant whose digest matches this
 * request) and again by the billing.bank_recon_* definer, not by the generic guards, so
 * every refused attempt by an authenticated member is recorded as a DENIED financial
 * audit event. No write creates, reverses or modifies a ledger posting (R1).
 */
@Controller("v1/platform/bank-reconciliation")
@UseGuards(JwtAuthGuard, TenantGuard)
export class BankReconciliationController {
  constructor(
    private readonly finance: FinanceClient,
    private readonly reads: BankReconciliationReadService,
  ) {}

  // ---- reads ---------------------------------------------------------------------------
  @Get("summary")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  summary(@CurrentTenant() ctx: TenantContext, @Req() req: Request) {
    return this.reads.summary({ ctx, req: requestContext(req) });
  }

  @Get("receiving-accounts")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  accounts(@CurrentTenant() ctx: TenantContext, @Req() req: Request) {
    return this.reads.accounts({ ctx, req: requestContext(req) });
  }

  /** Keyset search (13-3F, WS-D selector). Declared before `receiving-accounts/:id`. */
  @Get("receiving-accounts/search")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  searchAccounts(
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(SearchReceivingAccountsQuery)) q: SearchReceivingAccountsInput,
    @Req() req: Request,
  ) {
    return this.reads.searchAccounts({ ctx, req: requestContext(req) }, q);
  }

  @Get("receiving-accounts/:id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  account(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.account({ ctx, req: requestContext(req) }, id);
  }

  @Get("imports")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  imports(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ListImportsQuery)) q: ListImportsInput, @Req() req: Request) {
    return this.reads.imports({ ctx, req: requestContext(req) }, q);
  }

  @Get("imports/:id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  importById(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.importById({ ctx, req: requestContext(req) }, id);
  }

  @Get("transactions")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  transactions(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ListBankTransactionsQuery)) q: ListBankTransactionsInput, @Req() req: Request) {
    return this.reads.transactions({ ctx, req: requestContext(req) }, q);
  }

  @Get("transactions/:id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  transaction(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.transactionById({ ctx, req: requestContext(req) }, id);
  }

  @Get("transactions/:id/candidates")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  candidates(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.candidates({ ctx, req: requestContext(req) }, id);
  }

  @Get("fundings")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  fundings(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ListReconFundingsQuery)) q: ListReconFundingsInput, @Req() req: Request) {
    return this.reads.fundings({ ctx, req: requestContext(req) }, q);
  }

  @Get("matches")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  matches(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ListMatchesQuery)) q: ListMatchesInput, @Req() req: Request) {
    return this.reads.matches({ ctx, req: requestContext(req) }, q);
  }

  @Get("matches/:id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  match(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.matchById({ ctx, req: requestContext(req) }, id);
  }

  @Get("exceptions")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  exceptions(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ListExceptionsQuery)) q: ListExceptionsInput, @Req() req: Request) {
    return this.reads.exceptions({ ctx, req: requestContext(req) }, q);
  }

  @Get("exceptions/:id")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  exception(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.exceptionById({ ctx, req: requestContext(req) }, id);
  }

  @Get("history")
  @UseGuards(PlatformGuard, PermissionGuard)
  @RequirePermissions(RECON_READ_PERMISSION)
  history(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ReconHistoryQuery)) q: ReconHistoryInput, @Req() req: Request) {
    return this.reads.history({ ctx, req: requestContext(req) }, q);
  }

  // ---- writes (maker / checker) -----------------------------------------------------------
  /** Maker: register a receiving account (PENDING until a different member approves). */
  @Post("receiving-accounts")
  proposeAccount(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(ProposeReceivingAccountDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.account_propose", auth, ctx, req, res, { request: body }, correlationId);
  }

  @Post("receiving-accounts/:id/decision")
  @HttpCode(200)
  decideAccount(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(DecideReceivingAccountDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.account_decide", auth, ctx, req, res, { receivingAccountId: id, request: body }, correlationId);
  }

  /** Validate and count a statement without storing anything (the import, rolled back). */
  @Post("imports/preview")
  @HttpCode(200)
  previewImport(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(ImportStatementDto)) body: ImportStatementInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.import_preview", auth, ctx, req, res, { request: body }, correlationId);
  }

  @Post("imports")
  importStatement(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(ImportStatementDto)) body: ImportStatementInput,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.import", auth, ctx, req, res, { request: body }, correlationId);
  }

  /** Maker: propose a one-to-one match (never confirmed automatically). */
  @Post("matches")
  proposeMatch(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(ProposeMatchDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.match_propose", auth, ctx, req, res, { request: body }, correlationId);
  }

  /** Checker: confirm or reject the reviewed match (expectedDetailsHash). */
  @Post("matches/:id/decision")
  @HttpCode(200)
  decideMatch(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(DecideMatchDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.match_decide", auth, ctx, req, res, { matchId: id, request: body }, correlationId);
  }

  @Post("matches/:id/reopen")
  @HttpCode(200)
  proposeReopen(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(ProposeReopenDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.reopen_propose", auth, ctx, req, res, { matchId: id, request: body }, correlationId);
  }

  @Post("matches/:id/reopen-decision")
  @HttpCode(200)
  decideReopen(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(DecideReopenDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.reopen_decide", auth, ctx, req, res, { matchId: id, request: body }, correlationId);
  }

  @Post("exceptions")
  openException(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Body(new ZodPipe(OpenExceptionDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.exception_open", auth, ctx, req, res, { request: body }, correlationId);
  }

  @Post("exceptions/:id/resolution")
  @HttpCode(200)
  proposeResolution(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(ProposeResolutionDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.exception_propose", auth, ctx, req, res, { exceptionId: id, request: body }, correlationId);
  }

  @Post("exceptions/:id/decision")
  @HttpCode(200)
  decideResolution(
    @Auth() auth: AccessClaims,
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(DecideResolutionDto)) body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.write("bank_recon.exception_decide", auth, ctx, req, res, { exceptionId: id, request: body }, correlationId);
  }

  private async write(
    op: Extract<FinanceOperation, `bank_recon.${string}`>,
    auth: AccessClaims,
    ctx: TenantContext,
    req: Request,
    res: Response,
    payload: Record<string, unknown>,
    correlationId: string | undefined,
  ): Promise<unknown> {
    const out = await this.finance.execute(
      op,
      { actor: assertedActor(auth, ctx), ...payload, correlationId: sanitizeCorrelationId(correlationId) },
      ctx,
      req,
    );
    res.status(out.status);
    return out.result;
  }
}
