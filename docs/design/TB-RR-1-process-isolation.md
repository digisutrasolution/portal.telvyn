# TB-RR-1 — Process isolation of authentication trust and financial execution

- Status: **SUPERSEDED (2026-12-01) by ADR-0025** (`docs/ADR/0025-process-isolation.md`), which records
  the implemented design. Kept unchanged below as the historical proposal; where it differs, ADR-0025 wins.
- Original status: PROPOSED — design and plan only (Phase 13-3B). Mandatory before commercial activation
  (ADR-0023 RR-1, ADR-0024 G9).
- Scope: the API, authentication-trust and financial-execution paths; the database
  identities `telvyn_app`, `telvyn_authn`, `telvyn_finance`; the TOTP encryption key.

## 1. Problem

Today one API process holds all three database credentials and the TOTP encryption
key. ADR-0023 made each **database identity** least-privilege, and ADR-0024 made
financial authority need two humans. But anyone who executes code inside that process
holds every identity at once:

- authn: can verify or mint step-up grants and change MFA state for anyone;
- finance: can consume a live grant and execute financial and governance functions;
- app: can write sessions and memberships.

Database privileges cannot separate code that shares one address space.

**Separate containers alone do not fix this.** If the API container still holds the
other services' credentials, or can tell them "do X for user Y" without proof that user
Y asked, a compromised API is still a confused deputy for the whole system. Isolation
only helps when each process holds only its own secrets **and** independently verifies
an end-to-end proof of the human actor and the exact operation.

## 2. Target topology

```
 browser ──TLS──▶ edge ──▶ api (telvyn_app creds only)
                              │ mTLS + signed request (service identity: api)
              ┌───────────────┴──────────────────┐
              ▼                                  ▼
   authn-svc (telvyn_authn creds,       finance-svc (telvyn_finance creds;
   TOTP key via KMS decrypt;            no TOTP key, no authn creds;
   issues actor-bound attestations)     verifies authn attestations)
              │                                  │
              └──────────── PostgreSQL ──────────┘
   (each service's own pg role; network policy: api cannot reach finance-svc's DB role,
    and the DB rejects telvyn_authn / telvyn_finance from the api subnet by pg_hba)
```

- **api**: HTTP surface, sessions, tenancy, all non-financial work. Holds only
  `telvyn_app`. Never sees the TOTP key, the authn or finance passwords, or a signing
  key that the finance service trusts for actor proof.
- **authn-svc**: the only holder of `telvyn_authn` and of TOTP decryption (KMS). Verifies
  TOTP, mints StepUpGrants, and returns a short-lived **actor attestation**: a signed
  token naming `{userId, sessionId, tenantId, purpose, operationDigest, grantId, nonce,
  exp ≤ 300 s}`, signed with a key that only authn-svc holds (KMS asymmetric signing).
- **finance-svc**: the only holder of `telvyn_finance`. It executes a financial or
  governance operation only when given an authn attestation whose `operationDigest`
  equals the digest of the exact request it is about to execute. It verifies the
  signature with the public key, checks `exp`, and records the `nonce` and `grantId`
  as single-use. It then consumes the grant in the same database transaction (existing
  FG003 / BP003 / BL003 / LG040 checks).

## 3. Required properties

| # | Property | Mechanism |
|---|---|---|
| P1 | Independent secrets | One secret set per service, from the secret manager, mounted only into that service; per-service KMS key policy; no shared `.env`. |
| P2 | Authenticated internal interfaces | mTLS with per-service certificates (SPIFFE-style identities), plus request signing; finance-svc accepts calls from api only, and authn-svc from api only. |
| P3 | End-to-end actor/operation authorization | Actor attestation bound to user, session, tenant, purpose **and** a canonical digest of the operation; finance-svc recomputes the digest. |
| P4 | Confused-deputy protection | finance-svc trusts **no** actor field from api, only the authn attestation and the database re-checks. A compromised api can replay only operations that a human approved, for that human, within 300 s, once. |
| P5 | MFA key isolation | TOTP secrets are encrypted with a KMS data key that only authn-svc may decrypt. **Feasibility:** AWS KMS / GCP KMS / Vault Transit all support this; the cost is one KMS call per verification (cacheable for a few seconds per user). An HSM is optional; KMS meets P5. |
| P6 | Network restrictions | Default-deny network policy; pg_hba binds each role to its service subnet; no egress from finance-svc except PostgreSQL and KMS public-key fetch. |
| P7 | Replay prevention | Attestation `nonce` and `grantId` single-use (unique table plus the existing grant consumption); `exp` ≤ 300 s; clock-skew bound 5 s. |
| P8 | Service identity and rotation | Certificates rotated ≤ 24 h automatically; DB passwords rotated through the secret manager with dual-password overlap; signing key rotated with `kid` and a two-key verification window. |
| P9 | Failure handling | Fail closed: if authn-svc or KMS is unavailable, no financial or governance action proceeds; api degrades only the financial routes (503 + `Retry-After`). Bounded idempotent retries on network failures only, never on authorization failures. |
| P10 | Pool budget | Today: 3 pools in one process (OPS-POOL-001). Target: api `telvyn_app` pool N; authn-svc 5; finance-svc 10. Document the PostgreSQL `max_connections` budget per replica count before rollout. |

## 4. Residual-risk assessment

- **RR-2** (finance consumes a live grant; writes chosen audit rows): **reduced, not
  removed**. With P3/P4, finance-svc needs a signed attestation whose digest matches
  the exact operation, so it can no longer redirect a grant to a different operation.
  A compromised finance-svc process can still act within one valid attestation, and it
  can still write audit rows (an append-only external audit sink is follow-up work).
- **RR-3** (authn mints grants / changes MFA for anyone): **reduced to the authn-svc
  boundary**. A compromised api can no longer mint grants or read TOTP secrets. A
  compromised authn-svc can still mint attestations; mitigations are KMS audit logs,
  rate limits per user and alerts on MFA-state changes.
- **RR-4** (api impersonates users for non-financial purposes): **unchanged for
  non-financial actions**. Financial impact is already removed by ADR-0024: suspension
  auto-revokes and re-activation does not restore authority, and actor proof comes from
  authn-svc.

## 5. Migration plan (each step owner-authorized, reversible)

1. Extract authn-svc behind a feature flag (dual-run: the api keeps verifying in-process,
   with shadow calls to authn-svc and comparison only).
2. Move the TOTP key to KMS envelope encryption. This needs a re-encryption migration
   with a rollback window during which both keys can decrypt.
3. Introduce attestations and make finance-svc the only `telvyn_finance` holder. Remove
   `FINANCE_DATABASE_URL` and `AUTHN_DATABASE_URL` from the api deployment.
4. Network policy and pg_hba lock-down; rotate all three DB passwords.
5. **Rollback**: re-enable the in-process path via the flag, and re-issue the api's
   previous credentials from the secret manager (kept sealed). Schema changes are
   additive only (nonce table), so no data rollback is needed.

## 6. Threat-model acceptance tests (must pass before activation)

- T1: the api container has no authn or finance credentials and no TOTP key (secret
  inventory scan).
- T2: a finance-svc call without an attestation, or with a forged, expired, replayed or
  other-operation attestation, is refused, with no database side effects.
- T3: a compromised-api simulation (arbitrary calls with valid mTLS) cannot complete a
  governance approval or a posting without two real TOTP proofs.
- T4: the authn-svc KMS key policy denies decryption to every other principal (cloud
  policy simulation).
- T5: pg_hba refuses `telvyn_finance` and `telvyn_authn` from the api network.
- T6: on authn-svc / KMS outage, financial routes fail closed (503); non-financial
  routes stay available.
- T7: rotation drills (certificates, DB passwords, signing key) complete without
  downtime and without widening privileges (drift + privilege checks re-run).
