# DATABASE.md — Telvyn DID Portal PROMAX

> Status taxonomy: see PROJECT_STATE.md (EXISTING / PLANNED / PROPOSED / UNKNOWN).
> Severity scale used by audits: CRITICAL / HIGH / MEDIUM / LOW / INFORMATIONAL.

## Current state — EXISTING

**No database exists.** A full repository audit (2026-08-26, method below)
found zero database artifacts: no live schema, no ORM schema (Prisma or
otherwise), no migrations, no SQL files, no repositories, no services, no
queries. This document records the committed conventions, the draft domain
model, and the standing audit findings + checklist that the first real schema
must satisfy.

---

## Database audit — 2026-08-26

### Methodology

- Full file inventory of the repository (17 files, all Markdown).
- Pattern search for `*.sql`, `*.prisma`, `migration*`, `*.db`, `schema*`,
  repository/service source files, and embedded query strings
  (`SELECT`/`INSERT`/`CREATE TABLE`/ORM identifiers) — **zero matches**.
- Conclusion: there are no tables, relations, foreign keys, indexes,
  constraints, or queries to inspect. Object-level findings are impossible;
  the audit therefore reports design-gate findings and establishes the
  acceptance checklist for the future schema.

### Findings register

| ID | Severity | Finding | Required action |
|---|---|---|---|
| DB-001 | INFORMATIONAL | No database, schema, migrations, ORM, or query code exists. Expected for Phase 0 — not a defect, but it means **no production data exists to protect yet**, and every convention below is unenforced until the first migration lands. | None now; this register re-runs against the first migration. |
| DB-002 | **CRITICAL** (design gate) | **Tenant/customer isolation mechanism is undecided** (app-scoped `WHERE owner_id` vs PostgreSQL RLS). Constitution mandates data-layer isolation; until the mechanism is chosen, no owned table can be safely designed. A wrong or late choice is the #3 risk in the ARCHITECTURE.md risk register (cross-tenant leakage). | Resolve by ADR **before** the first migration. Blocking. |
| DB-003 | **RESOLVED (architecture)** — see **ADR-0022** (Accepted) | **Billing model decided: HYBRID** prepaid wallet + postpaid credit (mode per BillingAccount, shared double-entry ledger). The ledger foundation is designed in `LEDGER_FOUNDATION.md`. **Architecture decision resolved ≠ implemented**: no billing/ledger code, tables, triggers, wallets, or services exist yet; implementation is Phase-13 Slice 13-1+ (not started). | — (resolved; implementation gated separately) |
| DB-004 | **RESOLVED (architecture)** — see **ADR-0003** + **ADR-0022** | **PostgreSQL 18 + Prisma** (ADR-0003); the migration lane is in active use. Custom SQL (partial / `NULLS NOT DISTINCT` indexes, ledger constraint & immutability triggers) lives in versioned `migration.sql`; **`prisma db push` is prohibited** for managed billing databases; a **drift check** verifies managed objects (existence, enabled state, definitions, semantics, role grants); migrations are additive; after financial data exists, recovery is **forward-only**. **Architecture decision resolved ≠ implemented** (the ledger triggers/tables are not built yet). | — (resolved; see `LEDGER_FOUNDATION.md` §19–20) |
| DB-005 | MEDIUM | **CDR/usage volume unknown** → partitioning granularity (monthly proposed), retention windows, and archive strategy are unsized. Partitioned tables also constrain PK/unique design (partition key must be in the PK; global uniques are lost) — this must be known before the CDR table is designed, not discovered after. | Owner supplies expected call/CDR volume; ratify partition + retention design in the CDR ADR. |
| DB-006 | MEDIUM | **No backup/PITR path ratified** (DR doc targets RPO ≤ 15 min / RTO ≤ 4 h are PROPOSED, not signed off; tooling UNKNOWN pending hosting). First production deploy without this = unprotected data. | Sign off DR targets; implement backups in the same deploy that creates the production DB. |
| DB-007 | LOW | **UUIDv7 default strategy unpinned.** Convention says UUIDv7 PKs; native `uuidv7()` requires PostgreSQL 18, otherwise an extension or app-generated v7 is needed. The PostgreSQL version itself is undecided. | Pin PG version in ADR-0002; choose DB-default vs app-generated v7 accordingly (DB default preferred so bulk/COPY paths inherit it). |
| DB-008 | LOW | **Repository is not under git.** Once migrations exist, their history *is* the schema audit trail; without version control there is none. | `git init` + remote before the first migration (already PROPOSED in PROJECT_STATE.md). |

### Audit checklist — the 23 dimensions (all currently NOT BUILT)

Every dimension below was requested by the audit and has **no implementation to
inspect**. Each is recorded as the acceptance requirement the first schema
must meet; this table is the re-run checklist for the next database audit.

| # | Dimension | Status today | Acceptance requirement for the future schema |
|---|---|---|---|
| 1 | Tables | NOT BUILT | Normalized; every table has PK, audit columns, and an owner (or explicit platform-scope rationale) |
| 2 | Relations | NOT BUILT | All relations explicit; no implicit join-by-convention |
| 3 | Foreign keys | NOT BUILT | FKs on every relation (constitution: no FK-less tables). Partitioned firehose tables document any FK exceptions explicitly |
| 4 | Indexes | NOT BUILT | Index every FK column and every WHERE/ORDER BY path used by list endpoints; reviewed per migration |
| 5 | Constraints | NOT BUILT | NOT NULL by default; CHECK constraints for state machines (DID status), enums for closed sets; DB-level guards for ledger balance (Σ legs = 0 trigger) |
| 6 | UUID usage | NOT BUILT | UUIDv7 PKs everywhere (DB-007 pins the mechanism); no serial/int PKs |
| 7 | Soft deletion | NOT BUILT | `deleted_at` on business tables; natural-key uniques become **partial uniques** (`WHERE deleted_at IS NULL`) so deleted rows can recycle |
| 8 | Audit logging | NOT BUILT | Append-only audit table (actor, action, entity, metadata, IP, timestamp); written in the same transaction as the mutation |
| 9 | Tenant isolation | NOT BUILT | Mechanism per DB-002 ADR; deny-by-default; verified by tests that prove cross-owner queries return nothing |
| 10 | Wallet integrity | NOT BUILT | Balances derived from ledger; no directly-mutated balance column as source of truth; reconciliation job proves cache = Σ ledger |
| 11 | Billing integrity | NOT BUILT | Append-only double-entry ledger; integer minor units; currency-tagged; global (non-partitioned) idempotency table for money posts |
| 12 | CDR architecture | NOT BUILT | Time-partitioned; dedupe key on carrier record id; rating provenance columns if usage billing is in scope (DB-005) |
| 13 | Rate tables | NOT BUILT | Only if usage billing in scope: versioned rate decks (effective-dated, never edited in place) so every charge is reproducible |
| 14 | DID inventory | NOT BUILT | DID table with E.164 (unique, partial), country, lifecycle status enum + CHECK'd transitions, carrier ref, owner ref |
| 15 | Carrier data | NOT BUILT | Carrier table with vaulted credential *references* only — never secrets in rows |
| 16 | Routing data | NOT BUILT | RoutingConfig versioned or audited such that "what was routing at time T" is answerable (fraud forensics) |
| 17 | Payment data | NOT BUILT | Provider-agnostic payment records; no PAN/card data ever stored (keeps PCI scope out); webhook events deduped by provider event id |
| 18 | User/RBAC data | NOT BUILT | User/Role/Permission/UserRole + Session tables; argon2id hashes; secret references only; per-owner unique email as partial unique |
| 19 | Race conditions | NOT BUILT | Known-by-design hot spots documented before build: concurrent wallet spend (reservation or `SELECT ... FOR UPDATE` pattern), DID assign/release races (state-machine CHECK + row lock), idempotent order submission |
| 20 | N+1 queries | NOT BUILT | List endpoints reviewed for eager-loading in code review; slow-query log enabled from first deploy |
| 21 | Missing indexes | NOT BUILT | Index review is a standing item in every migration's PR checklist |
| 22 | Large-table risks | NOT BUILT | CDR, audit log, webhook events identified as the growth tables; retention + archive policy required before production |
| 23 | Partitioning | NOT BUILT | Monthly range partitions PROPOSED for CDR/usage; automated partition pre-creation + monitoring (ARCHITECTURE.md §4); ledger explicitly **never** partitioned |

### Audit verdict

**No defects exist because no database exists.** The two decisions that gate
safe schema design are DB-002 (isolation mechanism — CRITICAL) and DB-003
(billing model — HIGH); nothing schema-related should be built until they are
resolved. The next database audit runs this checklist against the first real
migration set.

---

## Conventions — PLANNED (locked by constitution)

- PostgreSQL; normalized schema; UUID (v7) primary keys
- Soft deletes (`deleted_at`); `created_at`/`updated_at` on every table
- Foreign keys + indexes wherever they belong — no FK-less tables
- Owner/tenant id on every owned row; isolation enforced in the data layer
- Audit log on all mutations (actor, action, entity, metadata, IP)
- Money as integer minor units (`BIGINT`), currency-tagged — never floats
- Balances derived from an append-only double-entry ledger
- Idempotency keys on money-posting / provisioning operations
- High-volume tables (CDR, usage) designed for time-based partitioning
- Migrations are the ONLY path for schema changes

## Domain entities — PROPOSED (draft model; not ratified, not created)

| Entity | Purpose |
|---|---|
| User / Role / Permission / Session | Identity & RBAC |
| Customer or Tenant | DID/balance owner — **shape depends on DB-002 tenancy decision** |
| DID | E.164, country, lifecycle status, carrier ref |
| Carrier / Provider | Upstream DID supplier |
| RoutingConfig | Delivery target for an assigned DID |
| PortRequest | Port-in/out workflow |
| Order | DID purchase/provisioning workflow |
| Wallet / LedgerAccount / LedgerTransaction / LedgerLeg | Billing spine (BILLING.md) |
| Cdr | Call detail records (partitioned) |
| AuditLog | Mutation trail |

## UNKNOWN

- ORM/migration tool (DB-004 — follows ADR-0002)
- Tenancy enforcement mechanism (DB-002 — app-scoped vs PostgreSQL RLS)
- PostgreSQL version (DB-007)
- CDR volume, retention periods per data class (DB-005; regulatory-driven)

## ERD

None — to be generated from the schema once it exists.

---

## Phase 3+4 — Tenancy & RBAC schema IMPLEMENTED (2026-08-27)

Prisma schema `apps/api/prisma/schema.prisma`. Resolves **DB-002 (CRITICAL)**
via ADR-0004.

### New models
- **Tenant** (slug unique, type PLATFORM/RESELLER/CUSTOMER, status, soft delete)
- **Membership** (user↔tenant, unique[userId,tenantId], status) — access to a
  tenant is via membership, never `User.tenantId` alone
- **Role** (tenantId null+isSystem = shared template; tenantId set = custom role;
  unique[tenantId,key])
- **Permission** (key `resource.action`, unique) + **PermissionGroup**
- **RolePermission**, **MembershipRole** (join tables)
- **AuditLog** (tenantId, actorId, action, resource, resourceId, metadata, ip)
- `User.tenantId` repurposed as **primary/home tenant** (was reserved in
  ADR-0003 — additive, no rewrite); `Session.tenantId` added (active tenant).

### DB-002 → CLOSED (isolation mechanism decided, ADR-0004)
Two enforced layers, tenant id always server-derived:
1. **Application layer**: a Prisma client extension (`scoped-prisma.ts`) routes
   every op on a tenant-owned model (`Membership`/`Role`/`AuditLog`) through
   `applyTenantScope`, injecting the context tenantId and **throwing on an
   unscoped access** (deny-by-default). Services use `prisma.scoped.*`.
2. **Database layer (defense-in-depth)**: historically planned as
   `prisma/rls/enable-rls.sql` (RLS `FORCE` with a `current_setting('app.tenant_id')`
   policy, enabled at deploy in Phase 20). **Current state (2026-12-15):** that staged
   file must **not** be applied (see `docs/SECURITY.md`, the `enable-rls.sql` note);
   database RLS is governed by ADR-0030 (**Proposed**) and is not active on `main`,
   in CI or in any deployed environment. Tenant isolation today is the application
   layer above.

### Findings movement
- **DB-002 CRITICAL → CLOSED** (mechanism decided + implemented + tested).
- Checklist dimensions now BUILT (against the auth+authz schema): tables,
  relations, FKs, indexes, constraints, UUIDv7, soft deletes, audit logging,
  tenant isolation, user/RBAC data. Still NOT BUILT (later phases): wallet/
  billing integrity, CDR, rate tables, DID/carrier/routing/payment data.
- Migrations still to be applied against a live DB (no DB access in this env);
  `prisma migrate dev` + `prisma db seed` + the RLS SQL are the deploy steps
  (RUNBOOK.md). Partial-unique recycling for soft-deleted natural keys
  (Tenant.slug, Role[tenantId,key]) remains a raw-SQL follow-up before prod.

---

## Telecom foundation schema — EXISTING (Phase 12B, 2026-08-29)

Migration `20260829002712_telecom_foundation` — **purely additive** (15 enums,
14 tables, 27 indexes, 20 FKs; **zero** changes to existing tables, verified
before apply). Applied to dev; seed re-synced (26 permissions, 4 system roles).

Tables (all UUIDv7 PK, `createdAt`/`updatedAt`, soft-delete where a lifecycle
exists; config/runtime separated per ADR-0010):
`Region`, `TelecomEngine`, `EngineCapability`, `TelecomNode`, `NodeHealth`
(runtime, 1:1), `HealthEvent` (append-only), `Carrier`, `CarrierSipEndpoint`,
`SipTrunk`, `Did`, `RoutingProfile`, `RoutingRule`, `TelecomCredential`
(secret vault, ADR-0009 — `secretEnc` never exposed), `TelecomConfigVersion`
(append-only, secret-free).

Phase 12L (engine runtime foundation) begins **writing** two of these
append-only tables with **no schema change**: `TelecomConfigVersion`
(`entityType="engine"`) records each desired configuration version (a secret-free
SHA-256 fingerprint snapshot) as the versioning substrate, and `HealthEvent`
(`entityType=ENGINE`) records engine health transitions. An *applied*-version
column is intentionally NOT added yet (nothing applies until a real adapter
exists — ADR-0011); it becomes warranted with the first real engine integration.

Tenancy: `SipTrunk`, `RoutingProfile` are strictly tenant-owned (required
`tenantId`); `Carrier`, `Did`, `TelecomCredential` use nullable `tenantId`
(platform/pool vs tenant) per ADR-0008. Data-layer scope registration + the
system-or-tenant read helper land with each resource's service (12E–12H), and
each carries cross-tenant/IDOR tests then.

## SipTrunk carrier link — EXISTING (Phase 12F, 2026-08-29)

Additive migration `sip_trunk_carrier_link`: `SipTrunk.carrierId` (required, FK →
Carrier, `ON DELETE RESTRICT`) + `SipTrunk_carrierId_idx`. Reviewed via
`--create-only` before apply — table verified empty (0 rows), so the NOT NULL add
is safe; no destructive ops, no changes to other tables. `SipTrunk` joins
`TENANT_SCOPED_MODELS` (strictly tenant-owned → auto-scoped).

## DID ↔ SIP trunk link — EXISTING (Phase 12G, 2026-08-29)

Additive migration `did_sip_trunk_link`: `Did.sipTrunkId` (nullable FK → SipTrunk,
`ON DELETE SET NULL`) + indexes on `sipTrunkId`, `routingProfileId`, `regionId`,
`country`. Reviewed via `--create-only` (no destructive ops). `Did` joins
`TENANT_SCOPED_MODELS` (auto-scoped). `Did.e164` retains the **global plain
`@unique`** (12B); partial-unique (recycle after soft-delete) deferred — no data
conflict today. Delete semantics: DID relations are SET NULL (never cascade to
carrier/trunk/profile/region); DID itself soft-deletes.

## Routing rule config — EXISTING (Phase 12H, 2026-08-29)

Additive migration `routing_rule_config`: new enum `RoutingDestinationType`;
`RoutingRule` gains `destinationType` (NOT NULL — safe, table empty), plus
nullable `timeoutSeconds`, `retryCount`, `schedule` (JSONB). Reviewed
`--create-only` (no destructive ops). `RoutingProfile` joined
`TENANT_SCOPED_MODELS` (auto-scoped). Rules order deterministically by
`(priority ASC, id ASC)` on the existing `@@index([routingProfileId, priority])`.

## Routing policy + failover — EXISTING (Phase 12I, 2026-08-29)

Additive migration `routing_policy_failover`: enums `RoutingSelectionStrategy`,
`RoutingFailoverCondition`; `RoutingProfile` gains `selectionStrategy`
(NOT NULL DEFAULT PRIORITY), `failoverEnabled` (DEFAULT false),
`failoverConditions[]`, `maxAttempts?`, `overallTimeoutSeconds?`, and `version`
(NOT NULL DEFAULT 0, optimistic-concurrency); `RoutingRule` gains `weight?` and
`failoverDestinationType?`. All NOT NULL columns carry defaults → safe additive.
No new FailoverPolicy table (policy is 1:1 with the profile). Reviewed
`--create-only`; no destructive ops.

## LCR policy + routes — EXISTING (Phase 12J, 2026-08-29)

Additive migration `lcr_policy`: enums `Currency`, `LcrSelectionStrategy`; tables
`LcrPolicy` (tenant-owned; `@@unique([tenantId,name])`, `version`) and `LcrRoute`
(policy child; `carrierId` FK RESTRICT, `sipTrunkId` FK SetNull; `costMicros`
BIGINT — no float; indexes `[lcrPolicyId, prefix]`, `[lcrPolicyId, enabled]`,
`[carrierId]`). Reviewed `--create-only`; no destructive ops. `LcrPolicy` joined
`TENANT_SCOPED_MODELS`. First BigInt + first Currency enum in the schema.

## Engine credential reference — EXISTING (Phase 12M-1, 2026-11-16)

Additive migration `engine_credential_ref` — the schema foundation for a real
engine management-plane adapter (Phase 12M). Three additive operations, **zero
destructive** (reviewed via `--create-only`; `TelecomEngine` currently 0 rows):

- `enum TelecomCredentialType` gains `ENGINE_API` — the credential kind for an
  engine's management interface (e.g. an mTLS client cert / JSONRPC auth secret).
  Vault-only like `SIP_PASSWORD`/`CARRIER_API`: `secretEnc` never leaves the vault
  (ADR-0009); flows automatically to every `z.nativeEnum(TelecomCredentialType)`.
- `TelecomEngine.credentialId` (nullable UUID, FK → `TelecomCredential`,
  `ON DELETE SET NULL`) + `TelecomEngine_credentialId_idx`. A **reference**, never
  a secret; decryption happens only at the adapter boundary (`revealForAdapter`).
  SET NULL so deleting a credential clears the link without orphaning or deleting
  the engine. Mirrors the existing `Carrier.credentialId` / `SipTrunk.credentialId`
  pattern; `TelecomCredential` gains the `engines` back-relation.

The **applied-version** state (`PENDING_RECONCILIATION` on a timed-out apply) is
NOT a schema column — it extends the existing append-only snapshot model in
`TelecomConfigVersion` (`newConfig.kind`), the option ADR-0011 reserved. No live
egress, DI, or behavior changed by this sub-phase.

## Node-agent credential — EXISTING (Phase 12O-2az, 2026-11-23, ADR-0020 slice 1)

Additive migration `node_agent_credential_ref` — the schema foundation for the
node liveness heartbeat (ADR-0020). Mirrors `engine_credential_ref` exactly, three
additive operations, **zero destructive** (`TelecomNode` currently 0 rows):

- `enum TelecomCredentialType` gains `NODE_AGENT` — the credential kind for a
  node's heartbeat agent (an **mTLS client certificate**, ADR-0020). Vault-only
  like the others: `secretEnc` never leaves the vault (ADR-0009).
- `TelecomNode.credentialId` (nullable UUID, FK → `TelecomCredential`,
  `ON DELETE SET NULL`) + `TelecomNode_credentialId_idx`. A **reference**, never a
  secret; `TelecomCredential` gains the `nodes` back-relation. SET NULL so revoking
  a credential never orphans/deletes the node row.
- **Not** auto-widened into tenant DTOs: unlike the earlier note that `ENGINE_API`
  "flows automatically to every `z.nativeEnum(TelecomCredentialType)`", the carrier
  inline-credential DTO was **frozen** to an explicit allow-list
  (`SIP_PASSWORD`/`CARRIER_API`/`ENGINE_API`) in this slice, so `NODE_AGENT` can
  never be attached to a carrier. A node credential is node-only.

No endpoint, no behaviour change yet — the heartbeat ingest and dead-man's-switch
evaluator that use this column are later ADR-0020 slices. Applied to the dev DB and
verified (`migrate status` → "up to date"); reaches other environments via
`prisma migrate deploy`.

## Engine ↔ resource assignment — EXISTING (Phase 12N-1, 2026-11-17)

Additive migration `engine_resource_assignment` (ADR-0012) — the model of which
resources deploy to which engine, so a future `EngineConfigurationIntent` is
non-empty. Purely additive (reviewed; no existing table changed):

- `enum EngineResourceKind` = `SIP_TRUNK | DID | ROUTING_PROFILE` (the resources a
  SIP router needs; carriers are implied by trunks, not assigned directly).
- `EngineResourceAssignment` (UUIDv7 PK, `enabled`, soft-delete): `engineId` FK →
  `TelecomEngine` (Cascade); a denormalized `tenantId` FK → `Tenant` (Cascade;
  null = platform resource); and **three explicit nullable FKs** `sipTrunkId` /
  `didId` / `routingProfileId` (each Cascade) — real FKs, never a polymorphic id
  (constitution: no FK-less tables).
- **DB CHECK** `..._one_resource_matches_kind`: exactly one resource FK is set and
  matches `kind` — the database refuses an ambiguous assignment. Per-kind
  `@@unique([engineId, <resourceId>])` (NULLs distinct in PG) → a resource is
  assigned to an engine at most once. Indexes on `(engineId, enabled)`,
  `tenantId`, `kind`.

Platform-managed (PlatformGuard, in 12N-2). No service/API/behavior yet.

## Billing ledger foundation — EXISTING (Phase 13-1B+C, 2026-11-25, ADR-0022)

Additive migration `20261125163000_ledger_foundation` — the append-only, double-entry
**ledger spine** (`LEDGER_FOUNDATION.md`). **IMPLEMENTED + VERIFIED on the isolated PG18
environment; **merged to `main` in PR #21**; NOT deployed to production/shared.** Resolves the DB-003/DB-004
*implementation* (the architecture was resolved by ADR-0022). Four Prisma tables (UUIDv7 PK,
`timestamptz`): `LedgerAccount` (dual-nature nullable tenant; immutable identity; retire-never-
delete), `LedgerTransaction` (immutable; one owner tenant; no `updatedAt`), `LedgerLeg`
(signed `BIGINT` micros; composite FK `(accountId,currency)→LedgerAccount(id,currency)`),
`IdempotencyKey` (non-partitioned; claim→complete). 3 enums. Dual-nature (ADR-0008), **NOT**
in `TENANT_SCOPED_MODELS`; all FKs **ON DELETE RESTRICT** (financial history never cascades).

Raw SQL in the same `migration.sql` (not expressible in `schema.prisma`, verified by
`scripts/db/ledger-drift-check.sql` not Prisma diff): a `billing` schema; `NULLS NOT DISTINCT`
natural-identity unique indexes (PG18); amount CHECK (`<>0` and within ±1e15 micros, rejecting
MIN-BIGINT); **deferred `DEFERRABLE INITIALLY DEFERRED` constraint triggers** (≥2 non-zero legs,
Σ=0 via NUMERIC, single currency, ownership consistency; idempotency completeness re-reading the
final row); **immutability triggers** (no UPDATE/DELETE of posted rows, no late-leg/reopen via
`age(xmin)=0`, immutable account identity, immutable completed idempotency keys); and the restricted
**`billing.ledger_post(jsonb)` SECURITY DEFINER** function (owner `telvyn_ledger_fn`, hardened
`search_path`, PUBLIC EXECUTE revoked, EXECUTE only to `telvyn_app`). Role model (R6): runtime
`telvyn_app` has **EXECUTE on `ledger_post` only — no direct DML/SELECT** on ledger tables
(grant scripts exclude them); the function owner `telvyn_ledger_fn` holds minimal DML (no
UPDATE/DELETE on posted history). Deployment uses a temporary ownership-transfer lifecycle
(`ledger-migration-pre.sql`/`-post.sql`, fail-closed cleanup) wired into CI. **`prisma db push`
prohibited** on the ledger DB; after financial data exists, recovery is **forward-only**. RLS on
ledger tables stays **deferred (ADR-0005), NOT active** — application-layer read isolation today.

## BillingAccount foundation — EXISTING (Phase 13-2B S3, 2026-11-26, ADR-0022 Amendment 5)

Additive migration `20261126120000_billing_account_foundation` — the **inert** commercial billing
account anchor (BA-01/02/04/05/06/13, X-1; owner decisions S3-D1..D4, E). Verified on the isolated PG18
env (`telvyn_ledger_dev` + `telvyn_ledger_e2e`); **merged to `main` in PR #27 (`6fea9fa`); NOT deployed**. No endpoint,
service, caller, rows, ledger change or grant to the runtime role.

**Prisma model** `BillingAccount` (UUIDv7 PK, `timestamptz`) + enums `BillingMode` (`PREPAID`/`POSTPAID`)
and `BillingAccountStatus` (`ACTIVE`/`SUSPENDED`/`CLOSING`/`CLOSED`). Columns: `tenantId` (NOT NULL, FK
`Tenant` RESTRICT), `accountNumber` (globally unique; format is an open owner value → S5), `label`,
`currency` (existing `Currency` enum), `mode`, `status` (default ACTIVE), `statusChangedAt`, `isDefault`,
`successorOfId`, `provisioningKey` + `provisioningFingerprint` (unique per tenant — the S5 idempotency
anchor), `createdAt`/`updatedAt`. **No `deletedAt`** (X-1 documented exception: accounts close, never
delete). Uniques: `(id, tenantId)` (composite FK target), `(successorOfId, tenantId)` (≤1 successor),
`(tenantId, provisioningKey)`; index `(tenantId, status)`. Lineage FK `(successorOfId, tenantId)` →
`(id, tenantId)` RESTRICT — a successor must be in the same tenant. Added to `TENANT_SCOPED_MODELS`
(auto-scoped, deny-by-default, IDOR-safe) — it is tenant-owned, **not** dual-nature.

**Raw SQL** (not expressible in `schema.prisma`; verified by `scripts/db/ledger-drift-check.sql`
`BILLING_ACCOUNT_DRIFT_OK`; `prisma migrate diff` DB→schema is empty — Prisma ignores these objects and
proposes no drops):
- CHECK `BillingAccount_label_nonblank_chk` (`btrim(label) <> ''`) and
  `BillingAccount_no_self_succession_chk`.
- Partial unique `BillingAccount_tenantId_currency_default_key` on `(tenantId, currency)` WHERE
  `isDefault AND status IN (ACTIVE, SUSPENDED)` — one default per tenant+currency; CLOSING/CLOSED release it.
- Partial expression unique `BillingAccount_tenantId_label_open_key` on `(tenantId, lower(btrim(label)))`
  WHERE `status <> CLOSED` — first partial/expression index in the repo.
- Trigger `billing_account_guard` (BEFORE INSERT OR UPDATE, row) → `billing.billing_account_guard()`
  (plpgsql, SECURITY INVOKER, `search_path = pg_catalog, pg_temp`). SQLSTATEs: **BA001** immutable column
  changed (`id`, `tenantId`, `accountNumber`, `currency`, `mode`, `successorOfId`, `provisioningKey`,
  `provisioningFingerprint`); **BA002** CLOSED is terminal; **BA003** insert not ACTIVE; **BA004** owner
  tenant not CUSTOMER/RESELLER (missing tenant → FK 23503). `statusChangedAt` is DB-maintained (stamped on
  insert and on status change; client values ignored). The full transition matrix is S6.
- `REVOKE ALL` from PUBLIC and `telvyn_app`. Both grant scripts (`ci-bootstrap-grants.sql`,
  `ledger-dev-grants.sql`) exclude the table from the generic runtime matrix via `no_runtime_tables`
  with an active REVOKE; `ci-privilege-check.sql` asserts 42501 for SELECT/INSERT/UPDATE/DELETE/TRUNCATE/
  DISABLE TRIGGER/DROP FUNCTION. Grants arrive per slice: SELECT+INSERT (S5), column UPDATE (S6), reads
  (S8); DELETE never.

**Migration ownership:** runs as `telvyn_migrator` (owns `billing`), so no ledger pre/post
ownership-transfer window is needed. Error mapping note: Tenant hard-delete against an owning account
raises **23001** (`restrict_violation`, ON DELETE RESTRICT), not 23503.

## Financial step-up + TOTP replay guard — EXISTING (Phase 13-2B S1, 2026-11-26, ADR-0022 Amendment 5)

Additive migration `20261127090000_financial_authz_foundation` (BA-08, BA-15; owner decisions G1/G2).
Merged to `main` (PR #28, merge `032ee95`); **NOT deployed**.

- **`User.mfaLastTotpStep`** (`INTEGER`, nullable) — the last accepted absolute TOTP time step. A code is
  accepted only for a strictly greater step, recorded by one conditional `UPDATE` (concurrency-safe), on
  every TOTP path (enable, login, step-up). Runtime already holds UPDATE on `User`; no grant change.
- **`StepUpGrant`** (UUIDv7, `timestamptz`): `userId`, `sessionId`, `tenantId` (all FK **RESTRICT** — grants
  are evidence), `purpose`, `expiresAt`, `consumedAt`, `createdAt`. No `updatedAt`/`deletedAt` (the only
  mutation is the single `consumedAt` stamp). Indexes `(userId, sessionId)`, `tenantId`, `expiresAt`. Not in
  `TENANT_SCOPED_MODELS` (security material bound to a session, accessed only through `StepUpService` with
  explicit bindings — like `Session`).
- **Raw SQL** (drift authority: `ledger-drift-check.sql` `FINANCIAL_AUTHZ_DRIFT_OK`): CHECK
  `StepUpGrant_purpose_format_chk` (`^[a-z][a-z0-9_.]{2,63}$`); CHECK `StepUpGrant_lifetime_chk`
  (`expiresAt > createdAt` and `<= createdAt + 300 s` — G1, so even a faulty caller cannot mint a longer
  grant); trigger `step_up_grant_guard` → `billing.step_up_grant_guard()` (SECURITY INVOKER, hardened
  `search_path`): **SG001** binding immutable, **SG002** single-use (`consumedAt` set once, never cleared or
  re-stamped), **SG003** cannot insert consumed; `createdAt`/`consumedAt` stamped from the DB clock.
- **`wallet.credit` retired:** its `RolePermission` rows (system and custom roles) and its `Permission` row
  are deleted; the catalog no longer declares it, so a re-seed cannot recreate it.
- **Privileges (G2):** `telvyn_app` holds SELECT, INSERT and column-level UPDATE(`consumedAt`) on
  `StepUpGrant` — no table UPDATE, no DELETE/TRUNCATE. Both grant scripts handle it explicitly
  (`step_up_tables`); `ci-privilege-check.sql` asserts 42501 for 8 forbidden operations.

## Financial audit event — IMPLEMENTED, INERT (Phase 13-2B S2, 2026-11-27, ADR-0022 Amendment 5)

Additive migration `20261127120000_financial_audit_foundation` (BA-14; owner decisions F1–F7). Verified on the
isolated PG18 env (`telvyn_ledger_dev` + `telvyn_ledger_e2e`), then re-verified after reconciliation on the
disposable `local-verify` database (`telvyn_safety_verify`) and by CI's clean replay; **NOT deployed**.

- **`FinancialAuditEvent`** (UUIDv7, `timestamptz`, append-only evidence — no `updatedAt`/`deletedAt`):

  | Column | Type / null | Purpose and rules |
  |---|---|---|
  | `operation` | text NOT NULL | Catalog identifier (F1); CHECK `^[a-z][a-z0-9_.]{2,63}$` |
  | `decision` | enum `FinancialAuditDecision` NOT NULL | `ALLOWED` (S2 writer) / `DENIED` (reserved, S5 — F2) |
  | `actorUserId` | uuid NOT NULL, FK `User` RESTRICT | Human actor from the server-derived context (F3) |
  | `actorTenantId` | uuid NOT NULL, FK `Tenant` RESTRICT | The session's tenant — keeps a platform actor distinct from the owner (F3/F4) |
  | `tenantId` | uuid NOT NULL, FK `Tenant` RESTRICT | Owner of the affected financial object (F4) |
  | `billingAccountId` | uuid NULL, composite FK `(billingAccountId, tenantId)` → `BillingAccount(id, tenantId)` RESTRICT | Cross-tenant account reference not representable (F4) |
  | `permission` | text NULL | Key that authorized the operation; same identifier CHECK |
  | `stepUpGrantId` | uuid NULL, FK `StepUpGrant` RESTRICT | Must belong to the actor and actor tenant (FA005) |
  | `reasonCode` | text NOT NULL | CHECK `^[A-Z][A-Z0-9_]{2,63}$`; no free text (F5) |
  | `before` / `after` / `details` | jsonb NULL | Plain object, ≤ 4096 bytes (jsonb text) and ≤ 50 top-level keys — CHECK via `billing.financial_audit_json_ok` (F5) |
  | `idempotencyKey` | text NULL | Reference only — never unique, never deduplicated (F7) |
  | `ledgerTransactionId` | uuid NULL, FK `LedgerTransaction` RESTRICT | Link to the posted ledger transaction (F7) |
  | `correlationId` | text NULL | CHECK length 1–128 (F7) |
  | `ipAddress` / `userAgent` | text NULL | As `AuditLog` (user agent ≤ 512); personal data — retention policy open (F6) |
  | `createdAt` | timestamptz NOT NULL | Stamped from the DB clock by the guard (client value ignored) |

  All six FKs are ON DELETE RESTRICT **and** ON UPDATE RESTRICT. Indexes: `(tenantId, createdAt)`,
  `(billingAccountId, createdAt)`, `(actorUserId, createdAt)`, `(actorTenantId, createdAt)`, `stepUpGrantId`,
  `ledgerTransactionId`, `correlationId`. Not in `TENANT_SCOPED_MODELS`: attribution is explicit (a platform
  actor may audit another tenant's object), and the table is written only by `FinancialAuditWriter`.
- **Raw SQL** (drift authority: `ledger-drift-check.sql` `FINANCIAL_AUDIT_DRIFT_OK`): 7 CHECKs; triggers
  `financial_audit_event_guard` (row, BEFORE INSERT/UPDATE/DELETE) and `financial_audit_event_no_truncate`
  (statement, BEFORE TRUNCATE) → `billing.financial_audit_event_guard()` (SECURITY INVOKER, hardened
  `search_path`): **FA001** UPDATE refused, **FA002** DELETE refused, **FA003** TRUNCATE refused, **FA004**
  actor tenant ≠ owner tenant and not PLATFORM, **FA005** step-up grant not the actor's. The triggers fire
  for the table owner too; a superuser/owner disabling triggers is the documented limit.
- **Privileges (F6):** `telvyn_app` holds SELECT + INSERT only — no UPDATE/DELETE/TRUNCATE/REFERENCES/
  TRIGGER, no column grants; PUBLIC nothing. Both grant scripts handle it explicitly
  (`financial_audit_tables`); `ci-privilege-check.sql` asserts 42501 for 8 forbidden operations. Inserting a
  row that references `LedgerTransaction` needs no ledger privilege (FK checks run as the table owner);
  the runtime still has no ledger SELECT.

## Chart of Accounts foundation — IMPLEMENTED, INERT (Phase 13-2B S4, 2026-11-28, ADR-0022 Amendment 5)

Additive migration `20261128090000_chart_of_accounts_foundation` (BA-10; owner decisions D1–D6). No
existing object is altered; no historical migration is rewritten.
- **Column:** `LedgerAccount.billingAccountId` uuid NULL — NULL for platform and pre-S4 accounts (D2).
  Composite FK `(billingAccountId, tenantId, currency)` → `BillingAccount(id, tenantId, currency)` (new
  unique index `BillingAccount_id_tenantId_currency_key`), **ON DELETE RESTRICT, ON UPDATE RESTRICT**:
  a link is same-tenant and same-currency (BA-04) by construction.
- **CHECKs:** `LedgerAccount_billing_link_tenant_chk` (a link needs a tenant — the FK is MATCH SIMPLE and
  would otherwise be skipped for a NULL tenant); `LedgerAccount_billing_link_taxonomy_chk` (a linked account
  is `customer_funds:%`, LIABILITY, CREDIT); `LedgerAccount_customer_funds_reserved_chk` (an unlinked
  account can never use the `customer_funds:` prefix).
- **Uniqueness (D4):** partial expression unique index `LedgerAccount_billingAccountId_taxonomy_key` on
  `(billingAccountId, split_part(code, ':', 1)) WHERE billingAccountId IS NOT NULL` — one account per
  BillingAccount and taxonomy, independent of any function.
- **Trigger `ledger_account_link_guard`** (row, BEFORE INSERT OR UPDATE; `billing.ledger_account_link_guard()`
  SECURITY INVOKER, hardened `search_path`; fires for the owner too): on INSERT with a link, the
  BillingAccount must exist for the tenant (**LA001**), match the currency (**LA004**), be PREPAID
  (**LA002**) and ACTIVE (**LA003**), and `code` must equal `'customer_funds:' || accountNumber` with
  LIABILITY/CREDIT (**LA007**) — the cross-table rule a CHECK cannot express; on UPDATE the link is
  immutable (**LA006**). `ledger_account_guard` (LG011) is unchanged.
- **Function `billing.ledger_account_open(uuid, uuid, "Currency", text) → uuid`:** SECURITY DEFINER, owner
  `telvyn_ledger_fn`, `search_path = pg_catalog, pg_temp`, schema-qualified, no dynamic SQL. Requires
  `app.is_platform = on` (**LA030**) and all arguments (**LA031**); taxonomy must be `customer_funds`
  (**LA007**). Locks the BillingAccount row (`FOR UPDATE`), so a concurrent status change or open waits until
  COMMIT; re-validates tenant/currency/mode/status; duplicates → **LA005** (also mapped from a unique
  violation). Inserts exactly one LedgerAccount — no transaction, leg or idempotency row.
- **Privileges:** PUBLIC and `telvyn_app` have **no EXECUTE** (inert until S5); `telvyn_migrator` holds
  EXECUTE (privilege-neutral: it owns both tables; used to verify the real definer path). `telvyn_ledger_fn`
  gains column-scoped INSERT on LedgerAccount (`tenantId, currency, code, name, type, normalBalance,
  billingAccountId`), column SELECT on BillingAccount (`id, tenantId, currency, mode, status,
  accountNumber`) and UPDATE(`statusChangedAt`) on BillingAccount, the narrowest grant PostgreSQL accepts
  for `FOR UPDATE` (the BillingAccount guard always overwrites that column, so it confers no effective
  write). `billing.ledger_post` cannot reach these privileges (fixed body, no dynamic SQL). Drift
  authority: `ledger-drift-check.sql` `CHART_OF_ACCOUNTS_DRIFT_OK`; `ci-privilege-check.sql` asserts 42501
  for 7 runtime operations.

## BillingAccount provisioning — IMPLEMENTED (Phase 13-2B S5, 2026-11-28, ADR-0022 Amendment 5)

Migration `20261128150000_billing_account_provisioning` (additive; owner decisions O1–O7):

- `BillingAccount.provisionedByUserId` (nullable uuid, FK → `User` RESTRICT/RESTRICT, indexed): the
  platform actor of the provisioning request; immutable (guard `billing_account_provisioning_guard`,
  BA001). NULL only for rows created before S5.
- Format CHECKs (`NOT VALID` — enforced on new and updated rows, existing rows preserved):
  `BillingAccount_account_number_format_chk` (`^BA-[0-9]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{12}$`),
  `BillingAccount_provisioning_key_format_chk` (`^[A-Za-z0-9._:-]{16,128}$`),
  `BillingAccount_provisioning_fingerprint_format_chk` (`^v1:[0-9a-f]{64}$`).
- `billing.billing_account_provision(...)` — SECURITY DEFINER, owner `telvyn_ledger_fn`, hardened
  `search_path`, EXECUTE for `telvyn_app` only. It re-verifies: argument formats (BP005); the actor is an
  ACTIVE, MFA-enabled member of an ACTIVE PLATFORM tenant (BP001); the actor explicitly holds
  `billing.account.provision` through role rows (BP002); the step-up grant belongs to the actor, its tenant
  and purpose and was consumed **in this transaction** (`consumedAt = transaction_timestamp()`, BP003); the
  target is an ACTIVE CUSTOMER/RESELLER tenant (BP004). It then replays (same key + fingerprint + actor),
  refuses a mismatch (BP006), or inserts with `ON CONFLICT DO NOTHING` (number collision BP007, label /
  default conflict BP008) and opens the `customer_funds` ledger account via `billing.ledger_account_open`.
  Concurrency is serialized by the unique indexes — no advisory locks.
- `billing_account_provision_complete` — `CONSTRAINT TRIGGER … AFTER INSERT DEFERRABLE INITIALLY
  DEFERRED` (SECURITY DEFINER, owner-only EXECUTE): at COMMIT, a provisioned row (non-null
  `provisionedByUserId`) without its `customer_funds` ledger account or the actor's ALLOWED audit event
  raises BP010.
- `FinancialAuditEvent_no_network_data_chk` (`ipAddress IS NULL AND userAgent IS NULL`, `NOT VALID`) and
  `REVOKE SELECT ON "FinancialAuditEvent" FROM telvyn_app` — the runtime appends only (O6/O7).
- Function-owner privileges are column-scoped (reads on Tenant, Membership, User — no credential columns —,
  MembershipRole, Role, RolePermission, Permission, StepUpGrant, four FinancialAuditEvent columns; INSERT on
  exactly 10 BillingAccount columns). `telvyn_app` still holds **no** privilege on `BillingAccount` and
  cannot execute `ledger_account_open`, the guard or the completeness function.
- Drift authority: `BILLING_ACCOUNT_PROVISIONING_DRIFT_OK` in `scripts/db/ledger-drift-check.sql`; runtime
  negatives in `scripts/db/ci-privilege-check.sql`.

## BillingAccount lifecycle + ordered locking — IMPLEMENTED (Phase 13-2B S6, 2026-11-28, ADR-0022 Amendment 6)

Migration `20261128180000_billing_account_lifecycle` (additive; owner decisions S6-D1..D4). This supersedes
the "column UPDATE (S6)" runtime grant planned above: **the runtime role gets no `BillingAccount`
privilege**.

- **`BillingAccountTransition`** (append-only history): `id` uuidv7, `billingAccountId` + `tenantId`
  (composite FK → `BillingAccount(id, tenantId)`, same tenant), `fromStatus` / `toStatus`
  (`BillingAccountStatus`), `reasonCode`, `actorUserId` (FK `User`), `actorTenantId` (FK `Tenant`),
  `idempotencyKey`, `fingerprint`, `createdAt`. Every FK is RESTRICT/RESTRICT. Unique
  `(billingAccountId, idempotencyKey)`; indexes `(billingAccountId, createdAt)`, `actorUserId`,
  `actorTenantId`. CHECKs: the six approved edges (`_edge_chk`), reason-code / key / fingerprint formats.
  No `updatedAt` / `deletedAt` (immutable evidence).
- **Guards:** `billing_account_transition_guard` (BEFORE UPDATE OR DELETE, row) and
  `billing_account_transition_truncate_guard` (BEFORE TRUNCATE) raise **BL011** for every role, the owner
  included. `billing_account_transition_complete` — `CONSTRAINT TRIGGER … AFTER INSERT DEFERRABLE
  INITIALLY DEFERRED` (SECURITY DEFINER): at COMMIT, a history row without the actor's ALLOWED
  `billing_account.transition` audit event for the same account and key raises **BL010**.
- **`billing.billing_account_lock_ordered(uuid[])`** — the single account-locking primitive (BA-07):
  `SELECT … ORDER BY id FOR UPDATE`, `lock_timeout` 2 s (`55P03` on expiry), SECURITY INVOKER (grants
  nothing itself), EXECUTE for its owner and `telvyn_migrator` (E2E) only.
- **`billing.billing_account_transition(...)`** — SECURITY DEFINER, owner `telvyn_ledger_fn`, hardened
  `search_path`, `lock_timeout` 2 s, EXECUTE for `telvyn_app` only. Order: formats (BL005) → active MFA
  member of an active PLATFORM tenant (BL001) → holds a lifecycle permission (BL002) → step-up grant for
  purpose `billing_account.transition` consumed in **this** transaction (BL003) → lock (BL004 if missing) →
  replay of an identical request by the same actor that still holds the edge's permission, or a mismatch
  (BL006) → matrix (BL007) → exact edge permission (BL002) → for CLOSED, every linked ledger account nets
  to zero (BL008) → status update (unique conflict on reactivation → BL009) → history row.
- Helpers `billing.billing_account_edge_permission` / `billing.billing_account_actor_has_permission`:
  SECURITY INVOKER, owner-only EXECUTE.
- Function-owner grants: `UPDATE ("status","updatedAt")` and `SELECT ("statusChangedAt")` on
  `BillingAccount`; `SELECT, INSERT` on `BillingAccountTransition`; `SELECT ("idempotencyKey")` on
  `FinancialAuditEvent`. The S3 guard still stamps `statusChangedAt` and keeps CLOSED terminal.
- `telvyn_app`: no privilege on `BillingAccount` or `BillingAccountTransition` (`no_runtime_tables` in both
  grant scripts), no EXECUTE on the lock primitive or helpers.
- Drift authority: `BILLING_ACCOUNT_LIFECYCLE_DRIFT_OK` in `scripts/db/ledger-drift-check.sql` (the S4
  function-owner column list is extended accordingly); runtime negatives in `scripts/db/ci-privilege-check.sql`.

## Restricted financial metadata reads — IMPLEMENTED (Phase 13-2B S8, 2026-11-30, ADR-0022 Amendment 7)

Migration `20261130090000_financial_read_foundation` (additive, replayable; no table, column or index
change). All functions are owned by `telvyn_ledger_fn`, `SET search_path = pg_catalog, pg_temp`, use
schema-qualified names, contain no dynamic SQL, are STABLE and have PUBLIC revoked.

| Function | Mode | EXECUTE | Purpose |
|---|---|---|---|
| `billing.financial_read_actor_scope(user, tenant, key)` | INVOKER, SQL | owner only | Active tenant + active membership + active MFA user + exact key (`billing_account_actor_has_permission`) → tenant type |
| `billing.financial_read_authorize(user, tenant, key, scope, limit)` | INVOKER | owner only | RD003 invalid scope / limit (1..101); RD001 no authority or PLATFORM scope from a non-PLATFORM tenant |
| `billing.billing_account_read_list(...)` | DEFINER | `telvyn_app` | Own tenant (TENANT) or all / one tenant (PLATFORM); status / currency filters; `id < cursor ORDER BY id DESC LIMIT n`; RD002 tenant filter on TENANT scope |
| `billing.billing_account_read(...)` | DEFINER | `telvyn_app` | One account within scope (empty = 404) |
| `billing.billing_account_ledger_accounts_read(...)` | DEFINER | `telvyn_app` | Linked ledger-account identities (same-tenant join), no legs or balances |
| `billing.billing_account_transitions_read(...)` | DEFINER | `telvyn_app` | History within scope; one `found = false` sentinel row when the account is unknown / out of scope; actor ids only for PLATFORM |
| `billing.financial_audit_read(...)` | DEFINER | `telvyn_app` | PLATFORM only (`billing.audit.read`); tenant / account / operation / decision / date filters (window ≤ 92 days) |

- **Grants:** `telvyn_ledger_fn` gains column SELECT on `FinancialAuditEvent` (`id`, `createdAt`,
  `tenantId`, `actorTenantId`, `permission`, `reasonCode`, `before`, `after`, `details`, `correlationId`) —
  never `ipAddress`, `userAgent` or `stepUpGrantId`. `telvyn_app` gains EXECUTE on the five entry points
  only and still holds no SELECT / UPDATE / DELETE / TRUNCATE on any financial table. EXECUTE grants are
  issued by the owner after the ownership transfer (S4 ACL note).
- **Drift / privilege checks:** `FINANCIAL_READ_DRIFT_OK` (security mode, owner, config, ACLs, authority
  conditions, masked projections, function-owner audit columns, runtime table denials) and new runtime
  negatives in `ci-privilege-check.sql` (direct SELECT and helper EXECUTE → 42501; forged actor → RD001).
- **Query plans (OBSERVED on `verify-clean`, 2026-11-30; 814 tenants, 452 billing accounts, 109
  transitions, 494 financial audit events, 183 ledger accounts — small test data, no benchmark claimed):**
  tenant list → bitmap index scan on the `tenantId`-leading unique index + top-N sort (≈1.5 ms); platform
  list → backward index-only scan on the primary key (≈2 ms); audit list → backward primary-key scan with a
  date filter (≈1 ms); history → sequential scan of 109 rows (≈0.06 ms; the `(billingAccountId, createdAt)`
  index exists for larger sets). **No new index** — the plans do not justify one at this size; revisit with
  production-scale data.

## Ledger-context authorization — IMPLEMENTED (Phase 13-2B S7, 2026-11-30, ADR-0022 Amendment 8)

Migration `20261130150000_ledger_context_authorization` adds one function and no table.

- `billing.ledger_context_authorize(actor uuid, actor_tenant uuid, scope text, permission text,
  step_up_purpose text, step_up_grant uuid, billing_account uuid, allowed_statuses "BillingAccountStatus"[])`
  → `(billing_account_id, tenant_id, currency, mode, status, ledger_account_ids uuid[])`.
  SECURITY DEFINER, owner `telvyn_ledger_fn`, `search_path = pg_catalog, pg_temp`, VOLATILE (it locks), no
  dynamic SQL, no writes. Checks: arguments (`billing.<r>.<a>` key, CLOSED never allowed) → LC003; actor via
  `financial_read_actor_scope` (active user + MFA, active membership + tenant, exact key through an explicit
  role) and scope vs tenant type → LC001; grant for this actor / tenant / purpose with
  `consumedAt = transaction_timestamp()` → LC002; `billing_account_lock_ordered` (2 s `lock_timeout`, 55P03);
  unknown or (tenant scope) foreign account → LC004; status not allowed → LC005; no linked ledger account in
  the account currency → LC006.
- **ACL:** EXECUTE `{telvyn_ledger_fn, telvyn_app}`; no PUBLIC. Uses existing function-owner column grants
  only. The runtime still cannot execute the lock primitive or read any financial table.
- **Drift / privilege:** `LEDGER_CONTEXT_DRIFT_OK` (security mode, owner, config, ACL, required checks, no
  write / dynamic SQL / posting call) and runtime negatives in `ci-privilege-check.sql` (forged actor → LC001;
  lock primitive, DROP and ALTER → 42501).

## Runtime-role privilege inventory — S9 (2026-11-30)

No schema change in S9. The effective `telvyn_app` privileges relevant to finance are recorded by
`test/financial-trust-boundary.e2e.test.ts` and summarised in `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4: EXECUTE on
`ledger_post` and the financial SECURITY DEFINER functions; INSERT on `FinancialAuditEvent`; INSERT + UPDATE
(`consumedAt`) on `StepUpGrant`; full DML on the authority tables; no privilege on `BillingAccount`,
`BillingAccountTransition`, `LedgerAccount`, `LedgerTransaction`, `LedgerLeg`, `IdempotencyKey`. FIN-TRUST-001/002/003
were open activation gates at S9 — **superseded by Phase 13-3A below.**

## Financial trust boundary — Phase 13-3A (2026-11-30, ADR-0023)

Migrations (additive, applied after the admin role bootstrap `scripts/db/trust-roles-bootstrap.sql`):
- `20261130190000_financial_trust_boundary`
  - **`FinancialOperation`** — database operation catalogue: `key` (unique, `^[a-z][a-z0-9_.]{2,63}$`,
    never `ledger_context.mint`), `permission` (`^billing\.[a-z_]+\.[a-z_]+$`), `actorScopes` ⊆
    {TENANT, PLATFORM}, `allowedStatuses` (never CLOSED), soft delete. Owner-written only
    (`financial_operation_writer_guard`); **empty in every migration**.
  - **`LedgerPostingAuthorization`** — single-use posting authorization: `transactionXid`
    (`pg_current_xact_id()`), `operation` → `FinancialOperation.key`, `actorUserId`, `actorTenantId`,
    `tenantId`, `billingAccountId` (all NOT NULL, FK RESTRICT), `currency`, `ledgerAccountIds` (non-empty),
    `stepUpGrantId`, `consumedAt` ⇔ `ledgerTransactionId`. Written only by the definer owner / schema owner
    (`LP001`), binding immutable (`LP003`), single use (`LP002`), never deleted (`LP004`, TRUNCATE refused).
  - **`billing.ledger_context_authorize(text, uuid, uuid, uuid, uuid)`** (v2) — derives permission, scope,
    purpose and statuses from the catalogue (`LC007` unknown operation), consumes nothing itself, locks the
    account and inserts the authorization. The S7 8-argument signature keeps its body with no EXECUTE grant.
  - **`billing.ledger_post`** — after the unchanged 13-1 validation, requires and consumes the current
    transaction's authorization (`LG040`).
  - **`ledger_tx_audit_required`** — deferred constraint trigger on `LedgerTransaction`: COMMIT needs an
    ALLOWED `FinancialAuditEvent` referencing the transaction (`LG041`).
  - **Guards:** `protected_authority_guard` (Permission/RolePermission/MembershipRole/Role/Membership,
    `AZ001`–`AZ005`), `user_mfa_state_guard` (`AZ010`), `trust_writer_guard` on `MfaRecoveryCode`
    (authn), `StepUpGrant` INSERT (authn) / UPDATE (finance), `FinancialAuditEvent` INSERT (finance),
    `FinancialOperation` (owner) — `AZ011`.
  - **ACLs:** `telvyn_app` loses EXECUTE on `ledger_post`, both authorize signatures, provision and
    transition, and every privilege on `StepUpGrant` / `FinancialAuditEvent`. `telvyn_authn`: SELECT on
    `User`/`Session`/`Membership`/`Tenant`, UPDATE of the four MFA columns, `MfaRecoveryCode`, SELECT+INSERT
    `StepUpGrant`. `telvyn_finance`: EXECUTE on the four financial entry points, SELECT on
    `StepUpGrant`/`Session`/`User`/`Tenant`, UPDATE(`consumedAt`), INSERT on `FinancialAuditEvent`.
- `20261130190100_trust_boundary_audit_read_scope` — the definer owner reads `FinancialAuditEvent` through a
  column list excluding `ipAddress`, `userAgent`, `stepUpGrantId` (S8 read-scope rule).

Verification: `ledger-drift-check.sql` → `TRUST_BOUNDARY_DRIFT_OK` (role attributes, memberships, ownership,
CREATE, SECURITY DEFINER inventory across non-system schemas, guard triggers and bodies, catalogue emptiness
except `e2e_fixture.%` on a marked E2E database, ACLs); `ci-privilege-check.sql` → `PRIV_CHECK_OK`.

## Financial permission governance — IMPLEMENTED + VERIFIED (Phase 13-3B, 2026-11-30, ADR-0024; not deployed)

Precondition: the admin script `scripts/db/trust-roles-bootstrap.sql` has created the NOLOGIN role
`telvyn_fin_gov`, and `ledger-migration-pre.sql` has opened the migration window (temporary `SET`
membership of `telvyn_migrator` in `telvyn_fin_gov`, removed by `-post.sql`). The migration fails closed
otherwise. Migrations (additive; no existing row modified or deleted, no historical migration edited):
- `20261130210000_financial_permission_governance`
  - **`FinancialPermissionPolicy`** — PK `permissionKey` (`^billing\.[a-z_]+(\.[a-z_]+)+$`),
    `allowedTenantTypes` (`TenantType[]`, non-empty), `grantPath` ∈ {GOVERNED, OWNER_ONLY};
    `billing.governance.%` keys must be OWNER_ONLY + PLATFORM. Seeded with 10 rows (ADR-0024 G2);
    owner-written only (`trust_writer_guard`); drift-pinned (G-R7).
  - **`FinancialPermissionRequest`** — UUIDv7; requester user / tenant / membership and step-up grant;
    subject membership / user / tenant (derived from the membership); permission id + key; `reasonCode`
    (`^[A-Z][A-Z0-9_]{2,63}$`); `justification` (10–1000, trimmed, no control characters);
    `idempotencyKey` (unique per requester); `detailsHash` (`^v1:[0-9a-f]{64}$`); `expiresAt` (≤ 72 h after
    creation; functions set 24 h); decision columns; `assignmentId`. CHECKs: status set, no self-request,
    checker ≠ subject, checker ≠ maker (except CANCELLED), state coherence. Uniques: requester +
    idempotency key, each step-up grant, assignment, and **one PENDING per (subject membership, key)**.
  - **`FinancialPermissionAssignment`** — membership / user / tenant, permission id + key, `kind` ∈
    {GOVERNED, BOOTSTRAP, FIXTURE}, `requestId` (iff GOVERNED), `status` ∈ {ACTIVE, REVOKED}, `grantedAt`,
    revocation columns (`revocationKind` ∈ {MANUAL, MEMBERSHIP_INACTIVE, USER_INACTIVE, MFA_DISABLED}).
    BOOTSTRAP only for `billing.governance.%` (CHECK). Partial unique `FinancialPermissionAssignment_one_active`
    (one ACTIVE row per membership + key). Indexes on (userId, status), (tenantId, status).
  - **`FinancialPermissionEvent`** — append-only audit: `eventType` (REQUEST_CREATED / APPROVED /
    REJECTED / CANCELLED / EXPIRED, ASSIGNMENT_GRANTED / REVOKED), `actorKind` ∈ {USER, SYSTEM, OWNER}
    (USER rows carry actor user, tenant and step-up grant), request and/or assignment, permission key,
    subject membership, reason code, `details` (jsonb object ≤ 2048 bytes). No `updatedAt` / `deletedAt`.
  - **Foreign keys:** every reference RESTRICT / RESTRICT (User, Tenant, Membership, StepUpGrant,
    Permission, Policy, Request ↔ Assignment); drift requires ≥ 27.
  - **Guards (SECURITY INVOKER):** `fin_gov_request_guard` (writer `telvyn_fin_gov` only; binding immutable
    FG094; legal transitions only FG093; no delete FG091), `fin_gov_assignment_guard` (GOVERNED by
    `telvyn_fin_gov` with its PENDING request; BOOTSTRAP / FIXTURE by the schema owner; FIXTURE only with the
    `telvyn.e2e_instance` marker FG095; binding match FG096; ACTIVE → REVOKED only), `fin_gov_event_guard`
    (append-only; USER / SYSTEM by `telvyn_fin_gov`, OWNER by the schema owner), TRUNCATE refused on all
    three, and the deferred constraint triggers `*_event_required` (FG090 — no state change commits without
    its event).
  - **Effective authority:** `billing.billing_account_actor_has_permission` resolves `billing.*` keys only
    from ACTIVE assignments of a live, MFA-enabled member of an ACTIVE tenant; `billing_account_provision`
    BP002 now calls it (its inline role join is removed; the rest of the S5 body is unchanged).
  - **Functions (owner `telvyn_fin_gov`, `search_path = pg_catalog, pg_temp`, no dynamic SQL):** helpers
    `fin_gov_actor_check`, `fin_gov_subject_valid`, `fin_gov_expire_locked`, `fin_gov_revoke_for`;
    SECURITY DEFINER entry points `fin_gov_request_create`, `_approve`, `_reject`, `_cancel`,
    `fin_gov_assignment_revoke`, `fin_gov_expire_due(limit 1..1000)`; SECURITY DEFINER triggers
    `financial_permission_membership_revoke` (AFTER UPDATE OF status, deletedAt ON Membership) and
    `financial_permission_user_revoke` (AFTER UPDATE OF status, deletedAt, mfaEnabled ON User).
  - **Privileges:** `telvyn_fin_gov` — column SELECT on User (`id, status, deletedAt, mfaEnabled`), Tenant,
    Membership, Session, StepUpGrant, Permission; SELECT on Policy; SELECT / INSERT / UPDATE on requests and
    assignments; SELECT / INSERT on events; USAGE on schema `billing`; no CREATE. `telvyn_finance` —
    SELECT on the four tables. `telvyn_app` — SELECT (`id, membershipId, permissionKey, status`) on
    assignments only. `telvyn_ledger_fn` — SELECT (`membershipId, permissionKey, status`) on assignments.
    `telvyn_authn` — none. PUBLIC — none.
- `20261130210100_financial_permission_governance_acl` — re-issues the function `REVOKE … FROM PUBLIC` /
  `GRANT EXECUTE … TO telvyn_finance` statements as the owner (the first migration had issued them after
  `RESET ROLE`, where PostgreSQL ignores them) and asserts, fail closed, that no governance function is
  executable beyond its allow-list.
- `20261130210300_financial_permission_governance_hardening` — security-review fixes (ADR-0024 "Security
  review"): SG004 guard on `clock_timestamp()` + refusal of grants created after the transaction began;
  `fin_gov_actor_check` checks grant/session expiry on `clock_timestamp()`; subject advisory locks in
  approval and the revoke triggers; `tenant_type_guard` (AZ012) on `Tenant.type`; new trigger
  `financial_permission_tenant_revoke` (revocationKind `TENANT_INACTIVE`); unique index
  `FinancialPermissionEvent_revoke_grant_once`; helper joins `FinancialPermissionPolicy`
  (`telvyn_ledger_fn` SELECT on `permissionKey, allowedTenantTypes`); FIXTURE guard reads
  `pg_db_role_setting`.

Admin scripts: `trust-roles-bootstrap.sql` creates `telvyn_fin_gov` (`NOLOGIN NOINHERIT`, no elevated
attribute, no membership; `USAGE ON SCHEMA public`); `ledger-migration-pre.sql` / `-post.sql` open and
close its `SET` membership for the migrator with the same assertions as `telvyn_ledger_fn`;
`ci-bootstrap-grants.sql` / `ledger-dev-grants.sql` revoke all governance-table privileges from
`telvyn_app` except the four assignment columns; `fin-gov-bootstrap.sql` inserts one BOOTSTRAP governance
assignment + its OWNER event (runbook).

Verification: `ledger-drift-check.sql` → `FIN_GOV_DRIFT_OK` (G-R1 owner attributes / memberships / CREATE;
G-R2 owner privilege negatives and no ledger or provisioning EXECUTE; G-R3 triggers, CHECK counts,
uniqueness indexes, RESTRICT FKs; G-R4 12 hardened functions, 8 SECURITY DEFINER, EXECUTE allow-list,
required checks in `fin_gov_actor_check` / `_approve`; G-R5 effective-authority helper and BP002; G-R6
runtime read / write scope; G-R7 exact policy catalogue, FIXTURE rows only with the E2E marker) and the
TB-R2 definer allow-list extended with the six entry points; `ci-privilege-check.sql` →
`PRIV_CHECK_GOVERNANCE_OK`. Results: EXECUTED (verify-clean rebuilt from empty with owner approval, 2026-11-30): 31/31 migrations applied after `trust-roles-bootstrap.sql`, none failed or rolled back; checksums 31/31 byte-exact (no tracked migration modified); 11/11 drift blocks incl. `FIN_GOV_DRIFT_OK` (G-R1..G-R9); `PRIV_CHECK_OK` + `PRIV_CHECK_GOVERNANCE_OK`; API unit 56 files / 769 tests; full guarded E2E (run alone): 4 sequential guarded batches (each with its own run lease and Gate A/B, 31 migrations) covering all 42 files: 39 files passed / 3 skipped, 522 tests passed / 3 skipped — single-process full runs aborted fail-closed on run-lease loss (QA-LEASE-001: the pinned lease connection is transparently re-established after a local TCP reset; guard not weakened); governance suite 39/39 (incl. security-review cases SR-M1, SR-M3a, SR-M3b, SR-L1); web 39 files / 257 tests; typecheck, lint, `prisma validate`, production build green; gitleaks 0 findings (53 changed files). An earlier pre-hardening run (30 migrations) lost its run lease while build/unit ran concurrently and aborted fail-closed (QA-LEASE-001; lease not weakened).

## Process isolation — IMPLEMENTED + VERIFIED (TB-RR-1, 2026-12-01, ADR-0025; not deployed)

Migration `20261201090000_process_isolation` (additive; sorts before
`20261201090100_governance_actor_serialization`):

- **`StepUpGrant.operationDigest`** `TEXT NULL`: SHA-256 hex of the canonical `{purpose, details}` of the one
  operation the grant authorizes; CHECK `StepUpGrant_operationDigest_format_chk` (`^[0-9a-f]{64}$` or NULL);
  `billing.step_up_grant_guard` SG001 now also makes it immutable. The financial service consumes a grant only
  when the digest equals the one it recomputes from the request, so legacy NULL-digest grants are never
  consumable through it (they expire within 300 s). The SECURITY DEFINER functions are unchanged.
- **Privileges:** `telvyn_app`: REVOKE ALL on `StepUpGrant` (grants are issued by authn and consumed by finance
  only). `telvyn_authn`: `User` SELECT only on (`id`, `email`, `status`, `deletedAt`, `mfaEnabled`,
  `mfaSecretEnc`, `mfaLastTotpStep`). `telvyn_finance`: `User` SELECT only on (`id`, `status`, `deletedAt`,
  `mfaEnabled`); `Membership` SELECT only on (`id`, `userId`, `tenantId`, `status`, `deletedAt`). Neither reads
  `passwordHash`. A fail-closed DO block asserts the matrix at migration time.
- **Verification:** `ledger-drift-check.sql` emits `PROCESS_ISOLATION_DRIFT_OK` (column, CHECK, guard source,
  per-column privilege matrix); `ci-privilege-check.sql` emits `PRIV_CHECK_PROCESS_ISOLATION_OK` (`telvyn_app`
  denied 42501 on the digest column, on the TOTP columns and on `SET ROLE telvyn_authn|telvyn_finance`). The
  bootstrap grant scripts already revoke `StepUpGrant` from `telvyn_app`. (The check originally looked the
  column up in `information_schema.columns`, which hides columns the current role cannot access — exactly
  `telvyn_app`'s position; it now uses `pg_attribute`.)

Migration `20261201090100_governance_actor_serialization` (migration window; `CREATE OR REPLACE` as
`telvyn_fin_gov`): `billing.fin_gov_actor_check` becomes VOLATILE, takes the user → membership → tenant
advisory locks shared with the revocation triggers, and locks the actor's own governance assignment
`FOR SHARE` before re-reading (ADR-0025 I13). Drift: `GOV_ACTOR_SERIALIZATION_DRIFT_OK`.

Migration `20261201090200_general_runtime_totp_isolation` (no window): `telvyn_app` loses table-level SELECT
on `User` and gets column SELECT on every column except `mfaSecretEnc` and `mfaLastTotpStep`; INSERT /
UPDATE / DELETE unchanged here (AZ010 owns the MFA columns; UPDATE narrowed by `20261201090300`). The grant scripts classify `User` the same way.
Drift: `GENERAL_RUNTIME_TOTP_ISOLATION_DRIFT_OK`.

Migration `20261201090300_governance_lock_order_and_totp_write_isolation` (migration window; independent
security review): `fin_gov_actor_check` takes the actor's platform-tenant key FIRST (no lock cycle with the
subject keys; governance actions serialize on it) and its assertion pins `SECURITY INVOKER` + search path;
`telvyn_app` UPDATE on `User` becomes per column, excluding `mfaEnabled`, `mfaSecretEnc`, `mfaLastTotpStep`
and `id` (closes the AZ010 equality oracle). The grant scripts and both drift blocks follow; privilege-check
probes cover UPDATE of each MFA column.

Verification (EXECUTED 2026-12-01): all migrations from empty on new scratch databases
(`telvyn_trust_scratch_3` with 33, `telvyn_trust_scratch_4` with 34, `telvyn_trust_scratch_6` with 35) and
additively on verify-clean (31 → 33 → 34 → 35); checksums 35/35 match; 14 drift blocks OK; privilege check OK.
`telvyn_trust_scratch_5` holds a failed first attempt of `20261201090300` (malformed assertion array, fixed
before any other database applied it); scratch databases are never reused.
- **Pools (OPS-POOL-001):** `connection_limit` / `pool_timeout` per process: api 10/5, authn 4/5, finance 6/5;
  pool exhaustion gives 503.

## Prepaid manual funding — IMPLEMENTED (Phase 13-3C, 2026-12-02, ADR-0026; not deployed)

Migration `20261201120000_prepaid_manual_funding` (36th; needs the migration window,
`scripts/db/ledger-migration-pre.sql`; additive — no existing row modified or deleted):

- **Tables:**
  - `PrepaidFundingRequest` — maker-checker request (`PENDING → APPROVED | REJECTED | CANCELLED | EXPIRED`,
    terminal states immutable). Owner tenant, billing account, currency, `amountMinor` BIGINT, bank reference,
    value date, `detailsHash`, requester user / tenant / membership, request and decision grant ids (unique),
    `ledgerTransactionId` (unique), idempotency key unique per requester, partial unique index on live
    `(currency, bankReference with . / - removed)`. Guard trigger (FN091 binding immutable, FN093 transitions), no TRUNCATE,
    writer guard (definer owner only), deferred FN090 (same-transaction ALLOWED audit).
  - `StepUpConfirmation` — out-of-band confirmation (user, session, tenant, purpose, digest, `codeMac`,
    attempts ≤ 5, 300 s, `confirmedAt`, `supersededAt`); state-machine guard; `telvyn_authn` only.
  - `AuthnMessageOutbox` — authentication-domain message queue (only `sentAt` changes, never deleted;
    any update replaces the one-time code line with `[redacted]`); `telvyn_authn` only.
- **Columns:** `StepUpGrant.confirmationId` (unique, part of the immutable SG001 binding; SG005 requires a
  confirmation confirmed in the same transaction for `prepaid.funding.request|approve`);
  `FinancialOperation.authorizationPath` (`CONTEXT` | `DEDICATED`).
- **Rows:** catalogue `prepaid.funding.manual` (`DEDICATED`, `{PLATFORM}`, `{ACTIVE, SUSPENDED}`), policy
  `billing.funding.manual` (`GOVERNED`), one platform `cash_clearing:<CUR>` ledger account per currency.
- **Functions:** `billing.canonical_json` / `operation_digest` (TS parity), `step_up_requires_confirmation`,
  `step_up_digest_matches`, `funding_actor_hold`, `funding_actor_eligible` (lock-free, owner
  `telvyn_fin_gov`, EXECUTE `telvyn_ledger_fn` only), `prepaid_funding_request_create / _approve / _reject /
  _cancel` (owner `telvyn_ledger_fn`, EXECUTE `telvyn_finance` only), `funding_confirmation_view(actor_user, actor_tenant, account, request)`
  (EXECUTE `telvyn_authn`; empty unless the actor is an eligible funder; returns the tenant name —
  `telvyn_ledger_fn` reads `Tenant.name` only),
  `ledger_context_authorize` v2 (LC008 refuses `DEDICATED`), `fin_gov_user_email_revoke_trg`
  (`EMAIL_CHANGED`).
- **RR-2 wrappers:** the seven pre-existing step-up writers were renamed `<name>_core` (bodies unchanged,
  EXECUTE revoked from `PUBLIC` and `telvyn_finance`); wrappers with the original names call `_core` first,
  then refuse a digest mismatch (BP003 / BL003 / FG003), rolling the whole statement back.
- **Precondition:** refuses a database whose catalogue already holds a non-fixture row; E2E fixture rows
  (`e2e_fixture.*`) are tolerated. Assertion block I pins the result.
- **Verification:** `ledger-drift-check.sql` emits `PREPAID_FUNDING_DRIFT_OK`; `ci-privilege-check.sql` emits
  `PRIV_CHECK_FUNDING_OK` (`telvyn_app` denied 42501 on all three tables and the funding / digest functions).
  The grant scripts exclude the three tables from the general runtime. EXECUTED 2026-12-02: replay from empty
  on `telvyn_trust_scratch_10`, `_11` and `_12` (36 migrations + seed, 15/15 drift blocks, privilege
  checks OK; 12 holds the final migration incl. the security-review fixes). `verify-clean`: applied additively after two
  rolled-back attempts (precondition / assertion assumed an empty catalogue; nothing applied) — Gate B now
  refuses it until an owner-approved rebuild (VC-REBUILD-001); it also carries the pre-reorder wrapper text.
  `telvyn_trust_scratch_7`..`_9` were used during development; scratch databases are never reused.

## Funding delivery, lock order and audit binding — migration 37 (Phase 13-3C-V, 2026-12-02; not deployed)

`20261202120000_funding_delivery_lock_order_audit_binding` (additive; PostgreSQL 18; precondition
`pg_has_role(telvyn_ledger_fn, SET)`):

- `GRANT SELECT ("emailVerifiedAt") ON "User" TO telvyn_authn` (read-only; asserted that `telvyn_authn`
  cannot update `email` / `emailVerifiedAt`).
- `billing.authn_message_outbox_guard()` replaced with a superset. It still redacts the code line on any
  update, and a row older than 30 days also gets its body replaced with
  `[purged: the 30-day retention period ended]`. Partial index `AuthnMessageOutbox_retention_due_idx`
  (`"createdAt"` where the body is not yet purged) bounds the sweep.
- `billing.prepaid_funding_request_approve` replaced (owner `telvyn_ledger_fn`, created under
  `SET LOCAL ROLE`; temporary `CREATE` on `billing` granted and revoked). **DL-1** reads the requester
  without a lock, then takes `pg_advisory_xact_lock` on the checker's and requester's tenants (class 1) and
  users (class 2), sorted, before `funding_actor_hold`.
- `billing.financial_audit_change_bound()` — SECURITY DEFINER, owner `telvyn_ledger_fn`, pinned
  `search_path`, EXECUTE only `telvyn_migrator`. It is attached as the constraint trigger
  `financial_audit_change_bound` (AFTER INSERT on `FinancialAuditEvent`, `DEFERRABLE INITIALLY DEFERRED`),
  which raises **FA007**:
  - for an ALLOWED `billing_account.provision` row with no `BillingAccount` of that tenant that the same
    actor provisioned in this transaction, or with a second such row;
  - for an ALLOWED `billing_account.transition` row with no matching `BillingAccountTransition` (account,
    tenant, idempotency key, actor, actor tenant, this transaction), or with a second such row.
- Assertion block E checks grants, owners, the DL-1 text, the trigger's deferral and the guard text.
  Drift: `scripts/db/ledger-drift-check.sql` block `FUNDING_VERIFICATION_DRIFT_OK` (16 blocks; also pins
  the tenant binding and the retention index).
- Evidence (EXECUTED): replay from empty on `telvyn_trust_scratch_13` (draft) and `_14` (final): 37
  migrations + seed, 16/16 drift, privilege OK. `verify-clean` rebuilt from empty (VC-REBUILD-001 closed):
  first 36/36 checksums equal to the git blobs, then rebuilt with the final 37 — 0 failed rows, 37/37
  checksums equal to the files. Next free scratch: `_15`. Scratch databases are never reused.

## Financial balances, history and statements — migration 38 (Phase 13-3D, 2026-12-02, ADR-0027; not deployed)

`20261203090000_financial_balances_statements` (additive; PostgreSQL 18; preconditions: the migration
window is open (`telvyn_ledger_fn` SET), and S8 `financial_read_authorize` and 13-3C
`prepaid_funding_request_approve` exist):

- **No table, column, index or existing row changes.** One `FinancialPermissionPolicy` row:
  `billing.balance.read` (PLATFORM / RESELLER / CUSTOMER, `GOVERNED`). The `Permission` row comes from
  the catalogue seed (`permission-catalog.ts`, wildcard-excluded).
- **Five SECURITY DEFINER STABLE functions** in `billing`, owned by `telvyn_ledger_fn`. They are created
  under `SET LOCAL ROLE` with a temporary `CREATE` on `billing` that is revoked again. They use
  `search_path = pg_catalog, pg_temp`, have no dynamic SQL, have PUBLIC revoked and give EXECUTE to
  `telvyn_app` only. Each one first calls `billing.financial_read_authorize(actor, actor tenant,
  'billing.balance.read', scope, limit)`, which raises RD001 / RD003; a tenant filter on TENANT scope
  raises RD002.

  | Function | Returns |
  |---|---|
  | `billing_account_balances_read(actor, actor_tenant, scope, tenant, currency, billing_account, cursor, limit)` | account metadata, `customer_funds` ledger account, `raw_balance_micros` (numeric → text), transaction count, last `effectiveAt`; pending funding count / amount on PLATFORM scope only. Keyset on account id DESC |
  | `billing_account_ledger_entries_read(actor, actor_tenant, scope, billing_account, from, to, category, order, cursor, limit)` | per transaction: category, operation, effective / recorded time, net amount on the account, running balance (window sum over the account's whole history), bank reference; funding request id on PLATFORM scope only. `found = false` sentinel for an unknown or out-of-scope account |
  | `billing_account_statement_read(actor, actor_tenant, scope, billing_account, from, to)` | opening, debit total, credit total (magnitude), closing, entry count, `generated_at` |
  | `billing_account_ledger_entry_read(actor, actor_tenant, scope, billing_account, transaction)` | one row per leg; TENANT scope sees only the subject account's leg |
  | `platform_ledger_balances_read(actor, actor_tenant)` | PLATFORM only: platform ledger accounts (tenant null) with raw balances, plus per-currency `customer_funds` totals |

- **Assertion block G:** every function is a STABLE SECURITY DEFINER owned by `telvyn_ledger_fn`;
  EXECUTE is `telvyn_app` only; `telvyn_app` still cannot SELECT the ledger tables directly; the policy
  row exists; `telvyn_ledger_fn` has no `CREATE` left on `billing`.
- **Drift / privilege:** `scripts/db/ledger-drift-check.sql` adds the five signatures to the
  `telvyn_app` EXECUTE allowlist and a block `BALANCE_READ_DRIFT_OK` (17 blocks). The G-R7 policy catalogue
  includes `billing.balance.read:GOVERNED`. `scripts/db/ci-privilege-check.sql` checks that `telvyn_app`
  can execute all five, that a forged actor gets RD001, and that `PrepaidFundingRequest` stays unreadable.
- **Indexes:** none added. Plans use `LedgerLeg_accountId_idx` and the `LedgerTransaction` primary key;
  measurements are in `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4F.
- **Migration 39 `20261203100000_financial_history_cursor_resolution`** (additive, same window):
  `CREATE OR REPLACE` of two bodies, keeping owner and ACL:
  - `billing_account_ledger_entries_read` resolves the cursor's `effectiveAt` once into a variable (the
    cursor must have a leg on this account and be before `p_to`, otherwise an empty page). The first
    version used a correlated `EXISTS` over the per-transaction CTE: 0.84–1.06 s per cursor page on
    20,000 transactions, 53–82 ms after (§4F).
  - `platform_ledger_balances_read` counts distinct transactions in `entry_count` (it counted legs).
  The migration asserts both; the drift block pins them.
- **Evidence (EXECUTED):**
  - replays from empty: `telvyn_trust_scratch_15` (38), `_16` (first version of 39), `_17` (final):
    39 migrations + seed, drift 17/17, privilege OK;
  - `_15` then carried the synthetic volume for §4F (its drift correctly fails G-R7 on the two synthetic
    FIXTURE assignments; it is not used as evidence for drift);
  - `verify-clean`: 38 and 39 applied additively (39 / 0 failed), checksums equal to the LF files, drift
    17/17, privilege OK.
  Next free scratch: `_18`.

## Bank reconciliation — migrations 40–47 (Phase 13-3E, 2026-12-03, ADR-0028; not deployed)

`20261204090000_bank_reconciliation` (40th, additive; PostgreSQL 18+; preconditions: the migration
window is open (`telvyn_fin_gov` and `telvyn_ledger_fn` SET), the 13-3C / 13-3D functions exist and no
`billing.recon.*` policy exists yet). No existing row is modified or deleted.

- **Tables** (UUIDv7 ids, `createdAt` everywhere, FKs and indexes, no soft delete — evidence is never
  deleted). `updatedAt` exists on the three tables with a state machine (accounts, matches,
  exceptions); `BankStatementImport` and `BankTransaction` are insert-only evidence (any UPDATE is
  refused by their guard), so they deliberately carry no `updatedAt`:

  | Table | Holds |
  |---|---|
  | `BankReceivingAccount` | the platform's bank accounts: currency, label, account fingerprint (SHA-256) and last-4 hint (never the identifier), value-date window, mapped `cash_clearing:<CUR>` ledger account, PENDING / ACTIVE / REJECTED with maker-checker ids and step-up grant ids |
  | `BankStatementImport` | one per imported file: receiving account, currency, file name, SHA-256 of the bytes, row / new / duplicate / conflict / debit counts, coverage dates, optional bank-declared opening / closing balance (micros), importer |
  | `BankTransaction` | one per unique statement row: direction, amount micros, bank transaction id and reference (original + normalized), booking / value dates, description, identity key |
  | `ReconciliationMatch` | one bank credit ↔ one APPROVED funding: candidate class, reason, ledger transaction id, PROPOSED / CONFIRMED / REJECTED / REOPEN_PROPOSED / REOPENED with maker-checker, details hashes and step-up grant ids |
  | `ReconciliationException` | kind, bank transaction and / or funding, OPEN / RESOLUTION_PROPOSED / RESOLVED, resolution code, maker-checker |

- **Uniqueness:** file per account (`receivingAccountId, contentSha256`); row identity per account
  (`receivingAccountId, identityKey`); one live account per fingerprint (`status <> 'REJECTED'`); one
  live match per bank transaction and per funding (`PROPOSED`, `CONFIRMED`, `REOPEN_PROPOSED`); one
  unresolved exception per kind and item.
- **Guards:** per table, a BEFORE trigger enforces the state machine and immutable columns, a writer guard
  allows writes only from the definer owner, and a TRUNCATE guard refuses truncation. Deferred constraint
  triggers (`*_audit_required`, `RC090`) refuse a commit without the same-transaction ALLOWED
  `FinancialAuditEvent`. `financial_audit_funding_guard` (`FA006`) is replaced by a superset: ALLOWED
  `bank_recon.*` rows only from the definer owner.
- **Functions** (owner `telvyn_ledger_fn`, `search_path = pg_catalog, pg_temp`, PUBLIC revoked, no
  dynamic SQL): ten writers, EXECUTE `telvyn_finance` only (`bank_recon_account_propose|decide`,
  `bank_recon_import`, `bank_recon_match_propose|decide`, `bank_recon_reopen_propose|decide`,
  `bank_recon_exception_open|propose|decide`); ten readers, EXECUTE `telvyn_app` only, each
  authorized by `financial_read_authorize(…, 'billing.recon.read', 'PLATFORM', …)`
  (`bank_recon_accounts|imports|transactions|fundings|candidates|matches|exceptions|summary|history_read`,
  and since migration 47 `bank_recon_account_read`);
  internal helpers (`bank_recon_bank_state`, `bank_recon_bank_explained`, `bank_recon_classify`, …) with
  no grant. No function writes `LedgerTransaction`, `LedgerLeg`, `LedgerPostingAuthorization`,
  `PrepaidFundingRequest` or a balance (asserted; drift-checked).
- **Policies:** four `FinancialPermissionPolicy` rows `billing.recon.read|import|propose|approve`,
  `GOVERNED`, PLATFORM only. No assignment.
- **Follow-up migrations (same phase, additive, same window, `CREATE OR REPLACE` / owner re-create):**
  - **41 `20261204100000_bank_recon_import_set_based`:** `bank_recon_import` pass 2 is one set-based CTE
    and pass 3 one `INSERT … SELECT FROM unnest(…) WITH ORDINALITY`. The first version grew `jsonb`
    in a loop: 48.3 s for 5,000 appends versus 30 ms with arrays.
  - **42 `20261204110000_bank_recon_history_read_columns`:** `bank_recon_history_read` re-created
    without `stepUpGrantId`, a column its owner holds no SELECT on (every history read failed with
    42501). Grantees asserted `telvyn_app, telvyn_ledger_fn`.
  - **43 `20261204120000_bank_recon_reader_state_inline`:** `bank_recon_transactions_read` and
    `bank_recon_summary_read` inline the bank-state rule as index-backed `EXISTS` predicates instead of
    calling `bank_recon_bank_state(id)` per row (a function with `SET search_path` is never inlined).
    The migration proves equality with the canonical function for every existing row (5,026 / 5,026 on
    `verify-clean`). Transactions read with a state filter: 7.3 s → ~0.1 s; summary: 2.9–4.9 s →
    0.19–0.43 s.
  - **44 `20261204130000_bank_recon_match_segregation`:** new internal helper
    `bank_recon_match_sod(actor, bank transaction, funding)` (no runtime EXECUTE) refuses (`RC020`) the
    statement importer and the funding requester / approver; `bank_recon_match_propose` calls it after
    the match invariants, `bank_recon_match_decide` on CONFIRM. Grantees asserted `telvyn_finance,
    telvyn_ledger_fn`.
  - **45 `20261204140000_bank_recon_readers_jit_off`:** `ALTER FUNCTION … SET jit = off` on all nine
    readers. With 15,072 bank transactions the summary took 4.67 s, 4.38 s of it JIT compilation; without
    JIT 0.58 s. Body, owner and ACL unchanged (asserted).
  - **46 `20261204150000_bank_recon_statement_row_limit`:** `bank_recon_import` re-created with the row
    bound 1–2,000 (was 5,000); everything else byte-for-byte migration 41. A 5,000-row import exceeded
    its 12 s transaction budget under full-suite load (ADR-0028 A9). Owner, hardening and ACL asserted.
  - **47 `20261204160000_bank_recon_account_read`:** new reader `bank_recon_account_read(actor, tenant,
    account)` (one account by id; the list stays bounded at 200), `jit = off`, EXECUTE `telvyn_app` only
    (asserted). With 241 accounts the API's by-id lookup through the list answered 404 (ADR-0028 A10).
- **Drift / privilege:** `BANK_RECON_DRIFT_OK` (definers, no ledger writes, PLATFORM reads, guards,
  deferred `RC090`, uniqueness, `FA006` superset, policies, ACLs and — since migration 43 — the pinned
  bank-state rule inlined in both readers; since 44 the evidence-producer segregation in propose /
  decide; since 45 `jit=off` on every reader; since the acceptance closure, `jit=off` on no function outside the
  ten readers — negative control in acceptance §4H). The `telvyn_app` / `telvyn_finance` EXECUTE allowlists list
  the ten readers and ten writers. `PRIV_CHECK_BANK_RECON_OK`: the runtime role cannot touch the tables,
  writers or helpers, and reads refuse unauthorized actors.
- **Rollback:** previous release plus a forward migration revoking EXECUTE (ADR-0028 R16). Imported
  evidence is never deleted.
- **Replay evidence (2026-12-03):** a fresh scratch database (`telvyn_trust_scratch_21`) migrated from
  empty to 45 migrations with seed: drift 18 / 18 `_OK`, privilege 5 / 5 `_OK`; the checksums of all 45
  migrations match `verify-clean` (0 mismatch, 0 database-only). Migrations 43–45 were each dry-run in a
  rolled-back transaction on scratch 20 before being applied to `verify-clean`.

## 13-3F WS-A financial hardening — migrations 48–53 (2026-12-08; not deployed)

- **New NOLOGIN owners** (created by `scripts/db/trust-roles-bootstrap.sql`, never by a migration; unelevated,
  NOINHERIT, no membership; `telvyn_migrator` gets `SET TRUE, INHERIT FALSE` only inside the
  `ledger-migration-pre/post.sql` window): `telvyn_recon_fn` (reconciliation definers) and
  `telvyn_identity_fn` (email-verification definers).
- **48 `20261210000000_recon_owner_role`:** the 21 reconciliation definers are dropped as `telvyn_ledger_fn`
  and re-created byte-for-byte as `telvyn_recon_fn` (md5 of each body asserted); `telvyn_recon_fn` gets
  INSERT / UPDATE on the five reconciliation tables, INSERT on `FinancialAuditEvent`, column SELECT elsewhere;
  `telvyn_ledger_fn` loses every privilege on the reconciliation tables; FA006 split per owner.
- **49 `20261210000100_bank_recon_account_search`:** reader `billing.bank_recon_accounts_search(actor,
  tenant, query, currency, status, cursor, limit)`: `financial_read_authorize` (limit 1–101), optional query
  1–64 safe characters matched with `strpos` on label or hint, currency / status filters (RD002 otherwise),
  keyset `id < cursor ORDER BY id DESC`; STABLE, `jit = off`, owner `telvyn_recon_fn`, EXECUTE `telvyn_app`
  only.
- **50 `20261210000200_financial_audit_content_binding`:** FA008 operation allow-list for `telvyn_finance`
  ALLOWED rows; FA009 deferred constraint trigger `billing.financial_audit_content_bound` (SECURITY DEFINER,
  owner `telvyn_ledger_fn`) binding ALLOWED provision / transition / mint rows to their change.
- **51 `20261210000300_financial_audit_allowlist_scope`:** the allow-list becomes
  `billing.financial_audit_operation_allowlist()` firing after the writer guard and FA006, adds the reserved
  `test_only.` namespace (RR-2-AUD-TESTOP) and drops its duplicate network-field rule (the existing CHECK
  keeps refusing `ipAddress` / `userAgent` with 23514).
- **52 `20261210000400_bank_recon_import_item_locks`:** `bank_recon_import` re-created (as `telvyn_recon_fn`)
  to take `bank:<id>` item locks for its identity conflicts through `billing.bank_recon_lock`.
- **53 `20261210000500_email_verification_binding`:** invoker trigger `user_email_verification_guard`
  (BEFORE INSERT OR UPDATE on `User`, owner `telvyn_migrator`: an email change clears `emailVerifiedAt`;
  EV001 for any other writer of a non-NULL value); definer trigger `user_email_change_tokens` (AFTER UPDATE
  OF `email`: open VERIFY_EMAIL tokens marked used); definer `billing.email_verification_confirm(text) →
  uuid` (EXECUTE `telvyn_app` only; EV002 / EV003). `telvyn_identity_fn` holds only SELECT on `User` (`id`,
  `deletedAt`, `emailVerifiedAt`), UPDATE (`emailVerifiedAt`, `updatedAt`), and the `EmailToken` verification
  columns (UPDATE `usedAt` only). `telvyn_app` loses UPDATE on `User.emailVerifiedAt` (also removed from
  `ci-bootstrap-grants.sql`).
- **54 `20261214090000_fraud_hold_currency_fingerprint` (Wave 2 fraud remediation, F-BC-05/07/08):**
  `SpendReservation.currency` loses its `USD` default and becomes nullable (NULL = no spend limit determined a
  currency); new nullable `requestFingerprint` (CHECK lowercase 64-hex SHA-256, added `NOT VALID` — every
  pre-existing row is NULL) and `admittedAt`. Additive / relaxing only; existing rows unchanged. Table-level
  `telvyn_app` grants cover the new columns. Rollback limitation: once holds with NULL currency exist,
  `currency` cannot be made NOT NULL again without deciding a value for them.
- **Temporary capabilities:** migrations that create definers grant `CREATE ON SCHEMA billing` to the owner,
  `SET LOCAL ROLE` to it, then revoke and assert inside the same migration.
- **Error codes:** FA008, FA009, EV001, EV002, EV003 (new); RD001 / RD002 reused by the search.
- **Drift / privilege:** `RECON_OWNER_DRIFT_OK`, `AUDIT_CONTENT_DRIFT_OK`, `EMAIL_VERIFY_DRIFT_OK` (21 blocks in
  all) and the TB-R2 allow-list line for `billing.email_verification_confirm(text)`; `PRIV_CHECK_EMAIL_VERIFY_OK`,
  the search refusal and the `SET ROLE telvyn_recon_fn` denial in the privilege check.
- **Rollback:** forward migration only; no existing migration or checksum edited.
- **Evidence (EXECUTED 2026-12-08, `ws-a`):** 53/53 checksums equal the LF blobs, 0 rolled back; drift 21/21;
  privilege 6 OK; `20261210000500` applied first time through `ws-env migrate`.

## Funding correction non-posting prerequisites — migration 55 (Step 13 WS-A, 2026-12-15; INERT; not deployed)

`20261216000000_funding_correction_nonposting_prereqs` (PR #72). Basis:
ADR-0029 (Proposed; owner decisions D1 and D7 of 2026-12-14; D3, D6, D8–D10, D12 recorded 2026-12-19; D11 open) and, per PR #67 (merged; Proposed except E4), the ADR-0028
amendment "Non-posting prerequisites" N2, N3, N5 and N6. **Nothing here can post, reverse, refund or move
money**; no table, row, catalogue operation, permission or runtime grant is added.

- **N2 — one reversal per original (D1):** `LedgerTransaction_reversalOfId_one_reversal_key`, UNIQUE on
  `"reversalOfId"` WHERE `"reversalOfId" IS NOT NULL`. Created only after a pre-check that no original
  already has two reversals (the migration refuses and changes nothing otherwise).
  - **Lock:** the build takes a SHARE lock on `LedgerTransaction`, which blocks postings for its duration.
    The migration sets `lock_timeout = '5s'`, so on a busy table it fails fast (SQLSTATE 55P03) instead of
    queueing postings behind it. On a large or busy table, drain posting traffic first (stop funding
    approvals; `docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md`), then mark the failed attempt and retry:
    `pnpm --filter @telvyn/api exec prisma migrate resolve --rolled-back 20261216000000_funding_correction_nonposting_prereqs`
    followed by `pnpm --filter @telvyn/api exec prisma migrate deploy` (inside the
    `scripts/db/ledger-migration-pre.sql` / `-post.sql` window). The migration is transactional; a failed
    attempt leaves no partial object.
- **N3 / N5 helpers** (schema `billing`; owner `telvyn_ledger_fn`; SECURITY INVOKER; pinned `search_path`;
  return `void` and raise; EXECUTE = owner + `telvyn_migrator` only; **no caller**):

  | Function | Volatility | Checks | Codes |
  |---|---|---|---|
  | `funding_reversal_original_check(original uuid, tenant uuid, billing_account uuid, currency "Currency")` | STABLE | Structural eligibility only. The original must be owned by the tenant (checked first; absent and another tenant's both give FV002, so there is no cross-tenant oracle), not a reversal, a `prepaid.funding.manual` posting, not already reversed, in the currency, posted by an APPROVED funding request of that billing account, with exactly the two mirrorable legs (`cash_clearing:<CUR>` +A, `customer_funds:<account>` −A). No window, status, reconciliation or evidence policy (N3b; blocked on Q12.2, Q3.5, Q6.3). Not a lock: the N2 index is the concurrency guarantee. | FV001 FV002 FV003 FV004 FV005 FV006 FV008 FV009 FV010 |
  | `funding_reversal_sod_check(original uuid, maker uuid, checker uuid)` | STABLE | No self-approval; the funding's requester or approver may not approve its reversal (D7). The maker is not restricted. | FV001 FV008 FV020 FV021 |
  | `refund_sod_check(maker uuid, checker uuid, destination_changers uuid[])` | IMMUTABLE | No self-approval; a user who changed the payout destination may not approve. | RF001 RF020 RF021 |
  | `refund_settlement_sod_check(importer uuid, maker uuid, checker uuid, refund_checker uuid)` | IMMUTABLE | No self-approval. (s1) The DEBIT-statement importer neither proposes nor decides. (s2) The refund approver is not the settlement checker. | RF001 RF020 RF022 RF023 |
  | `refund_destination_sod_check(dest_maker uuid, dest_checker uuid, refund_maker uuid, refund_checker uuid)` | IMMUTABLE | No self-approval. (s3) No destination-approval maker or checker is the refund maker or checker. | RF001 RF020 RF024 |

  `telvyn_ledger_fn` (the owner of the future calling definers) already holds SELECT on every column they
  read; the drift check asserts it.
- **N6 — confirmation-required purposes:** `billing.step_up_requires_confirmation(text)` (owner
  `telvyn_ledger_fn`, IMMUTABLE, EXECUTE `telvyn_authn`, `telvyn_ledger_fn`, `telvyn_migrator`,
  `telvyn_recon_fn` — unchanged) now returns true for `prepaid.funding.request`, `prepaid.funding.approve` and
  the four **provisional** purposes `prepaid.funding.reverse.request`, `prepaid.funding.reverse.approve`,
  `prepaid.refund.request`, `prepaid.refund.approve` (names pending owner confirmation of the ADR-0029 V1
  naming). A `StepUpGrant` for them therefore needs a same-transaction confirmation (SG005). They are not public
  step-up purposes (the API refuses them); the core digest schemas are in
  `apps/api/src/billing/funding-correction.contract.ts`, without the reason / evidence fields (Q12.2 mapping open).
- **Not implemented:** N1 `refund_payable:<CUR>` (D11), N3b, N4 (permission names only in Proposed ADR text),
  N4b, N7–N11, the FA006 extension, any posting.
- **Drift / privilege:** `FUNDING_CORRECTION_PREREQ_DRIFT_OK` (22 blocks in all) and
  `PRIV_CHECK_FUNDING_CORRECTION_OK`. The drift block pins the "no caller" and "no reversal / refund operation
  or permission" state; the posting slice must update those pins.
- **Rollback** (previous release + a forward migration; never edit or delete an applied migration).
  1. **Prove that the new purposes were never used (L4).** Run as the bootstrap admin on the target. Both
     counts must be 0. Otherwise stop: restoring the two-purpose set would leave confirmation rows that
     violate `StepUpConfirmation_purpose_chk`, and grants whose binding was confirmed under the six-purpose rule.
     ```sql
     SELECT count(*) AS confirmations FROM public."StepUpConfirmation"
      WHERE "purpose" IN ('prepaid.funding.reverse.request', 'prepaid.funding.reverse.approve',
                          'prepaid.refund.request', 'prepaid.refund.approve');
     SELECT count(*) AS grants FROM public."StepUpGrant"
      WHERE "purpose" IN ('prepaid.funding.reverse.request', 'prepaid.funding.reverse.approve',
                          'prepaid.refund.request', 'prepaid.refund.approve');
     ```
  2. **Confirm that nothing depends on the objects.** No posting slice is merged, and the drift "no caller" pin
     still holds.
  3. **Write a new allocated migration** (`scripts/launch/migration.ps1 -Action allocate`) with this body. It
     runs inside the migration window, re-asserts step 1 itself, and in the same release removes the
     `FUNDING_CORRECTION_PREREQ_DRIFT_OK` and `PRIV_CHECK_FUNDING_CORRECTION_OK` blocks:
     ```sql
     DO $$
     BEGIN
       IF EXISTS (SELECT 1 FROM public."StepUpConfirmation" WHERE "purpose" IN ('prepaid.funding.reverse.request',
                    'prepaid.funding.reverse.approve', 'prepaid.refund.request', 'prepaid.refund.approve'))
          OR EXISTS (SELECT 1 FROM public."StepUpGrant" WHERE "purpose" IN ('prepaid.funding.reverse.request',
                    'prepaid.funding.reverse.approve', 'prepaid.refund.request', 'prepaid.refund.approve')) THEN
         RAISE EXCEPTION 'reversal / refund step-up purposes are in use; rollback refused';
       END IF;
     END
     $$;
     SET LOCAL lock_timeout = '5s';
     DROP INDEX public."LedgerTransaction_reversalOfId_one_reversal_key";
     GRANT CREATE ON SCHEMA "billing" TO telvyn_ledger_fn;
     SET LOCAL ROLE telvyn_ledger_fn;
     DROP FUNCTION "billing"."funding_reversal_original_check"(uuid, uuid, uuid, public."Currency");
     DROP FUNCTION "billing"."funding_reversal_sod_check"(uuid, uuid, uuid);
     DROP FUNCTION "billing"."refund_sod_check"(uuid, uuid, uuid[]);
     DROP FUNCTION "billing"."refund_settlement_sod_check"(uuid, uuid, uuid, uuid);
     DROP FUNCTION "billing"."refund_destination_sod_check"(uuid, uuid, uuid, uuid);
     CREATE OR REPLACE FUNCTION "billing"."step_up_requires_confirmation"(p_purpose text)
       RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
       SELECT coalesce(p_purpose IN ('prepaid.funding.request', 'prepaid.funding.approve'), false)
     $fn$;
     RESET ROLE;
     REVOKE CREATE ON SCHEMA "billing" FROM telvyn_ledger_fn;
     ```
     The `CREATE OR REPLACE` keeps the function's owner and EXECUTE grantees. No data is touched: reversal links
     (none exist) stay valid without the index.
- **Evidence:** CI only (EXECUTED in GitHub Actions on an ephemeral PostgreSQL 18; see PR #72 for the run ids).
  The migration was applied nowhere else.

## Customer tariff foundation — migration 56 (Step 14 slice 3, 2026-12-20; INERT, VALUE-FREE; not deployed)

`20261216000100_customer_tariff_foundation`. Basis: ADR-0033 §4 (Proposed; owner decisions 2026-12-19 Q13
"accept the customer tariff foundation architecture, versioned and effective-dated. Commercial values remain
unapproved." and Q14 "no silent default and no zero-cost fallback"); design
`docs/telecom/CUSTOMER-SELL-TARIFF-FOUNDATION.md` §3–§5. **No row, price, currency choice, increment, minimum,
rounding mode or time basis is created or chosen**; every §9 parameter stays PENDING VALUE. No API, permission,
FinancialOperation, runtime grant or code path reads or writes these tables.

| Table | Owner / scope | Key rules |
|---|---|---|
| `RatingPolicy` | platform | `versionNo` unique > 0; parameters (`minimumBilledSeconds` ≥ 0, `initialIncrementSeconds` / `subsequentIncrementSeconds` > 0, `subSecondMode` / `residualMicrosMode` identifier-shaped only, `chargeUnanswered`, `chargeFailedAfterAnswer`, `ratingTimeBasis` `ANSWERED_AT`\|`INVITED_AT`) all NULL-able in DRAFT; publish refused while any is NULL (CHECK) |
| `Tariff` | platform | one `Currency` (no default; immutable); live name unique ignoring case; `ACTIVE` → `RETIRED` (terminal) |
| `TariffVersion` | platform | `(tariffId, currency)` composite FK; `versionNo` unique per tariff; `effectiveFrom`; publish needs a PUBLISHED `RatingPolicy`, `effectiveFrom ≥ now()` and an approver ≠ author; no two non-DRAFT versions of a tariff share `effectiveFrom` |
| `TariffRate` | platform | `(versionId, currency)` composite FK (currency-tagged); `direction` `OUTBOUND`\|`INBOUND`; `matchPrefix` `^[0-9]{1,15}$`; `ratePerMinuteMicros` BIGINT ≥ 0, optional `connectFeeMicros` ≥ 0; one live row per (version, direction, prefix); replaced (soft delete with `deletedByUserId` + insert), never edited |
| `TariffAssignment` | tenant (`tenantId`) | `(billingAccountId, tenantId)` composite FK to `BillingAccount`; `[effectiveFrom, effectiveTo)`, `effectiveTo > effectiveFrom`; non-overlapping per billing account; in `TENANT_SCOPED_MODELS` |

- **Lifecycle** (versions and policies): created only as a live `DRAFT` whose `lastEditorUserId` is its author;
  `DRAFT → PUBLISHED → RETIRED`; `publishedAt` / `retiredAt` stamped by the database (`clock_timestamp()`);
  immutable once PUBLISHED. Soft delete only (`deletedAt`, DRAFT rows only for versions / policies); hard
  `DELETE` is refused on all five tables. A tariff with published history or a live assignment cannot be deleted.
- **Maker-checker (TR018, CHECK as backstop):** the approver is neither the author nor the last editor, and for a
  version neither created nor soft-deleted ANY of its rates, live or deleted. Rates are replaced, never edited:
  the only rate UPDATE is the soft delete, which must set `deletedByUserId` (CHECK `(deletedAt IS NULL) =
  (deletedByUserId IS NULL)`); `editorUserId` is immutable. So the rate rows hold every rate change by user, and
  the acting user (creator or deleter) also becomes the version's `lastEditorUserId`. The publishing UPDATE may
  change only `status` and `approverUserId` (TR013), so the approver approves exactly what is stored.
  *Known limit:* a DRAFT policy's parameters and a DRAFT version's `effectiveFrom` / `ratingPolicyId` are single
  rows; only their author and last editor are recorded, not intermediate editors. The tariff management slice's
  per-edit financial audit events are to close this (owner / follow-up item).
- **Publish** also needs at least one live rate (TR016) and `effectiveFrom ≥ clock_timestamp()` (TR006).
- **Retirement (Proposed, owner to confirm):** resolution takes the PUBLISHED version with the greatest
  `effectiveFrom ≤ t`, so withdrawing a version in effect would silently revert to an older price. Only a version
  whose `effectiveFrom` is still in the future may be RETIRED (TR015); a version in effect is superseded by
  publishing a newer one.
- **Assignment history (TR014):** `effectiveFrom ≥ clock_timestamp()` at insert; `effectiveTo` is never set to,
  or moved from, the past; an assignment that has taken effect is ended with `effectiveTo`, never soft-deleted.
  A CLOSED billing account gets no new assignment and no extension (a later `effectiveTo`, or removing it) (TR017);
  ending or shortening stays possible; CLOSING stays assignable (owner question).
- **Concurrency (write skew):** every guard that depends on a parent row reads it `FOR SHARE` (tariff, rating
  policy, billing account) or `FOR NO KEY UPDATE` (the version, from the rate guard); the parent's retire /
  soft delete / publish / close UPDATE takes a conflicting row lock, so the later transaction waits and sees the
  committed state. The future writers therefore need UPDATE privilege on the parents they lock. Every guarded
  write (tariff retire / soft delete, version insert / edit / publish / retire, rate insert / soft delete,
  assignment writes) is refused under REPEATABLE READ (TR010): its snapshot cannot see a row a concurrent writer
  committed later, so a parent / child check could pass on stale data. READ COMMITTED re-reads after each lock
  wait; SERIALIZABLE is covered by SSI. `RatingPolicy` writes are not refused: their rules are row-local CHECKs.
- **Money:** a NULL `connectFeeMicros` means "not set" and must never be read as 0 — the rater refuses it.
- **Non-overlap:** an `EXCLUDE` constraint on `(uuid =, range &&)` needs the `btree_gist` extension, which is not
  installed (infrastructure decision). The `TariffAssignment` guard instead takes a transaction advisory lock per
  billing account and checks committed rows (READ COMMITTED; SERIALIZABLE is covered by SSI); writes under
  REPEATABLE READ are refused (TR010).
- **Guards:** `billing.rating_policy_guard`, `tariff_guard`, `tariff_version_guard`, `tariff_rate_guard`,
  `tariff_assignment_guard` — SECURITY INVOKER triggers (BEFORE INSERT OR UPDATE OR DELETE), and
  `billing.tariff_truncate_guard` (BEFORE TRUNCATE FOR EACH STATEMENT on all five tables), pinned
  `search_path`, no PUBLIC EXECUTE. Codes: TR001 initial state, TR002 identity immutable, TR003 frozen row,
  TR004 transition, TR005 policy not published, TR006 publish in the past, TR007 rate outside a live DRAFT,
  TR008 hard delete, TR009 overlap, TR010 REPEATABLE READ, TR011 tariff retired / deleted, TR012 tariff delete
  refused, TR013 publishing UPDATE changed content, TR014 assignment history, TR015 retiring a version in effect,
  TR016 no live rate at publish, TR017 CLOSED billing account, TR018 approver authored / edited, TR019 TRUNCATE.
  The migration sets `lock_timeout = '5s'`.
- **TRUNCATE (TR019):** refused for every role, the owner included (BL011 / FA003 pattern). Single test-only
  exception, following the FG095 precedent: the admin-set DATABASE setting `telvyn.e2e_instance` (read from
  `pg_db_role_setting`, never from the session; only approved disposable E2E instances carry it) AND the
  opt-in setting `telvyn.tariff_e2e_cleanup = 'on'`. The tests set it with `SET LOCAL` (transaction-local), but
  a session-level `SET` satisfies the guard too: the opt-in is a guard against accidents, and the
  admin-set database marker is the real gate (wording corrected 2026-12-22, Low carried from #83). Runtime
  identities have no TRUNCATE privilege at all. No trigger is ever disabled.
- **Privileges:** tables owned by `telvyn_migrator`; no grant to any runtime identity (`telvyn_app`, `telvyn_authn`,
  `telvyn_finance` revoked; excluded from the grant scripts' generic loop). Since migration 57 (slice 4, below)
  the definer owner `telvyn_ledger_fn` holds column-level SELECT on the columns the estimate resolver reads. Only `id`, `status`, `createdAt`,
  `updatedAt` have column defaults.
- **Drift / privilege:** `TARIFF_FOUNDATION_DRIFT_OK` pins owner-only ACLs, **no rows**, no value-implying
  default, the guards, CHECKs and partial unique indexes, and "no tariff permission / operation", and
  the TRUNCATE guard (session marker never read); `PRIV_CHECK_TARIFF_FOUNDATION_OK` proves 42501 for every
  runtime read / write / TRUNCATE. The tariff management and
  estimate slices (RESERVATION-RENEWAL-DESIGN §12 slices 4+) must update these pins.
- **Tests:** `apps/api/test/tariff-foundation.e2e.test.ts`. Lifecycle tests roll back every write; five
  two-connection race tests and the REPEATABLE READ matrix commit fixtures, and their rows are removed by a
  TRUNCATE of the five tables (through the TR019 E2E path) that runs only after proving every row was created
  by the run's users, so the tables are empty afterwards.
- **Rollback:** previous release + a forward migration that drops the five tables, the six guard functions and
  the four enums (`TariffLifecycleStatus`, `TariffStatus`, `TariffDirection`, `RatingTimeBasis`) after proving
  they hold no rows, and removes the two check blocks in the same release.

## Rating admission estimate reader — migration 57 (Step 14 slice 4, 2026-12-22; VALUE-FREE; not deployed)

Migration `20261216000200_rating_admission_estimate_reader` (ws-a block; runs as `telvyn_migrator` inside the
migration window, `scripts/db/ledger-migration-pre.sql`). Owner basis ADR-0033 Q2 / Q14; authorization
2026-12-22 "Authorize, default-off". Inserts nothing; chooses no value.

- **`billing.rating_admission_resolve(p_tenant_id uuid, p_destination_digits text, p_direction "TariffDirection")`**
  — `LANGUAGE plpgsql STABLE SECURITY DEFINER`, owner `telvyn_ledger_fn`, `search_path = pg_catalog, pg_temp`
  (no `jit` setting: R15 keeps `jit=off` for the reconciliation readers only). Resolves at the database's own
  transaction time (`now()`): the tenant's **single** ACTIVE default billing account (a default is unique per
  tenant and currency, so a multi-currency tenant has several and none is chosen — OD-C10) → the live
  assignment whose `[effectiveFrom, effectiveTo)` contains t → the tariff (ACTIVE, not deleted) → the
  PUBLISHED, live version with the greatest `effectiveFrom ≤ t` (DRAFT, RETIRED and future versions never
  price a call) → its rating policy (status and increment columns as data) → the longest live rate prefix of
  the destination for the direction (every prefix of the digits is probed through
  `TariffRate_versionId_direction_matchPrefix_live_key`; exact = longest). Returns exactly one row, NULL from
  the first missing link on; it decides nothing. As a STABLE function, every query reads the caller's
  statement snapshot. Input errors: `RA001` (tenant / direction NULL), `RA002` (destination not 1–15 digits).
- **Privileges:** EXECUTE `telvyn_app` only (`telvyn_authn`, `telvyn_finance`, PUBLIC: none). The owner gets
  column-level SELECT only on: `TariffAssignment` (id, tenantId, billingAccountId, tariffId, effectiveFrom,
  effectiveTo, deletedAt), `Tariff` (id, currency, status, deletedAt), `TariffVersion` (id, tariffId, status,
  effectiveFrom, ratingPolicyId, deletedAt), `RatingPolicy` (id, status, minimumBilledSeconds,
  initialIncrementSeconds, subsequentIncrementSeconds, deletedAt), `TariffRate` (versionId, direction,
  matchPrefix, ratePerMinuteMicros, connectFeeMicros, deletedAt) — no author / editor / approver column, no
  write. Its existing `BillingAccount` column reads are reused unchanged. No runtime identity gains any
  tariff-table privilege (still 42501).
- **Drift / privilege:** `RATING_ADMISSION_DRIFT_OK` pins the definer shape (owner, STABLE, pinned path only),
  its resolution rules, read-only body, EXECUTE grantees, the exact owner column sets and "no runtime
  privilege on a tariff table"; it is on the TB-R2 `telvyn_app` allow-list. `TARIFF_FOUNDATION_DRIFT_OK` now
  admits column-level SELECT by `telvyn_ledger_fn` and nothing else (the "no rows" pin is unchanged).
  `PRIV_CHECK_RATING_ADMISSION_OK` (as `telvyn_app`): may execute, resolves nothing for an unknown tenant,
  validates input, cannot `SET ROLE telvyn_ledger_fn`.
- **Consumer:** `RatingAdmissionService` (`apps/api/src/rating/`), only when `RATING_ADMISSION_MODE` is
  `shadow` or `enforce` (default `off`: never called). It calls the function in one READ ONLY transaction with
  `SET LOCAL statement_timeout`, a bounded pool wait and an outer cleared-timer ceiling, all
  `RATING_RESOLVE_TIMEOUT_MS` (an engineering default of 1 000 ms, not a commercial value); a timeout, error or
  malformed row is `estimate_unavailable / store_unavailable`. See `docs/SECURITY.md` and `docs/RUNBOOK.md`.
- **Carried forward (AGENT-12 Low-3, accepted for this slice):** the definer reuses the shared NOLOGIN owner
  `telvyn_ledger_fn` and takes the tenant id as an argument bound by the server-side `TenantContext`, exactly
  like the existing `billing_account_*` definers; nothing in the database binds the argument to the caller.
  Follow-up: a dedicated NOLOGIN `telvyn_rating_fn` owner, and session-context binding of the tenant once
  ADR-0030 RLS lands.
- **Rollback:** previous release + a forward migration that drops the function and revokes the column grants
  (nothing references either; no data).
