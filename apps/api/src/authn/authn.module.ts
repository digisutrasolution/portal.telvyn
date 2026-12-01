import { DynamicModule, Logger, Module } from "@nestjs/common";
import { AuthnPrismaService } from "@/infra/trust-prisma.service";
import { AUTHN_CONFIG, type AuthnConfig } from "@/config/authn-env";
import { JtiReplayCache } from "@/common/internal/caller-assertion";
import {
  INTERNAL_CALLEE,
  InternalCallerGuard,
  InternalHealthController,
  READINESS_PROBE,
  type InternalCalleeOptions,
} from "@/common/internal/callee";
import { AuthnInternalController } from "./authn-internal.controller";
import { MfaService } from "./mfa.service";
import { StepUpIssuer } from "./step-up-issuer.service";
import { deriveConfirmationMacKey, StepUpConfirmationService } from "./step-up-confirmation.service";
import { TotpFailureLimiter } from "./totp-failure-limiter";
import { AuthnMessageDeliveryService, DEFAULT_DELIVERY_OPTIONS } from "./authn-message-delivery.service";

/**
 * Authentication service module graph (ADR-0025 I1): telvyn_authn client, MFA,
 * step-up issuance, out-of-band confirmation (ADR-0026 F9), its outbox delivery / retention
 * worker (TXSIG-DELIVERY-001) and the internal controller — nothing else. Built from ONE
 * config object (no global), so a test process can host it next to the others.
 */
@Module({})
export class AuthnModule {
  static forConfig(config: AuthnConfig): DynamicModule {
    return {
      module: AuthnModule,
      controllers: [AuthnInternalController, InternalHealthController],
      providers: [
        { provide: AUTHN_CONFIG, useValue: config },
        { provide: AuthnPrismaService, useFactory: (c: AuthnConfig) => new AuthnPrismaService(c.databaseUrl), inject: [AUTHN_CONFIG] },
        { provide: READINESS_PROBE, useExisting: AuthnPrismaService },
        { provide: TotpFailureLimiter, useFactory: () => new TotpFailureLimiter() },
        {
          provide: MfaService,
          useFactory: (p: AuthnPrismaService, c: AuthnConfig, l: TotpFailureLimiter) =>
            new MfaService(p, { keys: { current: c.mfaEncryptionKey, legacy: c.mfaLegacyDecryptionKey }, issuer: c.mfaIssuer }, l),
          inject: [AuthnPrismaService, AUTHN_CONFIG, TotpFailureLimiter],
        },
        {
          provide: StepUpConfirmationService,
          useFactory: (p: AuthnPrismaService, c: AuthnConfig) => new StepUpConfirmationService(p, deriveConfirmationMacKey(c.mfaEncryptionKey)),
          inject: [AuthnPrismaService, AUTHN_CONFIG],
        },
        {
          provide: AuthnMessageDeliveryService,
          // No production transport is approved (config "disabled" → null): nothing is sent,
          // the retention sweep still runs. outboxIntervalSeconds 0 = no background loop.
          useFactory: (p: AuthnPrismaService, c: AuthnConfig) =>
            new AuthnMessageDeliveryService(p, null, new Logger("AuthnMessageDelivery"), {
              ...DEFAULT_DELIVERY_OPTIONS,
              intervalMs: c.outboxIntervalSeconds * 1000,
            }),
          inject: [AuthnPrismaService, AUTHN_CONFIG],
        },
        {
          provide: StepUpIssuer,
          useFactory: (p: AuthnPrismaService, m: MfaService, c: AuthnConfig, s: StepUpConfirmationService) =>
            new StepUpIssuer(p, m, { key: c.attestationSigningKey, kid: c.attestationKeyId }, s),
          inject: [AuthnPrismaService, MfaService, AUTHN_CONFIG, StepUpConfirmationService],
        },
        {
          provide: INTERNAL_CALLEE,
          useFactory: (c: AuthnConfig): InternalCalleeOptions => ({
            service: "authn",
            callerPublicKey: c.apiCallerPublicKey,
            replay: new JtiReplayCache(),
          }),
          inject: [AUTHN_CONFIG],
        },
        InternalCallerGuard,
      ],
    };
  }
}
