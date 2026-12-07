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


## Step 6 — persistent prototype on ws-e (owner-approved; 2026-12-04)

Environment, checksums, reproduction and cleanup: `portal.telvyn-launch/evidence/ws-e/rls/ENVIRONMENT.md`.
ws-e is now an **experimental RLS environment**; no other database has the policies; ADR-0030 stays Proposed.

**Data path (R-1 / R-3 resolved on this branch).**
- **Scoped client.** Inside a request, every scoped operation runs as one batch transaction
  `[set_config(app.tenant_id, app.user_id, true), query]`. The app-layer `tenantId` scoping is
  unchanged.
- **`prisma.rls`.** By-id writes after the ownership proof use `prisma.rls`, which carries the
  context and refuses outside a request.
- **Interactive units.** `withRls(actor, fn)` sets the context as the first statement of the same
  transaction.
- **Cross-tenant paths.** These go only through three named SECURITY DEFINER readers, each of which
  re-checks a PLATFORM membership in the database:
  - `platform_sip_trunks` and `platform_routing_profiles`, used by engine assignments;
  - `spend_reservations_due`, used by the expiry sweep, which then writes per tenant.

**R-4 (new).** RLS is ENABLED, **not FORCED**. The owner `telvyn_migrator` is also the E2E fixture
identity, so FORCE would break the fixtures. FORCE would also not stop an owner, who can run
`NO FORCE`. See the threat model below.

| Gate | Result | Evidence |
|---|---|---|
| Apply (additive, `prisma migrate deploy`) | EXECUTED. 49 applied; the 47 originals' checksums equal their LF blobs. The first attempt of 000100 failed (42501, owner transfer needs CREATE on the schema) and rolled back fully; the fixed migration applied. | ENVIRONMENT.md |
| Apply procedure, end to end (`a513961`, after the rebuild) | EXECUTED. `APPLY_OK`. The order is roles-pre, then `ws-env -Action migrate-only` (new, additive, `10937a5`), then roles-post (always), then `ws-env -Action checks` (drift **19/19**, privilege **5/5**), then `rls-checks` (`RLS_CHECK_OK`, same md5s). This fixes the controller finding where the drift check ran while the temporary definer membership was still granted. Precondition: a bootstrapped DB with the DB marker set before roles-pre. | apply-e2e-a513961.log |
| Existing drift / privilege checks | EXECUTED. Drift **19/19 OK** (18 unchanged + new `RLS_PROTOTYPE_DRIFT_OK`, under a controller lease). Privilege **5/5 OK**. | checks-after-apply.txt |
| Drift section catches regressions | EXECUTED. 5 of 5 mutations caught, each in a rolled-back transaction: FORCE, a USING(true) policy, a grant on `is_platform_actor`, a reset search_path, RLS on a 9th table. | — |
| `rls-checks.sql` invariants | EXECUTED. `RLS_CHECK_OK`, policy_md5 `b5f6334b…`. | — |
| 7.1–7.3, persistent mode | EXECUTED twice: before and after the owner-approved rebuild of ws-e (option B, 2026-12-07; clean history, 49/49 finished, 0 rolled back). `RLS_GATES_OK` on 8/8 tables; state after rollback as expected. | heavy logs |
| 7.4 full E2E with RLS on (rebuilt ws-e, `a513961`) | EXECUTED. Run 1: **661 passed / 1 failed / 3 skipped (665)**. The single failure was `financial-trust-boundary`: telvyn_app's exact SECURITY DEFINER set now includes the 3 RLS readers already approved for TB-R2, and they are pinned in that test (`8ef30d9`). Re-run of that file and the RLS suite: **44/44**. Run 2 (full, `8ef30d9`): **662 passed / 0 failed / 3 skipped (665)**, 418 s. | full-e2e-run1-a513961.log, full-e2e-run2-8ef30d9.log, rls-e2e-focused.txt |
| 7.5 platform / worker / finance paths | EXECUTED. The RLS E2E suite (`test/rls-prototype.e2e.test.ts`) passes **16/16**. It covers: HTTP isolation (foreign id gives 404 on read, update and delete); Prisma and raw SQL with and without context; WITH CHECK; an invalid context; no leakage on a 1-connection pool over 20 alternating uses; a rollback clearing the context; a session-level `set_config` leaking (the reason it is banned, plus a source scan); 40 concurrent HTTP and 60 concurrent DB units across tenants; the platform sweep writing per tenant (a customer gets 403); the definer readers refusing a non-platform actor, no context, a forged non-member pair, and a direct `is_platform_actor`; a platform read only through the reader. telvyn_finance and telvyn_authn are unaffected: the full suite passes, and they have no grants and no EXECUTE (drift + `rls-checks`). | rls-e2e-focused.txt |
| 7.6 performance, DB level | EXECUTED (rolled back; 50 tenants, 50k FraudEvent rows). Owner path without RLS **99.8 µs**, `telvyn_app` with RLS **142–143 µs** per iteration of 2 indexed statements: about +21 µs per statement. The plan is the same index scan plus a one-time filter. One `set_config` pair costs **2.7 µs**. | perf-sql.txt |
| 7.6 app round trip / pool overhead | EXECUTED (`RLS_BENCH`, N=300, local Docker on Windows). Run 1, p50 / p95 in ms: plain 5.5 / 7.9, batch `[set_config, query]` 19.1 / 30.3, interactive `withRls` 17.1 / 23.7. Run 2: plain 3.7 / 5.0, batch 9.8 / 15.0, interactive 11.9 / 15.2. That is **+6 to +14 ms p50 per operation**. It is dominated by the extra BEGIN, set_config and COMMIT round trips, not the policy (about 21 µs per statement). The baseline uses the fixture pool and role, so it is an upper-bound comparison. Owner question Q1: a request-scoped transaction or pipelining would cut this. | rls-e2e-focused.txt |
| Unit tests | EXECUTED (`8ef30d9`). Whole API unit suite **1090/1090**, including `rls-context.test.ts` 13/13 (3 `withRls` tests). typecheck clean. | — |

## Threat model (Step 6) — what this RLS design does and does NOT protect

**Can a compromised app or a stolen `telvyn_app` credential forge the tenant context? YES.**
`app.tenant_id` / `app.user_id` are plain custom GUCs. Any session logged in as `telvyn_app` can run
`SELECT set_config('app.tenant_id', '<any tenant uuid>', true)` and then read or write that tenant's rows
on the 8 tables. **RLS in this design does NOT protect against a compromised API process, remote code
execution in the API, or a leaked `telvyn_app` password/URL.** It is not an authentication boundary.

What it DOES protect against (verified by the E2E and gates on ws-e):
- application-layer scoping bugs: a query that forgets `where: { tenantId }`, a wrong include, a
  `findUnique` by a guessed id, a new endpoint that skips the scoped client — the database returns
  0 rows / refuses the write instead of leaking (fail closed, including no context and an empty context);
- cross-tenant writes from a correct-context request (`WITH CHECK` refuses inserting for, or moving a row
  to, another tenant);
- context leakage between requests on pooled connections (transaction-local `set_config`; a session-level
  setting is banned by a source test);
- worker / admin over-reach: there is no BYPASSRLS runtime role and no blanket admin policy; cross-tenant
  reads go only through 3 named SECURITY DEFINER readers that re-check, inside the database, that the
  context user is an ACTIVE member of an ACTIVE PLATFORM tenant;
- `telvyn_authn` / `telvyn_finance` gain no access to these tables (no grants, no policies).

Residual limitations (first-class; together they mean RLS here protects against **application query
bugs only**):
- **R-4 — owner bypass.** RLS is ENABLED, not FORCED, so the table owner `telvyn_migrator` (a LOGIN
  role: deploy identity and E2E fixture identity) reads and writes every row. A stolen migrator
  credential is not stopped by RLS.
- **R-2 — LOGIN owner.** The owner is a LOGIN role (ADR-0030 §7.4 "no LOGIN role owns a protected
  table" is false today); even FORCE would not bind it, because an owner can `ALTER TABLE … NO FORCE`.
- **Superuser.** The environment bootstrap superuser `telvyn` holds SUPERUSER (hence BYPASSRLS). A
  stolen superuser credential is not stopped by RLS (nor by anything else in the database).
- **Context forging** (above). The definer readers raise the bar only slightly: forging a platform call
  needs a real (tenant, user) pair with an ACTIVE PLATFORM membership — ids an attacker who controls the
  app process can read from the `Membership`/`Tenant` tables the app already has access to.
- **Table owner is not bound** (R-4): RLS is ENABLED, not FORCED. `telvyn_migrator` (LOGIN, owner, also
  the E2E fixture identity) sees everything; FORCE would not help because an owner can `ALTER TABLE …
  NO FORCE`. The migrator credential must stay out of every runtime.
- Only 8 tables are covered. Identity, DID inventory, CDR/usage and financial tables are still protected
  by the app layer only.
- `SECURITY DEFINER` functions are a privileged surface (pinned `search_path`, no PUBLIC EXECUTE,
  hardened and pinned by `rls-checks.sql`, but every new one needs review).
- Policies cost a per-statement InitPlan and every scoped operation becomes a 2-statement transaction
  (measured below).

Stronger designs (not prototyped; each needs its own ADR decision):
1. **Signed context setter.** Replace raw `set_config` with `telvyn_rls.set_context(token)`, a SECURITY
   DEFINER function that verifies an HMAC/Ed25519-signed, short-lived (tenant, user, session, expiry) token
   with a key the `telvyn_app` role cannot read (held by a NOLOGIN owner, or in a pg extension / external
   KMS), and REVOKE direct writes to `app.*` (policies read a definer-maintained value, e.g. a
   `pg_temp`/backend-local table owned by the definer). A stolen DB credential alone then no longer
   suffices; the signing key must also be stolen — but if the signer lives in the same API process, a
   process compromise still forges it. Real gain only when the signer is outside the API (e.g. the
   auth service / gateway signs, the API only forwards).
2. **Session-bound context.** The setter checks the token against a server-side session row
   (`Session` id, not revoked, not expired) so a forged context needs a live session of that tenant.
3. **Per-tenant DB roles** (`SET ROLE tenant_<id>` from a NOINHERIT login): isolation by grants rather
   than GUCs; strongest DB-side separation but role-count, pooling and migration cost grow with tenants.
   Same caveat: the login that can `SET ROLE` to every tenant role can still pick any tenant.
4. **Separate runtime credentials per trust zone** (public API vs worker vs platform admin), so a leak
   of the public API credential cannot reach the definer readers.

**Proposed ADR-0030 amendment (Status: Proposed — owner decision, not implemented).**
1. Move ownership of every RLS-protected table to a **NOLOGIN owner role** (e.g. `telvyn_schema_owner`);
   the deploy login joins it `WITH INHERIT FALSE, SET TRUE` only for the duration of a migration (the
   same pattern already used for `telvyn_ledger_fn` / `telvyn_fin_gov` / `telvyn_rls_definer`).
2. **FORCE ROW LEVEL SECURITY** on the protected tables, so even the owner role is bound outside
   explicit, reviewed definer paths.
3. **Move E2E fixtures to a non-owner identity** (a dedicated `telvyn_fixture` LOGIN role with
   per-table grants and its own narrowly-scoped policies, test profiles only) so FORCE does not break
   fixtures and no runtime or test login owns a protected table.
4. Keep the bootstrap superuser out of every application and CI path except environment bootstrap;
   document it as outside the RLS threat model.

**ADR-0030 acceptance recommendation.** Accept ADR-0030 **as defense-in-depth against application
scoping bugs only**, with the wording changed to say explicitly that it does not defend against a
compromised app or a stolen `telvyn_app` credential, and with: (a) the amendment above (NOLOGIN owner, FORCE, non-owner fixtures) as a precondition for any
claim beyond "application query bugs"; (b) `rls-checks.sql` promoted into CI next to the existing
drift and privilege checks (lease needed); (c) the per-operation transaction cost accepted (Q1) based on
the measurement below; (d) rollout table family by table family, each with the same E2E pattern. Treat
signed / session-bound context (designs 1-2) as a separate follow-up ADR before any claim of
"database-enforced isolation against a compromised API". App-layer scoping stays mandatory and unchanged.

## Not done (needs a controller / owner decision) — step 1 text, superseded by Step 6 above

Gates 7.4 (full E2E with RLS on), 7.5 (platform, worker and finance paths) and 7.6 (latency) need the
policies applied **persistently** plus the data-path refactor of R-1. Applying them to ws-e before the
refactor would break every main-based E2E touching these tables, including WS-D's when it borrows ws-e.
Removing them again needs a DB rebuild (owner-authorized). Suggested order:
1. Data path (`RlsPrisma` / `rls.tx`) and the R-1 call sites behind a flag, unit-tested.
2. A dedicated scratch database or profile for the RLS lane, so ws-e stays main-compatible.
3. Apply the migration there; run the full E2E and gates 7.4–7.6.
