# ADR-0037 (reserved, draft) — RLS transaction model and trusted tenant context

- **Status:** **Proposed (draft).** Not accepted and not implemented. This draft authorizes no code,
  migration or environment change. Production RLS stays off (ADR-0030 §9 step 4).
- **Number:** 0037 is **reserved** for this ADR under `docs/ADR/NUMBERING.md` (PR #70). The file stays
  in `docs/ADR/drafts/` until the owner accepts it; it is not listed in `docs/ADR/README.md` yet.
- **Date:** 2026-12-15 (Step 13). **Deciders:** Owner (pending). **Author:** Step 13 RLS workstream.
- **Refines (when accepted):** ADR-0030 §4 (Prisma data path) and §10 Q1; answers ADR-0030 §11 A1.6.
- **Depends on:** ADR-0030 §11 A1 (NOLOGIN owner — owner-approved design direction, Proposed),
  ADR-0004 (server-derived tenant context), ADR-0025 (process isolation: `telvyn_app` / `telvyn_authn`
  / `telvyn_finance`), ADR-0031 (hosting, pooler, latency).
- **Constrained by (Accepted, not re-litigated):** ADR-0023..0028 (financial trust boundary,
  permission governance, funding, balances, reconciliation). Application-layer tenant scoping stays
  mandatory and primary.
- **Evidence labels:** EXECUTED / OBSERVED / SOURCE-INSPECTED / INFERRED / NOT RUN / BLOCKED.

## 1. Context

ADR-0030 sets the tenant context as transaction-local custom settings (`app.tenant_id`,
`app.user_id`), read by policies through `telvyn_rls.tenant_id()` / `user_id()`
(`NULLIF(current_setting(…, true), '')::uuid`, evaluated once per statement as an InitPlan). Two
questions remain:

- **(A) Transaction model.** Prisma has no per-connection hook, so the context must be the first
  statement of every transaction that touches a protected table.
- **(B) Trust in the context.** `app.*` are placeholder settings: any role can `set_config` them.
  A compromised API, an SQL injection inside a request transaction, or a leaked `DATABASE_URL` can
  choose any tenant (prototype threat model; pinned on `main`'s schema by the Step 13 `ci-rls`
  gate [B-0], which asserts the switch still works so the claim cannot silently drift).

Facts (labelled):

- Transaction-local context did not leak on one pinned Prisma connection over 20 alternating
  tenants, and a session-level `set_config(…, false)` *does* leak (negative control) — prototype
  E2E (EXECUTED by a prior session) and the Step 13 `ci-rls` gate [REUSE] (see §7 for its run).
- Prototype cost (EXECUTED by a prior session, `docs/security/WS-E-RLS-PROTOTYPE.md` §7.6): ≈ +21 µs
  DB time per statement, ≈ 2.7 µs per `set_config` pair, +6 to +14 ms p50 per operation end to end on
  local Docker (dominated by the extra BEGIN / COMMIT round trips; an upper bound).
- PgBouncer or any external pooler: **never tested** (NOT RUN).
- `main` has no RLS data path: 29 base-client accesses to the 8 step-1 models sit outside
  `prisma.scoped` (SOURCE-INSPECTED, Step 12), including the PR #59 by-id writes in
  `apps/api/src/fraud/reservations/spend-reservation.service.ts`. The prototype's R-1 refactor exists
  only on the archived branch `feat/ws-e-rls-prototype` and is an unaccepted architecture change.
- The finance service (`telvyn_finance`) reaches financial tables only through SECURITY DEFINER
  functions owned by NOLOGIN roles, inside 12–15 s transaction budgets (ADR-0026..0028).

## 2. Decision drivers

1. No cross-tenant read or write; no context leak across pooled connections.
2. Fail closed: a missing or invalid context means 0 rows or a refused write, never a widening.
3. Bounded cost on the hot paths (call authorization, CRUD), measured on the chosen host.
4. Pool friendliness: no connection held across slow or idle request work.
5. Honest claims: no document claims more isolation than the design delivers (ADR-0030 A1.1).
6. No new bypass; nothing weakens ADR-0023..0028.

## 3. Decision (proposed)

### 3.1 Short-transaction model (Part A, option A-1)

- **A-R1.** Every statement that touches a protected table runs inside a transaction whose **first**
  statement is the single bound-parameter context statement:
  `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)` — `is_local =
  true` only, values uuid-validated before binding, never interpolated.
- Batch shape for simple operations: `$transaction([contextStatement, query])` — the connection is
  held for one round-trip pair. Interactive shape for units that need several statements
  (optimistic concurrency, per-tenant worker steps): `withRls(actor, async (tx) => …)`, context first.
- **A-R3.** No session-level `SET`, `SET SESSION`, or `set_config(…, false)` anywhere in
  `apps/api/src`; a static source test enforces it.
- Rejected: a request-scoped interactive transaction (holds a pooled connection across Redis / HTTP
  waits; not prototyped), pipelining (no supported Prisma mechanism), session-level `SET` (leaks —
  EXECUTED), connection-per-tenant (does not scale; still forgeable).

### 3.2 Who may set the context

- **A-R2.** Only the RLS data path sets it: `prisma.scoped.*` (app-layer scoping + context),
  `prisma.rls.*` (by-id after an ownership proof; refuses outside a request) and `withRls`. Request
  handlers, services and controllers never call `set_config`. Base-client access to a protected
  model is refused at runtime and by a static test listing every `this.prisma.<model>` / `tx.<model>`
  use on the protected set (covering the 29 current sites).
- **A-R7.** Values come only from the AsyncLocalStorage `TenantContext` filled by `TenantGuard`
  (ADR-0004) and the verified session user — never from a request body, path, query or header.
- Database roles: only `telvyn_app` (and, on marked test databases, `telvyn_fixture`) have
  context-keyed policies. `telvyn_authn` and `telvyn_finance` hold no grant on protected tables and
  never set a tenant context.

### 3.3 Signed or trusted context source (Part B)

- **Now: B-0.** Plain settings; RLS is documented as protecting against **application query bugs
  only** (ADR-0030 A1.1). No claim of database-enforced isolation against a compromised API.
- **Proposed target: B-1 + B-2 + B-4, signer outside the API process.**
  - B-1 signed setter: `telvyn_rls.set_context(token)`, a SECURITY DEFINER owned by a NOLOGIN role
    with a pinned `search_path`, verifies an HMAC/Ed25519 token (tenant, user, session id, expiry,
    audience) and writes the context to a store only it can write (e.g. a row keyed by
    `pg_backend_pid()` + transaction id). Policies stop reading caller-settable GUCs.
  - B-2 session binding: the setter also requires a live, unrevoked `Session` with an ACTIVE
    membership in that tenant, keyed by a secret hash `telvyn_app` cannot read.
  - B-4 per-trust-zone credentials: public API, workers and platform administration use different
    LOGIN roles, so a public-API credential cannot reach the platform readers.
  - Candidate signer: the ADR-0025 authn process (`telvyn_authn`), which already owns session and
    MFA state. If the API itself signs, B-1 adds nothing against T2 (code execution in the API).
- Per-tenant database roles (`SET ROLE tenant_<id>`) are not recommended: a login can pick any role.

### 3.4 Pooling / PgBouncer

- **A-R5.** Transaction-local settings are compatible with **transaction-mode** pooling in principle
  (INFERRED); PgBouncer transaction mode additionally needs Prisma's `pgbouncer=true` handling.
  **Statement mode** is incompatible (multi-statement transactions). Session mode works but adds
  nothing. **No pooler is accepted until gate A-G1 passes on it.**
- The Prisma pool size (OPS-POOL-001) is re-sized after the latency gate: every operation holds a
  connection for one extra round-trip pair.
- Under B-1 the context store is keyed per backend *and* transaction, so a pooled backend reused by
  another client cannot inherit it.

### 3.5 Missing or invalid context = deny

- Missing (never set, or set to `''`): the helper yields NULL, every policy predicate is NULL ⇒ 0 rows
  read, `UPDATE`/`DELETE` affect 0 rows, `INSERT` is refused (`42501`).
- Malformed (not a uuid): the `::uuid` cast raises `22P02` — the statement fails; nothing is read or
  written. The data path validates before binding, so this is a defect signal, not a user path.
- Well-formed but unknown tenant: 0 rows, writes refused by the parent foreign key or `WITH CHECK`.
- Platform readers with a missing, customer, forged (non-member) or user-less context raise `42501`
  (`RLS001`).
- A context set then reset in the same transaction behaves as missing (no error) — the `NULLIF` case.

### 3.6 Worker / job context

- **A-R4.** Workers never run unscoped. A job carries the tenant id minted at enqueue and processes
  each tenant in its own `withRls` transaction. Cross-tenant enumeration exists only through a named,
  NOLOGIN-owned definer that requires a genuine platform actor and bounds its result
  (prototype: `spend_reservations_due(now, limit 1..1000)`); each resulting write happens under that
  tenant's own context. Fraud maintenance, node-health evaluation and future CDR / billing jobs get
  the same treatment; only the spend-reservation sweep has been prototyped.
- Under B-1 a worker obtains a short-lived token per tenant from the signer; it never holds a
  signing key.

### 3.7 Platform authorization

- PLATFORM-tenant reads go only through SECURITY DEFINER readers owned by a NOLOGIN reader role
  (`telvyn_rls_definer` / ADR-0030's `telvyn_platform_reader`) with column grants and a SELECT-only
  `USING (true)` policy, no member, no PUBLIC EXECUTE and a pinned `search_path`. Each reader
  re-verifies in the database that `app.user_id` is an ACTIVE member of the ACTIVE, non-deleted
  PLATFORM tenant named by `app.tenant_id`; the internal check function is not executable by
  `telvyn_app`. A platform context grants **no** direct table read (0 rows).
- The Step 13 `ci-rls` lane proves this check at **membership level only**: its readers verify no
  permission. ADR-0030 §5's per-permission in-database check is required in the A1 implementation
  slice (with a negative test for a platform member without the permission) and is not proven by
  the lane.
- Under B-0 the reader check is a hurdle only (a real PLATFORM pair is readable by `telvyn_app`);
  under B-1/B-2 the pair must come from a signed, session-bound token.
- PLATFORM writes to system rows (`tenantId IS NULL`) use NOLOGIN-owned writer definers (ADR-0030 §5).

### 3.8 Compatibility with ADR-0023 (financial trust boundary)

- **A-R6.** No financial grant widens, no finance definer changes owner, `search_path` or
  authorization logic, and no `withRls` wraps a finance definer call; the 12–15 s budgets are not
  extended. `telvyn_finance` and `telvyn_authn` get no RLS bypass, no policy on non-financial tables
  and no `EXECUTE` on `telvyn_rls`. Financial tables get RLS only in ADR-0030 rollout step 3, with
  per-table, per-command policies for their NOLOGIN owners matching the grants they already hold.
- The Step 13 `ci-rls` lane checks, after applying the step-1 policy set: authn and finance have no
  access to any protected table or `telvyn_rls` function (as real logins), RLS is enabled on no
  relation outside the protected set, and every `billing` SECURITY DEFINER stays NOLOGIN-owned with a
  pinned `search_path`. The unchanged `ci-privilege-check.sql` passes before and after the apply.
  The unchanged `ledger-drift-check.sql` passes before the apply; after it, it fails by design at
  its first drift, the TB-R2 allow-list for `telvyn_app` EXECUTE on `telvyn_rls` (the ADR-0030
  A1.7(d) pin an implementation must add). The lane asserts that failure and then runs a copy with
  exactly that one allow-list line added, which passes; only that copy proves no other drift (the
  unchanged script stops at its first error).

## 4. Consequences

- Positive: a small, auditable data path; context leakage structurally prevented
  (transaction-local); a forgotten context fails closed. Part B, if implemented, turns RLS from bug
  containment into a control against a stolen runtime credential and SQL-injection context switching.
- Cost: a per-operation latency tax (to be measured on the target host), a static guard to maintain,
  per-tenant worker loops; Part B adds key management, a definer setter per transaction and a
  `Session` privilege split.
- Risk: a mis-ordered `withRls` or a new base-client call causes an outage (0 rows), never a leak; key
  compromise in B-1 reverts the guarantee to B-0.
- No effect on ADR-0023..0028, application-layer scoping, or production (RLS stays off).

## 5. Test gates (authorized isolated profile only; none in production)

**Part A**
- **A-G1 Pooler leakage.** On the chosen pooler with a 1-connection pool: 1,000 alternating tenant
  operations show 0 cross-tenant rows; a deliberate session-level `SET` is detected (negative
  control); concurrency ≥ 60 DB units.
- **A-G2 Static guard.** Fails on any base-client or `tx.` access to a protected model outside
  `scoped` / `rls` / `withRls`, and on any session-level `SET`; a seeded violation is caught.
- **A-G3 Fail closed.** Per protected table, a request path with the context omitted returns 404 /
  0 rows and refuses writes.
- **A-G4 Latency.** Plain / batch / interactive (N ≥ 300) and the call-authorization hot path, p50 and
  p95, on a production-like host; the owner sets the acceptable delta first.
- **A-G5 Finance budgets.** Finance E2E passes under RLS with unchanged budgets.
- **A-G6 Workers.** Sweeps run per tenant; a forged non-platform actor is refused.

**Part B**
- **B-G1.** As `telvyn_app`, `set_config('app.tenant_id', '<B>', true)` then a read gives 0 rows (the
  policies no longer trust the GUC) — the inverse of today's `ci-rls` [B-0] pin.
- **B-G2.** A valid token for A cannot read B; expired, tampered and revoked-session tokens are refused.
- **B-G3.** `telvyn_app` cannot read the key, the session secret hashes or the context store, nor call
  the store writer directly.
- **B-G4.** The API process holds no key material (configuration and image scan).
- **B-G5.** No mid-transaction context switch except through the setter with a new valid token.
- **B-G6.** Setter cost per transaction, measured as in A-G4.
- **B-G7.** The drift check pins the setter (owner, `search_path`, ACL, body md5) and the store's policies.

## 6. Open questions for the owner

1. Approve A-1 as the target model, conditional on A-G1 / A-G4 on the chosen hosting?
2. Commission Part B (B-1 + B-2 + B-4, signer in the authn process) now, or record B-0 as the
   permanent claim?
3. The acceptable latency delta for A-G4 (call authorization vs CRUD)?
4. The pooler at launch: PgBouncer transaction mode, provider-managed, or none (ADR-0031)?

## 7. Evidence so far (Step 13)

The DB-level parts of §3.1, §3.5, §3.6, §3.7 and §3.8 are exercised by the verification-only lane
`.github/workflows/rls-verification.yml` (profile `ci-rls`, ephemeral PostgreSQL 18, real LOGIN
sessions). Its run ids and per-gate results are recorded in the Step 13 report and in
`docs/security/WS-E-RLS-PROTOTYPE.md` when that document is next updated. A-G1 (pooler), A-G2..A-G5
(data path) and all of Part B are NOT RUN; A-G3 / A-G5 are BLOCKED until a data path exists on `main`.
