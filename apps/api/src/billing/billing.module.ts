import { Module } from "@nestjs/common";
import { PrismaService } from "@/infra/prisma.service";
import { AuthModule } from "@/auth/auth.module";
import { AuthzModule } from "@/authz/authz.module";
import { BillingAccountController } from "./billing-account.controller";
import { BillingAccountLifecycleController } from "./billing-account-lifecycle.controller";
import { FinancialReadService } from "./financial-read.service";
import { FinancialBalanceService } from "./financial-balance.service";
import { PlatformFinancialBalanceController, TenantFinancialBalanceController } from "./financial-balance.controller";
import { PlatformFinancialReadController, TenantFinancialReadController } from "./financial-read.controller";
import { FinancialPermissionGovernanceController } from "./financial-permission-governance.controller";
import { PrepaidFundingController } from "./prepaid-funding.controller";
import { FinanceClient } from "./finance.client";
import { BankReconciliationController } from "./bank-reconciliation.controller";
import { BankReconciliationReadService } from "./bank-reconciliation-read.service";

/**
 * Billing module of the GENERAL API process (ADR-0025, TB-RR-1).
 *
 * Since process isolation the general API holds no telvyn_finance credential and
 * executes no financial write. It contains:
 * - the public billing write controllers (provisioning S5, lifecycle S6,
 *   governance 13-3B), which forward to the financial service through
 *   `FinanceClient` and write the returned security telemetry;
 * - `FinancialReadService` + the tenant / platform read controllers (S8):
 *   restricted metadata reads through SECURITY DEFINER read functions on
 *   telvyn_app (ADR-0022 BA-12, Amendment 7);
 * - `FinancialBalanceService` + the tenant / platform balance controllers (13-3D,
 *   ADR-0027): ledger-derived balances, history and on-demand statements through
 *   the same kind of read functions (governed key `billing.balance.read`);
 * - `BankReconciliationReadService` + `BankReconciliationController` (13-3E, ADR-0028):
 *   PLATFORM-only reconciliation reads through billing.bank_recon_*_read
 *   (`billing.recon.read`); reconciliation writes forward to the financial service.
 *
 * `LedgerPostingService`, the financial audit writers, the provisioning /
 * lifecycle / governance services and `FinancialAuthorizationService` run only
 * in the financial service (`src/finance/finance.module.ts`).
 */
@Module({
  imports: [AuthModule, AuthzModule],
  controllers: [
    BillingAccountController,
    BillingAccountLifecycleController,
    TenantFinancialReadController,
    PlatformFinancialReadController,
    TenantFinancialBalanceController,
    PlatformFinancialBalanceController,
    FinancialPermissionGovernanceController,
    PrepaidFundingController,
    BankReconciliationController,
  ],
  providers: [PrismaService, FinancialReadService, FinancialBalanceService, BankReconciliationReadService, FinanceClient],
})
export class BillingModule {}
