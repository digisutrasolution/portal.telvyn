# Backup and recovery design — Telvyn DID Portal PROMAX

> Status: **PROPOSED** (WS-F, companion to ADR-0031 Proposed). Refines `docs/DISASTER_RECOVERY.md`
> (which remains the summary). No backup exists because no production system exists. Targets need
> owner sign-off (OD-H5).

## 1. What must be recoverable

| Asset | Authority | Recovery source |
|---|---|---|
| PostgreSQL (tenants, users, DIDs, routing, **ledger**, audit, reconciliation evidence) | **authoritative** | base backups + continuous WAL (PITR) |
| Redis (sessions, rate-limit counters, caches) | non-authoritative | none — rebuilt empty; users sign in again |
| Secrets (DB passwords, JWT, encryption keys, Ed25519 pairs, TOTP key) | authoritative | the environment's secret manager, with its own versioning / backup; **loss of `MFA_ENCRYPTION_KEY` makes every TOTP secret unrecoverable** and of `APP_ENCRYPTION_KEY` every telecom credential |
| Images | reproducible | registry (by digest) + rebuild from the commit |
| Configuration / infrastructure | reproducible | repository + IaC (after ADR-0031) |
| External evidence (bank statements, carrier CDRs, invoices) | external | the bank / carrier — used for post-recovery reconciliation |

## 2. Objectives (proposal)

| Metric | Production | Staging |
|---|---|---|
| **RPO** (max committed data lost) | **≤ 5 min** (continuous WAL archiving, `archive_timeout` ≤ 60 s; tightens the earlier ≤ 15 min proposal in `DISASTER_RECOVERY.md`) | ≤ 24 h |
| **RTO** (service restored) | **≤ 4 h** for full loss; ≤ 30 min for an HA failover | best effort |
| PITR window | ≥ 7 days (proposal 14) | 3 days |
| Base backups | daily; retained 35 days; monthly retained 12 months | daily, 7 days |
| Off-site copy | a second region/provider-account, write-once (object lock), encrypted | not required |

Financial-records retention obligations (statutory years) are **UNKNOWN** per market and may extend
retention of archived copies; they are not a substitute for PITR.

## 3. Backup design

- **Continuous archiving:** WAL shipped to versioned, encrypted object storage (managed PITR, or
  pgBackRest / WAL-G class tooling for self-run). Archive failures alert within 5 min.
- **Base backups** daily; each backup records start/stop LSN and the migration count at that time.
- **Encryption:** at rest by the storage; backup encryption keys held in the secret manager,
  separate from the database credentials; the backup writer can write but **cannot delete** (object
  lock / retention lock); deletion needs a separate, owner-held role.
- **Access:** only a dedicated recovery role reads backups; runtime identities (`telvyn_app`,
  `telvyn_authn`, `telvyn_finance`) have no access to backup storage.
- **Secrets backup:** secret-manager versioning on; an offline, owner-held escrow of the encryption
  keys (`MFA_ENCRYPTION_KEY`, `APP_ENCRYPTION_KEY`, backup encryption key) with a documented two-person
  recovery procedure. Never in Git, never in a ticket, never in memory files.

## 4. Recovery principles (ledger-safe)

The ledger is **append-only** and balances derive from it. Therefore:

1. **Never restore over newer financial transactions.** A database that accepted ledger postings,
   funding confirmations, reconciliation matches or audit rows after the chosen recovery point is
   **never** overwritten by a restore. Overwriting would silently erase real money movements and
   their audit trail.
2. **Restore to a side instance.** PITR always targets a **new, isolated instance** (no application
   connected, no network path from the runtime services, restricted to the recovery role). The live
   primary stays untouched while the side instance is examined.
3. **Forward-fix on the live primary.** Missing or corrupted *non-financial* rows are re-inserted or
   corrected from the side instance by a reviewed, audited script/migration. *Financial* corrections
   are made only through governed functions with full audit (compensating entries). **Until ADR-0029
   (reversal / refund accounting) is accepted, no compensating posting path exists:** the affected
   financial operation is frozen (catalogue row disabled) and the case goes to the owner.
4. **Reconcile.** After any recovery: run the ledger invariants (sum of debits = credits per
   transaction, balance derivation), compare against the side instance and external evidence (bank
   statements via the reconciliation module, carrier CDRs), and record every difference as a
   reconciliation exception — never "fix" a balance directly.
5. **Full replacement is the last resort** and only when the primary is **lost or unusable** (storage
   loss, unrecoverable corruption). Then: the owner declares the incident; PITR to the latest
   consistent point; every transaction after that point is treated as **lost-in-system** and
   re-established from external evidence through the normal governed paths (idempotency keys
   prevent double application); customers / finance are informed per the incident process.

## 5. Restore drills

| Drill | Frequency | Target | Pass criteria |
|---|---|---|---|
| D-1 PITR to a side instance at a random point within the window | monthly (production), weekly (staging) | new isolated instance | restore completes within RTO; migration count = expected; `ledger-drift-check.sql` and `ci-privilege-check.sql`-equivalent checks pass; ledger invariants hold; row counts of ledger/audit tables match the source at that LSN |
| D-2 Full-loss rehearsal (new cluster from base + WAL, roles re-created by bootstrap scripts, application pointed at it) | quarterly, **staging only** | staging | service up within RTO; smoke tests pass |
| D-3 Secret-recovery rehearsal (escrowed keys decrypt a test TOTP secret and a test telecom credential in an isolated instance) | semi-annually | isolated | decryption succeeds; no key printed |
| D-4 After every "schema epoch" (e.g. a new financial schema area) | on event | side instance | as D-1 |

Every drill produces a dated record (evidence labels, timings, counts) in the evidence store; a missed
drill fails release gate R4. **DR-DRILL-001 (open):** drill tooling and the record template are built
with the chosen platform (ADR-0031).

## 6. Scenario playbooks (summary — full runbooks follow the platform choice)

| Scenario | First action | Data path |
|---|---|---|
| Bad deploy, data fine | application rollback (previous digests) | none |
| Bad migration, data fine | stop; forward-fix migration; freeze affected financial operation if needed | none |
| Accidental/logical corruption of some rows | freeze affected operations; PITR **to side instance** just before the event | forward-fix from side instance; reconcile |
| Primary instance failure, replica healthy | HA failover (managed or manual) | none (RPO ≈ replication lag) |
| Primary + replicas lost | declare incident; owner decides | full replacement (§4 item 5) + external-evidence reconciliation |
| Secret lost | restore from secret-manager version / escrow | none |
| Credential compromised | rotate per `DEVOPS.md` "Credential and key rotation" | none |
| Redis lost | recreate empty | none |
