import { Controller, Get, Param, ParseUUIDPipe, Query, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { requestContext } from "@/common/request-context";
import { ZodPipe } from "@/common/zod.pipe";
import { JwtAuthGuard } from "@/auth/jwt-auth.guard";
import { TenantGuard } from "@/authz/tenant.guard";
import { PermissionGuard } from "@/authz/permission.guard";
import { PlatformGuard } from "@/authz/platform.guard";
import { CurrentTenant, RequirePermissions } from "@/authz/authz.decorators";
import type { TenantContext } from "@/authz/tenant-context";
import { FinancialBalanceService } from "./financial-balance.service";
import {
  BILLING_BALANCE_READ_PERMISSION,
  ListLedgerEntriesQuery,
  ListOwnBalancesQuery,
  ListPlatformBalancesQuery,
  StatementQuery,
  type ListLedgerEntriesInput,
  type ListOwnBalancesInput,
  type ListPlatformBalancesInput,
  type StatementInput,
} from "./financial-balance.contract";

/**
 * Tenant balance / history / statement reads (Phase 13-3D; ADR-0027). The caller's OWN
 * tenant only, whatever its type: a reseller sees its own accounts, never downstream
 * tenants. No tenant filter is accepted. Read-only.
 */
@Controller("v1")
@UseGuards(JwtAuthGuard, TenantGuard, PermissionGuard)
export class TenantFinancialBalanceController {
  constructor(private readonly balances: FinancialBalanceService) {}

  @Get("billing-balances")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  list(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ListOwnBalancesQuery)) q: ListOwnBalancesInput, @Req() req: Request) {
    return this.balances.listBalances({ ctx, req: requestContext(req) }, "TENANT", q);
  }

  @Get("billing-accounts/:id/balance")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  balance(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.balances.getBalance({ ctx, req: requestContext(req) }, "TENANT", id);
  }

  @Get("billing-accounts/:id/ledger-entries")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  entries(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Query(new ZodPipe(ListLedgerEntriesQuery)) q: ListLedgerEntriesInput,
    @Req() req: Request,
  ) {
    return this.balances.listEntries({ ctx, req: requestContext(req) }, "TENANT", id, q);
  }

  @Get("billing-accounts/:id/ledger-entries/:transactionId")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  entry(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Param("transactionId", new ParseUUIDPipe()) transactionId: string,
    @Req() req: Request,
  ) {
    return this.balances.getEntry({ ctx, req: requestContext(req) }, "TENANT", id, transactionId);
  }

  @Get("billing-accounts/:id/statement")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  statement(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Query(new ZodPipe(StatementQuery)) q: StatementInput,
    @Req() req: Request,
  ) {
    return this.balances.getStatement({ ctx, req: requestContext(req) }, "TENANT", id, q);
  }
}

/**
 * Platform balance / history / statement reads (Phase 13-3D; ADR-0027): the only
 * cross-tenant path, plus the platform ledger accounts (cash_clearing) and the
 * per-currency customer-fund totals. PLATFORM tenant + the governed read key; every
 * read is audited.
 */
@Controller("v1/platform")
@UseGuards(JwtAuthGuard, TenantGuard, PlatformGuard, PermissionGuard)
export class PlatformFinancialBalanceController {
  constructor(private readonly balances: FinancialBalanceService) {}

  @Get("billing-balances")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  list(@CurrentTenant() ctx: TenantContext, @Query(new ZodPipe(ListPlatformBalancesQuery)) q: ListPlatformBalancesInput, @Req() req: Request) {
    return this.balances.listBalances({ ctx, req: requestContext(req) }, "PLATFORM", q);
  }

  @Get("billing-accounts/:id/balance")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  balance(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.balances.getBalance({ ctx, req: requestContext(req) }, "PLATFORM", id);
  }

  @Get("billing-accounts/:id/ledger-entries")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  entries(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Query(new ZodPipe(ListLedgerEntriesQuery)) q: ListLedgerEntriesInput,
    @Req() req: Request,
  ) {
    return this.balances.listEntries({ ctx, req: requestContext(req) }, "PLATFORM", id, q);
  }

  @Get("billing-accounts/:id/ledger-entries/:transactionId")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  entry(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Param("transactionId", new ParseUUIDPipe()) transactionId: string,
    @Req() req: Request,
  ) {
    return this.balances.getEntry({ ctx, req: requestContext(req) }, "PLATFORM", id, transactionId);
  }

  @Get("billing-accounts/:id/statement")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  statement(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Query(new ZodPipe(StatementQuery)) q: StatementInput,
    @Req() req: Request,
  ) {
    return this.balances.getStatement({ ctx, req: requestContext(req) }, "PLATFORM", id, q);
  }

  @Get("ledger-balances")
  @RequirePermissions(BILLING_BALANCE_READ_PERMISSION)
  ledgerBalances(@CurrentTenant() ctx: TenantContext, @Req() req: Request) {
    return this.balances.platformLedgerBalances({ ctx, req: requestContext(req) });
  }
}
