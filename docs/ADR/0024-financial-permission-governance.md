# ADR-0024 — Financial permission governance: governed assignments and maker-checker

- Status: **Accepted** (2026-11-30). The owner authorized Phase 13-3B ("financial
  permission governance and maker-checker"). Decisions G1–G10 below were taken by
  engineering under that authorization; the owner may ratify or amend them. Owner
  values that remain open are listed at the end. No financial permission is assigned
  to a real user by this decision.
- Supersedes (in part): ADR-0022 Amendment 5 / S1 G4 ("wildcard-excluded keys are not
  assignable until the governed path exists") — the governed path now exists and is the
  ONLY path; ADR-0023 TB-R3 for the meaning of a `billing.*` key on a role (still
  owner-only to write, now **ineffective** for authority).
- Related: ADR-0004 (tenant isolation), ADR-0005 (RLS deferral — SEC-RLS-001), ADR-0022
  (hybrid billing), ADR-0023 (financial trust boundary),
  `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4B, `docs/design/TB-RR-1-process-isolation.md`.

## Context

After ADR-0023, protected financial keys (`billing.*`, wildcard-excluded) could only be
written to `Role` / `RolePermission` / `MembershipRole` by the schema owner. That closed
FIN-TRUST-003 for credential compromise but left no way to *operate*: granting a key
needed direct owner database access, with no requester, no approver, no expiry, no
revocation workflow and no governance audit (OSF-GOV-001). The authority itself was
also expressed through the general role model, so any future change to role,
inheritance or membership handling could re-open the path.

The audit for this phase found every evaluator of financial authority:

| Evaluator | Before 13-3B |
|---|---|
| `billing.billing_account_actor_has_permission` (SQL, used by the read scope, transitions BL002, `ledger_context_authorize`) | role join, no user/MFA/tenant check |
| `billing.billing_account_provision` BP002 | inline duplicate of the role join |
| API `TenantGuard` | role join; ignored `Role.deletedAt`, role-tenant match and `User.status` |
| API `TenancyService.authorityOf` | role join; no `User.status` check |

## Decision

### G1 — Protected authority lives in its own table, and only there

`FinancialPermissionAssignment` (membership, user, tenant, permission, kind, status) is
the **only** source of every `billing.*` key. All four evaluators now resolve `billing.*`
keys exclusively from an `ACTIVE` assignment whose membership, user (`ACTIVE`, not
deleted, `mfaEnabled`) and tenant (`ACTIVE`, not deleted) are live. A `billing.*` key on
a role, a wildcard, a custom role, role inheritance or a membership-role change confers
**nothing**. Non-financial keys keep the role path unchanged.

### G2 — Policy catalogue

`FinancialPermissionPolicy` (owner-written, drift-pinned) lists every governable key,
the tenant types that may hold it, and its grant path:

| Key | Holders | Grant path |
|---|---|---|
| `billing.account.provision`, `.suspend`, `.close` | PLATFORM | GOVERNED (maker-checker) |
| `billing.audit.read` | PLATFORM | GOVERNED |
| `billing.account.read`, `billing.lifecycle.read` | PLATFORM, RESELLER, CUSTOMER | GOVERNED |
| `billing.governance.request`, `.approve`, `.revoke`, `.read` | PLATFORM | OWNER_ONLY |

### G3 — Delegation authority is separate from financial authority

Holding any operational `billing.*` key gives no power to grant it. Making a request
needs `billing.governance.request`; deciding needs `billing.governance.approve`;
revoking needs `billing.governance.revoke`; reading governance state needs
`billing.governance.read`. Governance keys are themselves **OWNER_ONLY**: the runtime
workflow cannot mint governors, so two colluding governors cannot grow their own
population (alternative considered: governance keys grantable through maker-checker —
rejected for 13-3B as self-perpetuating; the owner may revisit).

### G4 — Bootstrap without a circular dependency

Governance keys are provisioned only by `scripts/db/fin-gov-bootstrap.sql`: run by the
bootstrap administrator, inserting as the schema owner, one assignment per run, with
`confirm_target`, an asserted database name, an owner-approved `change_ref`, and an
ACTIVE MFA-enabled PLATFORM membership. The row is `kind = BOOTSTRAP` (a CHECK limits
BOOTSTRAP to `billing.governance.*`) and commits with an `OWNER` governance event. There
is no runtime bootstrap function and no standing bypass. It is not run for any real user
in 13-3B (G9).

### G5 — Maker-checker workflow (state machine)

```
              create (maker, step-up "financial_permission.request")
                 │
                 ▼
             PENDING ──approve (checker, step-up ".approve")──▶ APPROVED ──▶ assignment ACTIVE
              │  │  └──reject (checker, step-up ".reject")───▶ REJECTED
              │  └────cancel (maker only, step-up ".cancel")──▶ CANCELLED
              └───────TTL elapsed (system / lazily on any decision)──▶ EXPIRED

assignment:  ACTIVE ──revoke (step-up ".revoke") / membership or user leaves ACTIVE,
                     soft-delete, MFA disabled (automatic)──▶ REVOKED   (terminal)
```

Only these transitions exist; the row guards refuse everything else (FG093), refuse any
change to a request's binding (FG094) and refuse deletes and truncation (FG091).

Each request binds: requester user, tenant and membership; the maker's step-up grant
(unique); subject membership, user and tenant (derived from the membership — never
taken from input); permission id and key; reason code; justification; idempotency key;
expiry. A `detailsHash` (`v1:` + SHA-256 over the canonical binding including the
request id) is returned to the maker and must be presented by the checker
(`expectedDetailsHash`): approving anything other than what was reviewed fails as stale
(FG016). Because the binding is immutable (FG094) and includes the request id, the hash
is in effect a version token: it proves the checker reviewed *this* request, not a
content check against tampering (the database already forbids binding changes). Any
material change needs a new request.

### G6 — Expiry policy

Requests expire **24 hours** after creation (fixed in the function; a CHECK caps any row
at 72 hours). Expiry is applied by `fin_gov_expire_due(limit)` (bounded, `SKIP LOCKED`)
and lazily by approve / reject / cancel, which record `EXPIRED` (a system event) and
return that outcome instead of raising, so the expiry commits. Assignments have no
expiry in 13-3B (owner value open: periodic re-certification).

### G7 — Independent authorization of maker and checker

Every entry point runs `fin_gov_actor_check`, separately for each actor, at the moment
of the action:

- FG001 — active, non-deleted, MFA-enabled user with an `ACTIVE` membership of an
  `ACTIVE` PLATFORM tenant (the actor tenant comes from the session, so a tenant or
  platform-role substitution fails here);
- FG002 — an `ACTIVE` assignment of the governance key for that action;
- FG003 — a step-up grant for exactly this purpose, user, tenant **and session**,
  consumed in **this** transaction, on a live (not revoked, not expired) session — a
  reused, expired, other-purpose or other-session grant fails.

Approval also:

- locks the request `FOR UPDATE`; a decided request fails FG015, which covers duplicate
  and concurrent approval;
- refuses a checker who is the maker or the subject (FG020; also CHECK constraints);
- refuses reciprocity (FG021): no approving for a maker or subject who, in the last
  90 days, requested or approved authority for the checker;
- re-validates the maker still holds `billing.governance.request` and is still live
  (FG022);
- re-validates the subject and policy (FG011);
- refuses a duplicate effective assignment (FG012, plus a partial unique index).

A requester may not target themselves (FG020; CHECK).

### G8 — Audit

`FinancialPermissionEvent` is append-only (insert by `telvyn_fin_gov` for USER and
SYSTEM events, by the schema owner for OWNER events). Every request state and every
assignment state change must have its event in the same transaction: a deferred
constraint trigger refuses the COMMIT otherwise (FG090), so an authority change and its
audit commit atomically or not at all. Events store ids, keys, reason codes, the
details hash and small structured details (≤ 2 KB) — never TOTP codes, credentials,
tokens or session secrets. Denied API attempts are additionally recorded in
`FinancialAuditEvent` through `FinancialAuditDenialRecorder` (separate transaction, as
for the other financial operations).

### G9 — No real-user assignment in 13-3B; commercial gate

No `GOVERNED`, `BOOTSTRAP` or operational assignment is created for a real user in this
phase. `FIXTURE` assignments exist only on a database carrying the E2E instance marker
(guard FG095 and drift G-R7). Before any real assignment, TB-RR-1 process isolation is
mandatory (`docs/design/TB-RR-1-process-isolation.md`).

### G10 — Database identities

- New NOLOGIN owner `telvyn_fin_gov` (created by `scripts/db/trust-roles-bootstrap.sql`;
  never a login, never a member of anything; SET membership granted to the migrator
  only inside the migration window by `ledger-migration-pre.sql` and removed by
  `-post.sql`).
- Owns the twelve governance functions; holds column-scoped SELECT on User, Tenant,
  Membership, Session, StepUpGrant and Permission (never credential columns), plus
  SELECT/INSERT/UPDATE on requests and assignments and SELECT/INSERT on events.
- Holds nothing on ledger, billing, MFA, step-up issuance or consumption, financial
  audit, or the role tables; cannot execute ledger or provisioning entry points
  (drift G-R2).

## Permission and privilege matrix (EXECUTED by drift + privilege checks)

| Identity | Governance tables | Governance functions | Notes |
|---|---|---|---|
| `telvyn_app` | SELECT (id, membershipId, permissionKey, status) on assignments only | none | TenantGuard input; every write and definer is 42501 |
| `telvyn_authn` | none | none | unchanged MFA / step-up issuance role |
| `telvyn_finance` | SELECT on all four | EXECUTE on create / approve / reject / cancel / revoke / expire_due | cannot write the tables directly |
| `telvyn_fin_gov` (NOLOGIN) | owner-level DML via grants above | owner | no ledger / MFA / audit / role tables |
| `telvyn_ledger_fn` (NOLOGIN) | SELECT (membershipId, permissionKey, status) on assignments | — | for the effective-authority helper |
| `telvyn_migrator` (schema owner) | table owner; BOOTSTRAP and FIXTURE rows only | — | guard refuses GOVERNED inserts by the owner |

## Error codes

FG001 actor not an active MFA platform member · FG002 governance key missing · FG003
step-up not fresh/bound · FG005 arguments · FG006 idempotency key reused differently ·
FG010 key not grantable via maker-checker · FG011 subject not eligible · FG012 already
held · FG013 duplicate pending / reused key or grant · FG014 not found · FG015 already
decided · FG016 stale details · FG020 separation of duties · FG021 reciprocity · FG022
maker no longer authorized · FG023 cancel by non-maker · FG090 change without event ·
FG091 delete/truncate/append-only · FG092 wrong writer · FG093 illegal transition · FG094
binding immutable · FG095 FIXTURE without the database-level E2E marker · FG096 binding
mismatch · SG004 step-up grant expired, or issued after the consuming transaction began ·
AZ012 `Tenant.type` changed by a non-owner.

## Implementation note (recorded defect, corrected before commit)

`20261130210000` issued its `REVOKE … FROM PUBLIC` / `GRANT EXECUTE` statements for the
`telvyn_fin_gov` functions after `RESET ROLE`, i.e. as a non-owner, where PostgreSQL
ignores them with a warning. The drift check (TB-R2 allow-list) caught it on the first
apply. It was corrected **additively** by `20261130210100_financial_permission_governance_acl`
(re-issued as the owner, with a fail-closed assertion); the applied migration was not
edited and no checksum was touched. The intervening state was inert (every entry point
requires an `ACTIVE` governance assignment, none can exist before the second migration
in the same deploy, and trigger functions cannot be called directly).

A second recorded inaccuracy: the header comment of `20261130210000` (lines 10–12)
says BOOTSTRAP rows are allowed "only while fewer than two distinct users hold an ACTIVE
billing.governance.approve assignment". That describes an earlier draft and is **not
enforced**. The enforced bootstrap controls are those of G4:

- schema owner only (guard FG092);
- governance keys only (CHECK `FinancialPermissionAssignment_bootstrap_scope`);
- one assignment per run with an OWNER event (FG090);
- `confirm_target`, an asserted database and an owner-approved `change_ref`.

The comment is left unedited so the applied migration's checksum stays intact. This ADR
is authoritative. A D3 comment in that migration says "three columns", but the grant
covers four (id, membershipId, permissionKey, status); drift G-R6 pins the four.

**Defect found by the governance E2E suite (case 11c), fixed before commit.** An expired
`StepUpGrant` could be consumed by a direct `UPDATE "consumedAt"` from `telvyn_finance`.

- Expiry had been enforced only in the application (`StepUpService.consume`).
- None of the database "consumed in this transaction" checks compared `expiresAt`:
  BP003, BL003, `ledger_context_authorize` and FG003.
- So under RR-2 a compromised finance identity could use a grant beyond its 300 s
  life. This is pre-existing since S1 and not specific to governance.

`20261130210200_step_up_expiry_enforcement` (additive) fixes it in two places:

- a guard trigger refuses consuming an expired grant (**SG004**), for every consumer;
- `fin_gov_actor_check` additionally requires `expiresAt > transaction time`.

Drift G-R8 pins both.

## Security review (independent, before commit) and remediation

An independent security review of the uncommitted 13-3B change found no critical or high
issue. Its medium and low findings were fixed **additively** by
`20261130210300_financial_permission_governance_hardening`. No applied migration was
edited. Drift G-R8/G-R9 pin every fix.

| Id | Finding | Fix | Evidence |
|---|---|---|---|
| M1 | Step-up expiry was compared with `transaction_timestamp()`, so a long transaction could consume a grant after its 300 s life. A grant issued *after* the consuming transaction began could also be consumed against a stale clock. | SG004 guard and `fin_gov_actor_check` use `clock_timestamp()` for expiry (grant and session) and refuse a grant whose `createdAt` is later than the transaction start. | E2E SR-M1 (SG004); test 11c; drift G-R8 |
| M2 | Approval could race a concurrent membership, user or tenant deactivation, whose revoke trigger would not see the not-yet-committed assignment. | `fin_gov_request_approve` and the three revoke triggers take the same transaction-scoped advisory locks (user, membership, tenant), so the two serialise. | SOURCE-INSPECTED + drift G-R9 (the race cannot be forced deterministically in the E2E lane) |
| M3 | The general runtime could change `Tenant.type`, which the policy's tenant-type rule relies on. Suspending a tenant did not revoke its members' assignments. | `tenant_type_guard` (**AZ012**, owner-only `type` changes). The effective-authority helper re-checks `FinancialPermissionPolicy.allowedTenantTypes` at use time. A new tenant revoke trigger revokes with **`TENANT_INACTIVE`** plus a SYSTEM event, and re-activation restores nothing. | E2E SR-M3a, SR-M3b; the helper's policy re-check is SOURCE-INSPECTED + drift G-R9 |
| L1 | One revoke step-up grant could revoke several assignments in one transaction. | Unique index `FinancialPermissionEvent_revoke_grant_once` (one `ASSIGNMENT_REVOKED` USER event per grant). | E2E SR-L1 (23505, all rolled back) |
| L2 | The bootstrap script validated eligibility before the insert (TOCTOU) and did not record who ran it. | The INSERT repeats every liveness predicate and must write exactly one row. The OWNER event records `subjectUserId`, `operator` (`session_user`) and `clientAddr`. | Refusal paths dry-run (aborts, 0 rows) |
| L3 | The FIXTURE interlock read a session GUC, which any session could set. | The assignment guard reads the admin-set database marker from `pg_db_role_setting`; the session value is ignored. | E2E test 22 (clearing the session value changes nothing); drift G-R9 |
| — | PostgreSQL ≥ 18 was not asserted. | Precondition in `210300`. | Migration preconditions |

Consequence of M1: a step-up grant must exist **before** the transaction that consumes it begins. The API
already works this way, because the grant comes from an earlier step-up request. Five direct-database probes in
the provisioning and lifecycle E2E suites issued their grant inside the open transaction. They now issue it first,
and their expected codes (BP001/BP002/BP007/BL001/BL002) are unchanged.

Accepted residuals (owner-visible):

- **GOV-RATE-001** (L4): the governance endpoints have no endpoint-specific rate limit.
  Step-up issuance (TOTP) is already rate-limited and every governance call consumes a
  fresh single-use grant, which bounds abuse. A dedicated limit is an open item.
- A failure of the post-commit audit write returns 500 after the database change
  committed. The governance event inside the transaction (FG090) remains the
  authoritative record.
- `telvyn_app` can read four columns of `FinancialPermissionAssignment` across tenants
  (id, membershipId, permissionKey, status), which tenant resolution needs. The
  row-level restriction is tracked under SEC-RLS-001.
- A narrow checker-versus-revoke ordering race remains between two governance calls that
  hold different grants. It cannot produce an assignment for an ineligible subject (M2
  locks) and is recorded as residual. **Closed 2026-12-01 by ADR-0025 I13**
  (`20261201090100_governance_actor_serialization`: the actor check takes the revocation
  locks, locks the actor's assignment FOR SHARE and re-reads; proved with
  `pg_blocking_pids` evidence in both orderings — governance E2E RACE-1..4).

**Verification-environment note.** The first apply of `210300` failed with 42501:
`CREATE TRIGGER` needs EXECUTE on the trigger function, and the migration revoked PUBLIC
before creating the trigger. The failure rolled back atomically. Prisma's rolled-back
history row then made the E2E target guard (Gate B) refuse the database, correctly. With
owner approval, the disposable `telvyn_clean_verify` database was rebuilt from empty, and
all 31 migrations applied clean. The guard was not changed.

## Consequences

- Positive: a protected key needs two distinct, independently re-authenticated humans
  (or the owner, for governance keys only) and leaves an immutable, atomic audit trail.
  Suspension, deletion or MFA loss revokes authority at once and permanently. Role and
  membership manipulation by the general runtime (ADR-0023 RR-4) can no longer reach
  financial authority, even by re-activating a suspended holder.
- Negative: test fixtures that previously used owner-created billing roles now use
  owner-inserted `FIXTURE` assignments on the E2E database. A `billing.*` key on a role is
  dead configuration (the owner-only write guard of ADR-0023 is kept).
- Residual (owner-visible): **RR-2 now includes governance** — a compromised
  `telvyn_finance` holding a governor's live 300 s grant could act as that governor, but
  completing an assignment needs two different governors' live grants for two purposes
  at once. RR-1 / TB-RR-1 (one API process holds every credential and the MFA key) is
  unchanged and is the commercial-activation prerequisite. RR-3, RR-4 (non-financial)
  and RR-5 are unchanged.
- Web UI for governance is deferred, consistent with the S5–S8 API-first precedent. This
  is a deviation from the constitution's "API and UI screens" definition of done and is
  recorded as an open item (UI-GOV-001).

## Open owner values

Dual-control thresholds per key; whether governance keys should ever become
maker-checker grantable (G3); assignment re-certification period (G6); retention of
governance events; who may hold `billing.governance.revoke` in production.
