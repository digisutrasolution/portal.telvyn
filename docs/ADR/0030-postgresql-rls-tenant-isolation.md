# ADR-0030 — PostgreSQL Row-Level Security for tenant isolation (data-layer enforcement)

- **Status:** Proposed — **NOT accepted.** Not active in any environment except the experimental
  prototype on profile `ws-e` (§9.1, WS-E Step 6, owner-approved; see `docs/security/WS-E-RLS-PROTOTYPE.md`);
  production RLS activation is a separate owner decision after the prototype (§9).
- **Date:** 2026-12-04
- **Deciders:** Owner (pending). Author: WS-E security baseline (launch Wave 1).
- **Supersedes (when accepted):** ADR-0005 (RLS deferral). **Refines:** ADR-0004 layer 3.
- **Constrained by (Accepted, not re-litigated):** ADR-0004 (server-derived tenant + scoped client),
  ADR-0023 (financial trust boundary), ADR-0024 (financial permission governance), ADR-0025
  (process isolation: `telvyn_app` / `telvyn_authn` / `telvyn_finance`), ADR-0026..0028 (funding,
  balances, reconciliation — SECURITY DEFINER entry points owned by NOLOGIN roles).
- **Tracks:** SEC-RLS-001, RR-5.

## 1. Context

ADR-0004 promised three layers: server-derived tenant context, the mandatory scoped Prisma client,
and PostgreSQL RLS as defense-in-depth. ADR-0005 deferred layer 3 because of three blockers.
Status of those blockers at `main` `f32a378` (SOURCE-INSPECTED):

| ADR-0005 blocker | Status now |
|---|---|
| 1. App runs as the table owner | **Resolved.** Tables are owned by `telvyn_migrator`; the API runs as `telvyn_app` (LOGIN, `NOBYPASSRLS`, `NOINHERIT`, no ownership) — `scripts/db/ci-bootstrap-roles.sql`, checked by `ci-privilege-check.sql`. |
| 2. Per-transaction GUC wiring under Prisma pooling | **Open.** No `set_config('app.tenant_id', …, true)` path exists. |
| 3. System/admin/worker cross-tenant access undesigned | **Open, and now real:** PLATFORM-tenant routes read across tenants (`/v1/platform/*`), fraud maintenance sweeps and node-health evaluation iterate globally, and the finance service runs SECURITY DEFINER functions owned by `telvyn_ledger_fn` / `telvyn_fin_gov`. |

`apps/api/prisma/rls/enable-rls.sql` (staged, never applied) covers only `Membership`, `Role`,
`AuditLog`, and its policy casts `current_setting('app.tenant_id', true)::uuid` directly — which
**errors** (not "matches nothing") once a session has ever set and then reset the GUC, because a
reset custom GUC reads back as `''`. It must not be applied as is.

Tenant-bearing tables (schema scan, 31 models with `tenantId`): required owner —
`Membership`, `SipTrunk`, `RoutingProfile`, `LcrPolicy`, `FraudEvent`, `SpendLimit`, `VelocityLimit`,
`DestinationRule`, `SpendReservation`, `BillingAccount`, `StepUpGrant`, `StepUpConfirmation`,
`FinancialAuditEvent`, `BillingAccountTransition`, `LedgerPostingAuthorization`,
`FinancialPermissionAssignment`, `PrepaidFundingRequest`, `ReconciliationMatch`; nullable owner
(dual-nature "system row when NULL", ADR-0008, or identity) — `User`, `Role`, `AuditLog`, `Session`,
`EngineResourceAssignment`, `HealthEvent`, `Carrier`, `Did`, `TelecomCredential`,
`TelecomConfigVersion`, `KillSwitch`, `LedgerAccount`, `IdempotencyKey`.

## 2. Decision (proposed)

Enforce tenant isolation **in PostgreSQL** for every tenant-owned table, as a second, independent
control under the application layer (which remains mandatory and primary). Principles:

1. **Fail closed.** No tenant context ⇒ zero rows readable, every write refused.
2. **No unrestricted bypass.** No LOGIN role has `BYPASSRLS`, owns a protected table, or has a
   `USING (true)` policy. Cross-tenant capability exists only inside narrow SECURITY DEFINER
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
owned by `telvyn_migrator`, `EXECUTE` granted only to runtime roles:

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
- Transaction-local settings never leak across pooled connections (safe with PgBouncer
  transaction pooling; no session-level `SET`).
- Cost: one extra statement in the same round trip batch per operation. The prototype (§9) measures
  p50/p95 on the E2E suite before any acceptance decision.
- The existing app-layer scoping is **kept** — RLS is belt, the scoped client is braces.

## 5. Cross-tenant access without a bypass role (blocker 3)

| Caller | Today | Under this ADR |
|---|---|---|
| PLATFORM-tenant reads (`/v1/platform/*`, global kill switch) | `telvyn_app` + PlatformGuard + permission | Through `SECURITY DEFINER` reader functions owned by a NOLOGIN `telvyn_platform_reader` (SELECT-only grants), which re-verify in-database that `app.user_id` is an ACTIVE member of an ACTIVE PLATFORM tenant holding the permission (pattern: `billing.financial_read_authorize`). Only this role gets a `USING (true)` **SELECT** policy; it cannot log in, no LOGIN role is its member, and its functions are the only entry points. |
| PLATFORM writes to system rows (`tenantId IS NULL`, ADR-0008) | app-layer `authorizeDualNatureWrite` | Policy `WITH CHECK (tenantId = tenant_id())` for tenant writes; NULL-owner rows writable only through definer functions owned by NOLOGIN `telvyn_platform_writer` with the same in-DB PLATFORM check. |
| Workers / sweeps (fraud maintenance, node-health evaluator, future CDR/billing jobs) | global queries as `telvyn_app` | Iterate per tenant: list tenant ids from `Tenant` (not tenant-owned), then process each inside its own transaction with `app.tenant_id` set. Jobs carry the tenant id minted at enqueue; a worker never runs unscoped. Truly global maintenance uses a named definer function, never a role-wide bypass. |
| Finance service definer functions (owners `telvyn_ledger_fn`, `telvyn_fin_gov`) | grants + in-function authorization | Each owner gets **per-table** policies matching exactly the access its functions already have (e.g. `FOR SELECT, INSERT` on ledger tables) — not `ALL`, not on unrelated tables. Their authorization logic is unchanged. `telvyn_finance` (LOGIN) itself gets no RLS bypass. |
| Migrations (`telvyn_migrator`, table owner) | owner | `FORCE ROW LEVEL SECURITY` applies to the owner too; DDL is unaffected; any data migration must set the tenant GUC per tenant or run through a reviewed definer function. Not a runtime identity. |
| Break-glass / support | none | Out of scope; would need its own ADR (time-boxed, dual-control, audited). |

## 6. Policy shapes

- **Required-owner tables:** `ENABLE` + `FORCE`; one policy per command for `telvyn_app`:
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

## 7. Verification (prototype gates, all on profile `ws-e` only)

1. Raw query as `telvyn_app` with no GUC returns **0 rows** on every protected table, and a write is refused.
2. GUC set then reset in the same session ⇒ 0 rows, **no error** (the `NULLIF` case).
3. Cross-tenant read/write with tenant A's GUC against tenant B rows ⇒ 0 rows / refused.
4. Every existing E2E (full suite through `heavy-job.ps1`) green with RLS on; drift and privilege
   checks extended (`ci-privilege-check.sql`: no LOGIN role has `rolbypassrls`, no LOGIN role owns a
   protected table, no `USING (true)` policy for a LOGIN role; `ledger-drift-check.sql`: policy set pinned).
5. Platform, worker and finance paths (§5) function; each is covered by a test that fails if the
   path is replaced by a direct unscoped query.
6. Latency delta measured and recorded.

## 8. Consequences

- Positive: an application-layer scoping bug can no longer leak another tenant's rows; the
  isolation claim of ADR-0004 becomes true at the database.
- Cost: a data-path refactor (§4), per-tenant worker iteration, definer readers for platform views,
  policy maintenance on every new tenant table (enforced by the extended drift check).
- Risk: definer functions become a privileged surface — each needs `SET search_path`, in-function
  authorization and an E2E. Mis-set policies fail closed (outage, not leak); rollout is per table
  family with a rollback migration (`DISABLE ROW LEVEL SECURITY` + drop policies — no data change).
- `enable-rls.sql` is retired when accepted (it is not applied anywhere today).

## 9. Rollout (each step owner-gated; none authorised by this ADR)

1. **Prototype (WS-E Phase 2, after C0 merge):** migrations in the WS-E block
   (`20261211000000…`), allocated via `migration.ps1`; profile `ws-e` only; telecom + fraud
   required-owner tables first; gates §7.1–7.6.
2. Identity and dual-nature tables; platform definer readers.
3. Financial tables with the finance owners' per-table policies (coordinated with WS-A).
4. Production activation — separate owner decision, after staging soak. **Not before.**

## 10. Open questions for the owner

- Q1: accept the per-operation transaction cost (measured in §9.1) or require a request-scoped
  interactive transaction?
- Q2: denormalise `tenantId` onto join tables vs `EXISTS` policies?
- Q3: is a break-glass support path wanted at all before Commercial Beta?

## 11. Proposed amendment A1 — owner identity, FORCE, threat-model scope (WS-E Step 6, 2026-12-04)

**Status: Proposed.** This is an owner decision. It is not implemented anywhere, and the ADR as a
whole stays Proposed. Evidence: `docs/security/WS-E-RLS-PROTOTYPE.md` (Step 6, Threat model).

1. **Scope statement.** As prototyped, RLS protects against **application query bugs only**: missing or
   wrong tenant scoping, cross-tenant writes, and context leakage across pooled connections. It does
   **not** protect against:
   - a compromised API process or a stolen `telvyn_app` credential: the caller sets `app.tenant_id`
     itself and can forge it;
   - the table owner `telvyn_migrator`: a LOGIN role, and the table is not FORCED (R-2, R-4);
   - the bootstrap superuser.
   §8 "Positive" is read with this limit.
2. **NOLOGIN owner.** Protected tables are owned by a NOLOGIN role. The deploy login joins it
   `WITH INHERIT FALSE, SET TRUE` only during a migration, the same pattern as `telvyn_ledger_fn`,
   `telvyn_fin_gov` and `telvyn_rls_definer`. This replaces the §7.4 wording "no LOGIN role owns a
   protected table", which is false today.
3. **FORCE ROW LEVEL SECURITY** on the protected tables once (2) is in place.
4. **E2E fixtures move to a non-owner identity**: a dedicated test-profile-only LOGIN role with
   per-table grants and narrowly scoped policies. Today the fixtures run as the owner, which is
   what prevents FORCE.
5. **Migration safety.** A definer-owner transfer grants CREATE on the schema to the new owner only
   around `ALTER … OWNER` and revokes it in the same migration. Every RLS migration is dry-run as the
   migrator in a rolled-back transaction first. A production migration must never need a manual
   `migrate resolve`.
6. **Follow-up ADR (not part of A1).** A signed or session-bound context setter: a SECURITY DEFINER
   function that verifies a token signed outside the API process. This is required before any claim
   of database-enforced isolation against a compromised API.
