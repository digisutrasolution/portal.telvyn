# ADR-0025 — Process isolation of authentication trust and financial execution (TB-RR-1)

- Status: **Accepted** (2026-12-01). The owner authorized TB-RR-1 ("authentication and
  financial process isolation") under AUTO-001. Decisions I1–I12 below were taken by
  engineering under that authorization; the owner may ratify or amend them.
- Supersedes: `docs/design/TB-RR-1-process-isolation.md` (PROPOSED), which this ADR
  replaces with the implemented design; ADR-0023 RR-1 ("one API process holds every
  credential and the MFA key") is **remediated for single-process compromise of the
  general API** by this ADR. ADR-0023 and ADR-0024 controls are unchanged and remain in
  force (empty production catalogue, restricted roles, single-use authorization,
  mandatory atomic audit, governed assignments, maker-checker, step-up, auto-revocation,
  no wildcard financial authority).
- Related: ADR-0022 (hybrid billing), ADR-0023 (financial trust boundary), ADR-0024
  (financial permission governance), `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4C.

## Context

Before this ADR one API process held `telvyn_app`, `telvyn_authn` and `telvyn_finance`
credentials and the AES key that decrypts every TOTP secret. Database privileges cannot
separate code that shares one address space, so remote code execution in the API was
equivalent to holding every identity: minting step-up grants, reading TOTP secrets,
consuming grants and executing financial and governance functions.

Two further facts were found during the TB-RR-1 audit:

1. `APP_ENCRYPTION_KEY` encrypts both TOTP secrets and telecom credentials, so the
   general API must keep a key, but must not keep the TOTP key.
2. `telvyn_finance` and `telvyn_authn` could SELECT `User.passwordHash`, and
   `telvyn_finance` could SELECT `User.mfaSecretEnc` — columns neither service needs.
3. `MfaService.enroll` overwrote the secret of a user whose MFA was already enabled,
   without a code.

## Decision

### I1 — Three processes from one codebase, no duplicated business logic

`apps/api` builds three entry points from the same source tree:

| Process | Entry | Holds | Serves |
|---|---|---|---|
| **general API** (`api`) | `src/main.ts` | `telvyn_app` URL, JWT secret, `APP_ENCRYPTION_KEY` (telecom), Redis, its **caller signing key** | every public HTTP route |
| **authentication service** (`authn`) | `src/authn/main.ts` | `telvyn_authn` URL, `MFA_ENCRYPTION_KEY`, the **attestation signing key**, the api caller public key | internal authn operations only |
| **financial service** (`finance`) | `src/finance/main.ts` | `telvyn_finance` URL, the authn attestation **public** key, the api caller public key | internal financial operations only |

Each process builds its own Nest module graph with only its own providers; the
general API module graph no longer contains `AuthnPrismaService`, `FinancePrismaService`,
`MfaService` or any financial execution service. Existing services move unchanged
where possible (provisioning, lifecycle, governance, audit writer, ledger posting move
to `finance`; MFA and step-up issuance move to `authn`); the general API keeps thin
controllers that validate the public request exactly as before and forward a typed
internal request.

### I2 — Per-process configuration and secret injection

Each process validates its **own** schema (`config/{api,authn,finance}-env.ts`) and
refuses to start if a required secret is missing **or if a secret that belongs to
another process is present** (fail closed on mis-injection). Secrets are read from
`<NAME>_FILE` (a mounted file, the container-secret convention) or, for local
development only, from the variable itself. Entry points no longer auto-load a shared
`apps/api/.env`. There is no file containing every credential.

### I3 — Authenticated internal calls (workload identity)

Every internal request carries a **caller assertion**: a compact JWS (Ed25519) with
`iss` (caller service), `aud` (callee service), `op` (the one internal operation),
`bsh` (SHA-256 of the exact request body), `jti` (random), `iat` and `exp ≤ 30 s`.
The callee verifies, in order and fail closed: signature with the **pinned** public key
of the only permitted caller (`api`), `aud` = itself, `op` = the route's operation,
`bsh` = digest of the raw body bytes, freshness with a 5 s skew bound, and `jti`
single-use within its lifetime (per-process cache). Body size is capped (16 KiB) and
every request schema is strict (`zod.strict()`); unknown operations do not exist as
routes. Errors are sanitized to `{code}` with no internal detail.

mTLS was evaluated: it authenticates the transport but not the operation, body or
freshness, and would need a CA and certificate rotation that no current environment
provides. The signed caller assertion gives explicit caller identity, audience and
operation binding, body integrity and replay bounds on any transport. **Production
deployment additionally requires transport encryption between services (mTLS from the
platform or a service mesh); this is a deployment prerequisite, not implemented here.**

### I4 — Operation-bound step-up evidence (attestation)

A step-up request names the operation it is for: the public `POST /v1/auth/step-up`
body gains `operation` (the immutable details of the protected request, per purpose).
The authentication service:

1. derives the canonical **operation digest** `od = SHA-256(canonical JSON {purpose,
   details})` (shared canonicalization code, `common/operation-digest.ts`);
2. verifies the TOTP code itself (never a recovery code), with the replay guard and a
   per-user failure limit;
3. inserts the `StepUpGrant` with `operationDigest = od` (only `telvyn_authn` can insert
   grants — AZ011);
4. returns a **step-up attestation**: a compact JWS (Ed25519, key held only by `authn`)
   over `{iss: "authn", aud: "finance", sub: userId, sid: sessionId, tid: tenantId,
   pur: purpose, od, gid: grantId, exp = grant expiry}`.

The general API returns the attestation to the client together with the `grantId`.
The client presents both on the protected request.

The financial service executes only when: the attestation verifies with the pinned
authn public key; `aud`, expiry and purpose are right; `sub/sid/tid` equal the actor the
general API asserts; `od` equals the digest the financial service **recomputes from the
request it is about to execute**; and the grant consumption in the same database
transaction matches user, session, tenant, purpose, `operationDigest`, expiry and
single use (the existing FG003 / BP003 / BL003 / SG004 checks continue to apply). The
grant id is the replay nonce: consumption is single-use and atomic.

Without a valid attestation the financial service never executes; it can only refuse,
and it records the refusal as a DENIED financial audit event marked
`actorVerified: false` (the actor is the general API's assertion).

### I5 — TOTP key isolation

TOTP secrets are encrypted with `MFA_ENCRYPTION_KEY`, held only by `authn`, using a
versioned envelope (`m1:<iv>:<tag>:<ct>`). Legacy ciphertext (encrypted with
`APP_ENCRYPTION_KEY`) is decrypted only when `MFA_LEGACY_DECRYPTION_KEY` is injected into
`authn` during a bounded migration window, and is re-encrypted with the MFA key on the
next successful verification; without it, legacy ciphertext fails closed. KMS envelope
encryption is the production option (AWS KMS, GCP KMS or Vault Transit through the
same `decrypt` seam); no paid service is required for development.

### I6 — Authentication service operations

Only these operations exist: `mfa.enroll` (refused while MFA is enabled),
`mfa.enable` (code required), `mfa.disable` (code required, verified by `authn`),
`mfa.verify_login` (TOTP or a recovery code, for login only), and `step_up.issue`
(TOTP only). Each takes the subject user (and session/tenant for step-up) from the
general API's assertion: the general API remains the session authority (RR-4), but
`authn` never changes MFA state or issues evidence without proof of the authenticator
(a code), except `mfa.enroll` for a user without enabled MFA.

### I7 — Financial service operations

Only these operations exist: `billing_account.provision`, `billing_account.transition`,
`financial_permission.{request,approve,reject,cancel,revoke}` (step-up protected writes)
and the three governance reads `financial_permission.{list_requests,get_request,list_assignments}`.
Billing-account and financial-audit **reads** stay in the general API through the
existing SECURITY DEFINER read functions (`telvyn_app`), which re-check authority in the
database. The governance tables are readable only by `telvyn_finance` and have no
`telvyn_app` definer read function, so their three reads run in `finance` rather than
widening `telvyn_app` (amended 2026-12-01 from the first draft, which kept them in the
general API). The financial service derives the actor's financial authority from ACTIVE
`FinancialPermissionAssignment` rows and the tenant row; the database functions remain
authoritative. Residual: governance reads take no step-up, so a compromised general API
can assert a governor's identity and READ governance data (confidentiality only — no
write, no authority change).

### I8 — Least-privilege column grants

`telvyn_finance` and `telvyn_authn` lose SELECT on `User.passwordHash`; `telvyn_finance`
loses SELECT on `User.mfaSecretEnc` (migration `20261201090000_process_isolation`).
The new `StepUpGrant.operationDigest` column is insertable only by `telvyn_authn`.

The general runtime `telvyn_app` loses SELECT on `User.mfaSecretEnc` and
`User.mfaLastTotpStep` (migration `20261201090200_general_runtime_totp_isolation`; the
grant scripts `scripts/db/ci-bootstrap-grants.sql` / `ledger-dev-grants.sql` keep the
column grant). Writes to the MFA columns were already refused by the AZ010 guard
(ADR-0023 TB-R4). Without this, a compromised general API could read every TOTP
ciphertext and decrypt LEGACY envelopes with the `APP_ENCRYPTION_KEY` it holds — i.e.
derive codes and obtain genuine step-up evidence. The general API therefore names its
`User` columns (`src/auth/user-columns.ts`).
`20261201090300` (independent security review) also makes `UPDATE` on `User` per column
for `telvyn_app`, excluding `mfaEnabled`, `mfaSecretEnc`, `mfaLastTotpStep` and `id`: with
table-level UPDATE, `SET "mfaLastTotpStep" = <guess>` succeeded on an equal guess and raised
AZ010 otherwise — an equality oracle (SET needs no SELECT). Such statements now fail with
42501 before any row is examined; AZ010 remains the second layer (and still guards INSERT).

### I9 — Failure behaviour

Internal calls have a per-callee timeout: `authn` 5 s, `finance` 15 s. The finance
budget is deliberately above the financial service's own bounded transaction budget
(lifecycle: 4 attempts × 2 s `lock_timeout` plus backoff ≈ 8 s), so the general API never
answers 503 for an operation the financial service then commits, and the definitive
`503 ACCOUNT_BUSY` of ADR-0022 Amendment 6 stays observable. If `authn` is unavailable,
login with MFA, MFA management and step-up return 503 with `Retry-After`; if `finance`
is unavailable or times out, financial writes return 503. An upstream **500** (the
callee ran and failed, e.g. a mandatory audit write failed and everything rolled back)
stays a generic **500** with no upstream detail — the same public outcome as before the
split. An internal-protocol refusal (assertion / key mismatch, untitled 4xx) is a
deployment fault and surfaces as 503. No automatic retry is made on any authorization
failure; a transport failure is never converted into success. Non-financial routes are
unaffected.

### I10 — Development topology

`docker-compose.isolation.yml` runs the three processes as separate containers from one
image: non-root, read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, no
Docker socket, no host mounts other than each service's own secret files, and separate
networks: `edge` (api only, published), `internal-authn` (api ↔ authn), `internal-finance`
(api ↔ finance), and one database-egress bridge per service (`db-api`, `db-authn`,
`db-finance`). `authn` and `finance` share no network, so neither can reach the other.
The general API cannot reach the database as `telvyn_authn` or `telvyn_finance` because
it does not hold their credentials; production additionally binds roles to service
networks with `pg_hba`. No runtime accepts the migrator or E2E fixture-owner credential
(`MIGRATOR_DATABASE_URL`, `E2E_FIXTURE_DATABASE_URL`): their presence is a boot failure.

### I11 — Residual risk (honest boundary)

Protection is claimed for **single-component** compromise only. Compromise of more than
one component, or of the host / container runtime / orchestrator / secret-store
administrator (who can read every service's secrets and memory), defeats the isolation;
that is the remaining trust boundary and it is not claimed otherwise.

| Scenario | What it yields | What it does **not** yield |
|---|---|---|
| Remote code execution in the **general API** | everything `telvyn_app` can do (RR-4: sessions, non-financial impersonation, membership / user re-activation); asserting any actor to `authn` / `finance`; governance READS as an asserted governor | authn / finance credentials, `MFA_ENCRYPTION_KEY`, the attestation signing key, TOTP ciphertext (20261201090200); minting, forging, replaying or re-targeting step-up evidence; any financial or governance write without a real user's live TOTP code |
| Compromised UI / API **relaying a genuine TOTP** the user types | that user's ONE operation of the attacker's choice at step-up time, within the user's own authority (**RR-TXSIG-001**: TOTP carries no operation binding) | a second operation, another user, maker-checker on its own (two different governors' live codes are needed) |
| Stolen **`telvyn_authn` DB credential** only | inserting grants (any digest) and changing MFA state (RR-3) | an attestation — the signing key is not in the database, and `finance` executes nothing without one |
| Compromised **authentication service** | attestations for any MFA user and any operation; TOTP secrets (RR-3): the MFA factor is defeated | delivery to `finance` — only the general API's caller key is accepted; with the API also compromised it is a multi-component compromise |
| Compromised **financial service** | consuming a real operator's live grant (300 s) for a different operation of the same purpose and actor; choosing ALLOWED / DENIED audit rows (**RR-2**, extended to governance by ADR-0024) | minting grants or attestations, granting itself authority (governance definers still require two distinct governors' consumed grants), uncatalogued operations, posting without an authorization |
| **Genuine operator** misusing real grants | anything within their governed authority, with their own live TOTP; maker-checker bounds authority changes | another operator's authority |
| **Membership / user re-activation** by `telvyn_app` (RR-4) | the member back | any financial authority: auto-revocation revoked the assignments and re-activation restores nothing (ADR-0024 SR-M3b) |
| **Cross-tenant visibility** | `telvyn_app` reads four columns of every `FinancialPermissionAssignment` (TenantGuard input) across tenants — no RLS (**RR-5**, SEC-RLS-001) | writes |

Further residuals confirmed by the independent security review (2026-12-01):

- **Relayed code → MFA disable.** The general API owns the password check, so a compromised
  API that captures one live TOTP or one recovery code can have `authn` disable that user's
  MFA and re-enrol a secret it knows. This yields NO financial authority: disabling MFA
  permanently revokes every financial assignment (`fin_gov_user_revoke_trg`, `MFA_DISABLED`,
  tested) and re-enrolment restores none. It is a non-financial account takeover (RR-4)
  and a destruction of the user's governed authority.
- **Login-code redirection** is the same class as RR-TXSIG-001: a code the user types for
  login can be spent on a step-up instead.
- **Per-process state.** The caller-assertion jti cache (fail-closed at capacity, linear
  sweep) and the TOTP failure limiter are per process; a multi-replica deployment needs a
  shared store, and the limiter should live in the database next to `mfaLastTotpStep`.
- **Egress.** `authn` and `finance` reach their database over ordinary bridge networks with
  outbound access; production needs an egress policy limited to the database endpoint.
- **Governance reads** trust the asserted actor (I7): a finance-side session check would add
  nothing, because `telvyn_app` can create session rows (RR-4).

Activation impact: RR-TXSIG-001 and RR-2 bound what a single compromised component or a
relaying UI can do to one operation per live operator code; they are accepted for the
inert foundation and must be re-assessed before any money-moving operation is
catalogued (13-3C). RR-5 (RLS) remains a production prerequisite.

### I12 — Rollback

All schema changes are additive: one nullable column and a CHECK (`20261201090000`), a
`CREATE OR REPLACE` of `fin_gov_actor_check` (`20261201090100`), and column-level grants
(`20261201090000`, `20261201090200`). Rollback is the previous release with its previous
secret set plus, if needed, a forward migration that restores the previous grants and
function body; no data rollback is needed. A legacy MFA ciphertext stays readable during
the migration window.

### I13 — Governance actor serialization (ADR-0024 residual closed)

`billing.fin_gov_actor_check` (migration `20261201090100_governance_actor_serialization`)
now serializes with every revocation path of the ACTOR: it takes the same
transaction-scoped advisory locks as the membership / user / tenant revocation triggers
(since `20261201090300` the actor's platform-tenant key FIRST, then user → membership),
locks the actor's
own governance assignment `FOR SHARE` (a concurrent `fin_gov_assignment_revoke` UPDATE of
that row waits, or this check waits and re-reads the committed row), and is `VOLATILE` so
each statement after the locks reads a fresh snapshot. A governance action and a
revocation of its actor are therefore totally ordered: an action never commits after a
revocation of its actor that committed while it was in flight. Verified with direct
`pg_blocking_pids` evidence in both orderings for membership suspension and for
assignment revocation (`financial-permission-governance.e2e.test.ts` RACE-1..4), and by
drift (`GOV_ACTOR_SERIALIZATION_DRIFT_OK`).

*Lock order (independent security review, `20261201090300`).* With the actor keys taken
user → membership → tenant before the subject keys, two governors approving each other's
requests at the same instant could form a cycle (T1: userA, membA, P → userB; T2: userB,
membB → P) and PostgreSQL aborted one with 40P01 (503). Every governance actor belongs to
the one platform tenant, so its key is now taken first: concurrent governance actions
queue on it before holding any other key, and no cycle with subject keys or with each
other's assignment `FOR SHARE` can form. Governance actions are therefore serialized —
acceptable for low-volume, human-driven operations. RACE-5 proves the waiter holds no
advisory lock while it waits; the drift check pins the order, `SECURITY INVOKER` and the
search path. A 40P01 from any remaining path still maps to 503 (fail closed, retryable).

The mandatory governance event (`FinancialPermissionEvent`) is written in the same
transaction as the change and enforced by the deferred FG090 trigger: it cannot be
missing after commit. The only write after commit is the general API's operational
telemetry (`AuditService.log`, `telvyn_app`, the `telemetry` block of the finance
response); its failure is logged and never changes the committed outcome.

## Consequences

- Positive: remote code execution in the general API no longer yields financial or
  authentication authority; financial evidence is end-to-end verifiable by a process that
  does not trust the general API.
- Negative: the step-up public contract changes (`operation` is required and the
  response adds `attestation`); three processes to deploy, monitor and size
  (OPS-POOL-001); internal latency on financial and MFA paths.
- Open: RR-TXSIG-001 (transaction signing), production mTLS / pg_hba / KMS wiring
  (deployment prerequisites), cross-replica internal-call `jti` cache (per process today).

## Implementation notes (branch `feat/tb-rr-1-process-isolation`, 2026-12-01)

Facts about the implementation. Points first raised as deviations were resolved before
merge and are folded into the decisions above:

- **Governance reads in `finance`** — adopted into I7 (with its confidentiality residual).
- **Lock-retry budget vs internal timeout** — resolved in I9 (finance timeout 15 s; the
  lifecycle `503 ACCOUNT_BUSY` after exactly four attempts is asserted again).
- **Upstream 500** — resolved in I9 (stays a generic 500; the audit-failure atomicity
  tests assert 500 as before).
- **Networks** — resolved in I10 (no network shared by `authn` and `finance`).
- **TOTP ciphertext readable by `telvyn_app`** — found in the TB-RR-1 security review and
  closed by I8 / `20261201090200`.
- **Test topology.** The E2E harness boots `authn` and `finance` inside the test process
  (`TELVYN_INPROCESS_SERVICES=1`, honoured only with `NODE_ENV=test`; any other
  combination is a boot failure) with their own config objects, runtime-generated keys
  and the real HTTP + caller-assertion protocol. `test/process-isolation.e2e.test.ts`
  spawns the three real processes, each with only its own environment.
- **Legacy grants.** `StepUpGrant` rows without an `operationDigest` (issued before this
  migration) can never be consumed through the financial service (digest equality is
  required). They expire within 300 s of issue, so no migration of rows is needed.
- **Independent security review (2026-12-01).** Two read-only reviewers, one on the
  internal protocol and one on database grants / configuration / containers. Fixed:
  operation-digest strings hashed byte-exact (no NFC normalization — an attestation for one
  Unicode form no longer matches another); actor lock order and definer-attribute
  assertions, and per-column `User` UPDATE (`20261201090300`); `TELVYN_ENV_FILE` re-checked
  after loading (a file cannot switch the process to production); image code owned by root
  (not writable by the runtime user without a read-only filesystem). Refuted: "MFA
  re-binding preserves financial authority" (auto-revocation). Accepted / documented: I11
  residual list above.
- **Image.** One image (`apps/api/Dockerfile`) runs all three processes through the same
  runtime transpiler as the existing `start` script (`@swc-node/register`); dev
  dependencies are therefore present in the image. A compiled, dev-dependency-free image
  is a production deployment prerequisite.
