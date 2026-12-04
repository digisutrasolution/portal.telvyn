# WS-E route-coverage table (generated)

Generated 2026-12-04 from NestJS decorator metadata by the same code as the invariant test
`apps/api/src/authz/route-coverage.test.ts` (branch `feat/ws-e-security-baseline`, after Step 5 B). **EXECUTED.**
210 enumerable handlers across the API, `authn` and `finance` processes, plus the private `GET /healthz` in
`app.module.ts` (explicitly `@Public`, checked at source level because that module cannot be imported in the unit lane).

## Access classes

| Class | Count | Evidence required (enforced by the test) |
|---|---|---|
| public | 9 (+1 private `/healthz`) | **explicit** `@Public(reason)`, no guard, member of the frozen allowlist; the global `ExplicitAccessGuard` refuses any route with neither a marker nor a guard |
| internal service | 33 | `InternalCallerGuard` + `@InternalOperation` (signed service-to-service assertion, ADR-0025); not mounted in the public API process |
| authenticated-only | 11 | `JwtAuthGuard` only, `AuthController` — the caller's own session, sessions list, MFA enrolment, history |
| tenant-scoped | 3 | `JwtAuthGuard → TenantGuard` (live membership of the token's tenant), no permission: own step-up (2) and `GET /v1/me/context` (`@AllowAnyMember`) |
| permission-protected | 59 | `JwtAuthGuard → TenantGuard → PermissionGuard` with a catalog permission; tenant data through the scoped client |
| platform-only | 36 | as above plus `PlatformGuard` (PLATFORM tenant only) |
| financially governed | 59 | a governed `billing.*` key (ADR-0024: ACTIVE assignment + MFA; 37 reads, platform reads also `PlatformGuard`) or a write delegated to the finance service (22, ADR-0023/0024/0026/0028: governed permission, step-up, maker-checker) |

Fail-closed rules: `PermissionGuard` refuses a route with no permission metadata unless `@AllowAnyMember(reason)`;
`ExplicitAccessGuard` refuses a route without `@Public` or a guard, and one that is both. Input validation: every
`@Body`, `@Query` and named `@Param` passes a validating pipe — 0 exceptions. API keys: no API-key mechanism exists.

| # | Route | Handler | Access class | Guards (in order) | Permission / evidence | Unvalidated inputs |
|---|---|---|---|---|---|---|
| 1 | `GET /healthz` | InternalHealthController.health | public | — (none) | @Public: liveness probe; returns a constant, no data | none |
| 2 | `POST /internal/v1/bank_recon.account_decide` | FinanceInternalController.reconAccountDecide | internal service | InternalCallerGuard | @InternalOperation bank_recon.account_decide | none |
| 3 | `POST /internal/v1/bank_recon.account_propose` | FinanceInternalController.reconAccountPropose | internal service | InternalCallerGuard | @InternalOperation bank_recon.account_propose | none |
| 4 | `POST /internal/v1/bank_recon.exception_decide` | FinanceInternalController.reconExceptionDecide | internal service | InternalCallerGuard | @InternalOperation bank_recon.exception_decide | none |
| 5 | `POST /internal/v1/bank_recon.exception_open` | FinanceInternalController.reconExceptionOpen | internal service | InternalCallerGuard | @InternalOperation bank_recon.exception_open | none |
| 6 | `POST /internal/v1/bank_recon.exception_propose` | FinanceInternalController.reconExceptionPropose | internal service | InternalCallerGuard | @InternalOperation bank_recon.exception_propose | none |
| 7 | `POST /internal/v1/bank_recon.import` | FinanceInternalController.reconImport | internal service | InternalCallerGuard | @InternalOperation bank_recon.import | none |
| 8 | `POST /internal/v1/bank_recon.import_preview` | FinanceInternalController.reconImportPreview | internal service | InternalCallerGuard | @InternalOperation bank_recon.import_preview | none |
| 9 | `POST /internal/v1/bank_recon.match_decide` | FinanceInternalController.reconMatchDecide | internal service | InternalCallerGuard | @InternalOperation bank_recon.match_decide | none |
| 10 | `POST /internal/v1/bank_recon.match_propose` | FinanceInternalController.reconMatchPropose | internal service | InternalCallerGuard | @InternalOperation bank_recon.match_propose | none |
| 11 | `POST /internal/v1/bank_recon.reopen_decide` | FinanceInternalController.reconReopenDecide | internal service | InternalCallerGuard | @InternalOperation bank_recon.reopen_decide | none |
| 12 | `POST /internal/v1/bank_recon.reopen_propose` | FinanceInternalController.reconReopenPropose | internal service | InternalCallerGuard | @InternalOperation bank_recon.reopen_propose | none |
| 13 | `POST /internal/v1/billing_account.provision` | FinanceInternalController.provision | internal service | InternalCallerGuard | @InternalOperation billing_account.provision | none |
| 14 | `POST /internal/v1/billing_account.transition` | FinanceInternalController.transition | internal service | InternalCallerGuard | @InternalOperation billing_account.transition | none |
| 15 | `POST /internal/v1/financial_permission.approve` | FinanceInternalController.approve | internal service | InternalCallerGuard | @InternalOperation financial_permission.approve | none |
| 16 | `POST /internal/v1/financial_permission.cancel` | FinanceInternalController.cancel | internal service | InternalCallerGuard | @InternalOperation financial_permission.cancel | none |
| 17 | `POST /internal/v1/financial_permission.get_request` | FinanceInternalController.getRequest | internal service | InternalCallerGuard | @InternalOperation financial_permission.get_request | none |
| 18 | `POST /internal/v1/financial_permission.list_assignments` | FinanceInternalController.listAssignments | internal service | InternalCallerGuard | @InternalOperation financial_permission.list_assignments | none |
| 19 | `POST /internal/v1/financial_permission.list_requests` | FinanceInternalController.listRequests | internal service | InternalCallerGuard | @InternalOperation financial_permission.list_requests | none |
| 20 | `POST /internal/v1/financial_permission.reject` | FinanceInternalController.reject | internal service | InternalCallerGuard | @InternalOperation financial_permission.reject | none |
| 21 | `POST /internal/v1/financial_permission.request` | FinanceInternalController.request | internal service | InternalCallerGuard | @InternalOperation financial_permission.request | none |
| 22 | `POST /internal/v1/financial_permission.revoke` | FinanceInternalController.revoke | internal service | InternalCallerGuard | @InternalOperation financial_permission.revoke | none |
| 23 | `POST /internal/v1/mfa.disable` | AuthnInternalController.disable | internal service | InternalCallerGuard | @InternalOperation mfa.disable | none |
| 24 | `POST /internal/v1/mfa.enable` | AuthnInternalController.enable | internal service | InternalCallerGuard | @InternalOperation mfa.enable | none |
| 25 | `POST /internal/v1/mfa.enroll` | AuthnInternalController.enroll | internal service | InternalCallerGuard | @InternalOperation mfa.enroll | none |
| 26 | `POST /internal/v1/mfa.verify_login` | AuthnInternalController.verifyLogin | internal service | InternalCallerGuard | @InternalOperation mfa.verify_login | none |
| 27 | `POST /internal/v1/prepaid_funding.approve` | FinanceInternalController.fundingApprove | internal service | InternalCallerGuard | @InternalOperation prepaid_funding.approve | none |
| 28 | `POST /internal/v1/prepaid_funding.cancel` | FinanceInternalController.fundingCancel | internal service | InternalCallerGuard | @InternalOperation prepaid_funding.cancel | none |
| 29 | `POST /internal/v1/prepaid_funding.get` | FinanceInternalController.fundingGet | internal service | InternalCallerGuard | @InternalOperation prepaid_funding.get | none |
| 30 | `POST /internal/v1/prepaid_funding.list` | FinanceInternalController.fundingList | internal service | InternalCallerGuard | @InternalOperation prepaid_funding.list | none |
| 31 | `POST /internal/v1/prepaid_funding.reject` | FinanceInternalController.fundingReject | internal service | InternalCallerGuard | @InternalOperation prepaid_funding.reject | none |
| 32 | `POST /internal/v1/prepaid_funding.request` | FinanceInternalController.fundingRequest | internal service | InternalCallerGuard | @InternalOperation prepaid_funding.request | none |
| 33 | `POST /internal/v1/step_up.confirm_begin` | AuthnInternalController.confirmBegin | internal service | InternalCallerGuard | @InternalOperation step_up.confirm_begin | none |
| 34 | `POST /internal/v1/step_up.issue` | AuthnInternalController.issue | internal service | InternalCallerGuard | @InternalOperation step_up.issue | none |
| 35 | `GET /readyz` | InternalHealthController.ready | public | — (none) | @Public: readiness probe; one SELECT 1, returns status only | none |
| 36 | `GET /v1/audit-logs` | AuthzController.auditLogs | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | audit.read | none |
| 37 | `POST /v1/auth/email-verification/confirm` | AuthController.emailVerificationConfirm | public | — (none) | @Public: consumes a hashed single-use, time-limited verification token | none |
| 38 | `POST /v1/auth/email-verification/request` | AuthController.emailVerificationRequest | authenticated-only | JwtAuthGuard | own session / own context | none |
| 39 | `POST /v1/auth/login` | AuthController.login | public | — (none) | @Public: credential login; per-IP and per-account rate limits, progressive lockout, CSRF middleware | none |
| 40 | `GET /v1/auth/login-history` | AuthController.loginHistory | authenticated-only | JwtAuthGuard | own session / own context | none |
| 41 | `POST /v1/auth/logout` | AuthController.logout | authenticated-only | JwtAuthGuard | own session / own context | none |
| 42 | `POST /v1/auth/logout-all` | AuthController.logoutAll | authenticated-only | JwtAuthGuard | own session / own context | none |
| 43 | `GET /v1/auth/me` | AuthController.me | authenticated-only | JwtAuthGuard | own session / own context | none |
| 44 | `POST /v1/auth/mfa/disable` | AuthController.mfaDisable | authenticated-only | JwtAuthGuard | own session / own context | none |
| 45 | `POST /v1/auth/mfa/enable` | AuthController.mfaEnable | authenticated-only | JwtAuthGuard | own session / own context | none |
| 46 | `POST /v1/auth/mfa/enroll` | AuthController.mfaEnroll | authenticated-only | JwtAuthGuard | own session / own context | none |
| 47 | `POST /v1/auth/mfa/verify` | AuthController.mfaVerify | public | — (none) | @Public: completes login with a 5-minute MFA challenge token plus TOTP; rate-limited | none |
| 48 | `POST /v1/auth/password-reset/confirm` | AuthController.passwordResetConfirm | public | — (none) | @Public: consumes a hashed single-use, time-limited reset token | none |
| 49 | `POST /v1/auth/password-reset/request` | AuthController.passwordResetRequest | public | — (none) | @Public: always 202 (no enumeration); rate-limited; sends a single-use token | none |
| 50 | `POST /v1/auth/refresh` | AuthController.refresh | public | — (none) | @Public: refresh-token rotation with reuse detection; httpOnly cookie or body token; rate-limited | none |
| 51 | `GET /v1/auth/security-events` | AuthController.securityEvents | authenticated-only | JwtAuthGuard | own session / own context | none |
| 52 | `GET /v1/auth/sessions` | AuthController.sessions | authenticated-only | JwtAuthGuard | own session / own context | none |
| 53 | `DELETE /v1/auth/sessions/:id` | AuthController.revokeSession | authenticated-only | JwtAuthGuard | own session / own context | none |
| 54 | `POST /v1/auth/step-up` | StepUpController.issue | tenant-scoped | JwtAuthGuard → TenantGuard | own session / own context | none |
| 55 | `POST /v1/auth/step-up/confirmations` | StepUpController.beginConfirmation | tenant-scoped | JwtAuthGuard → TenantGuard | own session / own context | none |
| 56 | `GET /v1/billing-accounts` | TenantFinancialReadController.list | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.account.read | none |
| 57 | `GET /v1/billing-accounts/:id` | TenantFinancialReadController.get | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.account.read | none |
| 58 | `GET /v1/billing-accounts/:id/balance` | TenantFinancialBalanceController.balance | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | none |
| 59 | `GET /v1/billing-accounts/:id/ledger-entries` | TenantFinancialBalanceController.entries | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | none |
| 60 | `GET /v1/billing-accounts/:id/ledger-entries/:transactionId` | TenantFinancialBalanceController.entry | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | none |
| 61 | `GET /v1/billing-accounts/:id/statement` | TenantFinancialBalanceController.statement | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | none |
| 62 | `GET /v1/billing-accounts/:id/transitions` | TenantFinancialReadController.transitions | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.lifecycle.read | none |
| 63 | `GET /v1/billing-balances` | TenantFinancialBalanceController.list | financially governed | JwtAuthGuard → TenantGuard → PermissionGuard | billing.balance.read | none |
| 64 | `GET /v1/billing/funding-requests` | PrepaidFundingController.list | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.funding.manual | none |
| 65 | `POST /v1/billing/funding-requests` | PrepaidFundingController.create | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 66 | `GET /v1/billing/funding-requests/:id` | PrepaidFundingController.get | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.funding.manual | none |
| 67 | `POST /v1/billing/funding-requests/:id/approve` | PrepaidFundingController.approve | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 68 | `POST /v1/billing/funding-requests/:id/cancel` | PrepaidFundingController.cancel | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 69 | `POST /v1/billing/funding-requests/:id/reject` | PrepaidFundingController.reject | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 70 | `POST /v1/fraud/authorize` | FraudAuthorizationController.authorize | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.call.authorize | none |
| 71 | `POST /v1/fraud/authorize/abandon` | FraudAuthorizationController.abandon | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.call.authorize | none |
| 72 | `POST /v1/fraud/authorize/complete` | FraudAuthorizationController.complete | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.call.authorize | none |
| 73 | `POST /v1/fraud/authorize/preview` | FraudAuthorizationController.preview | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 74 | `GET /v1/fraud/events` | FraudController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.events.read | none |
| 75 | `GET /v1/fraud/kill-switch` | KillSwitchController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 76 | `POST /v1/fraud/kill-switch/activate` | KillSwitchController.activate | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.killswitch.manage | none |
| 77 | `POST /v1/fraud/kill-switch/deactivate` | KillSwitchController.deactivate | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.killswitch.manage | none |
| 78 | `GET /v1/fraud/kill-switch/global` | GlobalKillSwitchController.get | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.policy.read | none |
| 79 | `POST /v1/fraud/kill-switch/global/activate` | GlobalKillSwitchController.activate | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.killswitch.manage | none |
| 80 | `POST /v1/fraud/kill-switch/global/deactivate` | GlobalKillSwitchController.deactivate | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.killswitch.manage | none |
| 81 | `POST /v1/fraud/maintenance/sweep` | FraudMaintenanceController.sweep | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | fraud.maintenance.run | none |
| 82 | `GET /v1/fraud/policies/destination-rules` | DestinationRulesController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 83 | `POST /v1/fraud/policies/destination-rules` | DestinationRulesController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 84 | `DELETE /v1/fraud/policies/destination-rules/:id` | DestinationRulesController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 85 | `GET /v1/fraud/policies/destination-rules/:id` | DestinationRulesController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 86 | `PATCH /v1/fraud/policies/destination-rules/:id` | DestinationRulesController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 87 | `GET /v1/fraud/policies/spend-limits` | SpendLimitsController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 88 | `POST /v1/fraud/policies/spend-limits` | SpendLimitsController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 89 | `DELETE /v1/fraud/policies/spend-limits/:id` | SpendLimitsController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 90 | `GET /v1/fraud/policies/spend-limits/:id` | SpendLimitsController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 91 | `PATCH /v1/fraud/policies/spend-limits/:id` | SpendLimitsController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 92 | `GET /v1/fraud/policies/velocity-limits` | VelocityLimitsController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 93 | `POST /v1/fraud/policies/velocity-limits` | VelocityLimitsController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 94 | `DELETE /v1/fraud/policies/velocity-limits/:id` | VelocityLimitsController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 95 | `GET /v1/fraud/policies/velocity-limits/:id` | VelocityLimitsController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.read | none |
| 96 | `PATCH /v1/fraud/policies/velocity-limits/:id` | VelocityLimitsController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | fraud.policy.manage | none |
| 97 | `GET /v1/me/context` | AuthzController.meContext | tenant-scoped | JwtAuthGuard → TenantGuard → PermissionGuard | @AllowAnyMember: self-scoped bootstrap context: returns only the caller's own membership and permissions | none |
| 98 | `GET /v1/members` | AuthzController.listMembers | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | member.read | none |
| 99 | `PUT /v1/members/:id/roles` | AuthzController.setMemberRoles | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | member.manage | none |
| 100 | `GET /v1/permissions` | AuthzController.permissionCatalog | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | role.read | none |
| 101 | `GET /v1/platform/bank-reconciliation/exceptions` | BankReconciliationController.exceptions | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 102 | `POST /v1/platform/bank-reconciliation/exceptions` | BankReconciliationController.openException | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 103 | `GET /v1/platform/bank-reconciliation/exceptions/:id` | BankReconciliationController.exception | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 104 | `POST /v1/platform/bank-reconciliation/exceptions/:id/decision` | BankReconciliationController.decideResolution | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 105 | `POST /v1/platform/bank-reconciliation/exceptions/:id/resolution` | BankReconciliationController.proposeResolution | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 106 | `GET /v1/platform/bank-reconciliation/fundings` | BankReconciliationController.fundings | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 107 | `GET /v1/platform/bank-reconciliation/history` | BankReconciliationController.history | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 108 | `GET /v1/platform/bank-reconciliation/imports` | BankReconciliationController.imports | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 109 | `POST /v1/platform/bank-reconciliation/imports` | BankReconciliationController.importStatement | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 110 | `GET /v1/platform/bank-reconciliation/imports/:id` | BankReconciliationController.importById | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 111 | `POST /v1/platform/bank-reconciliation/imports/preview` | BankReconciliationController.previewImport | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 112 | `GET /v1/platform/bank-reconciliation/matches` | BankReconciliationController.matches | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 113 | `POST /v1/platform/bank-reconciliation/matches` | BankReconciliationController.proposeMatch | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 114 | `GET /v1/platform/bank-reconciliation/matches/:id` | BankReconciliationController.match | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 115 | `POST /v1/platform/bank-reconciliation/matches/:id/decision` | BankReconciliationController.decideMatch | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 116 | `POST /v1/platform/bank-reconciliation/matches/:id/reopen` | BankReconciliationController.proposeReopen | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 117 | `POST /v1/platform/bank-reconciliation/matches/:id/reopen-decision` | BankReconciliationController.decideReopen | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 118 | `GET /v1/platform/bank-reconciliation/receiving-accounts` | BankReconciliationController.accounts | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 119 | `POST /v1/platform/bank-reconciliation/receiving-accounts` | BankReconciliationController.proposeAccount | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 120 | `GET /v1/platform/bank-reconciliation/receiving-accounts/:id` | BankReconciliationController.account | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 121 | `POST /v1/platform/bank-reconciliation/receiving-accounts/:id/decision` | BankReconciliationController.decideAccount | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 122 | `GET /v1/platform/bank-reconciliation/summary` | BankReconciliationController.summary | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 123 | `GET /v1/platform/bank-reconciliation/transactions` | BankReconciliationController.transactions | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 124 | `GET /v1/platform/bank-reconciliation/transactions/:id` | BankReconciliationController.transaction | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 125 | `GET /v1/platform/bank-reconciliation/transactions/:id/candidates` | BankReconciliationController.candidates | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.recon.read | none |
| 126 | `GET /v1/platform/billing-accounts` | PlatformFinancialReadController.list | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.account.read | none |
| 127 | `POST /v1/platform/billing-accounts` | BillingAccountController.provision | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 128 | `GET /v1/platform/billing-accounts/:id` | PlatformFinancialReadController.get | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.account.read | none |
| 129 | `GET /v1/platform/billing-accounts/:id/balance` | PlatformFinancialBalanceController.balance | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | none |
| 130 | `GET /v1/platform/billing-accounts/:id/ledger-entries` | PlatformFinancialBalanceController.entries | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | none |
| 131 | `GET /v1/platform/billing-accounts/:id/ledger-entries/:transactionId` | PlatformFinancialBalanceController.entry | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | none |
| 132 | `GET /v1/platform/billing-accounts/:id/statement` | PlatformFinancialBalanceController.statement | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | none |
| 133 | `GET /v1/platform/billing-accounts/:id/transitions` | PlatformFinancialReadController.transitions | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.lifecycle.read | none |
| 134 | `POST /v1/platform/billing-accounts/:id/transitions` | BillingAccountLifecycleController.transition | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 135 | `GET /v1/platform/billing-balances` | PlatformFinancialBalanceController.list | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | none |
| 136 | `GET /v1/platform/financial-audit-events` | PlatformFinancialReadController.audit | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.audit.read | none |
| 137 | `GET /v1/platform/financial-permission-assignments` | FinancialPermissionGovernanceController.listAssignments | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.governance.read | none |
| 138 | `POST /v1/platform/financial-permission-assignments/:id/revoke` | FinancialPermissionGovernanceController.revoke | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 139 | `GET /v1/platform/financial-permission-requests` | FinancialPermissionGovernanceController.list | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.governance.read | none |
| 140 | `POST /v1/platform/financial-permission-requests` | FinancialPermissionGovernanceController.create | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 141 | `GET /v1/platform/financial-permission-requests/:id` | FinancialPermissionGovernanceController.get | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.governance.read | none |
| 142 | `POST /v1/platform/financial-permission-requests/:id/approve` | FinancialPermissionGovernanceController.approve | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 143 | `POST /v1/platform/financial-permission-requests/:id/cancel` | FinancialPermissionGovernanceController.cancel | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 144 | `POST /v1/platform/financial-permission-requests/:id/reject` | FinancialPermissionGovernanceController.reject | financially governed | JwtAuthGuard → TenantGuard | finance service authority (ADR-0023/0024) | none |
| 145 | `GET /v1/platform/ledger-balances` | PlatformFinancialBalanceController.ledgerBalances | financially governed | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | billing.balance.read | none |
| 146 | `GET /v1/roles` | AuthzController.listRoles | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | role.read | none |
| 147 | `POST /v1/roles` | AuthzController.createRole | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | role.manage | none |
| 148 | `DELETE /v1/roles/:id` | AuthzController.deleteRole | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | role.manage | none |
| 149 | `GET /v1/telecom/carriers` | CarriersController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.read | none |
| 150 | `POST /v1/telecom/carriers` | CarriersController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.create | none |
| 151 | `DELETE /v1/telecom/carriers/:id` | CarriersController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.delete | none |
| 152 | `GET /v1/telecom/carriers/:id` | CarriersController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.read | none |
| 153 | `PATCH /v1/telecom/carriers/:id` | CarriersController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | carrier.update | none |
| 154 | `POST /v1/telecom/carriers/:id/health-check` | CarriersController.healthCheck | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | telecom.health.read | none |
| 155 | `GET /v1/telecom/carriers/:id/health-events` | CarriersController.healthEvents | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | telecom.health.read | none |
| 156 | `GET /v1/telecom/dids` | DidsController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | did.read | none |
| 157 | `POST /v1/telecom/dids` | DidsController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | did.manage | none |
| 158 | `DELETE /v1/telecom/dids/:id` | DidsController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | did.manage | none |
| 159 | `GET /v1/telecom/dids/:id` | DidsController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | did.read | none |
| 160 | `PATCH /v1/telecom/dids/:id` | DidsController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | did.manage | none |
| 161 | `GET /v1/telecom/engines` | EnginesController.list | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | none |
| 162 | `POST /v1/telecom/engines` | EnginesController.create | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 163 | `GET /v1/telecom/engines/:engineId/assignments` | EngineAssignmentsController.list | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | none |
| 164 | `POST /v1/telecom/engines/:engineId/assignments` | EngineAssignmentsController.assign | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 165 | `DELETE /v1/telecom/engines/:engineId/assignments/:assignmentId` | EngineAssignmentsController.unassign | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 166 | `PATCH /v1/telecom/engines/:engineId/assignments/:assignmentId` | EngineAssignmentsController.update | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 167 | `DELETE /v1/telecom/engines/:id` | EnginesController.remove | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 168 | `GET /v1/telecom/engines/:id` | EnginesController.get | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | none |
| 169 | `PUT /v1/telecom/engines/:id` | EnginesController.update | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 170 | `PUT /v1/telecom/engines/:id/capabilities` | EnginesController.setCapabilities | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 171 | `GET /v1/telecom/engines/:id/config-versions` | EnginesController.configVersions | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | none |
| 172 | `POST /v1/telecom/engines/:id/health-check` | EnginesController.healthCheck | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | none |
| 173 | `GET /v1/telecom/engines/:id/health-events` | EnginesController.healthEvents | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | none |
| 174 | `GET /v1/telecom/engines/:id/status` | EnginesController.status | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | none |
| 175 | `POST /v1/telecom/engines/:id/sync` | EnginesController.sync | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 176 | `POST /v1/telecom/engines/:id/sync/rollback` | EnginesController.rollback | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 177 | `GET /v1/telecom/lcr-policies` | LcrController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | none |
| 178 | `POST /v1/telecom/lcr-policies` | LcrController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | none |
| 179 | `DELETE /v1/telecom/lcr-policies/:id` | LcrController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | none |
| 180 | `GET /v1/telecom/lcr-policies/:id` | LcrController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | none |
| 181 | `PATCH /v1/telecom/lcr-policies/:id` | LcrController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | none |
| 182 | `GET /v1/telecom/nodes` | NodesController.list | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | none |
| 183 | `POST /v1/telecom/nodes` | NodesController.create | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 184 | `DELETE /v1/telecom/nodes/:id` | NodesController.remove | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 185 | `GET /v1/telecom/nodes/:id` | NodesController.get | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | none |
| 186 | `PUT /v1/telecom/nodes/:id` | NodesController.update | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 187 | `DELETE /v1/telecom/nodes/:id/credential` | NodesController.detachCredential | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 188 | `POST /v1/telecom/nodes/:id/credential` | NodesController.attachCredential | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 189 | `GET /v1/telecom/nodes/:id/health` | NodesController.getHealth | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | none |
| 190 | `POST /v1/telecom/nodes/:id/health-check` | NodesController.healthCheck | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | none |
| 191 | `GET /v1/telecom/nodes/:id/health-events` | NodesController.healthEvents | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.health.read | none |
| 192 | `POST /v1/telecom/nodes/:id/heartbeat` | NodeHeartbeatController.beat | public | — (none) | @Public: node-agent identity verified in the handler (HeartbeatAuthenticator); per-node rate limit | none |
| 193 | `POST /v1/telecom/nodes/health/evaluate` | NodesController.evaluate | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 194 | `GET /v1/telecom/regions` | RegionsController.list | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | none |
| 195 | `POST /v1/telecom/regions` | RegionsController.create | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 196 | `DELETE /v1/telecom/regions/:id` | RegionsController.remove | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 197 | `GET /v1/telecom/regions/:id` | RegionsController.get | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.read | none |
| 198 | `PUT /v1/telecom/regions/:id` | RegionsController.update | platform-only | JwtAuthGuard → TenantGuard → PlatformGuard → PermissionGuard | telecom.manage | none |
| 199 | `GET /v1/telecom/routing-profiles` | RoutingProfilesController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | none |
| 200 | `POST /v1/telecom/routing-profiles` | RoutingProfilesController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | none |
| 201 | `DELETE /v1/telecom/routing-profiles/:id` | RoutingProfilesController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | none |
| 202 | `GET /v1/telecom/routing-profiles/:id` | RoutingProfilesController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.read | none |
| 203 | `PATCH /v1/telecom/routing-profiles/:id` | RoutingProfilesController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | routing.manage | none |
| 204 | `GET /v1/telecom/sip-trunks` | SipTrunksController.list | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.read | none |
| 205 | `POST /v1/telecom/sip-trunks` | SipTrunksController.create | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.create | none |
| 206 | `DELETE /v1/telecom/sip-trunks/:id` | SipTrunksController.remove | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.delete | none |
| 207 | `GET /v1/telecom/sip-trunks/:id` | SipTrunksController.get | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.read | none |
| 208 | `PATCH /v1/telecom/sip-trunks/:id` | SipTrunksController.update | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | sip_trunk.update | none |
| 209 | `GET /v1/tenant` | AuthzController.getTenant | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | tenant.read | none |
| 210 | `PUT /v1/tenant` | AuthzController.updateTenant | permission-protected | JwtAuthGuard → TenantGuard → PermissionGuard | tenant.manage | none |
