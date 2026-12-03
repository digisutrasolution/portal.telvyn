import { DynamicModule, Module } from "@nestjs/common";
import { FinancePrismaService } from "@/infra/trust-prisma.service";
import { FINANCE_CONFIG, type FinanceConfig } from "@/config/finance-env";
import { JtiReplayCache } from "@/common/internal/caller-assertion";
import {
  INTERNAL_CALLEE,
  InternalCallerGuard,
  InternalHealthController,
  READINESS_PROBE,
  type InternalCalleeOptions,
} from "@/common/internal/callee";
import { LedgerPostingService } from "@/billing/ledger-posting.service";
import { FinancialAuditDenialRecorder, FinancialAuditWriter } from "@/billing/financial-audit.writer";
import { BillingAccountProvisioningService } from "@/billing/billing-account-provisioning.service";
import { BillingAccountLifecycleService } from "@/billing/billing-account-lifecycle.service";
import { FinancialAuthorizationService } from "@/billing/financial-authorization.service";
import { FinancialPermissionGovernanceService } from "@/billing/financial-permission-governance.service";
import { PrepaidFundingService } from "@/billing/prepaid-funding.service";
import { BankReconciliationService } from "@/billing/bank-reconciliation.service";
import { FinanceActorResolver, StepUpAttestationVerifier } from "./finance-actor";
import { FinanceInternalController } from "./finance-internal.controller";
import { StepUpConsumer } from "./step-up-consumer";

/**
 * Financial service module graph (ADR-0025 I1/I7): telvyn_finance client, the
 * existing financial execution services (provisioning, lifecycle, governance,
 * audit writer / denial recorder, ledger posting and ledger-context
 * authorization — both still inert: no route, empty production catalogue), the
 * finance-side step-up consumer and attestation verifier, and the internal
 * controller. No authn client, no MFA, no telvyn_app client.
 */
@Module({})
export class FinanceModule {
  static forConfig(config: FinanceConfig): DynamicModule {
    return {
      module: FinanceModule,
      controllers: [FinanceInternalController, InternalHealthController],
      providers: [
        { provide: FINANCE_CONFIG, useValue: config },
        { provide: FinancePrismaService, useFactory: (c: FinanceConfig) => new FinancePrismaService(c.databaseUrl), inject: [FINANCE_CONFIG] },
        { provide: READINESS_PROBE, useExisting: FinancePrismaService },
        {
          provide: INTERNAL_CALLEE,
          useFactory: (c: FinanceConfig): InternalCalleeOptions => ({
            service: "finance",
            callerPublicKey: c.apiCallerPublicKey,
            replay: new JtiReplayCache(),
          }),
          inject: [FINANCE_CONFIG],
        },
        InternalCallerGuard,
        StepUpConsumer,
        StepUpAttestationVerifier,
        FinanceActorResolver,
        LedgerPostingService,
        FinancialAuditWriter,
        FinancialAuditDenialRecorder,
        BillingAccountProvisioningService,
        BillingAccountLifecycleService,
        FinancialAuthorizationService,
        FinancialPermissionGovernanceService,
        PrepaidFundingService,
        BankReconciliationService,
      ],
    };
  }
}
