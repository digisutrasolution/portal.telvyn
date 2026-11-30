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
import { FinancialReadService } from "./financial-read.service";
import {
  BILLING_ACCOUNT_READ_PERMISSION,
  BILLING_AUDIT_READ_PERMISSION,
  BILLING_LIFECYCLE_READ_PERMISSION,
  ListFinancialAuditQuery,
  ListOwnBillingAccountsQuery,
  ListPlatformBillingAccountsQuery,
  ListTransitionsQuery,
  type ListFinancialAuditInput,
  type ListOwnBillingAccountsInput,
  type ListPlatformBillingAccountsInput,
  type ListTransitionsInput,
} from "./financial-read.contract";

/**
 * Tenant financial metadata reads (Phase 13-2B S8): the caller's OWN tenant
 * only, whatever its type (a reseller sees its own accounts, never downstream
 * tenants — BA-12). No tenant filter is accepted.
 */
@Controller("v1/billing-accounts")
@UseGuards(JwtAuthGuard, TenantGuard, PermissionGuard)
export class TenantFinancialReadController {
  constructor(private readonly reads: FinancialReadService) {}

  @Get()
  @RequirePermissions(BILLING_ACCOUNT_READ_PERMISSION)
  list(
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListOwnBillingAccountsQuery)) q: ListOwnBillingAccountsInput,
    @Req() req: Request,
  ) {
    return this.reads.listAccounts({ ctx, req: requestContext(req) }, "TENANT", q);
  }

  @Get(":id")
  @RequirePermissions(BILLING_ACCOUNT_READ_PERMISSION)
  get(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.getAccount({ ctx, req: requestContext(req) }, "TENANT", id);
  }

  @Get(":id/transitions")
  @RequirePermissions(BILLING_LIFECYCLE_READ_PERMISSION)
  transitions(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Query(new ZodPipe(ListTransitionsQuery)) q: ListTransitionsInput,
    @Req() req: Request,
  ) {
    return this.reads.listTransitions({ ctx, req: requestContext(req) }, "TENANT", id, q);
  }
}

/**
 * Platform financial metadata reads (Phase 13-2B S8): the only cross-tenant path
 * (BA-01). PLATFORM tenant + the explicit read key; every read is audited.
 */
@Controller("v1/platform")
@UseGuards(JwtAuthGuard, TenantGuard, PlatformGuard, PermissionGuard)
export class PlatformFinancialReadController {
  constructor(private readonly reads: FinancialReadService) {}

  @Get("billing-accounts")
  @RequirePermissions(BILLING_ACCOUNT_READ_PERMISSION)
  list(
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListPlatformBillingAccountsQuery)) q: ListPlatformBillingAccountsInput,
    @Req() req: Request,
  ) {
    return this.reads.listAccounts({ ctx, req: requestContext(req) }, "PLATFORM", q);
  }

  @Get("billing-accounts/:id")
  @RequirePermissions(BILLING_ACCOUNT_READ_PERMISSION)
  get(@CurrentTenant() ctx: TenantContext, @Param("id", new ParseUUIDPipe()) id: string, @Req() req: Request) {
    return this.reads.getAccount({ ctx, req: requestContext(req) }, "PLATFORM", id);
  }

  @Get("billing-accounts/:id/transitions")
  @RequirePermissions(BILLING_LIFECYCLE_READ_PERMISSION)
  transitions(
    @CurrentTenant() ctx: TenantContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Query(new ZodPipe(ListTransitionsQuery)) q: ListTransitionsInput,
    @Req() req: Request,
  ) {
    return this.reads.listTransitions({ ctx, req: requestContext(req) }, "PLATFORM", id, q);
  }

  @Get("financial-audit-events")
  @RequirePermissions(BILLING_AUDIT_READ_PERMISSION)
  audit(
    @CurrentTenant() ctx: TenantContext,
    @Query(new ZodPipe(ListFinancialAuditQuery)) q: ListFinancialAuditInput,
    @Req() req: Request,
  ) {
    return this.reads.listAuditEvents({ ctx, req: requestContext(req) }, q);
  }
}
