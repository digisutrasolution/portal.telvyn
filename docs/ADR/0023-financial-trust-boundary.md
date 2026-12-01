# ADR-0023 — Financial trust boundary: separate runtime database identities

- Status: **Accepted** (2026-11-30). The owner approved the redesign direction and
  authorized Phase 13-3A. Decisions TB-R1..TB-R12 below were taken by engineering under
  that authorization; the owner may ratify or amend them.
- Supersedes (in part): ADR-0022 13-1 §C2 (runtime `EXECUTE billing.ledger_post`),
  Amendment 5 / S1 G2 (runtime `SELECT, INSERT, UPDATE("consumedAt")` on `StepUpGrant`),
  S2 F6 / S5 O7 (runtime `INSERT` on `FinancialAuditEvent`), S5/S6 (runtime `EXECUTE`
  on `billing_account_provision` / `billing_account_transition`) and Amendment 8 S7
  (runtime `EXECUTE` on the 8-argument `ledger_context_authorize`).
- Related: ADR-0004 (tenant isolation), ADR-0005 (RLS deferral — SEC-RLS-001),
  ADR-0022 (hybrid billing, Amendments 5–9), `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md`.
- Pointer (2026-11-30): **see ADR-0024** (Phase 13-3B, Accepted). The TB-R3 owner-only write
  guards are kept unchanged; what a role-held `billing.*` key *means* is superseded in part — it no
  longer confers financial authority anywhere. The text below is unchanged.

## Context

The S9 acceptance probes (`apps/api/test/financial-trust-boundary.e2e.test.ts`) ran as
the general runtime role `telvyn_app` and proved three activation blockers:

- **FIN-TRUST-001** — `telvyn_app` could call `billing.ledger_post` directly with
  self-set `app.*` settings and post between two ledger accounts of one tenant, with no
  financial audit event.
- **FIN-TRUST-002** — `telvyn_app` could `INSERT` its own `StepUpGrant` and stamp
  `consumedAt`, i.e. manufacture "fresh MFA" evidence.
- **FIN-TRUST-003** — `telvyn_app` could write `Role`, `RolePermission`,
  `MembershipRole` and `User.mfaEnabled`, granting itself a wildcard-excluded financial
  key and passing every database re-check of a lifecycle transition.

Every financial SECURITY DEFINER function re-verifies a **claimed** actor; none can
authenticate its caller. As long as the caller identity is the general runtime role,
anything that role can write is something those functions must trust.

## Threat model

| Boundary | Who | What they hold | Must NOT be able to |
|---|---|---|---|
| B1 Ordinary authenticated user | any signed-in user, any tenant | a session, their own TOTP device | act outside their tenant, use a financial key not explicitly assigned, act without MFA + a fresh step-up |
| B2 Compromised **general** runtime DB credential (`telvyn_app`) | leaked `DATABASE_URL` (logs, replicas, tooling, a non-financial service) | SQL as `telvyn_app` | post to the ledger; bypass financial audit; create or consume step-up grants; grant itself, or change, protected financial authority; change MFA state; run financial lifecycle/provisioning functions |
| B3 Compromised **authentication-trust** credential (`telvyn_authn`) | leaked `AUTHN_DATABASE_URL` | SQL as `telvyn_authn` | execute any financial function; write financial authority; write audit |
| B4 Compromised **financial** credential (`telvyn_finance`) | leaked `FINANCE_DATABASE_URL` | SQL as `telvyn_finance` | create step-up grants; change MFA state; grant financial authority; post without a catalogued operation, a same-transaction authorization and an ALLOWED posting audit |
| B5 Compromised application process | code execution in the API process | all three runtime credentials + `APP_ENCRYPTION_KEY` + JWT secret | **not defended by this ADR** (see Residual risks) — DB structure still forces catalogue + audit + single-use authorization on every posting |
| B6 Trusted MFA issuance | `MfaService` / `StepUpService.issue` on `telvyn_authn` | the TOTP secret (AES-256-GCM, app key) and replay step | — (this is the trusted component; it is only as strong as B5) |
| B7 Financial permission governance | today: the schema owner only (migrations / fixtures); 13-3B: maker-checker | — | 13-3B must provide the only runtime path, fail closed until then |
| B8 DBA / migration identities | `telvyn_migrator` (schema owner), cluster admin, `telvyn_ledger_fn` (NOLOGIN definer owner) | ownership / superuser | trusted; changes reach environments only through reviewed migrations |

Different connection strings inside one process are a **credential** boundary, not a
**process** boundary: they defend B2–B4 (a leaked credential), not B5.

## Decision

**TB-R1 — Three runtime LOGIN identities.** `telvyn_app` (general), `telvyn_authn`
(MFA state + step-up issuance) and `telvyn_finance` (financial execution). All are
`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`, hold no role
membership, and are created by the admin bootstrap (`scripts/db/trust-roles-bootstrap.sql`),
never by a migration. The API process opens one Prisma client per identity
(`PrismaService`, `AuthnPrismaService`, `FinancePrismaService`).

**TB-R2 — General runtime loses all financial write authority.** Migration
`20261130190000_financial_trust_boundary` revokes from `telvyn_app`: `EXECUTE` on
`ledger_post`, `ledger_context_authorize` (both signatures), `billing_account_provision`,
`billing_account_transition`; every privilege on `StepUpGrant` and
`FinancialAuditEvent`. The S8 read functions stay with `telvyn_app` (read-only, they
authorize the claimed actor themselves).

**TB-R3 — Protected financial authority is owner-only in the database.** A permission
is protected iff its key matches `^billing\.` (every current key is wildcard-excluded;
a unit test keeps the TypeScript catalogue and this rule identical). Guard triggers
refuse, for every identity other than the table owner:
`Permission` INSERT/UPDATE/DELETE of a protected key (or renaming into/out of one);
`RolePermission` INSERT/UPDATE that targets a protected key; `MembershipRole`
INSERT/UPDATE linking a role that holds a protected key; `Role` UPDATE of a role that
holds one; `Membership` UPDATE of `userId`/`tenantId` (all memberships). Deletions that
only remove authority stay allowed. There is **no** runtime assignment path until 13-3B.

**TB-R4 — MFA state belongs to `telvyn_authn`.** Guard triggers refuse any change to
`User."mfaEnabled"`, `"mfaSecretEnc"`, `"mfaLastTotpStep"` (INSERT with non-default
values, or UPDATE) and any INSERT/UPDATE/DELETE on `MfaRecoveryCode`, unless the
identity is `telvyn_authn` or the table owner. Every MFA read and write in the API
(`MfaService`: enroll, enable, disable, login verification, recovery-code consumption,
TOTP replay guard) uses the `telvyn_authn` client.

**TB-R5 — Step-up issuance and consumption are split.** `telvyn_authn` alone may
INSERT `StepUpGrant` (after `MfaService` verifies a TOTP code under the replay guard;
recovery codes remain excluded). `telvyn_finance` alone may stamp `"consumedAt"`, inside
the financial transaction. A guard trigger enforces both rules by identity in addition
to the privileges.

**TB-R6 — Financial audit is written by `telvyn_finance` only** (ALLOWED in the
operation's transaction, DENIED in its own), enforced by privilege and by an insert
guard. The definer owner `telvyn_ledger_fn` reads the audit only through a column list
that excludes `ipAddress`, `userAgent` and `stepUpGrantId` (migration
`20261130190100_trust_boundary_audit_read_scope`, keeping the S8 read-scope rule).

**TB-R7 — Database operation catalogue.** `FinancialOperation` (owner-written only,
**empty in every migration**) names each posting-capable operation with its permission,
actor scopes and allowed account statuses. `billing.ledger_context_authorize` v2
(operation-keyed, 5 arguments) derives permission, scope, purpose and statuses from the
catalogue row — never from the caller — and refuses an unknown or retired operation
(`LC007`). The S7 8-argument signature keeps its body but loses every `EXECUTE`
grant (inert; drift-checked).

**TB-R8 — Single-use, same-transaction posting authorization.** Authorize v2 records a
`LedgerPostingAuthorization` row bound to `pg_current_xact_id()`, the operation, actor,
billing account, owner tenant, currency and the linked ledger accounts. Only the
definer owner (`telvyn_ledger_fn`) or the schema owner may write it; nobody may delete it.

**TB-R9 — `ledger_post` requires that authorization.** After its existing structural
validation, `ledger_post` refuses (`LG040`) unless `payload.authorizationId` names an
unconsumed authorization created by the **current** transaction whose operation,
currency, owner tenant and actor match and whose ledger accounts contain every leg; it
consumes the authorization and records the resulting transaction. The `app.*` settings
remain secondary consistency checks only — never authentication.

**TB-R10 — A posting cannot commit without audit evidence.** A deferred constraint
trigger on `LedgerTransaction` refuses COMMIT (`LG041`) unless an ALLOWED
`FinancialAuditEvent` references the new ledger transaction.

**TB-R11 — No accounting treatment, no production operation.** Because a billing
account has exactly one linked ledger account (S4), no balanced posting can be
authorized until 13-3C approves a counterparty treatment. The positive posting path is
therefore not exercisable through the authorized flow in any environment; ledger
invariants are tested with schema-owner synthetic fixtures (authorization + audit in
the same transaction), which no runtime identity can create. Fixture catalogue keys use
the reserved `e2e_fixture.` namespace; the drift check accepts such rows only on a
database carrying the admin-set `telvyn.e2e_instance` marker, so the production
catalogue must stay empty. The authorization row requires a tenant, billing account and
actor, so **platform-owned or actor-less postings cannot be authorized at all** — they
fail closed until 13-3C defines a counterparty treatment.

**TB-R12 — Grant scripts never re-widen.** `ci-bootstrap-grants.sql` and
`ledger-dev-grants.sql` revoke (and never grant) `telvyn_app` privileges on
`StepUpGrant`, `FinancialAuditEvent`, `FinancialOperation` and
`LedgerPostingAuthorization`; the triggers of TB-R3/R4/R5/R6 do not depend on grants.

## Residual risks (accepted for 13-3A, owner-visible)

- **RR-1 (B5)** — a compromised API process holds every credential and the MFA key; it
  can do whatever the application can. Real isolation needs the authentication-trust
  and financial-execution paths in separate processes with separately held credentials
  (and ideally an HSM/KMS for the TOTP key) — a material infrastructure change, not
  done; to be decided before commercial activation.
- **RR-2 (B4)** — `telvyn_finance` can read unconsumed grants and consume one issued to a
  real operator within its 300 s life, for the same actor, tenant and purpose; it can
  write ALLOWED/DENIED audit rows of its choosing. It still cannot create grants, change
  MFA, grant authority, use an uncatalogued operation, or post without an authorization.
- **RR-3 (B3)** — `telvyn_authn` can mint grants and change MFA state for any user
  (TOTP verification happens in the application because the secret is encrypted with an
  application key); it cannot execute a financial function or grant authority.
- **RR-4 (B2)** — `telvyn_app` can still impersonate users for **non-financial**
  purposes (it writes `Session`, `RefreshToken`, `User` credentials) and can re-activate
  a suspended membership or user — pre-existing, general. It no longer reaches financial
  authority: that needs a protected permission (owner-only), an MFA factor it cannot
  write, and a grant it cannot create (re-activating a real key holder still needs that
  holder's TOTP device).
- **RR-5** — RLS is still absent (SEC-RLS-001 remains a production prerequisite); none
  of the above is claimed to be fixed by RLS, or to replace it.

## Verification

- `scripts/db/ledger-drift-check.sql` (`TRUST_BOUNDARY_DRIFT_OK`): role attributes,
  memberships, ownership, CREATE, the SECURITY DEFINER inventory over every non-system
  schema, guard triggers and function hardening, catalogue emptiness, ACLs per identity.
- `scripts/db/ci-privilege-check.sql` (`PRIV_CHECK_OK`): every financial write path is a
  42501 for `telvyn_app`; protected authority / MFA writes fail with their guard SQLSTATE.
- `apps/api/test/financial-trust-boundary.e2e.test.ts`: the S9 probes re-run against
  all three identities, plus alternate paths; per-finding evidence in
  `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4A.

## Consequences

- Three credentials per environment (CI, verify, production). Production deployment
  requires creating `telvyn_authn` / `telvyn_finance` before the migration
  (`docs/RUNBOOK.md`) and three connection pools (OPS-POOL-001).
- 13-1/S5–S8 E2E suites move their financial calls to the matching identity; ledger
  invariant tests run with owner fixtures.
- 13-3B (maker-checker governance) must add the first runtime assignment path as a
  SECURITY DEFINER function owned by a dedicated NOLOGIN role and recognised by the
  TB-R3 guards; 13-3C must add a counterparty treatment and the first catalogue row.

## Phase 13-3B pointer (2026-11-30)

Pointer only — no decision above is rewritten. **See ADR-0024** (financial permission governance,
Accepted): the first runtime assignment path is the maker-checker workflow (`billing.fin_gov_*`, owned
by the NOLOGIN role `telvyn_fin_gov`, EXECUTE `telvyn_finance` only), and every `billing.*` key is now
effective **only** through an ACTIVE `FinancialPermissionAssignment`. The TB-R3 guards still refuse
non-owner role grants of protected keys; such a grant is in any case ineffective. RR-1 (TB-RR-1) is
unchanged and is designed, not implemented, in `docs/design/TB-RR-1-process-isolation.md` (PROPOSED);
ADR-0024 extends RR-2 to governance actions. RR-3, RR-4 (non-financial) and RR-5 are unchanged.

**Amendment (2026-12-01, ADR-0025):** RR-1 is remediated for single-component compromise of the general API —
the three identities and the TOTP key now live in three processes (api / authn / finance) with separately
injected secrets, and financial execution needs an authn-signed, operation-bound attestation. RR-2..RR-5 are
re-assessed per scenario in ADR-0025 I11; multi-component and host compromise remain out of scope.
