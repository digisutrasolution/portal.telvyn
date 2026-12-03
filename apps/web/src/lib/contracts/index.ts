/**
 * Ergonomic, hand-free aliases over the generated OpenAPI types.
 *
 * `schema.ts` is auto-generated from the single canonical contract
 * (`packages/contracts/openapi/telvyn.v1.yaml`) — contract-first, ADR-0002.
 * NEVER edit `schema.ts` by hand; regenerate it with `pnpm gen:contracts`
 * after the contract changes. This file only re-exports named shapes so the
 * app imports `MeContext` instead of `components["schemas"]["MeContext"]`.
 */
import type { components, operations } from "./schema";

export type Schemas = components["schemas"];

/** Current session's server-derived authorization context (GET /v1/me/context). */
export type MeContext = Schemas["MeContext"];

/** A single role carried on the session's membership. */
export type Role = MeContext["roles"][number];

/** RFC 7807 problem body (application/problem+json). */
export type Problem = Schemas["Problem"];

/** Access token (+ expiry) returned by login / mfa-verify / refresh. */
export type TokenPair = Schemas["TokenPair"];

/** Login step-1 result: either a token pair or an MFA challenge. */
export type LoginResult = Schemas["LoginResult"];

/** The authenticated user's identity (GET /v1/auth/me). */
export type Me = Schemas["Me"];

/** A member of the current tenant: identity + membership status + assigned roles (GET /v1/members). */
export type Member = Schemas["Member"];

/** A role assignable in the current tenant — system or custom — with its permission keys (GET /v1/roles). */
export type TenantRole = Schemas["Role"];

/** Replace-the-roles body for a membership (PUT /v1/members/{id}/roles). */
export type SetMemberRoles = Schemas["SetMemberRoles"];

/** Begin-TOTP-enrollment result (POST /v1/auth/mfa/enroll): an otpauth:// URI. */
export type MfaEnrollResult = operations["mfaEnroll"]["responses"]["200"]["content"]["application/json"];

/** Enable-MFA result (POST /v1/auth/mfa/enable): one-time recovery codes. */
export type MfaEnableResult = operations["mfaEnable"]["responses"]["200"]["content"]["application/json"];

/** A telecom engine (platform), with honest health. */
export type Engine = Schemas["Engine"];

/** Engine health result (status + optional latency/detail). */
export type EngineHealth = Schemas["EngineHealth"];

/** Normalized engine status: health + connection + config-version posture. */
export type EngineStatus = Schemas["EngineStatus"];

/** A telecom region (platform). */
export type Region = Schemas["Region"];

/** A telecom node with heartbeat health (platform). */
export type Node = Schemas["Node"];

/** Outcome of an operator node health probe (POST /v1/telecom/nodes/{id}/health-check). */
export type NodeHealthReport = Schemas["NodeHealthReport"];

/** Result of an active engine health probe. */
export type EngineHealthReport = Schemas["EngineHealthReport"];

/** One engine health-status transition (GET /v1/telecom/engines/{id}/health-events). */
export type HealthEvent = Schemas["HealthEvent"];

/** Cursor-paginated page of engine health events. */
export type HealthEventPage = Schemas["HealthEventPage"];

/** One engine config-version record (secret-free snapshot metadata; GET /v1/telecom/engines/{id}/config-versions). */
export type ConfigVersion = Schemas["ConfigVersion"];

/** Cursor-paginated page of engine config versions. */
export type ConfigVersionPage = Schemas["ConfigVersionPage"];

/** Outcome of an engine config sync / rollback attempt. */
export type SyncOutcome = Schemas["SyncOutcome"];

/** A carrier (tenant or system), with honest health and a non-secret credential ref. */
export type Carrier = Schemas["Carrier"];

/** Cursor-paginated page of carriers. */
export type CarrierPage = Schemas["CarrierPage"];

/** Non-secret vault credential reference attached to a carrier. */
export type CarrierCredentialRef = Schemas["CarrierCredentialRef"];

/** Create-carrier request body (POST /v1/telecom/carriers). */
export type CreateCarrier = Schemas["CreateCarrier"];

/** Partial update-carrier request body (PATCH /v1/telecom/carriers/{id}). */
export type UpdateCarrier = Schemas["UpdateCarrier"];

/** Outcome of an operator carrier health probe (POST /v1/telecom/carriers/{id}/health-check). */
export type CarrierHealthReport = Schemas["CarrierHealthReport"];

/** A SIP trunk (tenant-owned), with honest health and a non-secret credential ref. */
export type SipTrunk = Schemas["SipTrunk"];

/** Cursor-paginated page of SIP trunks. */
export type SipTrunkPage = Schemas["SipTrunkPage"];

/** Create-SIP-trunk request body (POST /v1/telecom/sip-trunks). */
export type CreateSipTrunk = Schemas["CreateSipTrunk"];

/** Partial update-SIP-trunk request body (PATCH /v1/telecom/sip-trunks/{id}). */
export type UpdateSipTrunk = Schemas["UpdateSipTrunk"];

/** A DID (phone number); related resources are reference ids only. */
export type Did = Schemas["Did"];

/** Cursor-paginated page of DIDs. */
export type DidPage = Schemas["DidPage"];

/** Create-DID request body (POST /v1/telecom/dids). */
export type CreateDid = Schemas["CreateDid"];

/** Partial update-DID request body (PATCH /v1/telecom/dids/{id}). */
export type UpdateDid = Schemas["UpdateDid"];

/** A routing profile (tenant) with its declarative policy and ordered rules. */
export type RoutingProfile = Schemas["RoutingProfile"];

/** The declarative selection + failover policy of a routing profile. */
export type RoutingPolicy = Schemas["RoutingPolicy"];

/** A single declarative routing rule (config only — never dialled). */
export type RoutingRule = Schemas["RoutingRule"];

/** Cursor-paginated page of routing profiles. */
export type RoutingProfilePage = Schemas["RoutingProfilePage"];

/** Create-routing-profile request body (POST /v1/telecom/routing-profiles). */
export type CreateRoutingProfile = Schemas["CreateRoutingProfile"];

/** Partial update-routing-profile request body (PATCH /v1/telecom/routing-profiles/{id}). */
export type UpdateRoutingProfile = Schemas["UpdateRoutingProfile"];

/** A single declarative routing rule input (create/replace). */
export type RoutingRuleInput = Schemas["RoutingRuleInput"];

/** An LCR policy (tenant) with its ordered route candidates. */
export type LcrPolicy = Schemas["LcrPolicy"];

/** A single LCR route candidate (config only — never dialled or rated). */
export type LcrRoute = Schemas["LcrRoute"];

/** Cursor-paginated page of LCR policies. */
export type LcrPolicyPage = Schemas["LcrPolicyPage"];

/** Create-LCR-policy request body (POST /v1/telecom/lcr-policies). */
export type CreateLcrPolicy = Schemas["CreateLcrPolicy"];

/** Partial update-LCR-policy request body (PATCH /v1/telecom/lcr-policies/{id}). */
export type UpdateLcrPolicy = Schemas["UpdateLcrPolicy"];

/** A single LCR route candidate input (create/replace); costMicros is integer millionths. */
export type LcrRouteInput = Schemas["LcrRouteInput"];

/** Exact money amount: integer micros + a display string truncated (never rounded) to minor digits (13-3D). */
export type MoneyAmount = Schemas["MoneyAmount"];

/** Ledger-derived balance of one billing account (GET /v1/billing-balances, /v1/billing-accounts/{id}/balance). */
export type BillingAccountBalance = Schemas["BillingAccountBalance"];

/** Keyset page of billing-account balances. */
export type BillingBalancePage = Schemas["BillingBalancePage"];

/** One ledger transaction on a billing account, with running balance. */
export type LedgerEntry = Schemas["LedgerEntry"];

/** Keyset page of ledger entries (cursor = transaction id). */
export type LedgerEntryPage = Schemas["LedgerEntryPage"];

/** One ledger transaction with its legs (tenant: own legs only; platform: all legs). */
export type LedgerEntryDetail = Schemas["LedgerEntryDetail"];

/** On-demand statement view (never stored, numbered or issued). */
export type Statement = Schemas["Statement"];

/** Platform ledger account balances + per-currency customer-fund totals (platform only). */
export type PlatformLedgerBalances = Schemas["PlatformLedgerBalances"];

// ---- Phase 13-3E bank reconciliation (ADR-0028; platform only) ----

/** Per-currency reconciliation summary (never aggregated across currencies). */
export type BankReconSummary = Schemas["BankReconSummary"];
export type ReconCurrencySummary = Schemas["ReconCurrencySummary"];
/** A registered receiving bank account (last-4 hint only; never the identifier). */
export type BankReceivingAccount = Schemas["BankReceivingAccount"];
export type BankReceivingAccountList = Schemas["BankReceivingAccountList"];
export type BankStatementImport = Schemas["BankStatementImport"];
export type BankStatementImportPage = Schemas["BankStatementImportPage"];
export type BankStatementImportResult = Schemas["BankStatementImportResult"];
export type BankTransaction = Schemas["BankTransaction"];
export type BankTransactionPage = Schemas["BankTransactionPage"];
export type MatchCandidate = Schemas["MatchCandidate"];
export type ReconFunding = Schemas["ReconFunding"];
export type ReconFundingPage = Schemas["ReconFundingPage"];
export type ReconMatch = Schemas["ReconMatch"];
export type ReconMatchPage = Schemas["ReconMatchPage"];
export type ReconException = Schemas["ReconException"];
export type ReconExceptionPage = Schemas["ReconExceptionPage"];
export type ReconHistoryEvent = Schemas["ReconHistoryEvent"];
export type ReconHistoryPage = Schemas["ReconHistoryPage"];
export type BankReconDecision = Schemas["BankReconDecision"];
export type ReconMatchProposed = Schemas["ReconMatchProposed"];
export type ReconMatchDecision = Schemas["ReconMatchDecision"];
/** A single-use step-up grant (POST /v1/auth/step-up). */
export type StepUpGrant = Schemas["StepUpGrant"];
export type StepUpPurpose = Schemas["StepUpIssueRequest"]["purpose"];
