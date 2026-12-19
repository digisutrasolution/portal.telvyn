# ADR-0030 — PostgreSQL Row-Level Security for tenant isolation (data-layer enforcement)

- **Status:** Proposed — **NOT accepted.** Design only. Nothing in this ADR is active in any
  environment; production RLS activation is a separate owner decision after the prototype (§9).
- **Date:** 2026-12-04
- **Deciders:** Owner (pending). Author: WS-E security baseline (launch Wave 1).
- **Supersedes (when accepted):** ADR-0005 (RLS deferral). **Refines:** ADR-0004 layer 3.
- **Constrained by (Accepted, not re-litigated):** ADR-0004 (server-derived tenant + scoped client),
  ADR-0023 (financial trust boundary), ADR-0024 (financial permission governance), ADR-0025
  (process isolation: `telvyn_app` / `telvyn_authn` / `telvyn_finance`), ADR-0026..0028 (funding,
  balances, reconciliation — SECURITY DEFINER entry points owned by NOLOGIN roles).
- **Tracks:** SEC-RLS-001, RR-5. **Step 13 amendment A1 (§11): owner-approved design direction
  (2026-12-15), Proposed**; formal acceptance is owner-gated and the ADR as a whole stays Proposed.

## 1. Context

ADR-0004 promised three layers: server-derived tenant context, the mandatory scoped Prisma client,
and PostgreSQL RLS as defense-in-depth. ADR-0005 deferred layer 3 because of three blockers.
Status of those blockers at `main` `81a0ec6` (54 migrations; SOURCE-INSPECTED, Step 13 review of §11):

| ADR-0005 blocker | Status now |
|---|---|
| 1. App runs as the table owner | **Resolved for the runtime; open for the owner until A1 (§11).** The API runs as `telvyn_app` (LOGIN, `NOBYPASSRLS`, `NOINHERIT`). No runtime role owns any object (`scripts/db/ci-bootstrap-roles.sql`, checked by `ci-privilege-check.sql`). Tables are still owned by the LOGIN deploy role `telvyn_migrator`; A1 moves them to the NOLOGIN owner `telvyn_schema_owner`. |
| 2. Per-transaction GUC wiring under Prisma pooling | **Open.** No `set_config('app.tenant_id', …, true)` path exists. |
| 3. System/admin/worker cross-tenant access undesigned | **Open, and now real:** PLATFORM-tenant routes read across tenants (`/v1/platform/*`), fraud maintenance sweeps and node-health evaluation iterate globally, and the finance service runs SECURITY DEFINER functions owned by the NOLOGIN roles `telvyn_ledger_fn` / `telvyn_fin_gov` / `telvyn_recon_fn` (migration `20261210000000_recon_owner_role`) / `telvyn_identity_fn` (migration `20261210000500_email_verification_binding`). |

`apps/api/prisma/rls/enable-rls.sql` (staged, never applied) covers only `Membership`, `Role`,
`AuditLog`, and its policy casts `current_setting('app.tenant_id', true)::uuid` directly — which
**errors** (not "matches nothing") once a session has ever set and then reset the GUC, because a
reset custom GUC reads back as `''`. It must not be applied as is.

Tenant-bearing tables (schema scan at 54 migrations: 31 models with `tenantId`, unchanged since
migration 47; migrations 48–54 add no table, migration 54 adds `SpendReservation.requestFingerprint`
and `admittedAt` and makes `currency` nullable): required owner —
`Membership`, `SipTrunk`, `RoutingProfile`, `LcrPolicy`, `FraudEvent`, `SpendLimit`, `VelocityLimit`,
`DestinationRule`, `SpendReservation`, `BillingAccount`, `StepUpGrant`, `StepUpConfirmation`,
`FinancialAuditEvent`, `BillingAccountTransition`, `LedgerPostingAuthorization`,
`FinancialPermissionAssignment`, `PrepaidFundingRequest`, `ReconciliationMatch`; nullable owner
(dual-nature "system row when NULL", ADR-0008, or identity) — `User`, `Role`, `AuditLog`, `Session`,
`EngineResourceAssignment`, `HealthEvent`, `Carrier`, `Did`, `TelecomCredential`,
`TelecomConfigVersion`, `KillSwitch`, `LedgerAccount`, `IdempotencyKey`.

Eight further tenant-reference columns are not named `tenantId`: `LedgerTransaction.ownerTenantId`;
`FinancialPermissionRequest.requesterTenantId` and `.subjectTenantId`;
`FinancialPermissionEvent.actorTenantId`; `actorTenantId` on `BillingAccountTransition`,
`FinancialAuditEvent` and `LedgerPostingAuthorization`; `PrepaidFundingRequest.requesterTenantId`.
Their policy shape is decided in rollout step 3 (§9).

## 2. Decision (proposed)

Enforce tenant isolation **in PostgreSQL** for every tenant-owned table, as a second, independent
control under the application layer (which remains mandatory and primary). Principles:

1. **Fail closed.** No tenant context ⇒ zero rows readable, every write refused.
2. **No unrestricted bypass.** No LOGIN role has `BYPASSRLS` or `SUPERUSER` (the environment
   bootstrap superuser excepted; it is outside the threat model, §11 A1.1). No LOGIN role owns a
   protected table or holds a standing membership in its owner. No LOGIN role has a `USING (true)`
   policy. Protected tables are owned by the NOLOGIN role `telvyn_schema_owner`; the deploy login acts
   as that owner only inside the deployment window (§5, §11 A1.2). Cross-tenant capability exists only inside narrow SECURITY DEFINER
   functions owned by NOLOGIN roles, each doing its own authorization and audit (§5).
3. **Context is server-minted.** The GUC value comes only from the verified session `tid`
   (ADR-0004), never from client input — set by the data path, not by handlers.
4. **Compatible with the finance trust boundary.** RLS adds to, never replaces, ADR-0023..0028
   grants and definer-function checks; no financial grant widens.

## 3. Session context contract

| GUC | Set by | Meaning |
|---|---|---|
| `app.tenant_id` | the RLS data path (§4), `set_config(…, true)` = transaction-local | the server-derived active tenant (uuid) |
| `app.user_id` | same | the authenticated user (identity tables, §6) |

All policies read context through two `STABLE` SQL helpers in a dedicated schema `telvyn_rls`,
owned by `telvyn_schema_owner` (NOLOGIN, §11 A1.2), `EXECUTE` granted only to the roles that have policies:

```sql
CREATE FUNCTION telvyn_rls.tenant_id() RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;
CREATE FUNCTION telvyn_rls.user_id()   RETURNS uuid LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;
```

`NULLIF(…, '')` makes "never set" and "set then reset" both NULL ⇒ the policy predicate is NULL ⇒
no row. Policies call `(SELECT telvyn_rls.tenant_id())` so the planner evaluates it once per
statement (InitPlan), keeping the existing `tenantId` indexes usable.

## 4. Prisma data path (blocker 2)

- A new `RlsPrismaService` (own module) wraps the existing scoped client. Each tenant-scoped
  operation runs as a two-statement transaction: `SELECT set_config('app.tenant_id', $1, true),
  set_config('app.user_id', $2, true)` followed by the query. Request handlers that already use
  `$transaction` get the `set_config` as the first statement of that same transaction.
- Context source: the AsyncLocalStorage `TenantContext` that `TenantGuard` already fills — the
  same single source ADR-0004 uses; no new trust input.
- Transaction-local settings never leak across pooled connections. Proved on one pinned Prisma
  connection (prototype E2E; Step 13 `ci-rls` gate [REUSE]); PgBouncer transaction pooling is
  **asserted, not yet tested**. There is no session-level `SET`. The transaction model and the
  context source are decided in ADR-0037 (reserved, draft: `docs/ADR/drafts/RLS-TXN-TENANT-CONTEXT.md`).
- Cost: one extra statement in the same round trip batch per operation. The prototype (§9) measures
  p50/p95 on the E2E suite before any acceptance decision.
- The existing app-layer scoping is **kept** — RLS is belt, the scoped client is braces.

## 5. Cross-tenant access without a bypass role (blocker 3)

| Caller | Today | Under this ADR |
|---|---|---|
| PLATFORM-tenant reads (`/v1/platform/*`, global kill switch) | `telvyn_app` + PlatformGuard + permission | Through `SECURITY DEFINER` reader functions owned by a NOLOGIN `telvyn_platform_reader` (SELECT-only grants), which re-verify in-database that `app.user_id` is an ACTIVE member of an ACTIVE PLATFORM tenant holding the permission (pattern: `billing.financial_read_authorize`). Only this role gets a `USING (true)` **SELECT** policy; it cannot log in, no LOGIN role is its member, and its functions are the only entry points. (The prototype and the Step 13 `ci-rls` lane implement this role as `telvyn_rls_definer`; one name is chosen at implementation. The lane's readers check **membership only** (ACTIVE member of the ACTIVE PLATFORM tenant); they do **not** check the permission. The permission check is required in the A1 implementation slice and is not proven by the lane, §11.9.) |
| PLATFORM writes to system rows (`tenantId IS NULL`, ADR-0008) | app-layer `authorizeDualNatureWrite` | Policy `WITH CHECK (tenantId = tenant_id())` for tenant writes; NULL-owner rows writable only through definer functions owned by NOLOGIN `telvyn_platform_writer` with the same in-DB PLATFORM check. |
| Workers / sweeps (fraud maintenance, node-health evaluator, future CDR/billing jobs) | global queries as `telvyn_app` | Iterate per tenant: list tenant ids from `Tenant` (not tenant-owned), then process each inside its own transaction with `app.tenant_id` set. Jobs carry the tenant id minted at enqueue; a worker never runs unscoped. Truly global maintenance uses a named definer function, never a role-wide bypass. |
| Finance service definer functions (NOLOGIN owners `telvyn_ledger_fn`, `telvyn_fin_gov`, `telvyn_recon_fn`, `telvyn_identity_fn`) | grants + in-function authorization | Each owner gets **per-table** policies matching exactly the access its functions already have (e.g. `FOR SELECT, INSERT` on ledger tables) — not `ALL`, not on unrelated tables. Their authorization logic is unchanged. `telvyn_finance` (LOGIN) itself gets no RLS bypass. |
| Migrations (`telvyn_migrator`, LOGIN deploy identity) | owner of every table | Owns no application table (only `_prisma_migrations`). Protected tables are owned by NOLOGIN `telvyn_schema_owner`; the migrator joins it `WITH ADMIN FALSE, INHERIT FALSE, SET TRUE` only inside the `ledger-migration-pre/post` window and makes changes after `SET ROLE telvyn_schema_owner`. `FORCE ROW LEVEL SECURITY` binds that owner role. DDL is unaffected; any data migration sets the tenant GUC per tenant or runs through a reviewed definer function. Not a runtime identity (§11 A1.2). |
| Break-glass / support | none | Out of scope; would need its own ADR (time-boxed, dual-control, audited). |

## 6. Policy shapes

- **Required-owner tables:** `ENABLE` + `FORCE` (after the A1.2 ownership move, never before); one
  policy per command for `telvyn_app` (and, on marked test databases only, the same shape for
  `telvyn_fixture`, §11 A1.4):
  `USING ("tenantId" = (SELECT telvyn_rls.tenant_id()))` and the same `WITH CHECK`.
- **Dual-nature tables** (`Carrier`, `TelecomCredential`, `Did`, `KillSwitch`, …): SELECT
  `USING ("tenantId" = tenant_id() OR "tenantId" IS NULL)`; INSERT/UPDATE/DELETE
  `WITH CHECK ("tenantId" = tenant_id())` — NULL rows only via §5 writers. `TelecomCredential`
  secret columns stay governed by ADR-0009 grants regardless.
- **Identity tables** (`User`, `Session`, `Membership`): login runs **before** a tenant exists, so
  these are keyed on `app.user_id` (own rows) for `telvyn_app`, plus a narrow definer
  `auth_lookup_user_by_email()` for the pre-authentication lookup. Tenant-admin member listing
  uses `Membership."tenantId" = tenant_id()`. `telvyn_authn` keeps its ADR-0025 column grants.
- **Join tables without `tenantId`** (`MembershipRole`, `RolePermission`): policies by `EXISTS`
  sub-select on the parent's tenant, or denormalise `tenantId` (decided in the prototype by plan cost).
- **Append-only / audit tables** keep their existing no-UPDATE/DELETE grants; RLS adds read isolation.

## 7. Verification (prototype gates on profile `ws-e`; the Step 13 `ci-rls` lane runs the DB-level subset, §11.9)

1. Raw query as `telvyn_app` with no GUC returns **0 rows** on every protected table, and a write is refused.
2. GUC set then reset in the same session ⇒ 0 rows, **no error** (the `NULLIF` case).
3. Cross-tenant read/write with tenant A's GUC against tenant B rows ⇒ 0 rows / refused.
4. Every existing E2E (full suite through `heavy-job.ps1`) green with RLS on; drift and privilege
   checks extended (`ci-privilege-check.sql`: no LOGIN role except the bootstrap superuser has
   `rolbypassrls`; no LOGIN role owns a protected table or is a member of `telvyn_schema_owner` at rest;
   no `USING (true)` policy for a LOGIN role or PUBLIC; `ledger-drift-check.sql`: policy set, owner =
   `telvyn_schema_owner` and FORCE pinned per protected table; `telvyn_fixture` only on a marked database).
5. Platform, worker and finance paths (§5) function; each is covered by a test that fails if the
   path is replaced by a direct unscoped query.
6. Latency delta measured and recorded.

## 8. Consequences

- Positive: an application-layer scoping bug can no longer leak another tenant's rows. This is the
  **only** isolation claim at the database (§11 A1.1); it does not cover a compromised API or a stolen
  runtime credential until the trusted-context ADR (§11 A1.6) is accepted and implemented.
- Cost: a data-path refactor (§4), per-tenant worker iteration, definer readers for platform views,
  policy maintenance on every new tenant table (enforced by the extended drift check).
- Risk: definer functions become a privileged surface — each needs `SET search_path`, in-function
  authorization and an E2E. Mis-set policies fail closed (outage, not leak); rollout is per table
  family with a rollback migration (`DISABLE ROW LEVEL SECURITY` + drop policies — no data change).
- `enable-rls.sql` is retired when accepted (it is not applied anywhere today).

## 9. Rollout (each step owner-gated; none authorised by this ADR)

1. **Prototype (WS-E Phase 2, after C0 merge):** migrations in the WS-E block
   (`20261211000000…`), allocated via `migration.ps1`. Main has since passed that block
   (`20261214090000`), so they are re-allocated after main's latest at integration; an applied
   migration is never renamed; profile `ws-e` only; telecom + fraud
   required-owner tables first; gates §7.1–7.6.
1b. **A1** (§11): NOLOGIN owner, `telvyn_fixture`, FORCE on the step-1 tables; gates §11 A1.7.
2. Identity and dual-nature tables; platform definer readers.
3. Financial tables with the finance owners' per-table policies (coordinated with WS-A).
4. Production activation — separate owner decision, after staging soak. **Not before.**

## 10. Open questions for the owner

- Q1: accept the per-operation transaction cost (measured by the WS-E prototype, gate 7.6:
  `docs/security/WS-E-RLS-PROTOTYPE.md`; §9.1 contains no measurement) or require a request-scoped
  interactive transaction? **Moved to ADR-0037 (reserved, draft; RLS transaction model and trusted
  tenant context).**
- Q2: denormalise `tenantId` onto join tables vs `EXISTS` policies?
- Q3: is a break-glass support path wanted at all before Commercial Beta?

## 11. Step 13 amendment A1: owner identity, FORCE, threat-model scope (owner-approved direction, Proposed)

**Status: Proposed.** On 2026-12-15 the owner approved the corrected A1 ownership model **as design
direction**: a separate NOLOGIN tenant-table ownership role, no runtime role owning tenant tables or
holding an unrestricted RLS bypass, and application-layer tenant isolation preserved. Formal
acceptance of this amendment and of ADR-0030 is still owner-gated. Nothing here is implemented on
`main`; **production RLS is not activated**. Evidence: `docs/security/WS-E-RLS-PROTOTYPE.md` (R-2, R-4,
threat model), the 54-migration revalidation (Step 12), and the Step 13 verification lane (§11.9).

### 11.1 (A1.1) Scope statement

RLS as designed here protects against **application query bugs only**: missing or wrong tenant
scoping, cross-tenant writes from a correct-context request, and context leakage across pooled
connections. It does **not** protect against:

- a compromised API process or a stolen `telvyn_app` credential — the caller sets `app.tenant_id`
  itself and can forge it (pinned by the `ci-rls` gate [B-0]); closing this is ADR-0037 (A1.6);
- the environment bootstrap superuser (SUPERUSER implies BYPASSRLS) — environment administration,
  used only for bootstrap and deployment-window scripts, never an application, worker or CI test
  identity;
- until A1.2–A1.4 are implemented: the LOGIN table owner `telvyn_migrator` (prototype R-2, R-4).

§8 "Positive" is read with this limit. No document may claim "database-enforced tenant isolation"
beyond A1.1 until ADR-0037 is accepted and implemented.

### 11.2 (A1.2) Ownership model

1. **Owner role.** Bootstrap creates `telvyn_schema_owner`: `NOLOGIN NOSUPERUSER NOCREATEDB
   NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`, added to `scripts/db/trust-roles-bootstrap.sql`
   (which already fails closed on elevated attributes or any membership, lines 57–114). It owns every
   RLS-protected table with its indexes and enum types; the `telvyn_rls` schema and its SECURITY
   INVOKER helpers; and — resolving C-2/C-3 below — the `billing` schema and every SECURITY INVOKER
   trigger/guard function that is migrator-owned today. It holds `USAGE, CREATE` only on schemas it
   owns objects in. It owns **no SECURITY DEFINER function**: a FORCE-bound owner never becomes a
   runtime execution path. All other application tables move to the same owner, table family by
   table family with each rollout step (option O-2): a LOGIN owner of a non-RLS table can still drop
   its guard triggers, grant itself rights or truncate it.
2. **Deploy identity.** `telvyn_migrator` stays LOGIN and **owns no application object**; Prisma's
   `_prisma_migrations` (no tenant data) is the only exception. It joins `telvyn_schema_owner`
   `WITH ADMIN FALSE, INHERIT FALSE, SET TRUE` **only inside the deployment window** — granted by
   `scripts/db/ledger-migration-pre.sql`, revoked and asserted by `ledger-migration-post.sql` (the
   pattern of lines 91–142 for `telvyn_ledger_fn` / `telvyn_fin_gov` / `telvyn_recon_fn` /
   `telvyn_identity_fn`). Migrations change application objects only after
   `SET ROLE telvyn_schema_owner`. At rest the migrator holds no membership (ws-env
   `Assert-NoOpenMigratorMembership`, `scripts/launch/ws-env.ps1:111-120`, plus the privilege check).
3. **Runtime identities.** `telvyn_app`, `telvyn_authn`, `telvyn_finance` own no object, are never
   `BYPASSRLS`/`SUPERUSER`, hold no membership, and receive only per-command, context-keyed policies.
4. **Cross-tenant paths** exist only inside SECURITY DEFINER functions owned by NOLOGIN roles, each
   with a pinned `search_path`, no PUBLIC EXECUTE, an explicit EXECUTE allow-list and in-database
   authorization. The finance owners get per-table, per-command policies matching exactly the grants
   they already hold. A `USING (true)` policy is allowed only for SELECT, only for a NOLOGIN reader
   role with column grants and no member (e.g. `telvyn_rls_definer` = §5's `telvyn_platform_reader`).
   No `USING (true)` and no ALL-command policy is granted to any LOGIN role in any profile, test
   profiles included.

### 11.3 (A1.3) FORCE ROW LEVEL SECURITY

On every protected table, in the same migration family that moves its ownership, never before.
FORCE binds `telvyn_schema_owner` whenever a migration acts as it, so a data migration that touches
tenant rows sets the tenant context per tenant or calls a reviewed definer. DDL is unaffected. The
bootstrap superuser is not bound (A1.1).

### 11.4 (A1.4) E2E fixtures move to a non-owner identity

The new fixture identity is `telvyn_fixture`: LOGIN, created only on a database carrying an approved
E2E instance marker and refused on an unmarked one (the TB-R7 rule already used for FIXTURE rows),
per-table grants, policies keyed on `app.tenant_id` like `telvyn_app`'s. It never gets `USING (true)`
and never a membership of `telvyn_schema_owner`. Grants that exist today only so the E2E fixtures can
run as the owner move to a marked-database fixture bootstrap, never into a migration (C-4).

### 11.5 (A1.5) Migration safety

- CREATE on the target schema is granted to the new owner only around `ALTER … OWNER` and revoked in
  the same window; ACL entries are re-granted or re-pinned after the owner change (PostgreSQL
  rewrites grantor fields).
- Every RLS migration is first dry-run as the migrator, window open, in a rolled-back transaction.
- A production migration never needs a manual `migrate resolve`; a failed RLS migration is fixed
  forward, never by editing history.
- Rollback per table family: `NO FORCE`, `DISABLE ROW LEVEL SECURITY`, drop the policies. No data
  change; ownership stays with `telvyn_schema_owner`.

### 11.6 (A1.6) Follow-up ADR

The RLS transaction model and trusted tenant context are ADR-0037 (**reserved, draft, Proposed**:
`docs/ADR/drafts/RLS-TXN-TENANT-CONTEXT.md`). It must be accepted and implemented before any claim of
database-enforced isolation against a compromised API.

### 11.7 (A1.7) Gates before A1 can be called implemented

All on an authorized, isolated profile; none in production.

- (a) A fresh database at the then-current `main`: every protected table owned by
  `telvyn_schema_owner` with FORCE; 0 objects owned by any LOGIN role except `_prisma_migrations`.
- (b) Prisma `migrate deploy` runs a migration that starts with `SET ROLE telvyn_schema_owner` and
  its `_prisma_migrations` bookkeeping still succeeds as the migrator; the statement shape
  (`SET LOCAL` vs `SET` + `RESET`) is recorded.
- (c) The full E2E under FORCE with `telvyn_fixture` fixtures.
- (d) Rewritten drift and privilege pins: owner = `telvyn_schema_owner` and FORCE per protected
  table; no LOGIN member of the owner at rest; `telvyn_fixture` only on a marked database; the
  migrator ACL pins of C-3 replaced; `RLS_PROTOTYPE_DRIFT_OK` replaced.
- (e) Every catalog invariant of §7.4.

### 11.8 Ownership contradictions on `main` and their resolutions

Reviewed against `main` `81a0ec6` (54 migrations). All evidence SOURCE-INSPECTED.

| # | Contradiction (file:line) | Resolution |
|---|---|---|
| C-1 | ADR-0030 itself: §1 blocker 1 "Tables are owned by `telvyn_migrator`", §5 Migrations row "table owner", §3 `telvyn_rls` "owned by `telvyn_migrator`" vs §2.2 / §7.4 "no LOGIN role owns a protected table" | §1, §2.2, §3, §5, §6, §7.4, §8 rewritten above to the A1 model; the principle stays, the facts change (option O-3, a migrator exemption, rejected: a LOGIN owner can always run `NO FORCE`). |
| C-2 | Schema `billing` is created by the migrator (`apps/api/prisma/migrations/20261125163000_ledger_foundation/migration.sql:145`), so a LOGIN role owns the schema that holds the NOLOGIN-owned finance definers and could drop them; `20261130190000_financial_trust_boundary/migration.sql:577-580` relies on "the schema owner" creating constraint triggers | A1.2(1): `telvyn_schema_owner` owns `billing` (moved in the A1 migration family, window-only); trigger creation happens after `SET ROLE telvyn_schema_owner`. |
| C-3 | Migrator-owned SECURITY INVOKER guard functions pinned by the drift check: `scripts/db/ledger-drift-check.sql:2289-2291` (`financial_audit_operation_allowlist`, "owner telvyn_migrator") and `:2389-2396` (`user_email_verification_guard`); migrator EXECUTE grants on finance functions in migrations `chart_of_accounts_foundation:268`, `billing_account_lifecycle:378`, `financial_trust_boundary:580`, `prepaid_manual_funding:298,1429`, `funding_delivery_lock_order_audit_binding:262`, `bank_reconciliation:422-425,2269`, `recon_owner_role:1388`, `financial_audit_content_binding:177`, `email_verification_binding:89`; drift ACL pins `'telvyn_ledger_fn,telvyn_migrator'` (`ledger-drift-check.sql:1907`, `:2313`) and `'telvyn_identity_fn,telvyn_migrator'` (`:2386`) | A1.2(1)-(2): these functions move to `telvyn_schema_owner`; EXECUTE grants needed to *create triggers* move to `telvyn_schema_owner` (the creator after `SET ROLE`). Applied migrations are never edited: a forward A1 migration re-grants and revokes, and the drift pins are rewritten in the same slice (A1.7(d)). |
| C-4 | E2E fixtures run as the table owner: `apps/api/test/e2e-target-guard.ts:128` (`fixtureUser: "telvyn_migrator"` for every profile), `apps/api/test/fixture-db.ts:8`, `.github/workflows/ci.yml:5-11` ("fixtures as telvyn_migrator"); migrator EXECUTE grants used only by E2E (`billing_account_lock_ordered`, `billing_account_lifecycle:378`, pinned `ledger-drift-check.sql:755`; `ledger_account_open`, `chart_of_accounts_foundation:268`, pinned `:485-493`) | A1.4: the existing profiles move to `telvyn_fixture` at A1 implementation (not in this Step 13 change — existing profiles are deliberately unchanged); E2E-only EXECUTE grants move to a marked-database fixture bootstrap. The new `ci-rls` profile already uses `telvyn_fixture`. |
| C-5 | `scripts/db/ci-privilege-check.sql:54-60` checks memberships only for migrator / app / ledger_fn | A1.7(d): extended to "no LOGIN member of `telvyn_schema_owner` / `telvyn_rls_definer` at rest"; the `ci-rls` lane already asserts it (`scripts/db/rls-verification/ci-rls-checks.sql`). |
| C-6 | §4 asserted PgBouncer safety without a test | §4 corrected (asserted, not tested); ADR-0037 makes it a gate. |
| C-7 | §5 finance row omitted `telvyn_recon_fn` / `telvyn_identity_fn` | §1 / §5 corrected. |
| C-8 | Accepted ADR-0023 names the migrator as the schema owner: `docs/ADR/0023-financial-trust-boundary.md:46` (B8: "`telvyn_migrator` (schema owner)") and `:107` (TB-R8: "the definer owner (`telvyn_ledger_fn`) or the schema owner may write it"). A1.2(1)-(2) moves the `billing` schema and the migrator-owned guards to `telvyn_schema_owner`, which changes who "the schema owner" is in both places | **Open; not resolved by this amendment.** ADR-0023 is Accepted and is not edited here. Implementing A1 requires a superseding or amending ADR for ADR-0023 B8 / TB-R8 (naming `telvyn_schema_owner` as schema owner, and the deploy identity as reaching it only through the window), accepted before the A1 migration family lands. Nothing is implemented, so the verification-only lane is unaffected. |

### 11.9 Step 13 verification lane (verification only)

A guarded, non-required GitHub Actions lane (`.github/workflows/rls-verification.yml`, E2E profile
`ci-rls` in `apps/api/test/e2e-target-guard.ts`) applies an A1-shaped step-1 policy set
(`scripts/db/rls-verification/ci-rls-apply.sql`: the 8 telecom/fraud tables, NOLOGIN owner, ENABLE +
FORCE, `telvyn_fixture`, `telvyn_rls_definer` readers) to a fresh ephemeral PostgreSQL 18 service
only, with every session a real LOGIN over TCP, and runs the DB-level gates: missing / invalid
context, cross-tenant reads and writes, rollback, connection reuse, worker isolation, platform
authorization, financial trust-boundary compatibility and the A1 invariants. It is not a migration
and changes no production path.

- **Gate 7.4 (full application E2E with RLS on): BLOCKED** — `main` has no RLS data path (§4); the
  prototype's R-1 data-path refactor is not on `main` and is itself an unaccepted architecture change.
- **Gate 7.5:** DB-level subset implemented in the lane; **HTTP/application part BLOCKED** (same reason).
- **Gate 7.6 (latency): NOT RUN.**
- A1.7(b) (Prisma `migrate deploy` with `SET ROLE` inside a migration): **NOT RUN** — the lane
  applies its policy set with `psql` as the migrator login, not through Prisma.
- **Platform authorization is proven at membership level only.** The lane's readers refuse unless
  `app.user_id` is an ACTIVE member of the ACTIVE, non-deleted PLATFORM tenant in `app.tenant_id`;
  they check **no permission**. §5's per-permission in-database check is required in the A1
  implementation slice, with a negative test (a platform member without the permission is refused),
  and is not proven by this lane.
- **Drift check:** `ledger-drift-check.sql` passes unchanged **before** the apply. **After** it, the
  unchanged script fails by design at its first drift, the TB-R2 allow-list for `telvyn_app` EXECUTE
  on `telvyn_rls` (the A1.7(d) pin); the lane asserts that failure, then runs a copy with exactly
  that one allow-list line added, which passes. `ci-privilege-check.sql` passes unchanged before and
  after.
- **Target dedication:** every lane script refuses any database but `telvyn_rls_verify` (carrying
  the `telvyn-e2e/ci-rls` marker, which the mark script sets) and any cluster that holds another
  database; the administrator-run scripts also refuse unless the cluster's `data_directory` is the
  dedicated path the workflow sets (`PGDATA`). A manual run on a Launch Control or local cluster
  (image default data directory, other databases present) is therefore refused before any
  cluster-wide role or membership is created. **EXECUTED** (review M-1; job `guard-negative` of the
  same workflow, `scripts/db/rls-verification/guard-negative.sh`, run 49654907901 / job
  152937478180 at `5a4545f`): on throwaway PostgreSQL 18.7 clusters on the GitHub runner, every
  lane script refused a wrong database (even one carrying a forged marker), a missing or foreign
  marker, a missing lane flag, a non-dedicated `data_directory`, an extra database and a
  non-designated server port (the port check is in `ci-rls-mark-instance.sql` only; the other
  scripts refused that case because the marker was missing), with roles, memberships, databases, database settings and the target
  database's objects, ACLs, policies and row counts identical before and after (43 cases); a
  positive control on the dedicated cluster ran all 7 scripts successfully. `ci-rls-apply.sql`
  runs as `telvyn_migrator`, which cannot read `data_directory` (EXECUTED: "permission denied to
  examine"); it refused with the window closed, as `telvyn_app` and as the superuser (3 cases), and
  the migrator login was refused CREATE / ALTER / DROP ROLE, role GRANTs, CREATE DATABASE and
  setting the marker on any database (11 cases), all with identical state. *Follow-up (PR #74 follow-up slice, EXECUTED, job `guard-negative`, run 50511649737 at `634668b`):* every
  other lane script now also refuses a server port other than 5432 (the mark script's rule); on a
  cluster on the dedicated path, sole database, server port 5439, with the marker set **by hand**,
  roles, window-pre, apply (window opened by hand), window-post, fixtures and checks each refused
  on their own port check with identical state (6 cases). **Residual (EXECUTED):** with the window forced open *by hand* on a
  non-dedicated cluster (bypassing `ci-rls-window-pre.sql`), the apply succeeds but changes only
  objects inside that one database; cluster-wide state was byte-identical. Shared bootstraps (follow-up slice):
  `scripts/db/ci-bootstrap-roles.sql` now refuses any cluster holding a database not named
  `telvyn*` (besides `postgres` / `template0` / `template1`) before any role, grant or ACL change;
  no caller changed (CI, `ws-env.ps1` and the local verification runbooks all target Telvyn-only
  clusters). **EXECUTED** (same job): accepted on a telvyn-only cluster with two databases;
  refused, with identical state, on a fresh database and on a re-run once a non-Telvyn database
  existed (3 cases); the required `ci.yml` job (run 50511649566) and `web-acceptance.yml` (run
  50511649570) ran it unchanged on their services, both success. It is a name rule that refuses another project's cluster, not proof that a Telvyn
  cluster is disposable. `trust-roles-bootstrap.sql` is **not changed** here (open, proposal; *superseded 2026-12-20 by PR #80*, which guards both scripts): it is a
  deploy prerequisite on long-lived, staging and production databases
  (`docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` 4.1), so a disposable/dev-only guard would break the
  documented release procedure, and a name rule could refuse managed-provider maintenance
  databases. Proposal: an explicit per-environment server-identity declaration (e.g. the
  operator passes the expected `system_identifier` recorded for that environment, CI/dev callers
  a `ci_ephemeral`-style class flag), adopted with the deploy runbook and `ws-env.ps1` in one
  owner-approved change. *Evidence note 2026-12-20 (S13 bootstrap-identity slice, PR #80, draft;
  this ADR stays Proposed):* implemented in that shape for **both** role bootstraps - a byte-identical
  guard refuses before any role change unless the caller is SUPERUSER / CREATEROLE and declares
  `env_identity` (equal to the database-level marker `telvyn.env_identity`), `server_port`, the
  cluster's other databases and, for class `env`, the recorded `system_identifier`; CI, `ws-env.ps1`,
  the verification runbooks and `RUNBOOK_DEPLOY_ROLLBACK.md` 4.1 pass it (`docs/DEVOPS.md` "Bootstrap
  server identity"). Executable cases: `guard-negative` job, case I (results in the PR).
- **Login authentication (review L-1), EXECUTED in the same job** (89 cases passed) on a cluster initialised with
  `--auth-local=scram-sha-256 --auth-host=scram-sha-256` (asserted first: 0 `trust` rules in
  `pg_hba_file_rules`): for each of the 6 LOGIN roles, login without a password was refused over
  TCP, over the container's local socket and over its loopback, and a wrong password was refused
  over TCP; `telvyn_app`, `telvyn_authn`, `telvyn_finance` and `telvyn_fixture` were refused
  `SET ROLE` to the migrator, both owner roles, `telvyn_ledger_fn` and the superuser,
  `SET SESSION AUTHORIZATION` to the migrator and superuser, granting themselves the migrator or
  owner role, and `ALTER ROLE` to SUPERUSER / BYPASSRLS; the migrator was refused `SET ROLE` /
  `SET SESSION AUTHORIZATION` to the superuser; the app password does not authenticate the migrator
  or the superuser. **Lane service (follow-up slice, EXECUTED, job `rls-gates`, run 50511649737 at `634668b`):** the
  service is now initialised with `--auth-local=scram-sha-256 --auth-host=scram-sha-256`; a step
  asserted on the service itself, before the bootstrap and any per-role login, 0 `trust` rules,
  0 hba errors, 2 local scram rules and a non-loopback client (172.18.0.1); the gates then passed
  39/39. **OBSERVED, not tested by login:** the image-default `pg_hba` (stock image; no longer the
  lane service's shape) holds 6 `trust` rules for the container's local socket and loopback; the lane
  never uses them (every session is TCP through the port mapping, from a non-loopback address that
  only a `scram-sha-256` rule matches; no-password and wrong-password TCP logins were refused for
  every LOGIN role on that shape too). Local-socket login on that shape is deliberately not
  attempted (GOV-AUTH-001). Login probes (no / wrong password) against the lane service itself,
  rather than a same-shape cluster, are NOT RUN; its `pg_hba` is asserted, not probed by login.
  Review L2 (follow-up slice): guard-negative snapshots now also cover the database the probe
  connects to (e.g. `postgres` in G1). Guard-negative total: 163 passed, 0 failed, 1 observation.
