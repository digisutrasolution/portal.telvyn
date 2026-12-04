# WS-E — SEC-RLS-001 prototype, step 1 (ADR-0030 §9.1; 2026-12-04)

Status: **prototype, database half only.** Branch `feat/ws-e-rls-prototype` (cut from `659478d`, which stays
unchanged for the WS-E PR). Profile `ws-e` only. ADR-0030 remains **Proposed**. Nothing is applied
persistently: ws-e still has 0 policies.

## Scope

Rollout step 1: the eight **required-owner telecom + fraud tables**: `SipTrunk`, `RoutingProfile`,
`LcrPolicy`, `SpendLimit`, `VelocityLimit`, `DestinationRule`, `SpendReservation`, `FraudEvent`. Verified on
ws-e: all are owned by `telvyn_migrator`, `tenantId` is `uuid NOT NULL`, no user triggers, and **only
`telvyn_app`** holds grants (CRUD; `FraudEvent` SELECT + INSERT only). No other role is affected.

Migration `apps/api/prisma/migrations/20261211000000_rls_telecom_fraud_prototype/migration.sql`
(allocated via `migration.ps1`):
- schema `telvyn_rls`;
- `tenant_id()` / `user_id()` as `STABLE` SQL with `NULLIF(current_setting(…, true), '')::uuid`, EXECUTE
  for `telvyn_app` only;
- `ENABLE` + `FORCE ROW LEVEL SECURITY` on each table;
- 30 per-command policies `TO telvyn_app` on `"tenantId" = (SELECT telvyn_rls.tenant_id())`.
  `FraudEvent` (append-only) gets SELECT + INSERT only.
- No `BYPASSRLS` and no `USING (true)`.

## Gates executed (rollback-only)

`apps/api/prisma/rls/prototype/run-gates.ps1` runs `BEGIN; migration; gates.sql; ROLLBACK` against the
fixed ws-e container (port check plus an in-SQL instance-marker check), then verifies nothing remains.
It was run through `heavy-job.ps1` (log `evidence/heavy/ws-e/20261204T150413Z-stdout.log`). Fixtures are two
tenants with one row each per table, plus a system carrier for `SipTrunk`. All checks run as `telvyn_app`.

| Gate | Check (each of the 8 tables) | Result |
|---|---|---|
| 7.1 fail closed | no context: `count(*)` = 0; INSERT refused (42501); UPDATE / DELETE touch 0 rows | **PASS 8/8** |
| 7.2 reset | set A then reset to `''` in the same transaction: 1 row, then 0, no error | **PASS 8/8** |
| 7.3 cross-tenant | under A: B's row invisible; INSERT for B refused; UPDATE / DELETE of B touch 0 rows; moving an A row to B refused; own insert and update succeed; append-only `FraudEvent` UPDATE refused | **PASS 8/8** |
| malformed context | `app.tenant_id = 'not-a-uuid'`: raises (22P02); never widens access | **PASS** |
| invariants | LOGIN runtime roles with BYPASSRLS / superuser: 0; `USING (true)` policies: 0; tables forced: 8; policies: 30 | **PASS** |
| rollback | afterwards: 0 policies, no `telvyn_rls` schema, 0 RLS tables, 0 gate tenants | **PASS** |
| mutation | one policy weakened to `USING (true)`: run stops at `G1 SpendLimit saw 2 rows without context`, ws-e still clean | **CAUGHT** |

**Plan shape.** The context is an `InitPlan`, evaluated once per statement. The existing
`SpendLimit_tenantId_idx` is still used (`Bitmap Index Scan … Index Cond: ("tenantId" = (InitPlan 1).col1)`).
A by-id `SipTrunk` lookup chose a sequential scan, but on a 2-row table that is the planner's choice, not a
policy effect. Re-measure at volume (gate 7.6).

## Findings (block gates 7.4–7.6, i.e. persistent activation)

- **R-1 — 29 app call sites bypass the scoped client.** Under RLS these would see 0 rows or fail. They are
  `this.prisma.<model>` 23, interactive `tx.<model>` 4, and relation includes 2:
  - **(a) Ownership proved through `prisma.scoped`, then update by id on the base client.**
    - `fraud/destination-rules.service.ts:92-105`
    - `fraud/spend-limits.service.ts:83-96`
    - `fraud/velocity-limits.service.ts:78-91`
    - `telecom/lcr/lcr.service.ts:168`
    - `telecom/routing-profiles/routing.service.ts:151`
    - `telecom/sip-trunks/sip-trunks.service.ts:130-136`
    - `fraud/reservations/spend-reservation.service.ts:134-155`
    - `telecom/dids/dids.service.ts:161`: base client with an explicit `tenantId` filter.
  - **(b) Optimistic-concurrency updates inside `$transaction(async tx => …)`.**
    - `lcr.service.ts:147-150`
    - `routing.service.ts:130-133`

    These need `set_config` as the first statement of that same transaction (ADR §4). A Prisma batch
    `$transaction([...])` cannot nest inside them.
  - **(c) Genuinely cross-tenant.**
    - The spend-reservation expiry sweep (`spend-reservation.service.ts:168-174`, a worker): per-tenant
      iteration or a named definer function (ADR §5).
    - Engine assignments resolving tenant trunks and profiles for a platform engine
      (`engine-assignments.service.ts:123-203`): a definer reader owned by a NOLOGIN role (ADR §5).
- **R-2 — ADR-0030 §7.4 wording conflict.** "No LOGIN role owns a protected table" is false today:
  `telvyn_migrator` is LOGIN and owns every table, and §5 itself names it the owner. `FORCE` binds the owner,
  so the risk is covered. Proposed amendment: either exempt the migrator explicitly, or move ownership to a
  NOLOGIN role that the deploy login joins only during migrations. The ws-e container's bootstrap superuser
  `telvyn` is environment admin, not a runtime identity, and is excluded from the invariant.
- **R-3 — ADR Q1 is now concrete.** Per-operation batch transactions (`$transaction([set_config, query])`)
  cover the scoped client, but not (b). The choices are a request-scoped interactive transaction, or an
  explicit `rls.tx(ctx, fn)` helper used by (a) and (b).

## Not done (needs a controller / owner decision)

Gates 7.4 (full E2E with RLS on), 7.5 (platform, worker and finance paths) and 7.6 (latency) need the
policies applied **persistently** plus the data-path refactor of R-1. Applying them to ws-e before the
refactor would break every main-based E2E touching these tables, including WS-D's when it borrows ws-e.
Removing them again needs a DB rebuild (owner-authorized). Suggested order:
1. Data path (`RlsPrisma` / `rls.tx`) and the R-1 call sites behind a flag, unit-tested.
2. A dedicated scratch database or profile for the RLS lane, so ws-e stays main-compatible.
3. Apply the migration there; run the full E2E and gates 7.4–7.6.
