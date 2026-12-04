# WS-E route-coverage table (generated)

Generated 2026-12-04 from NestJS decorator metadata by the same code as the invariant test
`apps/api/src/authz/route-coverage.test.ts` (baseline `main` `f32a378` + WS-E branch). **EXECUTED.**
210 discoverable handlers across the API, `authn` and `finance` processes (the private trivial
`GET /healthz` in `app.module.ts` is not enumerated). Every row is in an approved class; the test fails
on any route that is not.

| Class | Count | Meaning |
|---|---|---|
| `permissioned` | 132 | `JwtAuthGuard → TenantGuard → [PlatformGuard →] PermissionGuard`, every key in the permission catalog; platform surfaces carry `PlatformGuard` |
| `internal` | 33 | `InternalCallerGuard` + `@InternalOperation` (signed caller assertion, ADR-0025); not reachable from the public API process |
| `finance-delegated` | 22 | `JwtAuthGuard → TenantGuard`; the finance service is the authority (governed permission + MFA + step-up + maker-checker, ADR-0023/0024/0026/0028). Frozen list in the test |
| `self-session` | 11 | `JwtAuthGuard` only, `AuthController` (caller's own session, MFA, identity) |
| `public` | 9 | frozen allowlist: health, login, MFA verify, refresh, reset/verify confirm, node heartbeat (credential-authenticated in handler) — all rate-limited or token-bound |
| `step-up` | 2 | `JwtAuthGuard → TenantGuard`, `StepUpController` (issues a step-up for the caller only) |
| `any-member` | 1 | `GET /v1/me/context` — explicit `@AllowAnyMember(reason)` |

Input validation: every `@Body`, `@Query` and named `@Param` passes through a validating pipe
(`ZodPipe` / `ParseUUIDPipe`) — 0 exceptions.

| # | Route | Handler | Guards (in order) | Permission / basis | Class | Unvalidated inputs |
|---|---|---|---|---|---|---|
| 1 | `GET /healthz` | InternalHealthController.health | — | — | public | none |
| 2 | `POST /internal/v1/bank_recon.account_decide` | FinanceInternalController.reconAccountDecide | InternalCallerGuard | op bank_recon.account_decide | internal | none |
| 3 | `POST /internal/v1/bank_recon.account_propose` | FinanceInternalController.reconAccountPropose | InternalCallerGuard | op bank_recon.account_propose | internal | none |
| 4 | `POST /internal/v1/bank_recon.exception_decide` | FinanceInternalController.reconExceptionDecide | InternalCallerGuard | op bank_recon.exception_decide | internal | none |
| 5 | `POST /internal/v1/bank_recon.exception_open` | FinanceInternalController.reconExceptionOpen | InternalCallerGuard | op bank_recon.exception_open | internal | none |
| 6 | `POST /internal/v1/bank_recon.exception_propose` | FinanceInternalController.reconExceptionPropose | InternalCallerGuard | op bank_recon.exception_propose | internal | none |
| 7 | `POST /internal/v1/bank_recon.import` | FinanceInternalController.reconImport | InternalCallerGuard | op bank_recon.import | internal | none |
| 8 | `POST /internal/v1/bank_recon.import_preview` | FinanceInternalController.reconImportPreview | InternalCallerGuard | op bank_recon.import_preview | internal | none |
| 9 | `POST /internal/v1/bank_recon.match_decide` | FinanceInternalController.reconMatchDecide | InternalCallerGuard | op bank_recon.match_decide | internal | none |
| 10 | `POST /internal/v1/bank_recon.match_propose` | FinanceInternalController.reconMatchPropose | InternalCallerGuard | op bank_recon.match_propose | internal | none |
| 11 | `POST /internal/v1/bank_recon.reopen_decide` | FinanceInternalController.reconReopenDecide | InternalCallerGuard | op bank_recon.reopen_decide | internal | none |
| 12 | `POST /internal/v1/bank_recon.reopen_propose` | FinanceInternalController.reconReopenPropose | InternalCallerGuard | op bank_recon.reopen_propose | internal | none |
| 13 | `POST /internal/v1/billing_account.provision` | FinanceInternalController.provision | InternalCallerGuard | op billing_account.provision | internal | none |
| 14 | `POST /internal/v1/billing_account.transition` | FinanceInternalController.transition | InternalCallerGuard | op billing_account.transition | internal | none |
| 15 | `POST /internal/v1/financial_permission.approve` | FinanceInternalController.approve | InternalCallerGuard | op financial_permission.approve | internal | none |
| 16 | `POST /internal/v1/financial_permission.cancel` | FinanceInternalController.cancel | InternalCallerGuard | op financial_permission.cancel | internal | none |
| 17 | `POST /internal/v1/financial_permission.get_request` | FinanceInternalController.getRequest | InternalCallerGuard | op financial_permission.get_request | internal | none |
| 18 | `POST /internal/v1/financial_permission.list_assignments` | FinanceInternalController.listAssignments | InternalCallerGuard | op financial_permission.list_assignments | internal | none |
| 19 | `POST /internal/v1/financial_permission.list_requests` | FinanceInternalController.listRequests | InternalCallerGuard | op financial_permission.list_requests | internal | none |
| 20 | `POST /internal/v1/financial_permission.reject` | FinanceInternalController.reject | InternalCallerGuard | op financial_permission.reject | internal | none |
| 21 | `POST /internal/v1/financial_permission.request` | FinanceInternalController.request | InternalCallerGuard | op financial_permission.request | internal | none |
| 22 | `POST /internal/v1/financial_permission.revoke` | FinanceInternalController.revoke | InternalCallerGuard | op financial_permission.revoke | internal | none |
| 23 | `POST /internal/v1/mfa.disable` | AuthnInternalController.disable | InternalCallerGuard | op mfa.disable | internal | none |
| 24 | `POST /internal/v1/mfa.enable` | AuthnInternalController.enable | InternalCallerGuard | op mfa.enable | internal | none |
| 25 | `POST /internal/v1/mfa.enroll` | AuthnInternalController.enroll | InternalCallerGuard | op mfa.enroll | internal | none |
| 26 | `POST /internal/v1/mfa.verify_login` | AuthnInternalController.verifyLogin | InternalCallerGuard | op mfa.verify_login | internal | none |
| 27 | `POST /internal/v1/prepaid_funding.approve` | FinanceInternalController.fundingApprove | InternalCallerGuard | op prepaid_funding.approve | internal | none |
| 28 | `POST /internal/v1/prepaid_funding.cancel` | FinanceInternalController.fundingCancel | InternalCallerGuard | op prepaid_funding.cancel | internal | none |
| 29 | `POST /internal/v1/prepaid_funding.get` | FinanceInternalController.fundingGet | InternalCallerGuard | op prepaid_funding.get | internal | none |
| 30 | `POST /internal/v1/prepaid_funding.list` | FinanceInternalController.fundingList | InternalCallerGuard | op prepaid_funding.list | internal | none |
| 31 | `POST /internal/v1/prepaid_funding.reject` | FinanceInternalController.fundingReject | InternalCallerGuard | op prepaid_funding.reject | internal | none |
| 32 | `POST /internal/v1/prepaid_funding.request` | FinanceInternalController.fundingRequest | InternalCallerGuard | op prepaid_funding.request | internal | none |
| 33 | `POST /internal/v1/step_up.confirm_begin` | AuthnInternalController.confirmBegin | InternalCallerGuard | op step_up.confirm_begin | internal | none |
| 34 | `POST /internal/v1/step_up.issue` | AuthnInternalController.issue | InternalCallerGuard | op step_up.issue | internal | none |
| 35 | `GET /readyz` | InternalHealthController.ready | — | — | public | none |
| 36 | `GET /v1/audit-logs` | AuthzController.auditLogs | JwtAuthGuard → TenantGuard → PermissionGuard | audit.read | permissioned | none |
| 37 | `POST /v1/auth/email-verification/confirm` | AuthController.emailVerificationConfirm | — | — | public | none |
| 38 | `POST /v1/auth/email-verification/request` | AuthController.emailVerificationRequest | JwtAuthGuard | — | self-session | none |
| 39 | `POST /v1/auth/login` | AuthController.login | — | — | public | none |
| 40 | `GET /v1/auth/login-history` | AuthController.loginHistory | JwtAuthGuard | — | self-session | none |
| 41 | `POST /v1/auth/logout` | AuthController.logout | JwtAuthGuard | — | self-session | none |
| 42 | `POST /v1/auth/logout-all` | AuthController.logoutAll | JwtAuthGuard | — | self-session | none |
| 43 | `GET /v1/auth/me` | AuthController.me | JwtAuthGuard | — | self-session | none |
| 44 | `POST /v1/auth/mfa/disable` | AuthController.mfaDisable | JwtAuthGuard | — | self-session | none |
| 45 | `POST /v1/auth/mfa/enable` | AuthController.mfaEnable | JwtAuthGuard | — | self-session | none |
| 46 | `POST /v1/auth/mfa/enroll` | AuthController.mfaEnroll | JwtAuthGuard | — | self-session | none |
| 47 | `POST /v1/auth/mfa/verify` | AuthController.mfaVerify | — | — | public | none |
| 48 | `POST /v1/auth/password-reset/confirm` | AuthController.passwordResetConfirm | — | — | public | none |
| 49 | `POST /v1/auth/password-reset/request` | AuthController.passwordResetRequest | — | — | public | none |
| 50 | `POST /v1/auth/refresh` | AuthController.refresh | — | — | public | none |
| 51 | `GET /v1/auth/security-events` | AuthController.securityEvents | JwtAuthGuard | — | self-session | none |
| 52 | `GET /v1/auth/sessions` | AuthController.sessions | JwtAuthGuard | — | self-session | none |
| 53 | `DELETE /v1/auth/sessions/:id` | AuthController.revokeSession | JwtAuthGuard | — | self-session | none |
| 54 | `POST /v1/auth/step-up` | StepUpController.issue | JwtAuthGuard → TenantGuard | — | step-up | none |
| 55 | `POST /v1/auth/step-up/confirmations` | StepUpController.beginConfirmation | JwtAuthGuard → TenantGuard | — | step-up | none |
| 56 | `GET /v1/billing-accounts` | TenantFinancialReadController.list | JwtAuthGuard → TenantGuard → PermissionGuard | billing.account.read | permissioned | none |
| 57 | `GET /v1/billing-accounts/:id` | TenantFinancialReadController.get | JwtAuthGuard → TenantGuard → PermissionGuard | billing.account.read | permissioned | none |
| 58 | `GET /v1/billing-accounts/:id/balance` | TenantFinancialBalanceController.balance | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 59 | `GET /v1/billing-accounts/:id/ledger-entries` | TenantFinancialBalanceController.entries | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 60 | `GET /v1/billing-accounts/:id/ledger-entries/:transactionId` | TenantFinancialBalanceController.entry | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 61 | `GET /v1/billing-accounts/:id/statement` | TenantFinancialBalanceController.statement | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 62 | `GET /v1/billing-accounts/:id/transitions` | TenantFinancialReadController.transitions | JwtAuthGuard → TenantGuard → PermissionGuard | billing.lifecycle.read | permissioned | none |
| 63 | `GET /v1/billing-balances` | TenantFinancialBalanceController.list | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 64 | `GET /v1/billing/funding-requests` | PrepaidFundingController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.funding.manual | permissioned | none |
| 65 | `POST /v1/billing/funding-requests` | PrepaidFundingController.create | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 66 | `GET /v1/billing/funding-requests/:id` | PrepaidFundingController.get | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.funding.manual | permissioned | none |
| 67 | `POST /v1/billing/funding-requests/:id/approve` | PrepaidFundingController.approve | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 68 | `POST /v1/billing/funding-requests/:id/cancel` | PrepaidFundingController.cancel | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 69 | `POST /v1/billing/funding-requests/:id/reject` | PrepaidFundingController.reject | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 70 | `POST /v1/fraud/authorize` | FraudAuthorizationController.authorize | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.call.authorize | permissioned | none |
| 71 | `POST /v1/fraud/authorize/abandon` | FraudAuthorizationController.abandon | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.call.authorize | permissioned | none |
| 72 | `POST /v1/fraud/authorize/complete` | FraudAuthorizationController.complete | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.call.authorize | permissioned | none |
| 73 | `POST /v1/fraud/authorize/preview` | FraudAuthorizationController.preview | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 74 | `GET /v1/fraud/events` | FraudController.list | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.events.read | permissioned | none |
| 75 | `GET /v1/fraud/kill-switch` | KillSwitchController.get | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 76 | `POST /v1/fraud/kill-switch/activate` | KillSwitchController.activate | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.killswitch.manage | permissioned | none |
| 77 | `POST /v1/fraud/kill-switch/deactivate` | KillSwitchController.deactivate | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.killswitch.manage | permissioned | none |
| 78 | `GET /v1/fraud/kill-switch/global` | GlobalKillSwitchController.get | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 79 | `POST /v1/fraud/kill-switch/global/activate` | GlobalKillSwitchController.activate | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.killswitch.manage | permissioned | none |
| 80 | `POST /v1/fraud/kill-switch/global/deactivate` | GlobalKillSwitchController.deactivate | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.killswitch.manage | permissioned | none |
| 81 | `POST /v1/fraud/maintenance/sweep` | FraudMaintenanceController.sweep | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.maintenance.run | permissioned | none |
| 82 | `GET /v1/fraud/policies/destination-rules` | DestinationRulesController.list | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 83 | `POST /v1/fraud/policies/destination-rules` | DestinationRulesController.create | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 84 | `DELETE /v1/fraud/policies/destination-rules/:id` | DestinationRulesController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 85 | `GET /v1/fraud/policies/destination-rules/:id` | DestinationRulesController.get | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 86 | `PATCH /v1/fraud/policies/destination-rules/:id` | DestinationRulesController.update | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 87 | `GET /v1/fraud/policies/spend-limits` | SpendLimitsController.list | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 88 | `POST /v1/fraud/policies/spend-limits` | SpendLimitsController.create | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 89 | `DELETE /v1/fraud/policies/spend-limits/:id` | SpendLimitsController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 90 | `GET /v1/fraud/policies/spend-limits/:id` | SpendLimitsController.get | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 91 | `PATCH /v1/fraud/policies/spend-limits/:id` | SpendLimitsController.update | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 92 | `GET /v1/fraud/policies/velocity-limits` | VelocityLimitsController.list | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 93 | `POST /v1/fraud/policies/velocity-limits` | VelocityLimitsController.create | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 94 | `DELETE /v1/fraud/policies/velocity-limits/:id` | VelocityLimitsController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 95 | `GET /v1/fraud/policies/velocity-limits/:id` | VelocityLimitsController.get | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | permissioned | none |
| 96 | `PATCH /v1/fraud/policies/velocity-limits/:id` | VelocityLimitsController.update | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | permissioned | none |
| 97 | `GET /v1/me/context` | AuthzController.meContext | JwtAuthGuard → TenantGuard → PermissionGuard | AllowAnyMember | any-member | none |
| 98 | `GET /v1/members` | AuthzController.listMembers | JwtAuthGuard → TenantGuard → PermissionGuard | member.read | permissioned | none |
| 99 | `PUT /v1/members/:id/roles` | AuthzController.setMemberRoles | JwtAuthGuard → TenantGuard → PermissionGuard | member.manage | permissioned | none |
| 100 | `GET /v1/permissions` | AuthzController.permissionCatalog | JwtAuthGuard → TenantGuard → PermissionGuard | role.read | permissioned | none |
| 101 | `GET /v1/platform/bank-reconciliation/exceptions` | BankReconciliationController.exceptions | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 102 | `POST /v1/platform/bank-reconciliation/exceptions` | BankReconciliationController.openException | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 103 | `GET /v1/platform/bank-reconciliation/exceptions/:id` | BankReconciliationController.exception | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 104 | `POST /v1/platform/bank-reconciliation/exceptions/:id/decision` | BankReconciliationController.decideResolution | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 105 | `POST /v1/platform/bank-reconciliation/exceptions/:id/resolution` | BankReconciliationController.proposeResolution | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 106 | `GET /v1/platform/bank-reconciliation/fundings` | BankReconciliationController.fundings | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 107 | `GET /v1/platform/bank-reconciliation/history` | BankReconciliationController.history | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 108 | `GET /v1/platform/bank-reconciliation/imports` | BankReconciliationController.imports | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 109 | `POST /v1/platform/bank-reconciliation/imports` | BankReconciliationController.importStatement | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 110 | `GET /v1/platform/bank-reconciliation/imports/:id` | BankReconciliationController.importById | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 111 | `POST /v1/platform/bank-reconciliation/imports/preview` | BankReconciliationController.previewImport | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 112 | `GET /v1/platform/bank-reconciliation/matches` | BankReconciliationController.matches | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 113 | `POST /v1/platform/bank-reconciliation/matches` | BankReconciliationController.proposeMatch | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 114 | `GET /v1/platform/bank-reconciliation/matches/:id` | BankReconciliationController.match | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 115 | `POST /v1/platform/bank-reconciliation/matches/:id/decision` | BankReconciliationController.decideMatch | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 116 | `POST /v1/platform/bank-reconciliation/matches/:id/reopen` | BankReconciliationController.proposeReopen | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 117 | `POST /v1/platform/bank-reconciliation/matches/:id/reopen-decision` | BankReconciliationController.decideReopen | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 118 | `GET /v1/platform/bank-reconciliation/receiving-accounts` | BankReconciliationController.accounts | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 119 | `POST /v1/platform/bank-reconciliation/receiving-accounts` | BankReconciliationController.proposeAccount | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 120 | `GET /v1/platform/bank-reconciliation/receiving-accounts/:id` | BankReconciliationController.account | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 121 | `POST /v1/platform/bank-reconciliation/receiving-accounts/:id/decision` | BankReconciliationController.decideAccount | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 122 | `GET /v1/platform/bank-reconciliation/summary` | BankReconciliationController.summary | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 123 | `GET /v1/platform/bank-reconciliation/transactions` | BankReconciliationController.transactions | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 124 | `GET /v1/platform/bank-reconciliation/transactions/:id` | BankReconciliationController.transaction | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 125 | `GET /v1/platform/bank-reconciliation/transactions/:id/candidates` | BankReconciliationController.candidates | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | permissioned | none |
| 126 | `GET /v1/platform/billing-accounts` | PlatformFinancialReadController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.account.read | permissioned | none |
| 127 | `POST /v1/platform/billing-accounts` | BillingAccountController.provision | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 128 | `GET /v1/platform/billing-accounts/:id` | PlatformFinancialReadController.get | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.account.read | permissioned | none |
| 129 | `GET /v1/platform/billing-accounts/:id/balance` | PlatformFinancialBalanceController.balance | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 130 | `GET /v1/platform/billing-accounts/:id/ledger-entries` | PlatformFinancialBalanceController.entries | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 131 | `GET /v1/platform/billing-accounts/:id/ledger-entries/:transactionId` | PlatformFinancialBalanceController.entry | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 132 | `GET /v1/platform/billing-accounts/:id/statement` | PlatformFinancialBalanceController.statement | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 133 | `GET /v1/platform/billing-accounts/:id/transitions` | PlatformFinancialReadController.transitions | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.lifecycle.read | permissioned | none |
| 134 | `POST /v1/platform/billing-accounts/:id/transitions` | BillingAccountLifecycleController.transition | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 135 | `GET /v1/platform/billing-balances` | PlatformFinancialBalanceController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 136 | `GET /v1/platform/financial-audit-events` | PlatformFinancialReadController.audit | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.audit.read | permissioned | none |
| 137 | `GET /v1/platform/financial-permission-assignments` | FinancialPermissionGovernanceController.listAssignments | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.governance.read | permissioned | none |
| 138 | `POST /v1/platform/financial-permission-assignments/:id/revoke` | FinancialPermissionGovernanceController.revoke | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 139 | `GET /v1/platform/financial-permission-requests` | FinancialPermissionGovernanceController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.governance.read | permissioned | none |
| 140 | `POST /v1/platform/financial-permission-requests` | FinancialPermissionGovernanceController.create | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 141 | `GET /v1/platform/financial-permission-requests/:id` | FinancialPermissionGovernanceController.get | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.governance.read | permissioned | none |
| 142 | `POST /v1/platform/financial-permission-requests/:id/approve` | FinancialPermissionGovernanceController.approve | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 143 | `POST /v1/platform/financial-permission-requests/:id/cancel` | FinancialPermissionGovernanceController.cancel | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 144 | `POST /v1/platform/financial-permission-requests/:id/reject` | FinancialPermissionGovernanceController.reject | JwtAuthGuard → TenantGuard | — | finance-delegated | none |
| 145 | `GET /v1/platform/ledger-balances` | PlatformFinancialBalanceController.ledgerBalances | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | permissioned | none |
| 146 | `GET /v1/roles` | AuthzController.listRoles | JwtAuthGuard → TenantGuard → PermissionGuard | role.read | permissioned | none |
| 147 | `POST /v1/roles` | AuthzController.createRole | JwtAuthGuard → TenantGuard → PermissionGuard | role.manage | permissioned | none |
| 148 | `DELETE /v1/roles/:id` | AuthzController.deleteRole | JwtAuthGuard → TenantGuard → PermissionGuard | role.manage | permissioned | none |
| 149 | `GET /v1/telecom/carriers` | CarriersController.list | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.read | permissioned | none |
| 150 | `POST /v1/telecom/carriers` | CarriersController.create | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.create | permissioned | none |
| 151 | `DELETE /v1/telecom/carriers/:id` | CarriersController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.delete | permissioned | none |
| 152 | `GET /v1/telecom/carriers/:id` | CarriersController.get | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.read | permissioned | none |
| 153 | `PATCH /v1/telecom/carriers/:id` | CarriersController.update | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.update | permissioned | none |
| 154 | `POST /v1/telecom/carriers/:id/health-check` | CarriersController.healthCheck | JwtAuthGuard → TenantGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 155 | `GET /v1/telecom/carriers/:id/health-events` | CarriersController.healthEvents | JwtAuthGuard → TenantGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 156 | `GET /v1/telecom/dids` | DidsController.list | JwtAuthGuard → TenantGuard → PermissionGuard | did.read | permissioned | none |
| 157 | `POST /v1/telecom/dids` | DidsController.create | JwtAuthGuard → TenantGuard → PermissionGuard | did.manage | permissioned | none |
| 158 | `DELETE /v1/telecom/dids/:id` | DidsController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | did.manage | permissioned | none |
| 159 | `GET /v1/telecom/dids/:id` | DidsController.get | JwtAuthGuard → TenantGuard → PermissionGuard | did.read | permissioned | none |
| 160 | `PATCH /v1/telecom/dids/:id` | DidsController.update | JwtAuthGuard → TenantGuard → PermissionGuard | did.manage | permissioned | none |
| 161 | `GET /v1/telecom/engines` | EnginesController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | permissioned | none |
| 162 | `POST /v1/telecom/engines` | EnginesController.create | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 163 | `GET /v1/telecom/engines/:engineId/assignments` | EngineAssignmentsController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | permissioned | none |
| 164 | `POST /v1/telecom/engines/:engineId/assignments` | EngineAssignmentsController.assign | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 165 | `DELETE /v1/telecom/engines/:engineId/assignments/:assignmentId` | EngineAssignmentsController.unassign | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 166 | `PATCH /v1/telecom/engines/:engineId/assignments/:assignmentId` | EngineAssignmentsController.update | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 167 | `DELETE /v1/telecom/engines/:id` | EnginesController.remove | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 168 | `GET /v1/telecom/engines/:id` | EnginesController.get | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | permissioned | none |
| 169 | `PUT /v1/telecom/engines/:id` | EnginesController.update | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 170 | `PUT /v1/telecom/engines/:id/capabilities` | EnginesController.setCapabilities | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 171 | `GET /v1/telecom/engines/:id/config-versions` | EnginesController.configVersions | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 172 | `POST /v1/telecom/engines/:id/health-check` | EnginesController.healthCheck | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 173 | `GET /v1/telecom/engines/:id/health-events` | EnginesController.healthEvents | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 174 | `GET /v1/telecom/engines/:id/status` | EnginesController.status | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 175 | `POST /v1/telecom/engines/:id/sync` | EnginesController.sync | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 176 | `POST /v1/telecom/engines/:id/sync/rollback` | EnginesController.rollback | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 177 | `GET /v1/telecom/lcr-policies` | LcrController.list | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | permissioned | none |
| 178 | `POST /v1/telecom/lcr-policies` | LcrController.create | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | permissioned | none |
| 179 | `DELETE /v1/telecom/lcr-policies/:id` | LcrController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | permissioned | none |
| 180 | `GET /v1/telecom/lcr-policies/:id` | LcrController.get | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | permissioned | none |
| 181 | `PATCH /v1/telecom/lcr-policies/:id` | LcrController.update | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | permissioned | none |
| 182 | `GET /v1/telecom/nodes` | NodesController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | permissioned | none |
| 183 | `POST /v1/telecom/nodes` | NodesController.create | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 184 | `DELETE /v1/telecom/nodes/:id` | NodesController.remove | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 185 | `GET /v1/telecom/nodes/:id` | NodesController.get | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | permissioned | none |
| 186 | `PUT /v1/telecom/nodes/:id` | NodesController.update | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 187 | `DELETE /v1/telecom/nodes/:id/credential` | NodesController.detachCredential | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 188 | `POST /v1/telecom/nodes/:id/credential` | NodesController.attachCredential | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 189 | `GET /v1/telecom/nodes/:id/health` | NodesController.getHealth | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 190 | `POST /v1/telecom/nodes/:id/health-check` | NodesController.healthCheck | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 191 | `GET /v1/telecom/nodes/:id/health-events` | NodesController.healthEvents | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | permissioned | none |
| 192 | `POST /v1/telecom/nodes/:id/heartbeat` | NodeHeartbeatController.beat | — | — | public | none |
| 193 | `POST /v1/telecom/nodes/health/evaluate` | NodesController.evaluate | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 194 | `GET /v1/telecom/regions` | RegionsController.list | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | permissioned | none |
| 195 | `POST /v1/telecom/regions` | RegionsController.create | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 196 | `DELETE /v1/telecom/regions/:id` | RegionsController.remove | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 197 | `GET /v1/telecom/regions/:id` | RegionsController.get | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | permissioned | none |
| 198 | `PUT /v1/telecom/regions/:id` | RegionsController.update | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | permissioned | none |
| 199 | `GET /v1/telecom/routing-profiles` | RoutingProfilesController.list | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | permissioned | none |
| 200 | `POST /v1/telecom/routing-profiles` | RoutingProfilesController.create | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | permissioned | none |
| 201 | `DELETE /v1/telecom/routing-profiles/:id` | RoutingProfilesController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | permissioned | none |
| 202 | `GET /v1/telecom/routing-profiles/:id` | RoutingProfilesController.get | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | permissioned | none |
| 203 | `PATCH /v1/telecom/routing-profiles/:id` | RoutingProfilesController.update | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | permissioned | none |
| 204 | `GET /v1/telecom/sip-trunks` | SipTrunksController.list | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.read | permissioned | none |
| 205 | `POST /v1/telecom/sip-trunks` | SipTrunksController.create | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.create | permissioned | none |
| 206 | `DELETE /v1/telecom/sip-trunks/:id` | SipTrunksController.remove | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.delete | permissioned | none |
| 207 | `GET /v1/telecom/sip-trunks/:id` | SipTrunksController.get | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.read | permissioned | none |
| 208 | `PATCH /v1/telecom/sip-trunks/:id` | SipTrunksController.update | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.update | permissioned | none |
| 209 | `GET /v1/tenant` | AuthzController.getTenant | JwtAuthGuard → TenantGuard → PermissionGuard | tenant.read | permissioned | none |
| 210 | `PUT /v1/tenant` | AuthzController.updateTenant | JwtAuthGuard → TenantGuard → PermissionGuard | tenant.manage | permissioned | none |
