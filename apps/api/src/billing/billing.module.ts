import { Module } from "@nestjs/common";
import { PrismaService } from "@/infra/prisma.service";
import { FinancePrismaService } from "@/infra/trust-prisma.service";
import { AuthModule } from "@/auth/auth.module";
import { AuthzModule } from "@/authz/authz.module";
import { LedgerPostingService } from "./ledger-posting.service";
import { FinancialAuditDenialRecorder, FinancialAuditWriter } from "./financial-audit.writer";
import { BillingAccountProvisioningService } from "./billing-account-provisioning.service";
import { BillingAccountController } from "./billing-account.controller";
import { BillingAccountLifecycleService } from "./billing-account-lifecycle.service";
import { BillingAccountLifecycleController } from "./billing-account-lifecycle.controller";
import { FinancialReadService } from "./financial-read.service";
import { FinancialAuthorizationService } from "./financial-authorization.service";
import { PlatformFinancialReadController, TenantFinancialReadController } from "./financial-read.controller";
import { FinancialPermissionGovernanceService } from "./financial-permission-governance.service";
import { FinancialPermissionGovernanceController } from "./financial-permission-governance.controller";

/**
 * Billing module — internal financial infrastructure plus the first governed
 * financial operation.
 *
 * - `LedgerPostingService` (Phase 13-1D): the sole application path to
 *   `billing.ledger_post`; inert (no endpoint, no caller).
 * - `FinancialAuditWriter` / `FinancialAuditDenialRecorder` (S2, S5): same-
 *   transaction ALLOWED events and own-transaction DENIED events.
 * - `BillingAccountProvisioningService` + `BillingAccountController` (S5):
 *   platform-only, step-up-protected, idempotent opening of zero-balance PREPAID
 *   BillingAccounts. No money movement, no opening balance, no wallet, invoice
 *   or payment — those are later, owner-gated slices.
 * - `BillingAccountLifecycleService` + `BillingAccountLifecycleController` (S6):
 *   platform-only, step-up-protected, idempotent lifecycle transitions under the
 *   ordered account lock (ADR-0022 Amendment 6).
 * - `FinancialReadService` + the tenant / platform read controllers (S8):
 *   restricted metadata reads through SECURITY DEFINER read functions
 *   (ADR-0022 BA-12, Amendment 7).
 * - `FinancialAuthorizationService` (S7): the only producer of trusted ledger
 *   contexts (ADR-0022 BA-09, Amendment 8). Inert: its production operation
 *   catalog is empty and nothing calls it; not exported.
 * - `FinancialPermissionGovernanceService` + controller (13-3B, ADR-0024):
 *   platform-only, step-up-protected maker-checker for protected `billing.*`
 *   permissions — the only runtime path to an effective financial permission.
 */
@Module({
  imports: [AuthModule, AuthzModule],
  controllers: [
    BillingAccountController,
    BillingAccountLifecycleController,
    TenantFinancialReadController,
    PlatformFinancialReadController,
    FinancialPermissionGovernanceController,
  ],
  providers: [
    PrismaService,
    // Phase 13-3A (ADR-0023 TB-R2/R6): financial execution identity.
    FinancePrismaService,
    LedgerPostingService,
    FinancialAuditWriter,
    FinancialAuditDenialRecorder,
    BillingAccountProvisioningService,
    BillingAccountLifecycleService,
    FinancialReadService,
    FinancialAuthorizationService,
    FinancialPermissionGovernanceService,
  ],
  exports: [LedgerPostingService, FinancialAuditWriter],
})
export class BillingModule {}
