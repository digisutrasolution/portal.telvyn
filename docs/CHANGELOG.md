# CHANGELOG — Telvyn DID Portal PROMAX

All notable changes are documented here.
Format: Keep a Changelog; SemVer once releases begin.

## [Unreleased]

### Added
- 2026-12-22 — **feat(rating): server-computed admission estimate + no-tariff DENY behind a default-OFF
  switch (Step 14 slice 4; migration 57 `20261216000200_rating_admission_estimate_reader`; draft PR; not
  deployed).** Owner basis ADR-0033 Q2 / Q14 (2026-12-19); owner authorization 2026-12-22 "Authorize,
  default-off". New validated setting `RATING_ADMISSION_MODE = off | shadow | enforce` (default **off**;
  an unknown value fails the boot) and `RATING_ADMISSION_ESTIMATE_WINDOW_SECONDS` (**no default**; the
  window is owner-undecided, Q3 / Q10). `off` = today's behaviour byte-for-byte (unit + E2E). `shadow`
  records the would-be outcome (log line + bounded per-tenant Redis counter `fraud:rating:{tenant}:{yyyymmdd}`)
  and changes nothing. `enforce` holds the server estimate in the tariff currency, DENIES with a lowercase
  `rating` reason (`no_tariff_assigned`, `no_rate_for_destination`, `policy_not_published`,
  `currency_mismatch`, `overflow`, `estimate_unavailable`) after the fraud controls, never holds zero, and
  fingerprints replays without the caller's estimate (v2, R4); `estimatedCostMicros` stays accepted on the
  wire (no API change) but is ignored and a divergence is recorded. Pure estimator
  `apps/api/src/rating/admission-estimate.ts` (integer BigInt, rounds up, overflow-checked, every
  owner-undecided parameter fails closed). Read path: one read-only STABLE SECURITY DEFINER
  `billing.rating_admission_resolve` owned by `telvyn_ledger_fn`, EXECUTE `telvyn_app` only; the owner gets
  column-level SELECT on exactly the columns it reads; no runtime identity gains a tariff-table privilege.
  New markers `RATING_ADMISSION_DRIFT_OK`, `PRIV_CHECK_RATING_ADMISSION_OK`; the `TARIFF_FOUNDATION_DRIFT_OK`
  "no grantee" pin now admits only that definer owner's column reads. New guarded E2E
  `rating-admission-estimate.e2e.test.ts` (SYNTHETIC prices only). Enforce is not enabled anywhere; turning
  `shadow` / `enforce` on is a call-admission change that needs the §5A drain (owner-only for enforce).
  Independent review (AGENT-12) fixes: the resolver read is bounded (READ ONLY transaction, `SET LOCAL
  statement_timeout`, pool wait and a cleared-timer ceiling, engineering default `RATING_RESOLVE_TIMEOUT_MS`
  1 000 ms), the counter write is bounded (250 ms) and fail-open, every rating error is caught so `shadow`
  cannot change an outcome and `enforce` fails closed (`store_unavailable`); new
  `rating-admission.service.test.ts`. Carried forward: shared `telvyn_ledger_fn` definer owner with a
  `TenantContext`-bound tenant argument (dedicated `telvyn_rating_fn` + RLS binding later); `enforce`
  activation prerequisites recorded in `docs/SECURITY.md`.
- 2026-12-20 — **feat(billing): customer tariff foundation schema, value-free (Step 14 slice 3; migration 56
  `20261216000100_customer_tariff_foundation`; inert; not deployed).** Owner basis ADR-0033 Q13 / Q14
  (2026-12-19). Five platform tables `RatingPolicy`, `Tariff`, `TariffVersion`, `TariffRate`,
  `TariffAssignment` (versioned, effective-dated, maker-checker, immutable once PUBLISHED, currency-tagged
  integer micros, non-overlapping assignments, soft delete only, approver ≠ author, last editor and every rate creator / deleter (rates replaced, never edited), history never
  rewritten, guarded writes refused under REPEATABLE READ, TRUNCATE refused outside the E2E-marker cleanup path, parent rows locked against
  write skew; guards TR001–TR019). **No rows, no default
  tariff, no price / currency / increment / rounding value**; no API, permission or runtime grant. New drift /
  privilege blocks `TARIFF_FOUNDATION_DRIFT_OK` / `PRIV_CHECK_TARIFF_FOUNDATION_OK`; E2E
  `tariff-foundation.e2e.test.ts`. Details: `docs/DATABASE.md` "Customer tariff foundation".
- 2026-12-20 — **test(rating): synthetic rating / renewal harness skeleton (Step 14 slice 8; PR #84; test
  code only; no migration; no product-code change).** `apps/api/test/harness/rating-renewal/`: seeded call
  generator, `RESERVATION-RENEWAL-DESIGN.md` §8.3 scenario matrix, §8.4 record types and a §8.5 evaluator
  whose thresholds are required inputs. ADR-0033 Q10 candidates 15 / 30 / 60 / 120 / 300 s are labelled
  `SYNTHETIC_TEST_VALUES_ONLY`. Only the existing fraud `SpendReservation` fixed-TTL lifecycle runs (small
  smoke tests in the existing unit and guarded E2E lanes); renewal / `UsageReservation` are stubs. Benchmark
  **NOT RUN**.
- 2026-12-20 — **docs(contracts): call identity, lifecycle and CDR event contracts (Step 14 TS-03/04/05;
  Proposed; no implementation).** New proposals `docs/contracts/proposals/call-identity.v1.proposal.yaml`,
  `call-lifecycle.v1.1.asyncapi.yaml`, `cdr-events.v1.1.asyncapi.yaml` (closed schemas, bounded identity
  patterns, SIP Call-ID/tags as hashed attributes only, CDR dedup + content-hash rules; late-record billing
  owner-pending OD-C09) and the CI source guard `apps/api/src/telecom/call-cdr-contracts-proposal.guard.test.ts`.
  Not wired into `telvyn.v1.yaml`; no generated code; no money, tariff or duration value; ADR-0032/0033 stay
  Proposed.
- 2026-12-19 — **test(rls): guarded RLS verification lane (Step 13; PR #74, merged 2026-12-19 as `b5996b0`;
  verification only; no migration; nothing deployed).** RLS stays **not active** on `main`'s runtime, in the CI
  application lanes and in every deployed environment; ADR-0030 stays **Proposed**.
  - New non-required workflow `.github/workflows/rls-verification.yml` (`workflow_dispatch` and PRs touching
    RLS paths; **no push trigger**). It applies an A1-shaped policy set for 8 telecom/fraud tables to an
    ephemeral GitHub Actions database `telvyn_rls_verify` only, behind the additive `ci-rls` guard profile
    (`apps/api/test/e2e-target-guard.ts`; the existing profiles are unchanged), and runs the gates in
    `apps/api/test/rls/` as real LOGIN sessions. Job `guard-negative` runs refusal cases on throwaway runner
    clusters. Gates 7.4 / 7.5 HTTP BLOCKED, 7.6 NOT RUN. Details: `docs/SECURITY.md` "RLS verification lane".
  - ADR-0030 gains the §11 Step 13 amendment A1 (Proposed); new draft `docs/ADR/drafts/RLS-TXN-TENANT-CONTEXT.md`
    (reserved ADR-0037, draft).
  - Evidence: automatic post-merge CI (push) run 50535199672 — success. **Manual** `workflow_dispatch` RLS
    verification run 50535232794 on `b5996b0` — success (54 migrations / 54 checksums; guard-negative reported
    154 passed, 0 failed, 1 observation).
- 2026-12-15 — **docs(telecom): Step 13 SIP edge, media and call-lifecycle slice plan (PR #71, merged
  2026-12-15 as `8656ee9`; Proposed; design only).** New `docs/telecom/slices/` (README with dependency graph,
  waves W0–W3 and an isolated-lab environment spec — the lab is not created — plus TS-01..TS-12). ADR-0032
  gains only an appended "Step 13 implementation slice plan (Proposed)" pointer. Findings F-S13-TEL-01..07
  recorded, not fixed. ADR-0032 / ADR-0033 stay Proposed; no product code, migration, contract change or
  live traffic. Post-merge CI run 49581442297 — success.
- 2026-12-15 — **Funding reversal / refund non-posting prerequisites (Step 13 WS-A; PR #72, merged
  2026-12-19 as `720cc11`; migration 55 `20261216000000_funding_correction_nonposting_prereqs`; inert, not
  deployed).** Builds on PR #67 (merged as `85394d6`; the ADR-0028 amendment stays Proposed except E4).
  Post-merge CI run 50539050196 — success. **No reversal or refund capability exists.**
  - Unique partial index: at most one reversal per original ledger transaction (ADR-0029 D1).
  - Structural reversal-eligibility helper `billing.funding_reversal_original_check`. Another tenant's original
    is indistinguishable from an absent one.
  - The D7 separation-of-duty helpers: reversal, refund, settlement (s1)/(s2), destination (s3).
  - The helpers are owner-only, have no caller, and no runtime identity can execute them.
  - The four provisional reversal / refund step-up purposes now require an out-of-band confirmation in the
    database. The core digest schemas exclude the reason / evidence fields (Q12.2 mapping open).
  - No operation, permission, posting, API, OpenAPI or UI change.
  - Not implemented: N4 (permission names only in Proposed ADR text) and the FA006 extension (it touches the
    live audit guard).
  - ADR-0029 stays Proposed; D11 is open. Details: `docs/DATABASE.md`. The `docs/SECURITY.md` purpose-list
    text was deferred (file leased) and is added by the Step 13 docs-sync PR.

### Security
- 2026-12-20 — **fix(db): server-identity guards for the role bootstrap scripts (S13 bootstrap identity; PR #80;
  no migration; nothing deployed). Supersedes the #78 "proposal only" note for `trust-roles-bootstrap.sql`.**
  - `ci-bootstrap-roles.sql` and `trust-roles-bootstrap.sql` share one guard that refuses before any
    `CREATE` / `ALTER ROLE` or `GRANT` unless the caller is SUPERUSER / CREATEROLE and declares
    `-v env_identity` (equal to the new database-level marker `telvyn.env_identity`), `-v server_port`,
    `-v other_dbs` (exact database set) and, for class `env` (staging / production), `-v system_id`.
  - Callers updated: `ci.yml`, `web-acceptance.yml`, `rls-verification.yml`, `ws-env.ps1`, the
    local-verify runbook and `deploy/RUNBOOK_DEPLOY_ROLLBACK.md` 4.1 (`docs/DEVOPS.md` "Bootstrap server identity").
  - `guard-negative` case I: 36 executable cases on throwaway runner clusters (`EXPECTED_PASS` 163 → 199).
- 2026-12-19 — **fix(rls): RLS lane test-environment authentication and bootstrap server guards (PR #78,
  merged 2026-12-19 as `c71e2c6`; follow-up to #74; verification only; no migration; nothing deployed).**
  - The lane's `rls-gates` service is initialised with `scram-sha-256` for local and host; a step asserts 0
    `trust` rules and 0 hba errors on the service before any role login.
  - Every lane script now refuses a server port other than 5432 (new guard-negative case W); guard-negative
    snapshots also cover the probe's own database (review L2).
  - `scripts/db/ci-bootstrap-roles.sql` refuses a cluster holding any non-`telvyn*` database (case B); no
    caller changed. `trust-roles-bootstrap.sql` is **unchanged** — a guard for it is a **proposal** only
    (ADR-0030 §11.9).
  - Evidence: automatic post-merge CI (push) run 50539757920 — success. **Manual** `workflow_dispatch` RLS
    verification run 50539799909 on `c71e2c6` — success (55 migrations / 55 checksums;
    `RLS_LANE_AUTH_OK trust_rules=0`; guard-negative reported 163 passed, 0 failed, 1 observation). RLS is
    still not active on `main`'s runtime or any deployed environment; ADR-0030 stays Proposed.
- 2026-12-15 — **fix(launch): SCRAM for workstream PostgreSQL logins (WS-ENV-HBA-001 / GOV-AUTH-001; PR #76,
  merged 2026-12-15 as `789c4a0`; Launch Control dev/test tooling only).** New canonical
  `scripts/launch/ws-pg-hba.conf` for the ws-a / ws-e containers: socket `trust` only for the `telvyn` admin
  path; `scram-sha-256` for every other socket and all TCP; no replication rule. `ws-env.ps1` gains
  `harden-auth` (validated reload, no restart) and `auth-check`, and every database action refuses an
  unhardened container. Compose files: comments only. `verify-clean` / `local-verify` are not covered
  (follow-up). No application code; no CI workflow exercises `scripts/launch`. Post-merge CI run 49619206002
  — success. Details: `docs/DEVOPS.md`, `docs/LAUNCH_CONTROL.md`.
- 2026-12-19 — **fix(telecom): F-S13-TEL-06 routing target validation (PR #77, merged 2026-12-19 as `58b9b93`;
  post-merge CI run 50537286840 — success; no migration; nothing deployed).**
  - *Proposal contract:* `docs/contracts/proposals/edge-control.v1.proposal.yaml` → `0.0.2-proposal`.
    `AdmissionDecision.targets[]` no longer carries a free `uri` (nor `transport`); `targetRef` is
    pattern-bounded to `carrier:<uuid>:<n>` / `trunk:<uuid>` and resolved by the edge only from the verified
    htable (unknown ⇒ no INVITE, none ⇒ reject); E.164-only `egressNumber` required on every carrier target;
    `AdmissionDecision` / `media` / `holds` closed; `fraudCallKey` and `CallLegRecord.targetRef` pattern-bounded.
    Source guard test `apps/api/src/telecom/edge-control-proposal.guard.test.ts`.
  - *SIP trunk input (`POST`/`PATCH /v1/telecom/sip-trunks`):* `host` and the `sipUri` host reject loopback,
    unspecified, link-local (cloud metadata), multicast and 240/4, IPv4-mapped / -compatible / NAT64 IPv6 in
    any spelling, fec0::/10, internal names and non-canonical numeric IPv4 forms (helpers reused from
    `engine-endpoint.ts`, now exported); `sipUri` also rejects URI headers, `maddr`, more than one `@`,
    malformed / duplicate parameters, a userinfo password, a malformed IPv6 reference or port (400).
    Bypasses M-1..M-5 / L-1..L-3 / L-5 from the independent review are fixed in the same PR, plus review
    conditions L-A (single-label, `.svc`, `.home.arpa`, `.localdomain`, numeric-TLD names — trunk-only, the
    engine-endpoint policy is unchanged), L-B (no `;` / `?` in the user part) and L-C (no `%` in parameter
    names, no percent-encoded control characters). `UpdateSipTrunk` field descriptions added; web types
    regenerated with `openapi-typescript` 7.13.0.
    Contract field descriptions updated in `telvyn.v1.yaml` and the generated web types; no shape change.
    Existing rows are not rewritten (nothing executes them).
  - *Design findings recorded:* F-S13-TEL-08 (admission must authorize each Telvyn-paid target's effective
    E.164, incl. `PHONE_NUMBER` forward/failover — TS-09) and F-S13-TEL-09 (private-range trunk endpoints:
    owner decision) in `docs/telecom/slices/README.md` §5.

### Fixed
- 2026-12-22 — docs(database): the tariff TRUNCATE opt-in (TR019) was described as "transaction-local"; a
  session-level `SET` also satisfies the guard — the admin-set database marker is the real gate (Low,
  carried from #83 review). `DATABASE.md` and `CUSTOMER-SELL-TARIFF-FOUNDATION.md` corrected.
- 2026-12-20 — **fix(fraud): atomic expiry re-check for spend reservations (Step 14 slice 1;
  RESERVATION-RENEWAL-DESIGN §5.4 / §12, ADR-0033 Q12; no migration; not deployed).** The sweeper's EXPIRED
  transition (`SpendReservationService.expireDue`) now guards `status = 'ACTIVE' AND expiresAt <= now` in the
  same UPDATE, so a hold finalized or whose expiry moved between select and update is not expired and its
  gauge / slot are not returned again. #75 window-stamped release unchanged; 6 h TTL, limits and amounts
  unchanged. Mixed-version safe (nothing moves `expiresAt` today); no admission drain needed for this change.
- 2026-12-20 — **docs: Step 13 docs sync (CHANGELOG, PROJECT_STATE, SECURITY purpose list; docs only).** Adds
  the missing entries for PRs #69, #71, #73, #74, #75, #76 and #78, adds merge SHAs and post-merge CI run ids
  to the existing #67, #70, #72 and #77 entries, updates PROJECT_STATE's Step 13 status to `main` `c71e2c6`
  (55 migrations), and adds the migration-55 confirmation-required step-up purposes to `docs/SECURITY.md`
  (text deferred from PR #72). No code, SQL, workflow or migration change; no ADR status change.
- 2026-12-15 — **fix(fraud): spend gauges are window-stamped (F-S13-RR-01, Medium; PR #75, merged 2026-12-15
  as `1f421b8`; no migration; nothing deployed).** Keys are now `fraud:spend:{tenant}:{cur}:DAILY:{yyyymmdd}`
  and `…:MONTHLY:{yyyymm}` (UTC). A hold records its counted-at instant (`SpendReservation.createdAt`, now set
  by the application), and settle / release / expiry / reserve compensation lower that instant's windows, not
  "now". Before this, a hold straddling 00:00 UTC or a month boundary lowered the new window's gauge and
  under-counted it. The DECR script no longer recreates an expired key without a TTL, and the zero floor keeps
  the TTL. The post-commit cap check reads the hold's windows. Not changed: R6 sweeper liveness,
  FRAUD-GAUGE-RECONCILE-001. **Not mixed-version safe:** deploy and rollback need a full admission drain to
  zero ACTIVE fingerprinted holds (`docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` §5A / §7A); key format in
  `docs/RUNBOOK.md`. Post-merge CI run 49616884573 — success.
- 2026-12-15 — **fix(web): Step 13 navigation / permission audit (PR #73, merged 2026-12-15 as `4b8cd58`;
  apps/web only; nothing deployed).** Audit in `docs/launch/STEP13-WEB-NAV-A11Y-AUDIT.md`. F-01: the engine
  detail page requests status / health / config history only with `telecom.health.read`; F-02: "Manage roles"
  needs `member.manage` and `role.read`; F-03: search copy no longer promises number search; F-04: nine table
  wrappers use the keyboard-scrollable `ScrollRegion` (WCAG 2.1.1). F-05..F-10 deferred (see the audit). No
  API, contract, schema or migration change. Post-merge CI run 49608927203 — success.
- 2026-12-15 — **docs: Step 13 documentation accuracy and ADR numbering map (PR #70, merged 2026-12-15 as
  `3d74230`; post-merge CI run 49563290888 — success; docs only).** No code,
  migration, API, database or environment change. No ADR file was renamed and no decision changed status.
  - *ADR numbering:* new `docs/ADR/NUMBERING.md`. The planned WS-A billing-gate / `UsageReservation` ADR,
    cited as "ADR-0034" in the WS-B/C drafts, is reserved as **ADR-0035** (0034 stays the Accepted Next.js
    16 ADR). Also reserved: **0036** (optional separate rating / tariff-policy ADR) and **0037** (RLS
    transaction model and trusted tenant context, a draft outside the repository). All three are planned
    or draft only. References re-pointed in ADR-0032 (4) and `docs/telecom/CDR_SCHEMA_PROPOSAL.md`;
    ADR-0033 and `WS-BC-OWNER-DECISIONS.md` are left to rating PR #69; historical CHANGELOG text is kept.
  - *ADR index:* `docs/ADR/README.md` gains the missing rows for ADR-0029 (Proposed) and ADR-0031
    (Proposed), a pointer to the numbering map, the ADR-0002 version-clause supersession by 0034, and the
    ADR-0004 title as written in the file.
  - *PROJECT_STATE:* new "Step 13 (in progress)" status (baseline `81a0ec6`, 54 migrations; open PRs
    #65, #67, #68, #69; GOV-AUTH-001 and WS-ENV-HBA-001; F-S13-RR-01 / F-S13-RR-02; scratch-DB cleanup;
    Commercial Beta NOT READY). Stale RLS text corrected: the WS-E section's "RLS prototype (ADR-0030
    §9.1)" gains a status note (no §9.1 exists; the prototype is unmerged; ADR-0030 stays Proposed; RLS is
    not active on `main`, in CI or in any deployed environment).
  - *DATABASE.md (added by the 2026-12-20 docs sync; omitted above):* the tenant-isolation "database layer"
    paragraph keeps the historical `enable-rls.sql` plan and gains a current-state note (do not apply that file;
    ADR-0030 Proposed; RLS not active).

### Changed
- 2026-12-19 — **docs(rating): Step 13 sell-tariff foundation and reservation renewal design (PR #69, merged
  2026-12-19 as `1eaf656`; Proposed; docs only).** ADR-0033 gains "Step 13 proposed directions" and "Owner
  decisions 2026-12-19" (Q1–Q14 status; **Q9 mandatory equality NOT accepted**; Q3 / Q5 / Q8 / Q10 / Q11 / Q13
  values PENDING; Q10 windows are synthetic benchmark candidates only). New
  `docs/telecom/RESERVATION-RENEWAL-DESIGN.md` and `docs/telecom/CUSTOMER-SELL-TARIFF-FOUNDATION.md`;
  `WS-BC-OWNER-DECISIONS.md` (OD-C17 direction) and a `docs/TELECOM.md` pointer. ADR-0032 / ADR-0033 stay
  Proposed; no value chosen, no slice authorized, no code or migration. Post-merge CI run 50536690232 —
  success.
- 2026-12-15 — **docs(finance): ADR-0029 Step 13 policy directions, accountant review package and ADR-0028
  evidence amendment (all Proposed; docs only; PR #67, merged 2026-12-19 as `85394d6`; post-merge CI run
  50535957492 — success).** No code, migration, API or database change.
  - *ADR-0029:* new §"Owner policy directions — Step 13 amendment (Proposed)". It maps the owner's proposed
    directions for D9, D12, D3, D6, D8 and D10 to the ADR's own decision text, quoting the text where the ADR
    has no option ids. It lists only the material remaining differences and the exact acceptance questions
    (Q9.x, Q12.x, Q3.x, Q6.x, Q8.x, Q10.x). No eligibility window value is chosen. None of these decisions is
    accepted. **D11 stays open and mandatory, and the ADR stays Proposed.**
  - *New `docs/finance/ACCOUNTANT-REVIEW-PACKAGE.md`:* for the external accountant (D11). It covers:
    - the chart of accounts as it exists in the schema, plus `refund_payable:<CUR>` marked PROPOSED;
    - the posting matrix P1–P5;
    - funding, full reversal, refund approval and settlement journals;
    - a balanced synthetic sequence with a trial balance, in integer minor units and micros, currency-tagged,
      every example verified to Σ = 0;
    - reconciliation, closure, fee and currency treatment, with undecided values marked UNDECIDED;
    - exceptional and failed cases;
    - accountant questions A1–A11;
    - a blank sign-off block.
  - *ADR-0028:* new §"Amendment — refund, reversal and settlement evidence (Proposed)". Items E1–E8 cover:
    payer-account evidence; historical fundings without payer evidence; DEBIT rows as settlement evidence;
    the cross-owner settlement-evidence reader (a change to the A12 boundary that needs owner acceptance);
    reconciliation vs ledger settlement; duplicate-payout prevention; evidence immutability; and restricted
    data access. Non-posting prerequisites N1–N11 are each marked "implementable now" or "blocked on
    Dx/D11". The proposed permission names `billing.refund.settle` and `billing.refund.destination` are
    marked PROPOSED.
  - *BILLING.md:* cross-reference section "Funding reversal and refund — PROPOSED".
  - *2026-12-19 update (same PR) — owner answers recorded, docs only.* ADR-0029 §"Owner decisions recorded"
    gains §"Recorded 2026-12-19 (Step 13)": D3 (no fixed time limit; ACTIVE/SUSPENDED/CLOSING; bank-recall
    evidence for `BANK_RECALL`), D6 **Form 2** (closure-only refunds during initial Commercial Beta; ADR-0026
    F6 unchanged), D8 (no platform refund fee in Beta; full payment, no unauthorized deduction), D9 (reopen the
    CONFIRMED match first; append-only linkage), D10 (stages and dedicated statement categories accepted;
    recipient = verified, authorized billing contact, which has **no data concept** in the schema yet), D12
    (closed set `POSTED_IN_ERROR`, `BANK_RECALL`, `DUPLICATE_RECEIPT`, `CLOSURE_REFUND`; `CUSTOMER_REQUEST`
    excluded). Each owner sentence is mapped to its Q-numbered sub-question; unanswered sub-questions are
    listed as **OPEN** (Q3.5, Q6.2, Q6.3, Q6.4, Q6.6, Q8.1 second part, Q8.3, Q9.2 owning domain, Q9.3,
    Q10.3 data concept, Q10.4 go-live condition, Q12.2 mapping for three codes). ADR-0028 **E4 accepted** by
    the owner (restricted read function only); the rest of the ADR-0028 amendment stays Proposed. The
    accountant package gains §12A listing these policies for review; the §14 sign-off block stays blank.
    **D11 not obtained; ADR-0029 stays Proposed.** ADR-0027 D6 (Accepted) is not edited: the dedicated
    categories need a separate additive amendment.
- 2026-12-14 — **Revert PR #60 (Debian 13 slim image base) on owner decision (Step 12 closure; not deployed).**
  - PR #60 merged as `d8f2a21`, although the owner had asked to hold it. This revert restores the Debian 12
    `node:22.23.5-bookworm-slim` pin in `apps/api/Dockerfile` and `apps/web/Dockerfile`, plus `docs/deploy/IMAGES.md`
    and `IMAGE_REVIEW.md`, as of `960c131`. The `IMAGE_REVIEW.md` Next.js 16 section that #60 dropped returns with it.
  - The reason is that Debian 13 slim scanned 0 CRITICAL / 46 HIGH per image, against 1 / 8 on Debian 12.
  - The base image stays an owner decision (distroless evaluation: draft PR #65). No vulnerability exception is
    approved. No code, migration or package change.
- 2026-12-14 — **ADR-0034 (Next.js 16) Accepted (owner, Step 12 final decision closure; docs only).** PR #62
  merged first (2026-12-14T14:34:23Z, `960c131`) while the ADR still read "Proposed". The status line is
  corrected, not backdated, and the ADR gains an acceptance record: a scope check against `main` (decisions
  1–7, no extra architecture decision) and CI evidence. That evidence covers the required checks, auth and
  session, CSP, browser acceptance 23/23, axe 0 violations, the web image smoke, no PostCSS in the runtime
  SBOM, and post-merge CI 49310512737. The ADR README, IMAGE_REVIEW, UI_UX and PROJECT_STATE references are
  updated. The "ADR-0034" number collision with the planned WS-A reservation ADR is noted for a separate
  renumbering fix. The IMAGE_REVIEW "Durable fix: Next.js 16" section, which the PR #60 merge dropped and
  the #66 revert restored, is marked Accepted, and its closure criterion is marked verified.
- 2026-12-14 — **WEB-NEXT16-001: Next.js 16 upgrade (WS-D; branch `feat/ws-d-next16-upgrade`; ADR-0034
  Proposed; not deployed).** No migration, no API change.
  - *Dependencies:* `next` 15.5.29 → **16.5.1** (exact pin); React / React DOM 19.2.8 → 19.3.1; `@types/react`
    19.3.3 and `@types/react-dom` 19.3.0. Normal dependency changes only: no overrides, no `--force`.
  - *PostCSS:* Next 16 pins `postcss` 8.5.23, so `postcss@8.4.31` leaves the lockfile. This fixes
    CVE-2026-45623 and CVE-2026-73646 (HIGH) and CVE-2026-69153 and CVE-2026-41305 (MEDIUM). Note: the first
    fixed version for CVE-2026-69153 is 8.5.23, not 8.5.19 as earlier docs said.
  - *CSP proxy:* `apps/web/src/middleware.ts` → `apps/web/src/proxy.ts` (export `proxy`, Node.js runtime). The
    directives are unchanged.
  - *Config:* `outputFileTracingExcludes` is rekeyed to `"/**"` and `"next-server"`, keeping PostCSS out of
    the standalone trace.
  - *CI:* `ci.yml` moves from Node 20 (EOL 2026-04-30) to Node 22.
  - *Ignore:* `apps/web/.gitignore` now ignores `.next-acceptance/`.
  - *Docs:* SECURITY (CSP), IMAGE_REVIEW (SEC-IMG-POSTCSS-001 durable fix), IMAGES, UI_UX (browser floor
    Chrome / Edge / Firefox 111+, Safari 16.4+), PROJECT_STATE.
  - *Tests:* new `src/csp.test.ts`, the CSP contract written **before** the rename. EXECUTED on Next 15.5.29:
    4/4. New browser spec `e2e/csp.spec.ts`: the header nonce is on every script, the nonce changes per
    request, and there are no CSP violations.
  - *Evidence:* recorded in `portal.telvyn-launch/checkpoints/WS-D-NEXT16-UPGRADE-2026-12-14.md`.

### Security
- 2026-12-14 — **Wave 2 fraud remediation F-BC-05..F-BC-08 (call lifecycle; owner-authorized Step 11; not
  deployed; no live traffic exists).** F-BC-05 (HIGH): only the request that creates a hold takes a
  concurrent-call slot; it owns the slot until the hold is admitted (every cap passed), after which the slot
  is returned only by the request or sweep that moves the admitted hold out of ACTIVE. Retried or late
  `complete` / `abandon`, sweeper expiry, abandon racing an in-flight authorization, and concurrent duplicate
  authorizations can no longer defeat the `CONCURRENT_CALLS` cap; replays of an in-flight authorization DENY
  `AUTHORIZATION_IN_PROGRESS`. The spend gauge is raised atomically (both windows) before the hold row exists
  and lowered again by any request that does not end up owning a row (incl. an ambiguous create). F-BC-06: settle / release use status-guarded updates and
  report the outcome (`SETTLED`, `RELEASED`, `ALREADY_*`, `NO_HOLD`). F-BC-07: holds store a SHA-256 request
  fingerprint; a reused `callKey` with a different destination or estimate is `409` problem
  `call_key_reused` (alerted); so is a `/complete` repeated with a different actual cost.
  F-BC-08: holds carry the tenant's spend-limit currency (never a silent USD), spend gauges are per currency,
  and mixed-currency spend limits DENY `CURRENCY_MISMATCH`. Additive migration
  `20261214090000_fraud_hold_currency_fingerprint` (53 → 54; CHECK added `NOT VALID` to avoid a table scan).
  Holds created before this change are returned to the legacy gauge key. HTTP response shapes unchanged (the target
  `FinalizationResult` body and `Money` contract remain OD-C15 / OD-C16).

### Changed
- 2026-12-14 — **ADR-0029: owner decisions D5, D2, D4, D7 and D1 recorded (Step 12; docs only; nothing
  implemented).**
  - D5 = (c): refunds go to the evidenced originating account by default; another destination only by a
    governed exception.
  - D2 = (a): a reversal larger than the available balance is refused; recovery happens outside the
    prepaid ledger.
  - D4 = (a): two-step `refund_payable` + a ledger-owned settlement decision citing a bank DEBIT row.
  - D7: V1/V4 segregation rules plus (s1)–(s3); a funding's requester or approver may not approve its
    reversal; maker-checker on every amount with no lower threshold.
  - D1 = (a): full reversal of one funding only; a wrong amount is reversed and re-funded.
  - Dependencies are recorded: an ADR-0028 amendment for payer-account capture and DEBIT references, and a
    new `refund_payable:<CUR>` account. ADR-0029 stays Proposed (D3, D6, D8–D12 open; D11 gates
    acceptance).
- 2026-12-14 — **Deployment procedure: admission drain for releases that are not mixed-version safe (Step 12;
  docs only; nothing deployed).** `docs/deploy/RUNBOOK_DEPLOY_ROLLBACK.md` gains a release-record field for
  mixed-version safety, §5A and §7A.
  - §5A (admission drain): the global fraud kill switch is the drain; then in-flight call and hold handling,
    stop of every old `api` instance, the migration window, start of the new version, read-only checks
    (gauge vs admitted holds), reopening, and abort paths.
  - §7A (rollback): rollback across the Wave 2 admission change needs a drain and the open holds of the new
    version finished first, and reopening admission on the old version is an owner decision.
  - The general "accept a short blue/green overlap" rule (also in `STAGING_AND_RELEASE.md` §4.2) no longer
    applies to such `api` releases; previously it contradicted the RUNBOOK drain requirement for PR #59.
  - Migration 54 is recorded as expand-compatible (the previous version always writes a currency).
  - DEPLOY-DRAIN-001: rehearse at R5 before the first release that carries PR #59.
- 2026-12-11 — **Web acceptance lane: axe critical/serious violations now block (owner policy, Step 10;
  PR #58; CI only, not deployed).** `web-acceptance.yml` fails the job on any critical or serious axe
  violation, on a missing `axe/summary.json`, or on zero scans. Moderate and minor findings stay
  report-only (job summary + artifact). No axe rule is disabled or excluded.

### Fixed
- 2026-12-09 — **CI-FLAKE (S6-D1 class) ECONNRESET in concurrent HTTP e2e cases.** Three suites fired concurrent
  supertest requests against a non-listening Nest server (a listener opened and closed per request, resetting
  in-flight connections): `financial-permission-governance` ([15c] concurrent approval — failed once on PR #56,
  run 48130561401), `billing-account-provisioning` (provision races) and `role-escalation` (concurrent role
  changes). Each now listens once on an ephemeral loopback port, the pattern already used by the S6-D1, S8,
  bank-reconciliation, balances and funding-verification suites. Test harness only: no assertion changed, no
  application, schema or contract change.
- 2026-12-08 — **WS-D session, shell and accessibility corrections (launch; branch
  `fix/ws-d-session-restore-shell`, PR #58; not deployed).** No migration and no schema change.
  - *AUTH-REFRESH-001:* a page reload restores the session from the refresh cookie. A cross-tab Web Lock
    (`telvyn.auth.refresh`) serialises the refresh exchange, so tabs reloading together no longer trip
    refresh-token reuse detection.
  - *SHELL-TENANT-001:* the shell shows the session's own tenant. `GET /v1/me/context` adds `tenantName`
    (contract first; `docs/API.md`).
  - *SHELL-MOBILE-OVERFLOW-001:* wide tables scroll inside focusable, labelled regions (`ScrollRegion`) instead
    of widening the page at 375 px. The billing and reconciliation tables use it; the other screens' tables
    are a follow-up.
  - *Accessibility:*
    - label-in-name for the brand link, search button and region selector;
    - roving tabindex on the account-activity tabs;
    - focus moves to the MFA step;
    - dialogs return focus to their opener;
    - shell menus are non-modal, so no focusable content is `aria-hidden`.

    Each fix has a unit test that fails without it.

### Added
- 2026-12-08 — **WS-D receiving-account selector and browser acceptance lane (WEB-E2E-001; PR #58; not
  deployed).**
  - *Receiving-account selector:* the bank-statement import picks the receiving account from a searchable list.
  - *Browser acceptance + axe lane:* `apps/api/test/web-acceptance/*` and `vitest.web-acceptance.config.ts`,
    behind the E2E lane's Gate A + Gate B and run lease. Synthetic run-scoped users sign in through the real
    login + MFA. The Playwright specs in `apps/web/e2e` cover session, tenant, layout (375 px, light/dark),
    keyboard, forms/dialogs and axe (WCAG 2.0/2.1/2.2 A/AA). Dev dependencies: `@playwright/test` 1.65.2,
    `@axe-core/playwright` 4.14.1. Local wrapper: `scripts/test/web-acceptance-local.ps1` (heavy job).
  - *CI:* new workflow `.github/workflows/web-acceptance.yml` (`pull_request`, `workflow_dispatch`). It is
    **not a required check** and `ci.yml` is unchanged. It uses ephemeral PG18 + Redis with the same bootstrap
    and markers as `ci.yml`, actions pinned to SHAs, `persist-credentials: false` and no secrets. **axe is
    report-only**: the job summary states the critical / serious / moderate / minor counts, or NOT RUN. The job
    uses **Node 22** (`@axe-core/playwright` needs >= 22.12); `ci.yml` stays on Node 20. The lane passes WS-E's
    CSRF origin check through `WEB_ORIGIN`, as asserted in `web-acceptance-safety.unit.test.ts`.
  - *Evidence* (`docs/launch/WS-D-PLAYWRIGHT-LANE.md`, PR #58):
    - EXECUTED at `b17ac00`: frozen install 0, typecheck 0, lint 0.
    - EXECUTED: web unit 317/317 at `5936407`. **NOT RUN locally (memory)** at `b17ac00`.
    - EXECUTED: lane safety unit tests 5/5.
    - EXECUTED on verify-clean: browser runs 4b and 5, with axe at 36 scans and 0 violations. Run 5's tenant
      spec was **NOT RUN**.
    - **NOT RUN:** all six specs at the final SHA (they run in `web-acceptance.yml` on PR #58), the full API
      unit suite after merging main, and actionlint.

### Security
- 2026-12-11 — **SEC-IMG-POSTCSS-001: `postcss` kept out of the web runtime image (PR #56; not deployed).**
  `next@15.5.29` (latest 15.x) pins `postcss@8.4.31` (CVE-2026-45623 and CVE-2026-73646 HIGH; fixed only in
  Next 16's `postcss@8.5.23`). PostCSS is build-time only in `next` (source-inspected). The standalone build now
  excludes it from the output trace (`outputFileTracingExcludes`). There is no version override and no
  framework upgrade. Detail and acceptance criteria: `docs/deploy/IMAGE_REVIEW.md` §SEC-IMG-POSTCSS-001.
- 2026-12-08 — **WS-A 13-3F financial hardening (launch Wave 1; branch `feat/ws-a-13-3f-financial-hardening`;
  not deployed).** Six additive migrations `20261210000000`…`20261210000500` (47 → 53); no existing migration
  edited.
  *RECON-OWNER-001:* the 21 reconciliation definers move to a dedicated NOLOGIN owner `telvyn_recon_fn`
  (created by `trust-roles-bootstrap.sql`), so "reconciliation never writes the ledger" (ADR-0028 R1) is also
  enforced by privileges; FA006 is split per owner.
  *Receiving-account search:* `GET /v1/platform/bank-reconciliation/receiving-accounts/search` (PLATFORM,
  `billing.recon.read`; keyset on id; optional query 1–64 safe characters matched as a plain substring of the
  label or hint; reader `billing.bank_recon_accounts_search`, the 22nd reconciliation definer).
  *RR-2-AUD-META:* FA008 limits `telvyn_finance` ALLOWED audit rows to provision / transition / mint (plus the
  reserved `test_only.` namespace, residual RR-2-AUD-TESTOP); FA009 (deferred, owner `telvyn_ledger_fn`) binds
  the content of those rows to the same-transaction change.
  *RECON-LOCK-001 part 1:* `bank_recon_import` takes the `bank:<id>` item lock of every stored bank transaction
  it opens an identity conflict on (E2E F4); part 2 is an owner decision (ADR-0028 A12).
  *EMAIL-VERIFY-001:* an email change clears `emailVerifiedAt` and marks the user's open VERIFY_EMAIL tokens
  used, for every writer; only `billing.email_verification_confirm` (owner NOLOGIN `telvyn_identity_fn`)
  records a verification (EV001 / EV002 / EV003); `telvyn_app` loses UPDATE on the column. Residual
  EMAIL-VERIFY-002.
  *Design:* ADR-0029 reversal and refund accounting **Proposed** (owner decisions D1–D12 open); no reversal or
  refund posting. *Deploy prerequisite:* rerun `trust-roles-bootstrap.sql` on every long-lived database before
  migrating (`DEVOPS.md`).
  *Evidence (EXECUTED 2026-12-08, profile `ws-a`, after merging `main` `3261644`):* API unit 1,080 passed, web
  unit 284 passed, typecheck and lint clean; 53/53 migration checksums, drift 21/21, privilege 6 OK; full guarded
  E2E 669 passed / 0 failed / 3 skipped (672).
- 2026-12-04 — **WS-E security baseline (launch Wave 1; branch `feat/ws-e-security-baseline`; not deployed).**
  No migration, schema or OpenAPI change. *Dependencies (F-03/F-05):* in-range lockfile remediation — `next`
  15.5.29, `sharp` 0.35.6, `@nestjs/*` 11.2.12 (`multer` 2.5.0), and under Nest's pinned `express` 5.2.1:
  `body-parser` 2.4.0, `qs` 6.17.1, `proxy-addr` 2.0.8; dev/build `cross-spawn` 7.1.2, `vite` 7.3.8, `ws` 8.23.1,
  `brace-expansion`, `source-map-js`. `pnpm audit` 48 → 14 (OSV agrees); the rest need major upgrades or are
  pinned upstream (zod 4, vitest 4, minimatch 11, Prisma's `effect`/`deepmerge-ts`, Next's `postcss`).
  *Access control (F-01):* `PermissionGuard` refuses routes without declared permissions unless
  `@AllowAnyMember(reason)`; public routes need an explicit `@Public(reason)` and a global `ExplicitAccessGuard`
  refuses any route with neither a marker nor a guard; a route-coverage invariant test classifies all 210 handlers
  into seven access classes. *CSRF (F-02):* `/v1/auth` refuses foreign `Origin`, `Sec-Fetch-Site: cross-site` and
  non-JSON bodies (login CSRF via form posts). *Client IP (F-07):* `TRUSTED_PROXY_CIDRS` (default: trust nobody)
  with a right-to-left `X-Forwarded-For` resolver for rate limits and audit; IPv4-mapped IPv6 normalised;
  networks wider than /8 (IPv4) or /32 (IPv6) refused; production must set it (CIDR list or `none`); IPv6 per-IP
  rate limits keyed by /64.
  *QA:* S6-D1 ECONNRESET harness fix. *Design:* ADR-0030 RLS (Proposed). Evidence:
  `docs/security/WS-E-*.md`. API unit 1,072 passed (after merging C0), web unit 284 passed, `next build` passed;
  E2E on profile `ws-e`: new `ws-e-security-baseline` suite (13), full regression 646 passed / 3 skipped.

### Added
- 2026-12-07 — **Launch C0.1: deployment-window tooling.** `ws-env.ps1 -Action migrate-only` (same
  migration path without the checks, for callers that must revoke temporary memberships first; from
  WS-E `10937a5`); `checks` aborts and `status` exits 4 while `telvyn_migrator` holds any role
  membership; `migrate` re-runs the idempotent ledger post step before opening a new window.
  Prompted by a WS-A incident (an interrupted run left SET memberships open on `telvyn_ws_a`).
  No migration; no application code; documentation in `docs/LAUNCH_CONTROL.md`.
- 2026-12-07 — **WS-B/WS-C (launch Wave 1): SIP edge and call identity / CDR / tariff design
  proposals — docs only.** Branch `docs/ws-bc-sip-edge-cdr-contracts` (PR #52; commits `d3a9061`,
  `2eeefc3`). Both ADRs are **Proposed**, not accepted. No code, schema, migration, infrastructure or
  generated-client change; nothing deployed; no market, carrier, host, currency or monetary policy chosen.
  - ADR-0032 SIP edge architecture: Kamailio proxy plus always-anchored RTPengine on public IPs (D2);
    authoritative fail-closed admission; deny-only edge cache; toll-fraud enforcement points EP1–EP8;
    session and leg state machines; HA; and an edge node mTLS principal
    (`docs/telecom/EDGE_SERVICE_PRINCIPAL_PROPOSAL.md`).
  - ADR-0033 call/leg identity, at-least-once CDR delivery with a non-partitioned dedup guard, tariff
    and rating-policy model with every rounding, increment and minimum left open, and reservation and
    settlement interfaces (implementation is WS-A, ADR-0034).
  - `docs/telecom/CDR_SCHEMA_PROPOSAL.md` (partition-ready, not a migration) and
    `docs/telecom/WS-BC-OWNER-DECISIONS.md` (P-1..P-6, OD-B01..B12, OD-C01..C17).
  - Contract proposals in `docs/contracts/proposals/`, outside `telvyn.v1.yaml`: edge control, usage
    rating, telecom events (AsyncAPI), and fraud call authorization. The fraud file documents the
    as-built `/v1/fraud/authorize`, `/complete` and `/abandon` routes and a money-safe target in
    currency plus canonical micros strings.
  - Findings, SOURCE-INSPECTED and **not fixed here**:
    - F-BC-01: the fraud routes above are missing from `telvyn.v1.yaml`.
    - F-BC-02 and F-BC-03: fraud money is sent as a JS number with no currency.
    - F-BC-04: the edge needs a node principal instead of a user token.
    - F-BC-05 (HIGH): retried finalization releases the concurrent-call gauge again.
    - F-BC-06: settle and release have no status guard.
    - F-BC-07: a call-key replay ignores the request payload.
    - F-BC-08: spend holds are always stored as USD.
    - F-BC-05..08 are escalated to the owner for a separately authorized fraud-plane fix slice.
    - *Update 2026-12-14:* F-BC-05..08 are fixed on `main` by PR #59 (merge `17487db`; Wave 2 fraud
      remediation, migration 54). The findings below are kept as the original design-time record.
- 2026-12-04 — **Launch C0: parallel-workstream test environments and launch control
  (`docs/LAUNCH_CONTROL.md`).** Branch `chore/launch-c0-test-environments` from `main` `f32a378`; no
  migration (still 47); no application code; not deployed. Owner decisions D9 (5434/6381 protected) and
  D10 (preserve other projects' workloads) applied.
  - E2E target guard: PostgreSQL 5434 and Redis 6381 join the protected ports (refused in every profile);
    the `local-isolated` profile is retired and refused by name (`RETIRED_PROFILE`); new fixed profiles
    `ws-a` (127.0.0.1:5437 `telvyn_ws_a`, Redis 6384, marker `telvyn-launch/ws-a`) and `ws-e` (5438
    `telvyn_ws_e`, Redis 6385, marker `telvyn-launch/ws-e`) that refuse each other's targets. The marker
    script accepts the two new pairs and no longer the retired one; `e2e-local.ps1` has no default profile.
  - `docker-compose.ws-a.yml` / `docker-compose.ws-e.yml` (loopback-only, own project / network / volume)
    and `scripts/launch/ws-env.ps1` (random secrets never printed; port-ownership and container-identity
    checks; bootstrap only on an empty database; additive migrate; drift / privilege checks; markers; no
    drop / reset / volume-delete action).
  - `scripts/launch/heavy-job.ps1`: one heavy job at a time on the workstation — atomic lock with holder
    PID + process start time, heartbeat, memory estimate before start, memory-pressure stop of its own
    child tree only, token-checked release, verified stale-lock recovery.
  - `scripts/launch/queue.ps1` (one exclusive file per submission; controller-only status and index),
    `lease.ps1` (controller-issued shared-file leases), `migration.ps1` (central timestamp blocks per
    workstream; validation of ordering, allocation and unchanged existing migrations).
  - `.gitattributes`: `migration.sql` / `migration_lock.toml` are checked out as LF everywhere (a CRLF
    Windows checkout applied CR bytes into function bodies and failed the R15 `md5(prosrc)` drift pin);
    `ws-env.ps1` refuses to migrate while a migration file contains a CR byte.
  - Docs: `LAUNCH_CONTROL.md` (new), DEVOPS, SECURITY, RUNBOOK, INC-DB-001 §7, PROJECT_STATE.
- 2026-12-03 — **Phase 13-3E acceptance closure (ADR-0028 A11; acceptance §4H).** Branch
  `feat/phase-13-3e-acceptance-closure`; no migration; not deployed. E2E `bank-reconciliation` C9 (27 tests):
  segregation of duties holds when the definers are called directly as the finance identity, after authority is
  revoked, and under concurrent attempts. Drift: `jit=off` is allowed only on the ten reconciliation readers
  (negative control executed); before / after plans for migration 45 recorded (3,249.5 ms incl. 2,395.5 ms JIT →
  188.6 ms on 48,402 bank transactions). Web: Import and Exceptions forms and selects no longer overflow on narrow
  screens. Test robustness: A1 avoids ambiguous leftover fundings; TOTP step-up waits past a step boundary; C9
  accepts either refusal in races. Docs: minimum staffing (four people per reconciled funding), synthetic-evidence
  disclaimer, PR #49 CI ids, browser re-check, SHELL-MOBILE-OVERFLOW-001.
- 2026-12-03 — **Phase 13-3E: bank reconciliation and financial exception management (ADR-0028,
  FUND-RECON-001).** Branch `feat/phase-13-3e-bank-reconciliation`; not deployed. Reconciliation never
  creates, reverses or changes a ledger posting or balance (R1). Eight additive migrations:
  - `20261204090000_bank_reconciliation` (40th): tables `BankReceivingAccount`, `BankStatementImport`,
    `BankTransaction`, `ReconciliationMatch`, `ReconciliationException`; four governed PLATFORM-only keys
    `billing.recon.read|import|propose|approve`; ten finance-only writer definers and nine `telvyn_app`
    read definers (`billing.bank_recon_*`); deferred `RC090` audit triggers; `FA006` superset.
  - `20261204100000_bank_recon_import_set_based` (41st): set-based import (the first version was quadratic).
  - `20261204110000_bank_recon_history_read_columns` (42nd): history read without `stepUpGrantId`.
  - `20261204120000_bank_recon_reader_state_inline` (43rd): set-based bank state in the transactions and
    summary readers (7.3 s → ~0.1 s on 5,026 transactions).
  - `20261204130000_bank_recon_match_segregation` (44th): the statement importer and the funding
    requester / approver can neither propose nor confirm the match (`RC020`; security review, medium).
  - `20261204140000_bank_recon_readers_jit_off` (45th): reconciliation readers run without JIT (summary
    on 15,072 transactions 4.67 s → 0.58 s).
  - `20261204150000_bank_recon_statement_row_limit` (46th): statements hold 1–2,000 rows (a 5,000-row
    import exceeded its 12 s budget under load).
  - `20261204160000_bank_recon_account_read` (47th): by-id receiving-account reader (the list is bounded
    at 200; a valid id beyond it answered 404).

  API `/v1/platform/bank-reconciliation/…`: summary; receiving accounts (propose / decide); statement
  preview and import (strict CSV, ≤ 1 MiB, ≤ 2,000 rows, file and row dedup); transactions and
  candidates; fundings; matches (propose / decide / reopen / reopen-decision); exceptions (open / propose
  resolution / decide); history. Maker-checker with TOTP step-up bound to the reviewed evidence for every
  decision. Only APPROVED, ledger-verified funding can be matched; matching is one-to-one and never
  automatic. The statement routes get a 1,536 KiB JSON limit (route-scoped; named `statementUploadBody` so
  Nest still registers its global parser). `express` is now a direct API dependency (same version, no new
  package). Web: PLATFORM-only `/reconciliation` (Overview, Import, Matching, Exceptions, History; nav key
  `billing.recon.read`). Drift `BANK_RECON_DRIFT_OK` (now also pins the bank-state rule) and
  `PRIV_CHECK_BANK_RECON_OK`; E2E `bank-reconciliation` (26 tests, A–H). Independent security review:
  0 critical / 0 high; the medium segregation-of-duties gap and the low / info items fixed in phase
  (history `details` allow-list, 23505 → 503 `busy`, import connection wait 2 s, CSV `Object.hasOwn` and
  invisible-character refusal); RECON-LOCK-001, RECON-RATE-001 and RECON-OWNER-001 tracked for 13-3F. Acceptance §4G records the PR #48
  CI evidence (PR job 143616479517 + audit 143616479830; post-merge job 143628427361 + audit 143628426893).
- 2026-12-02 — **Phase 13-3D: financial balances, transaction history and on-demand statements (ADR-0027).**
  Branch `feat/phase-13-3d-financial-statements`; not deployed. Read-only, ledger-derived (no projection, no
  wallet table, no new index). Migrations `20261203090000_financial_balances_statements` (38th, additive) and
  `20261203100000_financial_history_cursor_resolution` (39th: resolved history cursor, platform entry
  counts per transaction):
  policy row `billing.balance.read` (governed, wildcard-excluded) and five SECURITY DEFINER read functions
  (`billing_account_balances_read`, `billing_account_ledger_entries_read`, `billing_account_statement_read`,
  `billing_account_ledger_entry_read`, `platform_ledger_balances_read`). API: `GET /v1/billing-balances`,
  `GET /v1/billing-accounts/{id}/balance|ledger-entries|ledger-entries/{transactionId}|statement`, the same
  under `/v1/platform/…`, and `GET /v1/platform/ledger-balances`. Raw, normal-side and funded balances as
  exact micros strings; unsupported values (`availableToSpend`, `reserved`, `outstandingExposure`) are
  explicit `not_supported`, never zero. Web Billing page (now gated on `billing.balance.read`): balances
  overview, history with filters / keyset paging / entry detail, on-demand statement, platform ledger panel.
  Drift `BALANCE_READ_DRIFT_OK`; E2E `financial-balances` (A1–A6, S1–S10). Acceptance §4F records query
  plans and PR #47 CI evidence (PR job 143024281130 + audit 143024280587; post-merge job 143031431211 +
  audit 143031430739).
- 2026-12-02 — **Phase 13-3C-V: prepaid funding verification and completion.** Branch
  `feat/phase-13-3c-v-funding-verification`; not deployed. Authentication-domain confirmation delivery
  `AuthnMessageDeliveryService` (TXSIG-DELIVERY-001, PARTIAL): verified-recipient only, `SKIP LOCKED`,
  timeout, the same code on retry, redaction sweep, 30-day purge, id-only logs. Env `AUTHN_MAIL_TRANSPORT`
  (`disabled` only) and `AUTHN_OUTBOX_INTERVAL_SECONDS`. Starting a step-up confirmation requires a verified
  email. Migration `20261202120000_funding_delivery_lock_order_audit_binding`; drift block
  `FUNDING_VERIFICATION_DRIFT_OK`. E2E `prepaid-funding-verification` (V1–V6, positive posting through
  real services). Acceptance §4E records the requirements reconciliation and PR #46 CI evidence (PR job
  142943462223, post-merge job 142954306929).
- 2026-12-02 — **Phase 13-3C: prepaid manual funding (ADR-0026).** Branch `feat/phase-13-3c-prepaid-funding`;
  not deployed, not commercially active. First catalogued money-moving operation `prepaid.funding.manual`:
  maker-checker manual funding of a PREPAID billing account from a verified bank transfer (every amount, no
  self-approval), posting debit platform `cash_clearing:<CUR>` / credit tenant `customer_funds` in one
  balanced ledger transaction. Migration `20261201120000_prepaid_manual_funding` (additive): `PrepaidFundingRequest`,
  `StepUpConfirmation`, `AuthnMessageOutbox`, `StepUpGrant.confirmationId`, `FinancialOperation.authorizationPath`,
  `billing.prepaid_funding_request_create/_approve/_reject/_cancel`, `billing.operation_digest`,
  `funding_confirmation_view`, LC008, FA006, `EMAIL_CHANGED` revocation, one `cash_clearing` account per
  currency, policy `billing.funding.manual` (governed, wildcard-excluded). API: `POST /v1/auth/step-up/confirmations`,
  step-up `confirmationId` / `confirmationCode`, `POST|GET /v1/billing/funding-requests`, `GET …/{id}`,
  `POST …/{id}/approve|reject|cancel`. Drift `PREPAID_FUNDING_DRIFT_OK`; privilege `PRIV_CHECK_FUNDING_OK`.

### Security
- 2026-12-02 — **13-3D:** balances and statements need the new governed key `billing.balance.read`
  (MFA, ACTIVE assignment, database re-check per read); `billing.account.read` and `wallet.read` confer no
  balance visibility. Tenant scope fixed in the database; foreign ids and cursors look unknown; platform
  clearing accounts, totals and pending funding are platform-only; no direct ledger SELECT for any runtime
  role.
- 2026-12-02 — **13-3C-V:**
  - DL-1: deterministic advisory lock order in funding approvals, so reciprocal approvals no longer
    deadlock;
  - FA007: ALLOWED provisioning / transition audit rows must match a real same-transaction change by the
    same actor and tenant (RR-2-AUD narrowed; RR-2-AUD-META open);
  - verify-clean rebuilt from empty (VC-REBUILD-001 closed).
  Independent security review: no critical / high. Recorded EMAIL-VERIFY-001 and GOV-DL-001.
- 2026-12-02 — **RR-2 closed for money movement and authority changes:** the database verifies the operation
  digest of every step-up-protected writer (`_core` renames + wrappers; digest checked after the core so the
  existing refusal order is kept). **RR-TXSIG-001 closed for money movement:** out-of-band confirmation of the
  database-rendered transaction details (8-digit code, HMAC-only storage, SG005 in the database). Funding is
  impossible until an authentication-domain sender exists (TXSIG-DELIVERY-001, fail-closed). Independent
  security review fixes: confirmation rendering only for eligible funders, atomic attempt reservation,
  one-time code redacted from the outbox on delivery, separator-insensitive bank-reference uniqueness.
- 2026-12-01 — **TB-RR-1: authentication and financial process isolation (ADR-0025).** Branch
  `feat/tb-rr-1-process-isolation`, merged via PR #44 (`main` `2c243b4`); not deployed. CI — EXECUTED — PR
  required job 142650652779 + audit 142650653240; post-merge required job 142678677918 + audit 142678677234;
  all green (per-test CI counts not read). The general API (`telvyn_app`) no longer holds the
  `telvyn_authn` / `telvyn_finance` credentials, the TOTP key, or any key that can sign step-up evidence, and
  can no longer READ the TOTP material. New processes `src/authn/main.ts` (TOTP enrol/enable/disable/verify,
  step-up issuance; TOTP secrets re-encrypted as `m1:` AES-256-GCM under `MFA_ENCRYPTION_KEY`, legacy ciphertext
  readable only with `MFA_LEGACY_DECRYPTION_KEY`; per-user TOTP failure limit; recovery codes still excluded from
  financial step-up) and `src/finance/main.ts` (the seven financial writes and the governance operations;
  verifies the authn attestation, recomputes the operation digest, consumes the grant, writes the financial
  audit). Internal calls carry Ed25519 caller assertions (issuer, audience, operation, body SHA-256, single-use
  jti, at most 30 s, 5 s skew), 16 KiB body cap, strict schemas; per-callee timeouts authn 5 s / finance 15 s
  (finance covers its bounded lock-retry budget); an upstream 500 stays a generic 500 (audit-atomicity
  contract), 502/503/504 / timeout / transport failure give 503 + `Retry-After: 5`, sanitized. Per-process zod
  config with `<NAME>_FILE` secrets, refusal of any other process's secret and of non-runtime credentials
  (`MIGRATOR_DATABASE_URL`, `E2E_FIXTURE_DATABASE_URL`); dotenv autoload removed (`TELVYN_ENV_FILE` opt-in,
  refused in production); bounded pools (OPS-POOL-001 budget in DEVOPS).
  Migrations (additive; no historical migration edited):
  `20261201090000_process_isolation` (`StepUpGrant.operationDigest` + format CHECK + SG001 immutability;
  `telvyn_app` loses all `StepUpGrant` privileges; column-level `User` / `Membership` reads for `telvyn_authn` /
  `telvyn_finance`), `20261201090100_governance_actor_serialization` (`fin_gov_actor_check` takes the actor's
  user → membership → tenant advisory locks and `FOR SHARE` on the actor's governance assignment, VOLATILE — the
  approval-versus-revocation race is serialized by the database), `20261201090200_general_runtime_totp_isolation`
  (`telvyn_app` loses SELECT on `User.mfaSecretEnc` / `mfaLastTotpStep`; column grants; general-API reads name
  their columns via `src/auth/user-columns.ts`) and `20261201090300` (below). Drift `PROCESS_ISOLATION_DRIFT_OK`,
  `GOV_ACTOR_SERIALIZATION_DRIFT_OK`, `GENERAL_RUNTIME_TOTP_ISOLATION_DRIFT_OK`; privilege-check probes for the
  TOTP columns, including UPDATE (column check moved to `pg_attribute`). **Public contract:** `POST /v1/auth/step-up` requires
  `operation` and returns `attestation`; the seven financial write bodies require `stepUpAttestation`;
  `POST /v1/auth/mfa/enroll` returns 409 while MFA is enabled; 503 documented. New: `docker-compose.isolation.yml`
  (non-root, read-only, `cap_drop: ALL`, no-new-privileges, per-service DB networks, health checks),
  `apps/api/Dockerfile`, `.dockerignore`, `scripts/dev/isolation-secrets.mjs` (`.secrets/` git-ignored),
  `start:authn` / `start:finance`. QA-LEASE-001: the lease / fence clients now pin
  `max_idle_connection_lifetime` (demonstrated Prisma connection recycling at ~300 s); stall diagnostics added;
  protection unchanged. Also records the 13-3B CI job ids (PR #43: 142059516235 / 142059515588; post-merge
  142064473134 / 142064472345).
  Migration `20261201090300_governance_lock_order_and_totp_write_isolation` (independent security review: actor's
  platform-tenant key first — no approve-each-other deadlock; per-column `User` UPDATE excluding the MFA
  columns — closes an AZ010 equality oracle). Review fixes also: operation digest hashes strings byte-exact
  (no NFC normalization), `TELVYN_ENV_FILE` re-checked after loading, image code root-owned.
  Evidence — EXECUTED on verify-clean (5436/6383) and scratch databases: clean replay from empty 35/35
  migrations (`telvyn_trust_scratch_6`); verify-clean 31 → 35 incrementally; checksums 35/35 byte-exact; 14/14
  drift blocks; privilege checks OK; API unit 62 files / 831 tests; web 39 files / 257 tests; typecheck, lint,
  `prisma validate`, API and web production builds clean; generated contract in sync; image built, runs as
  `node` (uid 1000) with root-owned code, boot refused without secrets (variable named, no value). Full guarded
  E2E: run 4 on the final code **43 files (40 passed, 3 skipped) / 550 tests (547 passed, 3 skipped)**,
  uninterrupted; run 3 (before the review fixes) 545 passed / 3 skipped, uninterrupted; runs 1–2 aborted
  fail-closed on "heartbeat stalled" (QA-LEASE-001 stays open). Process-isolation E2E 11/11 against three
  spawned processes; governance 45/45 incl. RACE-1..5 (blocking proven with `pg_blocking_pids`) and RETRY-1.
- 2026-11-30 — **Phase 13-3B: financial permission governance and maker-checker (ADR-0024; ADR-0022
  Amendment 11 and ADR-0023 pointers).** Implemented on branch `feat/phase-13-3b-financial-governance`; not
  merged, not deployed. Every `billing.*` key is now effective **only** through an ACTIVE
  `FinancialPermissionAssignment` of a live, MFA-enabled member of an ACTIVE tenant — in the SQL helper
  `billing_account_actor_has_permission`, provisioning BP002, `TenantGuard` and `TenancyService.authorityOf`
  (shared `membershipAuthority`, which also ignores soft-deleted / other-tenant roles and requires an ACTIVE
  user); role grants of `billing.*` keys confer nothing. Migration
  `20261130210000_financial_permission_governance`: `FinancialPermissionPolicy` (10 keys, drift-pinned),
  `FinancialPermissionRequest`, `FinancialPermissionAssignment`, append-only `FinancialPermissionEvent` with
  deferred audit atomicity (FG090); guards FG091–FG096; twelve `billing.fin_gov_*` functions owned by the new
  NOLOGIN role `telvyn_fin_gov` (EXECUTE `telvyn_finance` on the six entry points); automatic, permanent
  revocation when a membership / user leaves ACTIVE or MFA is disabled. Migration
  `20261130210100_financial_permission_governance_acl` additively re-issues the function ACLs as the owner (the
  first migration's ACL statements were ignored as a non-owner; caught by the drift check before commit; no
  checksum edited). New wildcard-excluded keys `billing.governance.request|approve|revoke|read` (OWNER_ONLY,
  provisioned only by the new admin script `scripts/db/fin-gov-bootstrap.sql` — not run for any real user) and
  step-up purposes `financial_permission.request|approve|reject|cancel|revoke`. Scripts:
  `trust-roles-bootstrap.sql` creates `telvyn_fin_gov`; `ledger-migration-pre/-post.sql` open / close its
  migration window; grant scripts keep `telvyn_app` to four assignment columns; drift block `FIN_GOV_DRIFT_OK`
  and TB-R2 allow-list; `PRIV_CHECK_GOVERNANCE_OK`. Denied governance attempts are recorded as DENIED
  `FinancialAuditEvent`s. OSF-GOV-001 remediated (EXECUTED (verify-clean rebuilt from empty with owner approval, 2026-11-30): 31/31 migrations applied after `trust-roles-bootstrap.sql`, none failed or rolled back; checksums 31/31 byte-exact (no tracked migration modified); 11/11 drift blocks incl. `FIN_GOV_DRIFT_OK` (G-R1..G-R9); `PRIV_CHECK_OK` + `PRIV_CHECK_GOVERNANCE_OK`; API unit 56 files / 769 tests; full guarded E2E (run alone): 4 sequential guarded batches (each with its own run lease and Gate A/B, 31 migrations) covering all 42 files: 39 files passed / 3 skipped, 522 tests passed / 3 skipped — single-process full runs aborted fail-closed on run-lease loss (QA-LEASE-001: the pinned lease connection is transparently re-established after a local TCP reset; guard not weakened); governance suite 39/39 (incl. security-review cases SR-M1, SR-M3a, SR-M3b, SR-L1); web 39 files / 257 tests; typecheck, lint, `prisma validate`, production build green; gitleaks 0 findings (53 changed files). An earlier pre-hardening run (30 migrations) lost its run lease while build/unit ran concurrently and aborted fail-closed (QA-LEASE-001; lease not weakened); CI EXECUTED — PR #43 (commit `cd55f2a`): required job 142059516235 + advisory dependency audit 142059515588 green; merged to `main` as `7962fcd`; post-merge required job 142064473134 + audit 142064472345 green). No financial permission assigned
  to a real user; production posting catalogue empty; TB-RR-1 mandatory before commercial activation; Commercial
  Beta NOT READY.
- **Step-up expiry is now enforced by the database (SG004)** — migration `20261130210200_step_up_expiry_enforcement`: a guard refuses consuming an expired `StepUpGrant` for every consumer (provisioning BP003, lifecycle BL003, `ledger_context_authorize`, governance FG003), closing a pre-existing S1 gap where a compromised `telvyn_finance` could consume a grant past its 300 s life (found by the 13-3B governance E2E suite, case 11c).
- **Security-review hardening (Phase 13-3B)** — migration `20261130210300_financial_permission_governance_hardening` (additive): step-up expiry measured with `clock_timestamp()` and grants issued after the consuming transaction began refused (SG004, M1); approval and the membership/user/tenant revoke triggers serialise on shared advisory locks (M2); `Tenant.type` is owner-only (AZ012), the effective-authority helper re-checks the policy's tenant types, and a tenant leaving ACTIVE revokes its assignments (`TENANT_INACTIVE`, no restoration) (M3); one revoke grant revokes at most one assignment (L1); the FIXTURE interlock reads the database-level marker (L3); PostgreSQL 18 asserted. The bootstrap script re-checks eligibility in its INSERT and records operator and client (L2). Residuals and GOV-RATE-001: ADR-0024 "Security review".
- 2026-11-30 — **Phase 13-3A: financial trust-boundary remediation (ADR-0023; ADR-0022 Amendment 10).**
  FIN-TRUST-001/002/003 remediated for credential compromise. New runtime identities `telvyn_authn` (MFA
  state, recovery codes, step-up issuance) and `telvyn_finance` (financial functions, grant consumption,
  financial audit), created by `scripts/db/trust-roles-bootstrap.sql`; the API now requires
  `AUTHN_DATABASE_URL` and `FINANCE_DATABASE_URL`. Migrations `20261130190000_financial_trust_boundary`
  (operation catalogue `FinancialOperation` — empty; single-use same-transaction
  `LedgerPostingAuthorization`; operation-keyed `ledger_context_authorize` v2 with `LC007`; `ledger_post`
  requires the authorization (`LG040`); deferred posting-audit constraint (`LG041`); protected-authority,
  MFA-state and trusted-writer guards `AZ001`–`AZ005`, `AZ010`, `AZ011`; `telvyn_app` loses every financial
  EXECUTE and its `StepUpGrant` / `FinancialAuditEvent` privileges) and
  `20261130190100_trust_boundary_audit_read_scope`. Drift (`TRUST_BOUNDARY_DRIFT_OK`), CI privilege checks,
  E2E target guard (Gate A/B for the new identities), CI workflow and `e2e-local.ps1` updated. The S9 probes
  were re-run against all three identities and now fail closed; ledger-invariant suites use owner fixtures in
  the reserved `e2e_fixture.` namespace. Residual risks (process isolation TB-RR-1, RR-2..RR-5) and the
  per-finding record: `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4A. No posting operation, funding, payment,
  refund or wallet activation; nothing deployed.

### Added
- 2026-11-30 — **Phase 13-3B: financial permission governance API (contract-first).** Eight operations under
  `/v1/platform/financial-permission-requests` (create, list, get, approve with `expectedDetailsHash`, reject,
  cancel) and `/v1/platform/financial-permission-assignments` (list, emergency revoke); generated web contract
  types updated. RFC 7807 problem bodies gain an optional stable `code` (`^[a-z][a-z0-9_]{2,63}$`, server-set,
  backward compatible), e.g. `request_expired`, `step_up_required`. No governance web UI (UI-GOV-001, recorded
  deviation). Docs: ADR-0024, `docs/design/TB-RR-1-process-isolation.md` (PROPOSED, not implemented),
  `FINANCIAL_FOUNDATION_ACCEPTANCE.md` §4B, SECURITY / DATABASE / BILLING / API / DEVOPS / RUNBOOK / ROADMAP /
  PROJECT_STATE.
- 2026-11-30 — **Phase 13-2B S9: financial foundation closure.** `docs/FINANCIAL_FOUNDATION_ACCEPTANCE.md`
  (requirements-to-evidence matrix, S7 reconciliation, trust-boundary assessments, activation register, Phase
  13-3 plan) and ADR-0022 Amendment 9. New `test/financial-trust-boundary.e2e.test.ts` records the runtime-role
  privilege inventory and proves, with rolled-back probes, FIN-TRUST-001 (direct `ledger_post`), FIN-TRUST-002
  (step-up grant manufacture) and FIN-TRUST-003 (runtime-writable authority tables) — all OPEN activation gates.
  S7 suite gains a concurrent-lifecycle-change test. Verdicts: foundation ACCEPTED WITH CONDITIONS; commercial
  activation NOT READY. No migration, no product-code change.
- 2026-11-30 — **Phase 13-2B S7: trusted ledger-context minting boundary (inert).** ADR-0022 Amendment 8
  (S7-R1..R9). `FinancialAuthorizationService.mintLedgerContext` is the only producer of trusted ledger
  contexts (architecture test + ESLint import rule). It mints inside the caller's tracked transaction after
  catalog, scope, explicit permission + MFA and same-transaction step-up checks, and after the new SECURITY
  DEFINER `billing.ledger_context_authorize` (migration `20261130150000`) re-verifies the actor, grant,
  scope, lifecycle and linked ledger accounts under the BA-07 account lock. Contexts are single-use and bound
  to their transaction, BillingAccount, currency and ledger accounts; `LedgerPostingService` enforces both.
  The decision is audited as `ledger_context.mint` (ALLOWED same-transaction, DENIED own-transaction). The
  production operation catalog is empty — no posting operation, posting permission or matrix entry exists,
  and nothing calls the service. Drift block `LEDGER_CONTEXT_DRIFT_OK`, runtime privilege negatives, unit
  and E2E tests through the restricted runtime role. The runtime `StepUpGrant` insertion weakness is assessed
  (does not widen S7) and stays OPEN.

### Fixed
- 2026-11-30 — **S8 financial reads: capacity exhaustion is a 503, not a 500.** Under heavy concurrent load
  a read could not start its interactive transaction within 5 s (Prisma P2028) and surfaced as an HTTP 500.
  `financial-read.errors.ts` now maps P2024 / P2028 and SQLSTATE 57014 / 53300 to 503 "temporarily at
  capacity; retry shortly" (403 / 400 / 404 unchanged; other faults stay 500; logs carry the code only).
  OpenAPI declares 503 on the seven S8 read operations. Unit tests plus E2E with real P2028 / 57014 errors
  captured through the restricted runtime role.
- 2026-11-30 — **S8 E2E harness flake (test-only):** post-merge CI on `main` `c36d84f` (job 141723682366)
  failed one S8 test — the concurrent-read case ended with `read ECONNRESET` after 39 ms (it had passed on
  the PR's CI and locally). The suite drove supertest against a non-listening server, so each request opened
  and closed its own listener while up to 18 requests ran at once. The suite now listens once on an ephemeral
  loopback port. No product code, schema or contract change.

### Added
- 2026-11-30 — **Phase 13-2B S8 — restricted financial metadata reads** (ADR-0022 Amendment 7; NOT
  deployed; commercial billing not activated; metadata only — no balances, statements or exports):
  - Tenant `GET /v1/billing-accounts`, `/{id}`, `/{id}/transitions` (own tenant only) and platform
    `GET /v1/platform/billing-accounts`, `/{id}`, `/{id}/transitions`, `/v1/platform/financial-audit-events`
    (cross-tenant, audited in `AuditLog`).
  - Wildcard-excluded, MFA-only keys `billing.account.read`, `billing.lifecycle.read`, `billing.audit.read`
    (catalog 38 permissions; assigned to no role).
  - Migration `20261130090000_financial_read_foundation`: five SECURITY DEFINER read functions + two
    owner-only helpers; runtime EXECUTE only; no table SELECT restored (X-R03 resolved); masked projections;
    keyset pagination (25 / 100); READ ONLY + 5 s statement timeout.
  - `FINANCIAL_READ_DRIFT_OK` drift block and runtime privilege negatives; S8 E2E + contract unit tests.
  - Docs: ADR-0022 Amendment 7, BILLING (visibility table, LIFECYCLE-POLICY-001), SECURITY (permission
    model, tenant visibility matrix, honest limits, register), DATABASE (functions, grants, query plans),
    API, ROADMAP, PROJECT_STATE.

### Changed
- 2026-11-30 — **S6 merge reconciliation (docs only):** S6 MERGED (`main`, PR #35, merge `cd06bb3`, 2026-11-30; PR CI job 141675546414 and post-merge CI job 141678520853 green). PROJECT_STATE, ROADMAP, BILLING and
  SECURITY status lines updated from "PR open, merge not authorized" to merged. No code or schema change.

### Added
- 2026-11-28 — **Phase 13-2B S6 — BillingAccount lifecycle transitions + ordered account locking** (owner
  decisions S6-D1..D4, ADR-0022 Amendment 6; NOT deployed; commercial billing not activated; no money
  movement):
  - `POST /v1/platform/billing-accounts/{id}/transitions` — platform-only; ACTIVE↔SUSPENDED
    (`billing.account.suspend`), ACTIVE/SUSPENDED→CLOSING, CLOSING→ACTIVE, CLOSING→CLOSED
    (`billing.account.close`); CLOSED terminal; fresh step-up (purpose `billing_account.transition`) and a
    owner-approved reason code every time (not edge-scoped, no authority); mandatory Idempotency-Key
    (replay 200 / conflict 409); 503 after at most 4 attempts (1 + 3 retries, each rolled back).
  - Closure requires a zero ledger balance only — NOT commercial closure readiness (reservation, invoice,
    unsettled-usage and obligation checks remain mandatory before activation).
  - Migration `20261128180000_billing_account_lifecycle`: append-only `BillingAccountTransition` (BL011),
    deferred completeness BL010, `billing.billing_account_lock_ordered` (ascending id, `lock_timeout` 2 s),
    SECURITY DEFINER `billing.billing_account_transition` (BL001–BL009; zero-balance closure).
  - Permission catalog: `billing.account.suspend`, `billing.account.close` (wildcard-excluded, MFA-only).
    Financial audit catalog: `billing_account.transition` (an operation may now name several permissions).
  - Tests: `test/billing-account-lifecycle.e2e.test.ts` (23), lifecycle contract unit tests (10), writer and
    permission-catalog tests extended; drift block `BILLING_ACCOUNT_LIFECYCLE_DRIFT_OK`, privilege negatives.
  - Evidence (EXECUTED on `verify-clean`, 2026-11-28): 23/23 migration checksums match; every drift block incl. `BILLING_ACCOUNT_LIFECYCLE_DRIFT_OK` and `PRIV_CHECK_OK`; S6 E2E 23/23; full E2E lane 35 files passed / 3 skipped, 392 tests passed / 3 skipped; API unit 50 files / 606 passed; web 39 / 257 passed; typecheck, lint and production build green.
- 2026-11-28 — **Phase 13-2B S5 — platform BillingAccount provisioning** (owner decisions O1–O7; NOT
  deployed; commercial billing not activated; no money movement):
  - `POST /v1/auth/step-up` — TOTP-only, single-use, 300 s step-up grant bound to user, session, tenant
    and purpose (recovery codes refused; rate-limited; security events on issue/failure).
  - `POST /v1/platform/billing-accounts` — platform-only, explicit `billing.account.provision` (first
    wildcard-excluded key; MFA-only; no auto-grant, no runtime assignment path), fresh step-up grant,
    mandatory Idempotency-Key (16–128 chars, versioned fingerprint, replay 200 / conflict 409, no expiry).
    One transaction: PREPAID BillingAccount (`BA-YYYY-XXXXXXXXXXXX`, random, unique, immutable) +
    `customer_funds` ledger account + ALLOWED financial audit event; grant consumed in that transaction.
  - Migration `20261128150000_billing_account_provisioning`: `provisionedByUserId`, format CHECKs,
    SECURITY DEFINER `billing.billing_account_provision` (DB re-checks platform, MFA, explicit permission,
    same-transaction grant consumption, target eligibility), deferred completeness constraint BP010,
    attribution guard, no-network-data CHECK on the financial audit.
  - Financial audit: typed per-operation schemas (O6), DENIED attempts in their own transaction, inserts
    without RETURNING; tracked-transaction provenance (`runInTrackedTransaction` + live-transaction probe).
  - New clean isolated E2E profile `verify-clean` (PG 127.0.0.1:5436 / Redis 6383).
  - Tests: `test/billing-account-provisioning.e2e.test.ts` (31), provisioning contract unit tests (8),
    writer unit tests extended (25 total); S2/S3/S4 suites adapted to the new formats.
  - Evidence (EXECUTED on `verify-clean`, 2026-11-28): 22/22 migration checksums match; every drift block
    incl. `BILLING_ACCOUNT_PROVISIONING_DRIFT_OK` and `PRIV_CHECK_OK`; full E2E lane 34 files passed /
    3 skipped, 369 tests passed / 3 skipped; API unit 49 files / 593 passed; web 39 / 257 passed;
    typecheck, lint and production build green. CI evidence is recorded on the PR.

### Security
- 2026-11-28 — **S6 privilege decision (ADR-0022 Amendment 6, S6-D2):** the planned runtime column-level
  UPDATE on `BillingAccount` was **not granted**; `telvyn_app` still holds no BillingAccount privilege and no
  access to the transition history. Lifecycle changes run only through the SECURITY DEFINER
  `billing.billing_account_transition`; the function owner gains `UPDATE ("status","updatedAt")`.
- 2026-11-28 — **S5 privilege changes:** runtime `SELECT` on `FinancialAuditEvent` revoked (INSERT only,
  O7); the planned direct `BillingAccount` INSERT/SELECT grant for `telvyn_app` was **rejected** as a
  material authorization weakness — the runtime still holds no BillingAccount privilege and provisions only
  through the definer function. IP address / user agent are no longer stored in the financial audit (O6).
- 2026-11-28 — **P1 — role-assignment escalation correction** (pre-S5 mandatory prerequisite; closes S2
  review item X-R10):
  - `setMemberRoles` now runs in one tenant-locked transaction. It re-derives the actor's authority
    from the database and refuses: self-modification; conferring permissions the actor lacks;
    modifying a member holding permissions the actor lacks; and removing the last active owner.
  - Deleting a custom role now requires holding every permission it confers.
  - Behaviour change: the `admin` system role can no longer assign `operator` / `auditor`.
  - New `test/role-escalation.e2e.test.ts` (10 tests).
- 2026-11-27 — **AUTO-001 — controlled autonomous development mode + project permission settings**:
  - New committed `.claude/settings.json`: narrow allow rules for read-only Git/GitHub checks,
    pinned pnpm typecheck/lint/test/build and read-only browser page reading; deny rules for
    force-push / hard reset / branch deletion, `gh pr merge` / secrets / token, Prisma
    `migrate reset` / `migrate dev` / `db push` / `--shadow-database-url`, dropping databases,
    container/volume removal, the protected PostgreSQL 5432–5434 and Redis 6379–6381 ports, `.env`
    reads and browser JavaScript execution. Text-matching deny rules are defense in depth, not a
    security boundary; the INC-DB-001 E2E guards remain the enforcing control.
  - `CLAUDE.md` gains the AUTO-001 section: stop conditions, INC-DB-001 controls kept in force,
    approvals do not chain (commit / push / PR / merge each need explicit approval).
- 2026-11-27 — **INC-DB-001B — fail-closed E2E test-environment safety** (incident INC-DB-001, see
  `docs/incidents/INC-DB-001.md`):
  - The default Vitest lane is now unit-only and pins `.invalid` data-plane sentinels. The package
    scripts are `test` (unit) and `test:e2e` (guarded).
  - New two-stage guard. Gate A (pre-connection): profile/URL allowlist, protected ports
    5432/5433/6379/6380 refused in every profile. Gate B (post-connection, read-only): database,
    role, server, migrations, DB marker `telvyn.e2e_instance`, Redis marker + DB.
  - Review fixes (INC-DB-001B-R):
    - **M2:** the DB marker must be a database-level setting only. Role-level or
      cluster-level copies, session overrides and test-role database ownership are
      refused.
    - **M1:** an exclusive run lease (PostgreSQL session advisory lock) refuses a second
      concurrent run on the same instance (`INSTANCE_BUSY`).
    - `scripts/test/e2e-local.ps1` now propagates the lane's exit code (a refused run
      used to exit 0), and `-Files` forwards file filters correctly.
  - Verification hardening (INC-DB-001B-PRE2):
    - **N2:** lease loss now stops the workers. Every test worker holds a shared
      worker-fence advisory lock and re-verifies the lease session each second; on
      loss it SIGKILLs itself (Vitest stubs `process.exit` in workers). A new run is
      refused (`INSTANCE_BUSY`) while any worker of an earlier run is still connected.
      The lane is pinned to `pool: "forks"`. Gated live drill
      `test/e2e-lease-drill.e2e.test.ts` (local-verify only).
    - **N1:** Gate B refuses a test role that is a member of the database owner role.
    - **L1:** Gate A refuses URL fragments and repeated query parameters.
    - New explicit profile `local-verify` (`127.0.0.1:5435` / `telvyn_safety_verify`,
      Redis `127.0.0.1:6382`), `docker-compose.local-verify.yml`, a third approved
      marker pair, and `e2e-local.ps1 -Profile`.
  - Retired the `TELVYN_E2E_ALLOW_TARGET` bypass. Removed every shared-target `??=` fallback.
    `fixture-db` is built only after the guard, from the fixture URL.
  - Run-scoped ownership and cleanup: run email domain, tenants via run users, run name prefixes,
    `SCAN`-only Redis cleanup of run-owned keys, GLOBAL kill switch deleted only if created by the run.
  - CI: services published on 55432/56379, a marker step, separate unit and E2E steps. New
    `scripts/db/e2e-instance-marker.sql`, `apps/api/scripts/mark-e2e-redis-instance.ts`,
    `scripts/test/e2e-local.ps1`.
  - No production code, schema or migration change. The 13 test tenants left in the legacy
    database by the incident are intentionally untouched (owner decision).

### Added
- 2026-11-28 — **Phase 13-2B S4 — chart of accounts foundation** (ADR-0022 Amendment 5 BA-10; owner
  decisions D1–D6). Migration `20261128090000_chart_of_accounts_foundation`: immutable nullable
  `LedgerAccount.billingAccountId` with a composite same-tenant/same-currency FK (RESTRICT/RESTRICT) onto the
  new unique `BillingAccount(id, tenantId, currency)`; three CHECKs, a per-(BillingAccount, taxonomy) partial
  unique index and the `ledger_account_link_guard` trigger (LA001–LA007); restricted SECURITY DEFINER
  `billing.ledger_account_open` (platform context, row lock, no dynamic SQL, PUBLIC and runtime EXECUTE
  revoked). One taxonomy only: `customer_funds` (LIABILITY / CREDIT, PREPAID). Column-scoped privileges for
  `telvyn_ledger_fn`. Drift (`CHART_OF_ACCOUNTS_DRIFT_OK`) and privilege checks extended. **Inert** — no
  caller, endpoint, posting or platform account; not active commercial billing. Not deployed. Also: S2 review
  registers reconciled (`BILLING.md`), QA-LEASE-001 recorded (`SECURITY.md`).
- 2026-11-27 — **Phase 13-2B S2 — financial audit foundation** (ADR-0022 Amendment 5 BA-14; owner decisions
  F1–F7). Migration `20261127120000_financial_audit_foundation`: dedicated append-only `FinancialAuditEvent`
  (typed attribution columns, composite same-tenant BillingAccount FK, RESTRICT FKs to user/tenant/step-up
  grant/ledger transaction; format and metadata-size CHECKs; guard triggers FA001–FA005; runtime SELECT +
  INSERT only). Internal `FinancialAuditWriter`: writes only through the caller's transaction (fail closed,
  no fallback client, no retry), server-derived actor, sensitive-key denylist. **Inert** — empty operation
  catalog, no endpoint or caller; not active commercial billing. Grant, drift and privilege-check scripts
  extended. Reconciled onto `main` after INC-DB-001B (#29) and AUTO-001 (#30). Not deployed.
- 2026-11-26 — **Phase 13-2B S1 — financial authorization foundation** (ADR-0022 Amendment 5 BA-08,
  BA-15; owner decisions G1–G4). Permission catalog gains the `wildcardExcluded` flag: such keys are never
  covered by `*`/`x.*`, never materialized by wildcard expansion (seed and runtime), effective only for users
  with MFA (`TenantGuard`), and cannot be conferred through custom roles or role assignment in S1 (403,
  fail closed). No key is flagged yet (first named in S5). **`wallet.credit` retired** (catalog, stored
  grants and permission row). **TOTP replay guard**: `User.mfaLastTotpStep`; a TOTP code is accepted at
  most once on every path (enable, login, step-up). **Inert `StepUpService` + `StepUpGrant`**: server-side,
  single-use, 300 s, bound to user/session/tenant/purpose, TOTP-only, atomic consumption that can join the
  caller's transaction; DB CHECKs (purpose format, 300 s cap) and guard trigger (SG001 immutable binding,
  SG002 single-use, SG003 no pre-consumed insert). Migration `20261127090000_financial_authz_foundation`;
  `telvyn_app` gets SELECT + INSERT + UPDATE(`consumedAt`) on `StepUpGrant` only. Grant scripts, drift check
  (`FINANCIAL_AUTHZ_DRIFT_OK`) and privilege check extended. New `test/financial-authz-foundation.e2e.test.ts`
  (22) and unit tests (12). Behaviour change: re-using a TOTP code (same time step) is now refused —
  `auth.e2e` adjusted accordingly. No endpoint, no financial permission granted to any role, no money
  movement. Verified on the isolated env only; not deployed.
- 2026-11-26 — **Phase 13-2B S3 — BillingAccount inert database foundation** (ADR-0022 Amendment 5
  BA-01/02/04/05/06/13, X-1; owner decisions S3-D1..D4, E). Migration
  `20261126120000_billing_account_foundation`: `BillingAccount` model + `BillingMode` /
  `BillingAccountStatus` enums; tenant FK and same-tenant composite successor FK, both RESTRICT; unique
  account number, `(tenantId, provisioningKey)`, `(successorOfId, tenantId)`; raw SQL non-blank-label and
  no-self-succession CHECKs, partial unique default per (tenant, currency) among ACTIVE/SUSPENDED, partial
  expression unique `lower(btrim(label))` per tenant among non-CLOSED; `billing.billing_account_guard`
  trigger (BA001 immutable identity, BA002 CLOSED terminal, BA003 insert must be ACTIVE, BA004 owner must be
  CUSTOMER/RESELLER; DB-maintained `statusChangedAt`). **`telvyn_app` holds no privilege on the table**
  (REVOKE in the migration; `no_runtime_tables` exclusion in `ci-bootstrap-grants.sql` and
  `ledger-dev-grants.sql`). `ledger-drift-check.sql` adds `BILLING_ACCOUNT_DRIFT_OK`;
  `ci-privilege-check.sql` asserts 42501 on eight runtime operations. `BillingAccount` added to
  `TENANT_SCOPED_MODELS` (+ unit tests). New `test/billing-account-foundation.e2e.test.ts` (27 invariant,
  concurrency and privilege tests). Inert: no endpoint, service, caller, rows, ledger link or money
  movement. `ROADMAP.md` records the owner-approved S1–S9 slice register and order; `DATABASE.md`,
  `BILLING.md`, `PROJECT_STATE.md` updated; `LEDGER_FOUNDATION.md` ADR-0010 citation relabelled.
  Verified on the isolated env only; not deployed.
- 2026-11-26 — **Phase 13-2A — commercial billing architecture decisions recorded** (docs only).
  The owner approved the 13-2A decision register; recorded as **ADR-0022 Amendment 5** (§"Phase 13-2A
  architecture decisions"): BA-01..BA-15 decided; **OB-1 resolved** (COA foundation in 13-2, prepaid
  accounts + matrix before 13-3, postpaid before 13-4); **OB-2 resolved** (dependency-based gates
  supersede "before 13-9" — financial RBAC, same-transaction audit and step-up land with 13-2);
  FIX-03 (approved vs open items separated in the Amendment 4 closing list), FIX-04/05 (approved
  boundaries and gates written in); X-1 (no `deletedAt` on BillingAccount, documented exception);
  X-2 (the "ADR-0010 audit model boundary" citation relabelled — ADR-0010 contributes only the
  append-only-transitions / no-OLTP-firehose principle); X-4 (fraud-plane money-as-`number` is a
  separate pre-integration task). `ROADMAP.md` 13-2A gate marked COMPLETE with the decision summary;
  `PROJECT_STATE.md` and `BILLING.md` updated. **Architecture approval only — Phase 13-2B
  implementation is not authorized.** No source, test, schema, migration, privilege, dependency, or CI
  change; no tests run.
- 2026-11-26 — **DOC-013A — DOC-013 follow-up clarifications** (docs only, no policy change).
  `ROADMAP.md` row 13 now states **Phase 13 IN PROGRESS** and that 13-2 through 13-9 are not
  implemented; two open boundary decisions added to the 13-2A gate — **OB-1** chart-of-accounts timing
  (the ADR-0022 "before 13-2" vs "before 13-3" inconsistency, with a proposed boundary for owner review
  only) and **OB-2** financial-authorization timing (RBAC / step-up / visibility / audit "before 13-9" vs
  the first money-moving slice, 13-3); BA-08/10/12/14/15 marked timing OPEN. ADR-0022 Amendment 4
  clarified: account-level currency and the D3 account lock relabelled **ACCEPTED BUT NOT IMPLEMENTED**;
  the D3 lock-anchor policy and owner decision 3 (configurable TTL, per-account exposure limits) no
  longer read as unapproved; the chart-of-accounts inconsistency recorded as OPEN. No source, test,
  schema, migration, privilege, dependency, or CI change; no tests run.
- 2026-11-26 — **DOC-013 — post-Phase-13-1 documentation reconciliation** (docs only). Records that
  **13-1F merged in PR #23** (`df774ca`, merge `d24a142`) and **Phase 13-1 is CLOSED AND ACCEPTED** at
  `main` `d24a142` (post-merge run reported as `45704231153` SUCCESS; logs not inspected in DOC-013);
  NOT deployed. `PROJECT_STATE.md` / `BILLING.md` stale "13-1F pending PR merge" wording corrected (the
  2026-11-25 entries below are kept as historical). **ADR-0022 Amendment 4** — reconciliation only, no
  policy change: the two pre-13-1 open decisions marked resolved (R2/R4/R5) and a classified
  implementation-reconciliation table added; all commercial decisions remain open. `ROADMAP.md` adds the
  design-only **Phase 13-2A** gate (BA-01..BA-15) — **NOT STARTED, owner approval required**. No source,
  test, schema, migration, privilege, dependency, or CI change; no tests run.
- 2026-11-25 — **CI-002 — F04 test database-URL portability fix** (`fix(test)`, `0b0d33e`). The Phase
  13-1D+E concurrency e2e test built the F04 single-connection client URL as
  `` `${DATABASE_URL}&connection_limit=1` ``; a query-free CI `DATABASE_URL` made the `&` fuse into the
  database name (`telvyn&connection_limit=1`), failing PR CI run `45665876957` at the test step **before**
  any financial-isolation assertion ran (it passed locally only because the mapped local DSN already
  carried a query). Fix: a module-local `singleConnectionUrl()` using the WHATWG `URL` API +
  `searchParams.set("connection_limit","1")` — exactly one `connection_limit=1` whether or not a query is
  present, host/port/db + unrelated params preserved, fail-closed on a missing/malformed DSN; six colocated
  credential-free portability tests added; **all original F04 assertions preserved**. Query-free and
  query-bearing real-PostgreSQL runs both pass. Corrected PR CI `45679868661` green; **merged to `main` in
  PR #22** (merge commit `68d4da2`); post-merge CI `45684728547` green (**API 619 passed / 2 skipped**,
  web 257, build 19/19). Test-only: no ledger behavior, schema, privilege, dependency, or CI-workflow change.
- 2026-11-25 — Phase 13-1D+E — **exact money utilities + secure internal ledger integration, with
  financial-security/concurrency hardening** (ADR-0022; `docs/LEDGER_FOUNDATION.md`). **Application-layer
  only; **merged to `main` in PR #22** (`9ed2c04`; later corrected by CI-002 `0b0d33e`), NOT deployed; the
  merged DB foundation is unchanged.** 13-1E additions: trusted-context provenance hardened to a **module-private
  WeakSet capability registry + deep-frozen fields** (not merely a Symbol brand a spread/clone/
  `getOwnPropertySymbols` copy could carry — forgery proven rejected); fingerprint full-field-sensitivity
  + leg-multiplicity + order-insensitivity coverage; **deterministic real-PG concurrency proven by
  direct `pg_blocking_pids` lock evidence** (a distinct backend observed blocked specifically BY the
  holder, not by timing alone): the blocked second writer replays the committed txn → one claim;
  waiting-writer rollback → the blocked writer then commits, no orphans; uncertain-commit recovery
  (reissue returns the original, simulated result-loss — not a network partition), and single-connection
  **transaction-local GUC isolation** (one `pg_backend_pid`, GUC reverts after commit AND rollback — no
  stale value); fresh `LEDGER_DRIFT_OK` + ledger `PRIV_CHECK` on the isolated e2e DB. Honest residual
  (reported, not closed): *which* operations/owners may post is the DEFERRED commercial RBAC — the service
  stays inert (no production caller; the only `ledger_post` call site is the adapter). A pure,
  dependency-free **money utility** (`apps/api/src/billing/money.ts`): signed **BigInt micros**
  (1 unit = 1e6 micros), strict decimal-string parsing (optional sign, ≤6 fractional digits; rejects
  `number`/NaN/Infinity/scientific/hex/separators/empty/oversized/>6-digits/out-of-±1e15 incl.
  MIN-BIGINT), canonical decimal + exact integer-micros serialization (never a JS `number`, never
  raw BigInt to JSON), exact add/sub/negate/compare and overflow-safe aggregate `sum`, with per-leg
  (non-zero, ±1e15) vs general (zero-allowed) vs aggregate (unbounded) bounds. A typed **posting
  contract** (`ledger-contract.ts`) matching the merged `billing.ledger_post(jsonb)` exactly: an
  **unforgeable, Symbol-branded `TrustedLedgerContext`** (the fail-closed authorization boundary —
  owner/actor/operation come from validated server state, never request input), a **canonical SHA-256
  idempotency fingerprint** (v1: fixed-key canonical JSON, decimal-string amounts, leg order
  insignificant) computed at the trusted boundary (the DB stores+compares it, it does not compute it),
  and a validated jsonb payload builder (amounts as exact integer strings). An internal
  **`LedgerPostingService`** (`ledger-posting.service.ts`, `BillingModule`): the **only** application
  path to `ledger_post`, **no HTTP/DTO/public endpoint, no commercial action** — inert until a future
  authorized operation invokes it. It requires a trusted context (rejects forged/plain objects),
  establishes `app.tenant_id`/`app.is_platform`/`app.actor_id` **explicitly + transaction-locally**
  (`set_config(..., true)`, parameterized, same tx client as `ledger_post` — no cross-connection, no
  inheritance), supports composable (`postInTransaction`, pending until the caller commits) and
  committed (`post`) results so success is never reported before deferred commit checks pass, and maps
  SQLSTATEs (LG001..LG033 / 23xxx / 42501 / 40001 / 40P01) to a **stable typed error hierarchy**
  (`ledger-errors.ts`) that never leaks SQL/credentials/payloads. **Honest trust limit:** `app.*` GUCs
  are caller-settable by `telvyn_app` — this adapter protects the normal trusted path, it is NOT RLS
  and does not defend against arbitrary SQL under a compromised runtime credential; RLS stays deferred
  (ADR-0005). Verified on the isolated PG18 env: **53 unit + 17 real-PG integration tests** (money/contract/
  adapter/provenance + authorized platform/tenant posts, exact micros, forged/missing/spread/cloned-context +
  cross-tenant + unbalanced rejection, idempotent replay + changed-payload conflict, clean rollback,
  `pg_blocking_pids`-verified concurrency, full connection-isolation matrix incl. direct tenant-A→tenant-B
  adjacency, runtime still 42501-restricted) alongside the
  unchanged 43 ledger DB tests; full regression **API 619 passed / 2 skipped (73 files)** (613 at `9ed2c04`;
  +6 CI-002 portability tests in `0b0d33e`), **web 257
  passed (39)**, **web build 19/19** (BUILD-001 preserved), typecheck/lint green; fresh
  `LEDGER_DRIFT_OK` + ledger privilege negatives on e2e. Phase 13-1 is **technically accepted** (post-merge
  CI `45684728547` green; `main` `68d4da2`); **13-1F** documentation closure prepared, pending PR merge +
  final owner acceptance. No new dependency; no DB/migration/CI/privilege change.
- 2026-11-25 — Phase 13-1B+C — **atomic financial ledger foundation** (ADR-0022 Accepted;
  `docs/LEDGER_FOUNDATION.md` LF-01..LF-10 / R1..R6). **IMPLEMENTED + VERIFIED on the isolated
  PostgreSQL 18 environment; **merged to `main` in PR #21**; NOT deployed to production or any shared environment.**
  The append-only, double-entry ledger spine: four Prisma models (`LedgerAccount`,
  `LedgerTransaction`, `LedgerLeg`, `IdempotencyKey`) + 3 enums, in one additive migration
  `20261125163000_ledger_foundation`. Dual-nature ownership (ADR-0008, nullable tenant;
  **NOT** in `TENANT_SCOPED_MODELS`); FKs **ON DELETE RESTRICT**; signed **BIGINT micros**
  (debit +, credit −) bounded ±1e15 (CHECK, rejecting MIN-BIGINT); timestamptz. Raw-SQL
  financial integrity (not expressible in `schema.prisma`): `NULLS NOT DISTINCT` natural-identity
  unique indexes (PG18); a `billing` schema; **deferred `DEFERRABLE INITIALLY DEFERRED` constraint
  triggers** enforcing ≥2 non-zero legs / Σ=0 (NUMERIC, overflow-safe) / single currency /
  ownership consistency at COMMIT, plus idempotency-completeness (re-reads the final row);
  **immutability triggers** (no UPDATE/DELETE of posted transactions/legs, no late-leg/reopen via
  `age(xmin)=0`, immutable account identity, immutable completed idempotency keys). The ONLY write
  path is **`billing.ledger_post(jsonb)` SECURITY DEFINER**, owned by the dedicated NOLOGIN
  non-superuser **`telvyn_ledger_fn`**, hardened `search_path`, schema-qualified, PUBLIC EXECUTE
  revoked, EXECUTE granted only to `telvyn_app`; authorization is against the trusted server-derived
  session context (`app.tenant_id`/`app.is_platform`/`app.actor_id`), never caller-supplied ids
  alone. Idempotency: claim (null result) → insert → finalize, with concurrent `ON CONFLICT DO
  NOTHING` + fingerprint replay/409. Deployment: a temporary ownership-transfer lifecycle
  (`scripts/db/ledger-migration-pre.sql` / `-post.sql`, fail-closed cleanup verification), wired
  into `.github/workflows/ci.yml`; a semantic drift check (`ledger-drift-check.sql`); runtime grant
  scripts updated to **exclude** ledger tables (runtime has EXECUTE on `ledger_post` only, no table
  DML/SELECT); CI privilege negatives extended. Verification on the isolated env: **43/43** ledger
  DB tests (positive posting, every SQLSTATE validation contract, trusted-context authorization,
  immutability, deferred COMMIT-time integrity, runtime privilege negatives, concurrency/atomicity),
  drift check green, typecheck/lint green. **Deferred (NOT built):** BillingAccount, Wallet,
  CreditProfile, UsageReservation, account locking, CDR/rating, invoicing, payments, UI, public
  posting API, live charging; **RLS on ledger tables stays deferred (ADR-0005), NOT active.**
- 2026-11-25 — Phase 13-1A — **isolated ledger development + restricted-role regression environment**
  (PR #16 → `main` @`c3ca6e5`). A dedicated, non-production data plane for the Ledger Foundation,
  **infrastructure + test-harness only — no production logic, Prisma schema, migration, or ledger
  implementation.** Components: an isolated **PostgreSQL 18** cluster (`docker-compose.ledger-dev.yml`;
  `127.0.0.1:5434`; own Compose project/network/volume), a **disposable Redis** (`127.0.0.1:6381`,
  no persistence), and a **disposable E2E database** (`telvyn_ledger_e2e`). A **least-privilege role
  model** — `telvyn_migrator` (DDL/owner), `telvyn_ledger_fn` (NOLOGIN; future SECURITY DEFINER
  owner, no privileges yet), `telvyn_app` (restricted runtime) — via fail-closed, whitelisted,
  idempotent bootstrap scripts (`scripts/db/ledger-dev-bootstrap.sql`, `ledger-dev-grants.sql`);
  audit/event tables are immutable to the runtime role; no blanket future-table grants (future ledger
  tables stay outside runtime CRUD). **E2E fixture/runtime separation**: dedicated
  `apps/api/vitest.e2e.config.ts` + fail-closed `test/setup-e2e.ts` target guard + `test/fixture-db.ts`
  privileged fixture connection, so the application runs as `telvyn_app` while setup/teardown uses
  `telvyn_migrator`; CI is unaffected (the guard is not loaded by the base config and `fixture-db.ts`
  falls back to `DATABASE_URL`). Local verification against the isolated cluster: 16/16 migrations,
  unit **338/338**, E2E **24 files / 162 tests** (2 opt-in live-Kamailio skips), restricted-role
  enforcement **12/12**, typecheck/lint/build green; **remote CI green**. The ledger models and
  `ledger_post` remain Phase 13-1B+C (ADR-0022). Ops recipe: `docs/DEVOPS.md`.
- 2026-11-23 — Phase 12R-9 — **fraud maintenance sweeper** (ROADMAP Phase 12 toll-fraud rails,
  ADR-0021; PR #13). Operational hardening for the enforcing hook. `FraudSweeperService.sweep()`
  expires overdue ACTIVE reservations (their TTL is the backstop) AND releases the matching
  concurrent-gauge count, so a call authorized but never finalized can't leak a held concurrent
  slot and wedge a tenant's concurrent-call cap. `SpendReservationService.expireDue` now returns
  the swept tenantIds so the sweeper (composing the two decoupled services) can return both holds.
  `POST /v1/fraud/maintenance/sweep` — PLATFORM-only (PlatformGuard) + new `fraud.maintenance.run`;
  no in-process timer (it would fan out across instances of the stateless, horizontally scaled API),
  so scheduling is external (ops cron / k8s CronJob), documented in `docs/RUNBOOK.md`. System-wide,
  idempotent, best-effort on the gauge. No schema/migration/contract change; one new seeded
  permission. +2 unit +3 e2e.
- 2026-11-23 — Phase 12R-8 — **call authorization: the enforcing hook** (ROADMAP Phase 12 toll-fraud
  rails, ADR-0021; PR #13). The FIRST slice that actually **ENFORCES**. `CallAuthorizationService`
  runs the toll-fraud decision AND, on ALLOW, commits the side effects that make the limits real
  (places a reservation, acquires the concurrent-call gauge, records the call); on DENY it alerts.
  `POST /v1/fraud/authorize` (+ `/complete`, `/abandon`), gated by new `fraud.call.authorize`.
  **Policy-only** — kill-switch + geo/destination + spend + velocity; **no wallet/balance gate**
  (that needs DB-003 + the billing ledger, Phase 13). **Race-safe**: the authoritative stateful
  gates are checked AFTER the atomic commit (concurrent gauge vs the post-acquire count, period
  spend vs the post-reserve total), so simultaneous authorizations can't each read "under limit"
  and overshoot; a breach compensates and denies. **Fail-closed** (Redis outage → deny after
  compensation, the inverse of the fail-open alert path). **Idempotent** on `callKey` (the
  reservation row is the authorization record + retry guard). Settle/release lifecycle. Reuses the
  inert 12R-5/6/7 primitives unchanged (extracts a shared `FraudAuthorizationService.decide`). NOT
  wired to a live SIP call yet — no engine is contacted. No schema/migration/contract change; one
  new seeded permission. +9 unit +8 e2e.
- 2026-11-23 — Phase 12R-7 — **fraud alerting** (ROADMAP Phase 12 toll-fraud rails, ADR-0021;
  PR #11). The "alert → RUNBOOK" path (SEC-002) — **records only, enforces nothing**.
  `FraudAlertService.alertOnDecision` turns a toll-fraud decision **DENY** into an append-only
  `AUTHORIZATION_DENIED` `FraudEvent` mapped from the decisive reason (source = control, code,
  safe message, bounded non-PII metadata). Severity: kill-switch + the fail-closed store-outage
  codes (`COUNTERS_UNAVAILABLE` / `SPEND_RESERVATIONS_UNAVAILABLE`) → CRITICAL, else WARNING.
  **Throttled** to one alert per (tenant, code) per 60s (`SET NX EX`) so a flood of identical
  denials cannot firehose the event store; **FAIL-OPEN** (the deliberate inverse of the
  enforcement path — a throttle-store outage records the alert anyway; a dropped fraud signal is
  worse than a duplicate). System-raised → `FraudEvent` only, no per-event AuditLog firehose
  (ADR-0010). `docs/RUNBOOK.md` gained a "Toll-fraud alerts" section (every type/code → severity
  → on-call response, incl. the Redis-down fail-closed incident path + kill-switch escalation).
  **Inert** — nothing calls it at decision time yet; the preview is a dry run and deliberately
  does NOT alert. No schema/migration/contract/permission change (Redis + existing `FraudEvent`
  store; `AUTHORIZATION_DENIED` already in the enum). +9 unit.
- 2026-11-23 — Phase 12R-6 — **spend-reservation ledger** (ROADMAP Phase 12 toll-fraud rails,
  ADR-0021; PR #9). Backs the decision's **period-spend** check with real reserved spend —
  **state/mechanism only, NO call-time enforcement** (nothing places a reservation at call time
  yet; the preview stays a dry run). New `SpendReservation` model + `SpendReservationStatus` enum
  (ACTIVE/SETTLED/RELEASED/EXPIRED): durable rows holding a call's estimated cost against
  DAILY/MONTHLY caps while in flight (source of truth, audit, idempotency, lifecycle), plus a
  Redis per-period reserved-micros gauge (the hot read). Money is **integer micros**;
  `@@unique(tenantId, idempotencyKey)` retry guard; added to `TENANT_SCOPED_MODELS`.
  `SpendReservationService`: `readReserved()` **fail-closed**; `reserve()` **idempotent** (P2002
  race → winner) + fail-closed (undoes the hold if the gauge can't be raised; atomic Lua INCRBY +
  first-hit window TTL to UTC day/month end); `settle`/`release`/`expireDue` (cross-tenant TTL
  sweeper) built + tested, **inert**. `decideFraud` gains `reservationsAvailable`; a period cap
  fails closed with `SPEND_RESERVATIONS_UNAVAILABLE`. Additive migration (zero destructive). No
  new API/permission/contract. Settled actuals fold into the billing ledger (Phase 13). +17 unit
  +3 evaluator +1 e2e.
- 2026-11-23 — Phase 12R-5 — **live velocity counters** (ROADMAP Phase 12 toll-fraud rails,
  ADR-0021; PR #9). Backs the decision's **velocity** check with real per-tenant Redis counters —
  **mechanism + wiring only, NO call-time enforcement** (nothing increments them at call time
  yet). `VelocityCounterService`: fixed-window rate counters (CALLS_PER_MINUTE/HOUR/DAY) + a
  concurrent-call gauge, reusing the auth rate-limiter's INCR + first-hit EXPIRE pattern.
  `read()` **fail-closed** (throws on Redis error, never silently zero). `decideFraud` gains
  `countersAvailable`; a velocity limit + unavailable counters → DENY `COUNTERS_UNAVAILABLE`. The
  increment side (`recordCall`/`acquireConcurrent`/`releaseConcurrent`) is built + tested, inert
  until the call path. Redis-only — no schema/migration/permission/contract change. +8 unit
  +2 evaluator +1 e2e.
- 2026-11-23 — Phase 12R-4 — **Authorization Decision Service** (ROADMAP Phase 12 toll-fraud
  rails, ADR-0021; PR #9). The first slice that **consumes** the authored policies + kill-switch,
  exposed **only** as a dry-run preview — **NO enforcement** (not wired to a live call, a
  reservation, or an engine). A **pure** `decideFraud` evaluator (zero I/O): ordered short-circuit
  kill-switch GLOBAL→TENANT → E.164 normalization → geo/destination rules (most-specific-match-
  wins) → spend (per-call + period) → velocity → ALLOW; returns the decision + decisive reason +
  normalized destination/country. `FraudAuthorizationService.preview` assembles the tenant's
  policy snapshot + kill-switch and runs it; new route `POST /v1/fraud/authorize/preview`
  (`fraud.policy.read`, tenant-scoped). The single place the toll-fraud decision is expressed —
  later stateful slices (12R-5/6) reuse it unchanged. No new permission/migration. +17 unit +7 e2e.
- 2026-11-23 — Phase 12R-3 — **kill-switch state** (ROADMAP Phase 12 toll-fraud rails,
  ADR-0021; PR #8). The emergency brake — **STATE only, nothing enforced at call time yet**.
  New `KillSwitch` model + `KillSwitchScope` enum with **GLOBAL** (platform-wide, PlatformGuard)
  and **TENANT** scopes; additive migration (zero destructive); dual-nature nullable `tenantId`
  scoped explicitly in the service. Each toggle (activate/deactivate) is **audited** and emits a
  `KILL_SWITCH` **FraudEvent** (CRITICAL on activate, WARNING on deactivate). New permission
  **`fraud.killswitch.manage`** (owner/admin only; read state via `fraud.policy.read`); step-up
  MFA on activation deferred. Tenant surface `GET`/`POST …/activate`/`…/deactivate` at
  `/v1/fraud/kill-switch`; global surface at `/v1/fraud/kill-switch/global` (+PlatformGuard).
  +4 unit +4 e2e.
- 2026-11-23 — Phase 12R-2c — **geo/destination-rule authoring** (ROADMAP Phase 12 toll-fraud
  rails, ADR-0021; PR #8). Declarative config, **no enforcement**. New `DestinationRule` model
  unifies geo + destination: match by **COUNTRY** (ISO-3166-1 alpha-2) or dial **PREFIX**, with
  an ALLOW/DENY action + risk class (STANDARD/HIGH_COST/PREMIUM). Match value normalized before
  storage (country→uppercase, prefix→no leading +); cross-field validation; at most one active
  rule per (tenant, matchType, matchValue) → 409; optimistic concurrency; soft-delete. Reuses
  `fraud.policy.read`/`manage`; every mutation audited. `GET`/`POST
  /v1/fraud/policies/destination-rules` + `GET`/`PATCH`/`DELETE /{id}` (tenant-scoped). Additive
  migration (zero destructive). +6 unit +6 e2e.
- 2026-11-23 — Phase 12R-2b — **velocity-limit authoring** (ROADMAP Phase 12 toll-fraud rails,
  ADR-0021; PR #8). Declarative config, **no enforcement**. New `VelocityLimit` model +
  `VelocityMetric` enum (CALLS_PER_MINUTE/HOUR/DAY, CONCURRENT_CALLS); `limit` is an integer
  count. Full tenant-scoped CRUD; optimistic concurrency; soft-delete; at most one active limit
  per (tenant, metric) → 409. Reuses `fraud.policy.read`/`manage`; every mutation audited.
  `GET`/`POST /v1/fraud/policies/velocity-limits` + `GET`/`PATCH`/`DELETE /{id}` (tenant-scoped).
  Additive migration (zero destructive). +5 unit +6 e2e.
- 2026-11-23 — Phase 12R-2a — **spend-limit authoring** (ROADMAP Phase 12 toll-fraud rails,
  ADR-0021; PR #6). Tenant-authored spend limits as **declarative fraud-policy config** — a
  full CRUD API with **no enforcement** (nothing reads or applies these limits: no call
  authorization, reservation, or balance gate). New `SpendLimit` model + `SpendLimitPeriod`
  enum (PER_CALL / DAILY / MONTHLY); additive migration (zero destructive); registered in
  `TENANT_SCOPED_MODELS` (deny-by-default, IDOR-safe). Money is **integer micros** (`BigInt`),
  currency-tagged, never float; optimistic concurrency via `version`/`expectedVersion`;
  soft-delete; at most one active limit per (tenant, period) → 409 on duplicate. New
  permissions `fraud.policy.read` (owner/admin/auditor) + `fraud.policy.manage` (owner/admin
  only — not auditor/operator); no `fraud.*` wildcard → no escalation; every mutation audited.
  `GET`/`POST /v1/fraud/policies/spend-limits` + `GET`/`PATCH`/`DELETE /{id}` (tenant-scoped,
  no PlatformGuard; `period` immutable on update). Contract-first + regenerated web types.
  +5 unit +6 e2e (RBAC read-vs-manage, CRUD, duplicate 409, optimistic-concurrency 409,
  invalid input, tenant isolation, money precision). Full API suite 382 passed / 2 skipped.
- 2026-11-23 — Phase 12R-1 — **fraud-event foundation** (ROADMAP Phase 12 toll-fraud rails,
  ADR-0021 Accepted; PR #5). The append-only, tenant-scoped `FraudEvent` store + a read-only
  API — the foundation for the toll-fraud rails, with **no enforcement**. Additive migration
  (zero destructive); `FraudEvent` registered in `TENANT_SCOPED_MODELS` (deny-by-default,
  IDOR-safe); append-only and immutable (no mutable status, tamper-evident). New permission
  `fraud.events.read` (new `fraud` group; owner/admin/auditor only; no `fraud.*` wildcard →
  no escalation). `FraudEventsService.record` writes one `AuditService` entry only for an
  actor-driven event (system-raised events avoid the AuditLog firehose, ADR-0010); bounded
  metadata validation. `GET /v1/fraud/events` (cursor-paginated, type/severity filters;
  tenant-scoped safe view, no creation endpoint). The owner-gated engine-enforcement boundary
  is documented as deferred. +9 unit +5 e2e.
- 2026-11-23 — Phase 12O-2bd — **node-agent credential UI** (NOC). The Nodes list gained a
  per-row **"Credential"** action (gated `telecom.manage`, alongside the health-read
  Check/History) opening a dialog to **attach / rotate / detach** a node's mTLS heartbeat
  identity. Shows the current identity's label + certificate fingerprint (non-secret), or
  "none attached"; an operator pastes the node's **public** certificate (never the private
  key) to attach/rotate, and can detach. Empty input blocked client-side; an invalid cert is
  reported from the server (dialog stays open); on success the list reloads. The Actions
  column now shows for `telecom.health.read` **or** `telecom.manage`, each button gated on
  its own permission. Frontend-only — consumes the 2bc contract (`Node.credential` +
  attach/detach); no backend, contract, or schema change. +8 web tests.
- 2026-11-23 — Phase 12O-2bc — **node-agent credential provisioning** (ADR-0020) — closes
  the provisioning gap. `POST /v1/telecom/nodes/:id/credential` (PLATFORM + `telecom.manage`)
  attaches/rotates a node's `NODE_AGENT` mTLS identity: the body carries the node's **public**
  client certificate (PEM; private key never sent), the server derives its SHA-256 fingerprint
  (→ the non-secret credential `hint` the heartbeat ingest matches) and vaults the cert; a prior
  node-agent credential is rotated (soft-deleted). `DELETE /v1/telecom/nodes/:id/credential`
  detaches (idempotent, soft-deletes). The `Node` read now carries a safe `credential` ref
  (`{id, type, label, hint, scope}` or null — never the secret). Invalid PEM → 400. No schema
  change (reuses 2az's `credentialId`). Contract-first (`AttachNodeCredential` + `NodeCredentialRef`
  + `Node.credential`). +6 API unit tests + e2e (attach→200/rotate/400/detach→204). No web source
  change. Node health can now go green once a real inbound mTLS terminator is deployed.
- 2026-11-23 — Phase 12O-2bb — **node health evaluator (dead-man's-switch)** (ADR-0020
  slice 3) — the slice that makes node health real. `POST /v1/telecom/nodes/health/evaluate`
  (PLATFORM + `telecom.manage`) compares each node's `lastHeartbeatAt` to the staleness TTL
  (default 90s, env `NODE_HEARTBEAT_TTL_MS`) and records honest `HealthEvent` transitions:
  DISABLED→DISABLED, within-TTL→HEALTHY, else→UNKNOWN. **Caps at UNKNOWN** (no
  DEGRADED/UNHEALTHY from silence); a transition only on genuine change. Multi-instance safe
  via a Redis `SET NX` lock, **fail-closed** (lock held / Redis down → `skipped`, next tick
  retries — never a racing double-write). Triggered by a platform operator or a dedicated
  external cron (no scheduler dependency added). Idle ticks logged; a transitioning tick
  writes one bounded audit row (`telecom.node.health_evaluated`). No schema, no web change.
  +9 API unit tests + an e2e (a default-DISABLED node transitions UNKNOWN→DISABLED). **Node
  liveness pipeline now complete** (schema → ingest → evaluator); it reads UNKNOWN
  end-to-end until the `NODE_AGENT` provisioning path + a real mTLS terminator exist.
- 2026-11-23 — Phase 12O-2ba — **node heartbeat ingest** (ADR-0020 slice 2). Machine
  endpoint `POST /v1/telecom/nodes/:id/heartbeat` — a node agent reports liveness,
  authenticated by its `NODE_AGENT` **mTLS client cert** (no JWT/permission), resolved
  by a single fail-closed `HeartbeatAuthenticator` seam (the inbound analogue of
  `EngineConnector`). Identity-bound (verified fingerprint must equal the node's
  credential fingerprint → a node reports only its own health), rate-limited per node
  (fail-closed on a Redis outage), 202 on accept. An accepted beat stamps
  `lastHeartbeatAt` **only** — no status transition (that's slice 3's evaluator).
  **Fails closed today:** no inbound mTLS terminator exists (the app is plain-HTTP
  behind a proxy; only the engine gateway is mTLS, ADR-0011), so the default
  `NullHeartbeatAuthenticator` yields no identity and every beat is 401 — never trusts
  a spoofable signal; a real terminator is a drop-in. Heartbeats are logged (not
  audited — no honest actor, and a 30s beat would firehose the audit table, ADR-0010).
  Contract-first (`nodeAgentMTLS` security scheme + `NodeHeartbeat`/`HeartbeatAck`);
  +7 API unit tests + a fail-closed e2e; no prisma change (uses 2az's `NODE_AGENT` +
  `credentialId`); no web change.
- 2026-11-23 — Phase 12O-2az — **node-agent credential** schema (ADR-0020 slice 1).
  Additive migration `node_agent_credential_ref`, mirroring `engine_credential_ref`:
  `TelecomCredentialType` gains **`NODE_AGENT`** (an mTLS client cert for the node
  heartbeat agent, vault-only), and `TelecomNode` gains a nullable `credentialId` FK
  → `TelecomCredential` (`ON DELETE SET NULL`) + index + `nodes` back-relation. The
  carrier inline-credential DTO was **frozen** from `z.nativeEnum` to an explicit
  allow-list (`SIP_PASSWORD`/`CARRIER_API`/`ENGINE_API`) so the new type can't be
  silently attached to a carrier — no behaviour change (today's accepted set
  preserved). Schema-only foundation: no endpoint, no node read-surface change yet
  (the heartbeat ingest + dead-man's-switch evaluator are later ADR-0020 slices).
  Migration applied + verified on the dev DB; +3 API unit tests (DTO freeze). No
  contract, no web change.

### Fixed
- 2026-11-23 — Carrier **list 500** (regression from 12O-2aw, caught by the first remote CI
  run). `CarriersService.latestHealthFor` derived per-carrier health with a Prisma
  `groupBy({ _max: { id } })`, but `id` is a **uuid** and Postgres has no `max(uuid)` — so any
  carrier-list request where a listed carrier had health events errored (`42883: function
  max(uuid) does not exist`). The unit tests stubbed Prisma, so the real SQL never ran.
  Replaced with a single `findMany` ordered newest-first by the uuidv7 id + an in-process
  first-per-carrier dedupe (health events are transition-only, so the row count is small) — no
  `max(uuid)`, same no-N+1 shape. Also corrected e2e health-status expectations that wrongly
  assumed ACTIVE entities (nodes/carriers default to `DISABLED`, so the honest probe is
  DISABLED): the carrier probe/history e2e now create ACTIVE carriers (to exercise
  UNCONFIGURED → UNKNOWN), and the node e2e runs the evaluator on the fresh node then asserts
  the health-check reports DISABLED. Full e2e suite now green against live Postgres + Redis.
- 2026-11-23 — CI: dropped the redundant `version:` input from `pnpm/action-setup@v4` (it
  conflicts with `packageManager: pnpm@9.12.0` in package.json and failed the pnpm-setup step
  on the workflow's first remote run).
- 2026-11-23 — Phase 12O-2ay — operator-action POSTs now return **HTTP 200** to
  match their OpenAPI contracts (they were returning NestJS's default **201** on
  success, a runtime-vs-contract drift). Aligned `POST
  /v1/telecom/nodes/:id/health-check`, `/engines/:id/health-check`,
  `/engines/:id/sync`, and `/engines/:id/sync/rollback` (added `@HttpCode(200)`).
  These are operator **actions**, not resource creations, so 200 is correct; the
  carrier health-check (12O-2aw) already did this. Failure mappings
  (501/504/503/409/400) are thrown exceptions and unchanged; genuine resource
  creations (engine/node/carrier/DID/trunk/routing/LCR POSTs) keep 201. No
  contract change (the contracts already declared 200); the engine-runtime e2e
  assertion was corrected 201→200 and a node health-check→200 e2e assertion
  added. Backend-only; no schema, no web change.

### Added
- 2026-11-23 — Phase 12O-2ax — carrier **health-event history** (read). `GET
  /v1/telecom/carriers/:id/health-events` (`telecom.health.read`) returns the
  append-only, cursor-paginated history of the carrier's health-status transitions (the
  CARRIER `HealthEvent` rows produced by the 12O-2aw probe), newest first — identical
  shape/semantics to the node (12O-2av) and engine (12O-2as) histories, the same safe
  `HealthEvent` view that never echoes `entityType`/`entityId`/`tenantId`, carrier
  scope-resolved (own + system) → 404 for foreign/unknown. No schema change (reuses the
  `HealthEvent` model + `HealthEventPage` contract schema); adds `CarrierHealthService.
  history` only. NOC Carriers list gains a per-row **"History"** dialog (same gate),
  since carriers have no detail page. Contract-first; +2 API unit + 5 web tests + e2e.
- 2026-11-23 — Phase 12O-2aw — carrier **health probe** (write; event-only). `POST
  /v1/telecom/carriers/:id/health-check` (`telecom.health.read`) — the operator-driven
  foundation of carrier health, mirroring the node probe (12O-2au). Carriers have no
  health snapshot table, so (owner-chosen) it is **event-only**: honest posture from
  config — DISABLED (administratively disabled) / UNCONFIGURED (no `CarrierSipEndpoint`)
  / UNVERIFIED → UNKNOWN, never a fabricated HEALTHY — recording an append-only CARRIER
  `HealthEvent` on a genuine transition (carrier's `tenantId`, null for system). The
  carrier's `health` is now **derived** from the latest event (replacing the hardcoded
  UNKNOWN literal): the list computes it per page in two bounded queries (groupBy newest
  id → one fetch; no N+1), `get` in a single lookup. Scope-resolved (own + system) → 404
  for foreign/unknown; no egress; audited `telecom.carrier.health_checked`; HTTP 200.
  No schema change (reuses the `HealthEvent` CARRIER entity). NOC Carriers list gains a
  per-row **"Check"** button (gated `telecom.health.read`). Contract-first; +10 API unit
  + 2 web tests + e2e (probe posture, derived health, 404).
- 2026-11-23 — Phase 12O-2av — node **health-event history** (read). `GET
  /v1/telecom/nodes/:id/health-events` (`telecom.health.read`, platform) returns the
  append-only, cursor-paginated history of the node's honest health-status transitions
  (the NODE `HealthEvent` rows produced by the 12O-2au operator probe), newest first —
  identical shape/semantics to the engine history (12O-2as), the same safe `HealthEvent`
  view that never echoes `entityType`/`entityId`/`tenantId`, unknown node → 404. No
  schema change (reuses the `HealthEvent` model + `HealthEventPage` contract schema);
  adds `NodeHealthService.history` only. NOC Nodes list gains a per-row **"History"**
  dialog (same gate) since nodes have no detail page. Contract-first; API + web tests.
- 2026-08-26 — Project inception: documentation skeleton (`docs/`), ADR-0001
  (fully independent product/codebase).
- 2026-08-26 — Root `CLAUDE.md`: PROMAX Enterprise Engineering Constitution +
  Master Development Prompt.

### Changed
- 2026-08-26 — All docs revised to the EXISTING / PLANNED / PROPOSED / UNKNOWN
  status taxonomy, populated strictly from repository reality (docs-only,
  zero application code).
- 2026-08-26 — ARCHITECTURE.md expanded into the full 16-domain architecture
  audit (purpose/dependencies/IO/failure modes/scaling/security risks per
  component), grounded in the repository audit (docs-only, zero code).
- 2026-08-26 — DATABASE.md: production-grade database audit recorded — zero DB
  artifacts found (docs-only repo); findings register DB-001…DB-008 with
  severities + the 23-dimension acceptance checklist for the first schema.
- 2026-08-26 — SECURITY.md: defensive security audit recorded — secret/sensitive-
  data scan CLEAN; findings SEC-001…009 with severities; 30-area OWASP/telecom
  security baseline established as the per-feature contract.
- 2026-08-26 — UI_UX.md: UI/UX audit recorded — zero UI artifacts (nothing to
  inspect, zero inherited debt); PROMAX design mandate codified (NOC + fintech
  control plane + premium SaaS, anti-generic-dashboard rules); findings
  UX-001…006; 25-area acceptance contract established.
- 2026-08-26 — Design system v0.1 (PROPOSED): full token + component spec as
  final design rules in UI_UX.md; visual reference sheet with Light/Dark/System
  toggle at docs/design/telvyn-design-system.html (render-verified).
- 2026-08-26 — ROADMAP.md: owner-locked 20-phase master build program (Shell →
  … → DevOps) with gate decisions, dependency spine, and cross-cutting rules.
- 2026-08-26 — Design system v0.1 APPROVED by owner — UX-002 gate closed; the
  spec in UI_UX.md is now binding for all UI work.

### Phase 1 (frontend shell) — SHIPPED 2026-08-26
- Application shell: pnpm monorepo scaffold, git initialized (commit 2b18890),
  Next.js 15 + React 19 + Tailwind v4 + token-skinned Radix/cmdk component
  layer per ADR-0002; sidebar, topbar, breadcrumbs, global search, Ctrl+K
  palette (E.164-aware), notifications, user menu, tenant + region selectors,
  health indicator, theme selector, mobile sheet nav; honest phase-gated
  module pages; 13 tests + typecheck + build green; runtime-verified.

### Phase 2 (authentication foundation) — IMPLEMENTED 2026-08-27
- ADR-0003 backend stack (NestJS 11 + Prisma 6 + PostgreSQL 18 + Redis 7).
- Contract-first `packages/contracts/openapi/telvyn.v1.yaml`.
- `apps/api`: login/logout/logout-all, JWT access + rotating refresh w/ reuse
  detection, session & device management + immediate revocation, TOTP MFA +
  recovery codes + step-up disable, password reset + email verification via
  EmailOutbox seam, Redis fail-closed rate limiting + progressive brute-force
  lockout, argon2id, SecurityEvent/LoginAttempt audit + owner-visible history,
  RFC 7807 errors, httpOnly SameSite=Strict refresh cookie.
- `docker-compose.dev.yml` (PG18 + Redis), `.env.example`, create-operator CLI.
- Tests: 7 unit (crypto, lockout) green; 13-scenario e2e suite authored
  (requires the dev data plane; not executed in the build environment).
- No migration required: the prior null-session shell seam was designed for
  this wiring — backward-compatible by construction.

### Phases 3+4 (tenancy + RBAC authorization foundation) — IMPLEMENTED 2026-08-27
- ADR-0004: tenant isolation = server-derived context + mandatory data-layer
  scoping (Prisma extension, deny-by-default) + PostgreSQL RLS defense-in-depth.
  Resolves the CRITICAL gate DB-002/SEC-001.
- Models: Tenant, Membership, Role, Permission, PermissionGroup, RolePermission,
  MembershipRole, AuditLog; Session.tenantId + access-token `tid` claim.
- RBAC: seeded permission catalog + groups, system roles (owner/admin/operator/
  auditor), tenant custom roles, wildcard grants, deny-by-default route guards.
- Endpoints (v1): tenant get/update, members, member roles, roles list/create/
  delete, permission catalog, audit-logs — triple-gated (auth → tenant → perm).
- Audit log on every authz mutation; owner-visible audit endpoint.
- Tests: 19 new unit (authorization, tenant-scope, catalog) = 26 API unit total;
  authz e2e suite (cross-tenant, IDOR, privilege escalation, unauthorized
  access, client-tenant-id-ignored, audit) authored — run against the seeded
  data plane per RUNBOOK.md (not executed in the build environment).
- Seed script, create-tenant CLI, RLS enablement SQL.

### Audit
- 2026-08-29 — **Phase 1–11 completion audit** (independent verification).
  Backend auth+tenancy+RBAC (roadmap Phases 2–4) verified real and well-built;
  26 unit tests PASS + typecheck clean (both apps). 22 integration/e2e tests
  NOT EXECUTABLE this session — local Postgres/Redis data plane down (env, not
  code); previously green 48/48. Key gaps: Phase-5 auth FRONTEND not implemented
  (static shell, no backend calls — honest null-session seam, no fake auth); no
  CI/CD (SEC-003 still open); no HTTP security headers (helmet/CSP/HSTS); RLS
  written but not operative (app-layer scoping is active + tested). No P0/P1
  security or data-integrity defects found. Verdict: NOT READY for next phase
  until e2e re-run green + CI + security headers land. Full report in session.

### Security
- 2026-08-29 — **Pre-Phase-12 security hardening.** API: `helmet` tuned for a
  JSON API (`default-src 'none'`, DENY frames, no-referrer, CORP same-site,
  Permissions-Policy; HSTS prod-only) + 3 header regression tests. Web:
  nonce-based CSP (production-only) via `middleware.ts` — `script-src` nonce +
  `strict-dynamic`, no `unsafe-eval`/script-`unsafe-inline` (style-`unsafe-inline`
  documented-necessary for Radix); `next.config.ts` gains Permissions-Policy +
  prod-only HSTS; nonce threaded to `next-themes`. Verified against the running
  production build (11/11 scripts nonced, theme script executed, hydrated, zero
  CSP violations). RLS: **deferred** with a staged plan (ADR-0005) — app-layer
  scoping remains the tested control. Auth frontend: documented INCOMPLETE (next
  phase). Regression: API 51/51 (48 baseline + 3 header), web 13/13, typecheck +
  lint clean, web prod build green. No security control weakened.

### Phase 12
- 2026-08-29 — **Phase 12A — Telecom control-plane architecture + domain
  boundaries** (documentation only; no schema, no code). ADRs added: 0006
  (control plane vs data plane), 0007 (provider-neutral engine abstraction +
  honest NOT-IMPLEMENTED adapters), 0008 (carrier platform/wholesale vs tenant
  + system-or-tenant read mode), 0009 (TelecomCredential vault — secrets
  separated from config, never exposed/logged/audited, external-manager
  compatible), 0010 (node config vs runtime + provider-neutral health model,
  no fabricated health). TELECOM.md expanded with the 15 domain boundaries and
  the table-vs-deferred split (Endpoint/CodecPolicy/NumberingPlan/FailoverPolicy
  = fields; Registration/CallSession = non-persisted runtime). No application
  code changed; baseline intact.
- 2026-08-29 — **Phase 12B — Database foundation.** Additive migration
  `telecom_foundation` (15 enums, 14 tables, 27 indexes, 20 FKs; no destructive
  ops, no changes to existing tables — reviewed via `--create-only` before
  apply). RBAC catalog extended: +14 permissions (telecom/carrier/sip_trunk/
  routing/did.manage) in a new `telecom` group; admin/operator/auditor grants
  updated (owner `*` auto-covers; platform `telecom.manage` stays owner-only).
  Seed re-synced idempotently (26 permissions, 4 roles). Regression: API 51/51,
  typecheck ✓, lint ✓. No application services yet (12C onward).
- 2026-08-29 — **Phase 12C — Telecom engine abstraction.** Provider-neutral
  `TelecomEngineAdapter` interface + `EngineRegistryService` + honest
  NOT-IMPLEMENTED `Kamailio`/`Asterisk`/`FreeSwitch` adapters (ADR-0007):
  `implemented=false`, `healthCheck()`→UNKNOWN (never fabricated HEALTHY),
  static capability profiles (honest software facts, e.g. Kamailio declares no
  RTP). `TelecomModule` wired into AppModule (providers only, no controllers/DB
  yet). +7 unit tests. Regression: API 58/58 (51 + 7), typecheck ✓, lint ✓.
- 2026-08-29 — **Phase 12D — Region + Node model (platform telecom infra).**
  Services + `/v1/telecom/{regions,engines,nodes}` CRUD (+ engine capabilities,
  node health read). New `PlatformGuard` (+`tenantType` on TenantContext, loaded
  by TenantGuard) restricts platform infra to PLATFORM-tenant members — a
  customer owner with `*` is refused. Zod validation, referential checks,
  audited mutations, honest health (UNKNOWN) + honest adapter metadata. +4 e2e
  (platform-scope, permission gating, CRUD/integrity/health, audit). Regression:
  API 62/62 (58 + 4), typecheck ✓, lint ✓. No schema changes (uses 12B tables).
- 2026-08-29 — **Phase 12E — Carrier foundation.** `/v1/telecom/carriers` CRUD
  on the 12B tables (no schema change). Dual-nature scope (ADR-0008) via new
  `systemOrTenantWhere`/`authorizeDualNatureWrite`/`ownerTenantIdForCreate`
  helpers (unit-tested); `TelecomCredentialService` vault (ADR-0009) — secrets
  encrypted at rest, never selected/returned/logged/audited, decrypt only at the
  adapter boundary. Cursor pagination + filters (status/region/scope/q). RBAC
  reuses 12B `carrier.*`. +11 tests (8 carrier e2e: isolation/IDOR/system-scope/
  credential-secrecy/validation/pagination + 3 scope-helper units). Regression:
  API 73/73 (62 + 11), web 13/13, typecheck ✓, lint ✓. No migration.
- 2026-08-29 — **Phase 12F — SIP trunk foundation** (control-plane config only,
  no live connectivity). Additive migration `sip_trunk_carrier_link`
  (`SipTrunk.carrierId` FK + index; reviewed --create-only, table empty). New
  `/v1/telecom/sip-trunks` CRUD; SipTrunk added to `TENANT_SCOPED_MODELS`
  (auto-scoped, IDOR-safe). Carrier-accessibility + credential ownership/type
  (SIP_PASSWORD) checks; secrets vault-only, never exposed. SSRF/CRLF-hardened
  host/URI validation; no outbound connections. RBAC reuses 12B `sip_trunk.*`.
  +11 tests (9 e2e + 2 scope). Regression: API 84/84 (73 + 11), web 13/13,
  typecheck ✓, lint ✓, build ✓.
- 2026-08-29 — **Phase 12G — DID foundation** (control-plane resource only; no
  telecom runtime). Additive migration `did_sip_trunk_link` (`Did.sipTrunkId` FK
  + filter indexes; reviewed --create-only). `/v1/telecom/dids` CRUD; Did added
  to `TENANT_SCOPED_MODELS` (auto-scoped, IDOR-safe). E.164 normalization via
  `libphonenumber-js` (canonical store, derived country); GLOBAL `@unique` on
  e164 (duplicate → 409; partial-unique recycle deferred). Relationship auth
  (carrier/trunk/routing-profile/region) + carrier↔trunk consistency; soft
  delete + SET NULL relations. RBAC reuses did.read/did.manage. +11 tests (8 e2e
  + 3 E.164 unit). Regression: API 95/95 (84 + 11), web 13/13, typecheck ✓,
  lint ✓, build ✓. (Env note: pgsql cluster had lost seed data mid-session —
  re-seeded to restore 26 perms; verify seed after any cluster restart.)
- 2026-08-29 — **Phase 12H — Routing profile foundation** (declarative config
  only; no runtime execution). Additive migration `routing_rule_config`
  (RoutingDestinationType enum + RoutingRule destinationType/timeout/retry/
  schedule; reviewed --create-only). `/v1/telecom/routing-profiles` CRUD with
  embedded rules; RoutingProfile joined `TENANT_SCOPED_MODELS`. Typed
  destinations w/ per-type validation (SSRF-safe webhooks — never called),
  deterministic priority ordering, bounded retry/timeout, IANA-validated
  schedule. RBAC reuses routing.read/routing.manage. +13 tests (10 e2e + 3
  e164). Regression: API 105/105 (95 + 10), web 13/13, typecheck ✓, lint ✓,
  build ✓.
- 2026-08-29 — **Phase 12I — Routing policy + failover foundation** (declarative
  config only; no runtime). Additive migration `routing_policy_failover`
  (RoutingSelectionStrategy + RoutingFailoverCondition enums; RoutingProfile
  policy fields incl. `version`; RoutingRule `weight` + `failoverDestinationType`
  — no new FailoverPolicy table). Extends 12H profile API with policy semantics,
  declarative failover conditions, typed failover, loop protection (self-failover
  rejected + bounded maxAttempts), and **atomic optimistic-concurrency updates**
  (`expectedVersion` → 409). +6 e2e. Regression: API 111/111 (105 + 6), web
  13/13, typecheck ✓, lint ✓, build ✓.
- 2026-08-29 — **Phase 12J — Routing decision + LCR policy foundation**
  (declarative route selection only; no execution, rating, or billing). Additive
  migration `lcr_policy` (enums Currency + LcrSelectionStrategy; tables LcrPolicy
  + LcrRoute with BigInt `costMicros` micro-units). `/v1/telecom/lcr-policies`
  CRUD (embedded route candidates). Deterministic candidate ordering per strategy
  (pure `orderCandidates`, stable id tie-break); carrier/trunk eligibility;
  bounded cost/currency/prefix/effective-date validation; atomic optimistic-
  concurrency updates. RBAC reuses routing.read/routing.manage (no new perms).
  +13 tests (8 e2e + 5 ordering unit). Regression: API 124/124 (111 + 13), web
  13/13, typecheck ✓, lint ✓, build ✓.
- 2026-09-01 — **Phase 12K — Telecom engine foundation + engine abstraction**
  (control-plane abstraction only; NO SIP/RTP/engine runtime). **No migration** —
  reuses the 12C/12D adapter interface, `EngineRegistryService`, and the existing
  engine/node/health models. New provider-neutral `engine.types.ts` (capabilities,
  health, context, normalized `EngineErrorCode`/`EngineError`, operation result,
  secret-free `EngineConfigurationIntent`); adapters gained explicit
  `capabilities()` (Kamailio `originate:false`; Asterisk/FreeSWITCH `originate:true`)
  and honest `applyConfiguration()` → `NOT_IMPLEMENTED`. New `EngineService`
  (bounded-timeout guard, correlation IDs, structured secret-free logging, error
  normalization, pure `buildConfigurationIntent` that reduces credentials to id
  refs). Platform-only endpoints `GET /v1/telecom/engines/:id/status` (honest
  UNKNOWN health + explicit capabilities) and `POST /v1/telecom/engines/:id/sync`
  (→ HTTP 501 NOT_IMPLEMENTED, audited `telecom.engine.sync_attempted`). RBAC
  reuses telecom.health.read/telecom.manage (no new perms). +10 tests (6 unit +
  4 e2e). Regression: API 134/134 (124 + 10), web 13/13, typecheck ✓, lint ✓,
  build ✓. Realizes the growth path in ADR-0007 (addendum added).
- 2026-09-01 — **Phase 12L — Engine runtime integration foundation** (secure seams
  only; NO live SIP/RTP/engine runtime, **no network egress** — discovery confirmed
  no real engine exists). **No migration** — reuses `TelecomConfigVersion` (versioning)
  and `HealthEvent` (transitions). New `engines/runtime/`: **canonical SSRF egress
  policy** `engine-endpoint.ts` (http(s)+public-host only; blocks loopback/RFC1918/
  CGNAT/link-local+metadata/ULA/multicast/IPv4-mapped+NAT64 IPv6/alt-representations;
  DNS-rebinding recheck) — active gate on engine-endpoint config (→400) and pre-connect;
  `connection-profiles.ts` (typed per-provider mechanism + bounded timeout/retry/backoff);
  `EngineConnector`+**`NullEngineConnector`** (honest UNKNOWN, zero egress — the only
  wired connector); `EngineConnectionManager` (normalized reachability, BLOCKED refused
  pre-connect); `EngineHealthService` (honest health, HealthEvent on transition);
  `EngineSyncService` (deterministic secret-free config **fingerprint** = desired
  version, append-only `TelecomConfigVersion` history, **idempotent**, stale-downgrade-safe
  **rollback**, fail-closed Redis `SET NX` **concurrency lock**; apply → honest
  NOT_IMPLEMENTED, appliedVersion stays null). Platform-only endpoints: richer
  `GET :id/status` (+connection/version), `POST :id/health-check`, versioned
  `POST :id/sync` (concurrent→409, lock-outage→503), `POST :id/sync/rollback`
  (no-previous→400). RBAC reuses telecom.health.read/telecom.manage (no new perms).
  New ADR-0011 (engine runtime integration boundary). +56 tests (49 unit + 7 e2e).
  Regression: API 190/190 (134 + 56), web 13/13, typecheck ✓, lint ✓, build ✓.
- 2026-10-15 — **Phase 12M-A — Engine sync mutex fail-closed coverage** (test-only;
  no production change). Added `engine-lock.service.test.ts` (+6 unit, fake Redis):
  own-token compare-and-delete release, TTL floor ≥1000ms, `EngineLockBusy` on
  contention, **fail-closed `EngineLockUnavailable` on Redis outage**, release-on-throw.
  Verdict READY-FOR-INFRASTRUCTURE (real-engine gate unmet — `NullEngineConnector`
  still the only connector). Regression: API 196/196 (190 + 6), web 13/13.
- 2026-11-16 — **Phase 12M-1 — Engine credential reference (additive schema).** First
  sub-phase of the real Kamailio adapter: the schema foundation an engine needs to
  reference its management-plane secret in the vault. Additive migration
  `engine_credential_ref` (reviewed `--create-only`, **zero destructive ops**):
  `TelecomCredentialType.ENGINE_API`; `TelecomEngine.credentialId` (nullable FK →
  `TelecomCredential`, `ON DELETE SET NULL`) + index; `TelecomCredential.engines`
  back-relation. A reference only — secrets stay vault-encrypted, decrypted solely at
  the adapter boundary. **No behavior/DI/egress change**; applied-version state remains
  the append-only snapshot model (no column) per ADR-0011. ADR-0011 addendum records
  the decision. +3 integration tests (ENGINE_API usable, engine↔credential link,
  SET NULL on credential delete). Regression: **API 199/199 (196 + 3)**, web 13/13,
  typecheck ✓, lint ✓.
- 2026-11-17 — **Phase 12M-2 — Engine management private-network SSRF allowlist.**
  Extends the canonical egress policy (`engine-endpoint.ts`) so a real engine can
  be reached over a PRIVATE transport (WireGuard + mTLS gateway) while RFC1918 stays
  denied by default. A narrow, explicit allowlist (platform env `ENGINE_MGMT_ALLOWLIST`,
  `CIDR@port[;port…]`) authorizes a **specific IP + port individually**: IPv4 `/24..32`
  (blanket `10/8`·`172.16/12`·`192.168/16` rejected), IPv6 exact `/128`, port mandatory,
  matched on the **IP address only** (a hostname can never be allowlisted → rebinding
  defeated); enforced at config time **and** the connect-time `assertResolvedIpAllowed`
  recheck. Malformed entries dropped (fail-closed); **unset = the prior strict
  public-only policy, unchanged**. No egress yet (`NullEngineConnector` still wired);
  no schema/DI change. +37 unit tests (token parsing, exact IP+port match, parse +
  connect-time integration, every other guard still holds, env memoization). ADR-0011
  addendum + SECURITY.md updated; `.env.example` documents the var. Regression: **API
  236/236 (199 + 37)**, web 13/13, typecheck ✓, lint ✓, build ✓.
- 2026-11-17 — **Phase 12M-3 — real Kamailio management connector (read-only health).**
  First real engine connector: a JSONRPC `core.version` **health probe** over the
  private mTLS gateway, **off by default**. New `KamailioJsonRpcConnector` (honest
  health: valid version → HEALTHY, answered-but-not-OK → UNHEALTHY, unreachable →
  UNKNOWN; transport failures mapped to a safe fixed vocabulary — no raw provider/TLS
  text), one injectable network seam `EngineHttpTransport` + real `NodeHttpsEngineTransport`
  (https+mTLS, server-cert verified, **connect-time rebinding recheck** via the 12M-2
  allowlist, bounded timeouts, capped body), and an **env-gated DI factory**
  (`ENGINE_CONNECTOR=kamailio` engages it; unset/other → `NullEngineConnector`). The mTLS
  client cert is a vault `ENGINE_API` credential, decrypted only at the boundary
  (`revealForAdapter`), never cached/logged/returned (test-proven the key never leaks
  into a detail). `credentialId` threaded engine→health→connection→probe; engine view
  now surfaces the non-secret `credentialId`. **No migration; default behavior
  unchanged** (NullEngineConnector still wired with the flag off → all existing e2e
  pass). Applied-version/`PENDING_RECONCILIATION` persistence intentionally deferred
  (only meaningful once `applyConfiguration` does real network work — no engine↔resource
  model yet). +19 unit tests (connector logic, env-gated selection, transport https guard;
  live network path integration-tested in 12M-4). ADR-0011 addendum + SECURITY.md +
  `.env.example` updated. Regression: **API 255/255 (236 + 19)**, web 13/13, typecheck ✓,
  lint ✓, build ✓.
- 2026-11-17 — **Phase 12M-4 — live Kamailio engine integration PROVEN.** The real
  `KamailioJsonRpcConnector` validated end-to-end against a disposable Kamailio 6.1.5
  test engine — no mocks: vault decrypt → `NodeHttpsEngineTransport` (mTLS + connect-time
  rebinding recheck) → nginx mTLS gateway (`wg0:8443`) over WireGuard → Kamailio JSONRPC
  `core.version` → **HEALTHY** (`reachable — kamailio 6.1.5 (x86_64/Linux)`, ~750ms).
  Management plane is PRIVATE (WireGuard + mTLS, SIP/RTP closed). New committed artifacts:
  `scripts/probe-live-engine.ts` (ops proof) and `test/telecom-engine-live.e2e.test.ts`
  (**opt-in** — skipped unless `ENGINE_LIVE_MTLS_DIR` is set, so CI/normal runs are
  unaffected). RUNBOOK.md documents the full VPS + control-plane procedure with real
  paths and the gotchas (wg-quick dropping the wg0 Address, stale-apt 404 from a hung
  lock, MITM-antivirus TLS interception on the dev host, Windows schannel vs PEM certs).
  No production-code change (the connector/transport shipped in 12M-3). Regression: **API
  255/255 + 1 opt-in live PASS, 1 skipped by default**, web 13/13, typecheck ✓, lint ✓.
  **Phase 12M COMPLETE** — real engine adapter delivered, review-gated, honest, live-proven.
- 2026-11-17 — **Phase 12N-1 — engine↔resource assignment model (additive schema).** First
  sub-phase of making an engine's desired config non-empty. Additive migration
  `engine_resource_assignment` (ADR-0012, reviewed, no existing table changed): `enum
  EngineResourceKind` (SIP_TRUNK/DID/ROUTING_PROFILE) + `EngineResourceAssignment` table —
  `engineId` FK (Cascade), denormalized `tenantId` FK (Cascade; null = platform), and three
  explicit nullable resource FKs (`sipTrunkId`/`didId`/`routingProfileId`, each Cascade) —
  real FKs, never a polymorphic id. A **DB CHECK** enforces exactly-one-resource-matching-kind;
  per-kind `@@unique([engineId, <resourceId>])` bars double assignment; `enabled` + soft delete.
  Platform-managed (API in 12N-2). No service/API/behavior change. +4 integration tests
  (assign each kind, unique, CHECK rejects zero/two/mismatch, cascades). ADR-0012 +
  DATABASE.md. Regression: **API 259/259 (255 + 4), web 13/13, typecheck ✓, lint ✓.**
- 2026-11-17 — **Phase 12N-2 — engine resource assignment service + platform API.**
  `EngineAssignmentsService` + `EngineAssignmentsController` under
  `/v1/telecom/engines/:engineId/assignments` (PlatformGuard). `POST {kind, resourceId}`
  validates the resource against the table implied by `kind` (missing → 404) and derives
  `tenantId` from the resource's owner — **never client-supplied**; a resource already
  assigned → **409**; re-assigning a previously-unassigned resource **reactivates** it
  (no unique conflict, soft-delete preserved). `GET` lists active assignments with a
  non-secret resource label; `PATCH :id {enabled}` toggles; `DELETE :id` soft-unassigns
  (204). RBAC reuses `telecom.read`/`telecom.manage`; every mutation audited
  (`telecom.engine.resource_{assigned,assignment_updated,unassigned}`). No schema change;
  no config pushed (assignments feed the desired intent in 12N-3). +7 e2e (assign/list,
  409 double-assign, 404 missing resource, DID+profile, enable→unassign→reactivate,
  customer 403 + unauth 401). API.md + CHANGELOG. Regression: **API 266/266 (259 + 7),
  web 13/13, typecheck ✓, lint ✓.**
- 2026-11-17 — **Phase 12N-3 — desired config intent from assignments.** `EngineSyncService`
  now builds the engine's desired `EngineConfigurationIntent` from its **enabled, non-deleted
  assignments** (via new `EngineAssignmentsService.buildConfigurationSource`) instead of an
  empty source — so the config **fingerprint is now meaningful**. Secret-free: trunks/DIDs/
  routing-profile-rules map to the intent; carriers are derived from the assigned trunks'/DIDs'
  carriers (priority 0 — no per-engine carrier ordering yet); soft-deleted/disabled resources
  are excluded; deterministic order. `GET :id/status` gains a live `desired` preview
  (`{version, summary{carriers,trunks,dids,routes}}`); `POST :id/sync` records the non-empty
  desired version. **No config is pushed** (connector still honest `NOT_IMPLEMENTED` until
  12N-4). No schema change. +3 e2e (empty→populated→disabled, counts + fingerprint change);
  sync-service unit test updated for the new dependency. API.md updated. Regression: **API
  269/269 (266 + 3), web 13/13, typecheck ✓, lint ✓.**
- 2026-11-17 — **Phase 12N-4a — applied-version persistence + reconciliation state machine**
  (no engine mutation). Implements the applied-version route ADR-0011 deferred. Pure
  `decideApplyOutcome` state machine: success → **APPLIED** (append an `applied` snapshot,
  advance the applied version); **TIMEOUT → PENDING_RECONCILIATION** (append a
  `reconcile_pending` snapshot; engine state UNKNOWN, applied **never** advanced); any other
  failure → **FAILED** (no snapshot, retryable). Wired into `EngineSyncService.sync`/`rollback`
  via `recordApplyOutcome`; `posture()` + `GET :id/status.version` + `POST :id/sync` surface
  `syncState`; sync audit metadata gains it. Append-only snapshot route — **no migration**.
  With the adapter still a stub, every real apply is `NOT_IMPLEMENTED → FAILED` (applied stays
  `null` — honest); the machinery is complete + tested for a real apply. **ADR-0013 (Proposed)**
  records the real Kamailio apply mechanism (htable-via-RPC) for 12N-4b — it mutates a live
  engine and needs owner approval + a one-line VPS `kamailio.cfg` addition. +5 unit tests
  (decideApplyOutcome branches; APPLIED/PENDING_RECONCILIATION/FAILED sync paths; posture
  lifecycle). ADR-0011 addendum + API.md. Regression: **API 274/274 (269 + 5), web 13/13,
  typecheck ✓, lint ✓.**
- 2026-11-17 — **Phase 12N-4b — real Kamailio htable config apply (ADR-0013 Accepted).**
  The first operation that changes engine state — **off by default, live mutation
  operator-gated**. Pure `htable-config.ts`: validated/bounded desired entries
  (namespaced non-numeric keys; values from safe fields only; a malformed set rejected
  whole before any egress), deterministic idempotent `diffEntries` (deletes stale
  **managed** keys only — foreign keys untouched), defensive `parseDumpEntries`.
  `KamailioJsonRpcConnector.applyConfiguration` = dump → diff → bounded
  `htable.sets`/`htable.delete` → **re-dump verify** (OK only when it matches; else
  `APPLY_INCOMPLETE`; TIMEOUT → PENDING_RECONCILIATION). Added `applyConfiguration` to the
  `EngineConnector` contract (`NullEngineConnector` → honest NOT_IMPLEMENTED) +
  `EngineConnectionManager.applyConfiguration` (SSRF guard); `EngineSyncService` now routes
  apply through the connector boundary (ADR-0011) with `credentialId` threaded from the
  controller. Only the `telvyn` htable is ever named; mTLS cred revealed at the boundary,
  never logged; concurrency still Redis-mutex-guarded; `NOT_IMPLEMENTED → 501` preserved for
  the Null default. No schema change. +17 unit tests (validation/diff/parse; connector
  dump→diff→apply→verify via a fake htable transport — happy path, idempotency, stale-delete +
  foreign isolation, verify-mismatch, timeout, JSONRPC error, no-egress, secret hygiene) +
  **opt-in** live mutating test (`telecom-engine-apply-live.e2e.test.ts`, skipped unless
  `ENGINE_LIVE_MTLS_DIR`). ADR-0013 Accepted + SECURITY.md + RUNBOOK.md + API.md. **Live
  mutation NOT executed** (Phase-5 gate: needs the VPS `telvyn` htable + operator confirmation).
  Production remains on `NullEngineConnector`. Regression: **API 291/291 (274 + 17), web 13/13,
  typecheck ✓, lint ✓** (1 opt-in apply + 1 opt-in health skipped).
- 2026-11-17 — **Phase 12N-4b LIVE-VALIDATED (operator-authorized) — Phase 12N COMPLETE.** With
  the `telvyn` htable declared on the disposable VPS and the real dump shape confirmed (pinned
  in a test, `ba29e4f`), ran the opt-in live apply over WireGuard+mTLS against Kamailio 6.1.5:
  before `[]` → reset (0/0) → apply desired (2 set, **verified by re-dump**) → **idempotent
  re-apply (0 set/0 del)** → **rollback-to-empty (2 del)** → `[]`. Formal opt-in test PASS (1/1);
  only the `telvyn` htable touched, left clean. Added `scripts/live-apply-evidence.ts`; fixed a
  benign transport connect-listener accumulation under keep-alive socket reuse. **Production
  remains on `NullEngineConnector`.** ADR-0013 live-validated.
- 2026-11-18 — **Phase 12O-2a — authorization context endpoint (`GET /v1/me/context`).**
  Read-only, self-scoped "whoami" for the authenticated session: returns
  `{ userId, tenantId, tenantType, roles[], permissions[] }` from the server-derived
  tenant context (ADR-0004). No `@RequirePermissions` (the frontend calls it at bootstrap,
  before it knows any permissions); JwtAuthGuard + TenantGuard still require a live, active
  membership, and no client-supplied tenant id is read (no IDOR). `permissions` are the
  **expanded concrete** keys (owner's `*` resolved), sorted. Additive only — no schema,
  migration, DI-default, or API-auth-behavior change. New `TenancyService.memberContext`,
  one route on `AuthzController`, `MeContext` in the OpenAPI contract, 4 e2e cases in
  `authz.e2e.test.ts` (401, owner shape, operator-read-not-manage, no cross-tenant leak).
  ADR-0014 Accepted. This is the first backend prerequisite for the NOC auth frontend
  (Phase 12O-2b+).
- 2026-11-18 — **Phase 12O-2b — frontend API client + session foundation.** The web
  app's first data layer (client + session only — NO UI, NO CSP change, not yet mounted
  into the shell). Contract-first per ADR-0002: added `openapi-typescript` (web devDep) +
  a `gen:contracts` script that regenerates `apps/web/src/lib/contracts/schema.ts` from the
  canonical `telvyn.v1.yaml`; the generated file is committed and never hand-edited.
  Modules: `lib/api/client.ts` (centralized typed `fetch` — bearer attach, `credentials:
  include` for the later refresh cookie, per-request timeout + caller cancellation on one
  AbortSignal, non-2xx → typed `ApiError` carrying the RFC 7807 `problem+json`, **no auto-
  retry**); `lib/api/token-store.ts` (in-memory access token only — never localStorage, XSS
  defense); `lib/api/problem.ts` (`ApiError`/`isApiError`); `lib/session/session-context.tsx`
  (`SessionProvider` + `useSession` loading `GET /v1/me/context`, exposing `status` /
  `isPlatform` / `hasPermission`-family / `reload`, loader injectable for tests). Permission
  helpers are **UX-only**; server guards remain authoritative. +20 unit tests (web 13 → 33),
  typecheck ✓, lint ✓. ADR-0015 Accepted. `next build` deferred to the mount slice (modules
  not yet imported by any route). Next: **12O-2c** — mount the provider, login/MFA pages,
  permission-aware nav, and the CSP `connect-src` += API origin.
- 2026-11-18 — **Phase 12O-2c — auth frontend: sign-in gate + login/MFA flow.** Mounts the session
  layer and makes the app require authentication. New `<AuthBoundary>` gates the shell on session
  status (authenticated → app; unauthenticated → sign-in screen; forbidden → no-workspace notice;
  error → retry; loading). `ThemeProvider`/`TooltipProvider` hoisted from `AppShell` into a new
  `<AppProviders>` so the sign-in screen and shell share theming. `LoginScreen`: email+password →
  `/v1/auth/login`, MFA code step → `/v1/auth/mfa/verify`; on success the access token enters the
  in-memory store and the session reloads. `SessionProvider` gains **refresh-on-bootstrap**
  (`/v1/auth/refresh` via the httpOnly cookie restores the session on reload — the token is never
  stored) and `signOut` (`/v1/auth/logout` + clear + unauthenticated), wired into the account menu.
  CSP `connect-src` now includes the API origin (derived from `NEXT_PUBLIC_API_URL`; unset/same-origin
  → `'self'`). First form primitives added: `Input`/`Label`/`Field` (v0.1 tokens). `distDir` made
  env-overridable (`NEXT_DIST_DIR`) so a build can run beside a live dev server. **No backend/API/
  schema/DI change** — server authn/z stays the authority; the gate is UX only. web 33 → 53 tests,
  typecheck ✓, lint ✓, `next build` ✓; live browser check shows the gate render + graceful API-down
  state with no console errors. ADR-0016 Accepted. Deferred: password-reset/email-verify pages,
  permission-aware nav + route gating, MFA enroll/manage (12O-2d+).
- 2026-11-18 — **Phase 12O-2d — password reset + email verification flows.** Public, token-bearing
  screens against the existing `/v1/auth/*` endpoints (contract already covered them — no contract
  change). New public routes `/reset-password` and `/verify-email` render themed but **bare** (no
  session provider, no gate, no shell): the decision moves to `<AppProviders>` via a tested
  `isPublicAuthPath(usePathname())` helper. `ResetPasswordScreen` (no token → request email, always
  202/non-enumerating; with token → set new password, client-validates ≥12 + match → confirm,
  server revokes all sessions), reached from a new "Forgot password?" link on the sign-in screen.
  `VerifyEmailScreen` confirms the token on mount (StrictMode-guarded) → success/failure. Four new
  `auth-actions` (request/confirm reset, request[authed]/confirm verify). Shared `AuthCard` +
  `messageFor` extracted and adopted by the sign-in screen too. The authed email-verification
  *resend* action exists but its in-app trigger is deferred (needs `emailVerified`, absent from
  `/v1/me/context`). `.next-build/` added to eslint ignores (a stray isolated build dir no longer
  pollutes `eslint .`). **No backend/API/schema/DI change.** web 53 → 69 tests, typecheck ✓, lint ✓,
  `next build` ✓ (both routes); routes render-verified bare in the browser. ADR-0016 addendum.
  Deferred: permission-aware nav + route gating, MFA enroll/manage, the email-unverified banner.
- 2026-11-18 — **Phase 12O-2e — permission-aware navigation + route gating.** The shell now reflects
  what a member can access. `NavItem` gains a `permission` key (real catalog keys): Numbers/Porting →
  `did.read`, Billing/CDRs → `wallet.read` (CDRs provisional — no `cdr.read` key exists yet), Admin →
  `member.read`, Operations landing unguarded. A `useVisibleNavItems()` hook filters the sidebar,
  mobile sheet, and command palette from one source (no drift). A central `<RouteGuard>` wraps the
  shell `<main>` and renders the page only when the session holds the route's permission
  (`requiredPermissionForPath`), else an honest "Access restricted" state — no per-page boilerplate.
  **UX gating only** — every API route keeps its own server-side authz, so a hand-typed URL reveals
  nothing. +8 unit tests (web 69 → 77; `requiredPermissionForPath` mapping, NavList show/hide,
  RouteGuard allow/deny/unguarded). **No backend/API/schema/DI change.** typecheck ✓, lint ✓,
  `next build` ✓. ADR-0017 Accepted. Deferred: read-only NOC pages, MFA enroll/manage,
  email-unverified banner, a `cdr.read` permission.
- 2026-11-18 — **Phase 12O-2f — NOC: read-only Engines overview + telecom read contract.** The first
  NOC (telecom control-plane) screen. **Contract-first:** authored `GET /v1/telecom/engines` + the
  `Engine`/`EngineHealth`/`EngineCapabilities` schemas into `telvyn.v1.yaml` from the real
  `EnginesService.view` shape (real enum values; begins closing the "OpenAPI covers /v1/auth only"
  debt), regenerated types. New thin `useResource(fetcher)` hook (native fetch via the client; load on
  mount + `reload()`; abort on unmount; RFC 7807 title on error — no react-query). `listEngines()`
  typed action. `<EnginesView>` renders a read-only table (name/type/environment/status/health
  badges/version) with honest loading/empty/error states; **health is `UNKNOWN` for stub adapters,
  never fabricated.** Platform-aware nav: `NavItem` gains a `platform` flag; `useVisibleNavItems` and
  `RouteGuard` now require the platform tenant for such items on top of the permission. New
  "Infrastructure" nav item + `/infrastructure` route (`platform: true` + `telecom.read`) — invisible/
  blocked for non-platform members, matching the API's PlatformGuard. **Read-only, UX-gated; the API
  re-checks telecom.read + platform.** +14 unit tests (web 77 → 91). **No backend/API/schema/DI
  change** (the endpoint already existed). typecheck ✓, lint ✓, `next build` ✓ (route present). ADR-0018
  Accepted. Deferred: engine detail + live `/status`, nodes/regions, MFA enroll/manage, `cdr.read`.
- 2026-11-18 — **Phase 12O-2g — NOC engine detail + live status.** Read-only engine detail screen.
  **Contract-first:** authored `GET /v1/telecom/engines/{id}` (→ `Engine`) and `/{id}/status`
  (→ new `EngineStatus` + `EngineConnection`/`EngineVersionPosture`/`EngineDesiredPreview`) into
  `telvyn.v1.yaml` from the real `EnginesController.status` composition (connection state enum, sync
  state enum, desired-config counts), regenerated types. `getEngine`/`getEngineStatus` actions;
  `/infrastructure/[id]` route → `<EngineDetailView>` loads engine + status via two `useResource`
  calls and shows Health / Connectivity / Configuration-version / Desired-config cards; the engines
  table links each name to its detail. Honest UNKNOWN health / UNCONFIGURED connection with the Null
  connector — never fabricated. **Read-only** — health-check/sync POSTs (mutations) intentionally not
  wired. Route gated by the existing `/infrastructure` platform guard. +4 unit tests (web 91 → 95).
  **No backend/API/schema/DI change.** typecheck ✓, lint ✓, `next build` ✓ (both routes). ADR-0018
  addendum. Deferred: nodes/regions NOC views, mutating NOC actions, MFA enroll/manage, `cdr.read`.
- 2026-11-18 — **Phase 12O-2h — NOC nodes + regions + section sub-nav.** Rounds out the read-only NOC
  infrastructure section. **Contract-first:** authored `GET /v1/telecom/regions` (→ `Region`) and
  `GET /v1/telecom/nodes` (→ `Node` + `NodeHealth`) into `telvyn.v1.yaml` from the real service view
  shapes, regenerated types. `listRegions`/`listNodes` actions; `<RegionsView>` (code/name/country/
  timezone/status) and `<NodesView>` (name/environment/zone/status/heartbeat-health/version) read-only
  tables with honest loading/empty/error and UNKNOWN health. New `app/infrastructure/layout.tsx` adds a
  sub-nav (`<InfraTabs>`: Engines / Nodes / Regions) above every infrastructure page; nodes/regions are
  static sibling routes (`/infrastructure/nodes`, `/infrastructure/regions`), engines stays at
  `/infrastructure` with detail at `[id]`. All gated by the existing `/infrastructure` platform guard.
  +12 unit tests (web 95 → 107). **No backend/API/schema/DI change.** typecheck ✓, lint ✓, `next build`
  ✓ (all four /infrastructure routes). ADR-0018 addendum. Deferred: mutating NOC actions
  (health-check/sync), MFA enroll/manage, `cdr.read`.
- 2026-11-18 — **Phase 12O-2i — NOC mutating engine actions (health-check / sync / rollback).** The
  NOC's first write path. **Contract-first:** authored the three POST endpoints
  (`/v1/telecom/engines/{id}/health-check` → `EngineHealthReport`; `/{id}/sync` and `/{id}/sync/rollback`
  → `SyncOutcome`, with 409/501/503/504 problems) into `telvyn.v1.yaml` from the real controller/service
  shapes, regenerated types. New `<EngineActions>` panel on the engine detail page: **permission-gated**
  buttons (Check-health needs `telecom.health.read`; Sync/Rollback need `telecom.manage`), a **confirm
  dialog** before the state-changing sync/rollback, **no auto-retry** (the client never replays a
  mutation), and **honest results** — a successful `SyncOutcome` shown as `outcome — syncState`, the
  expected `501 NOT_IMPLEMENTED` (Null connector) shown in a neutral tone, 409/5xx/400 as warnings; each
  action refreshes the engine + status. The server (PlatformGuard + permission) re-checks every call —
  the gate is UX only. +8 unit tests (web 107 → 115). **No backend/API/schema/DI change** (endpoints
  already existed). typecheck ✓, lint ✓, `next build` ✓. ADR-0019 Accepted. Deferred: a type-to-confirm
  guard once a real connector is wired, MFA enroll/manage, email-unverified banner, `cdr.read`.
- 2026-11-18 — **Phase 12O-2j — email-unverified banner.** A quiet nudge in the authenticated shell
  when the signed-in user's email isn't verified, with a resend action. Reads identity from the
  already-contracted `GET /v1/auth/me` (new `getMe` action; `emailVerified` is not on `/v1/me/context`)
  and resends via the existing `requestEmailVerification`. `<EmailVerificationBanner>` renders nothing
  while loading, on error, or once verified; shows the email + "Resend email" (→ "Verification email
  sent") otherwise, and is dismissible for the session. Mounted below the topbar in `AppShell` (so it
  only shows for authenticated sessions). No contract change (endpoint already covered). +5 unit tests
  (web 115 → 120). **No backend/API/schema/DI change.** typecheck ✓, lint ✓, `next build` ✓. Deferred:
  MFA enroll/manage, a type-to-confirm guard for engine sync/rollback, a `cdr.read` permission.
- 2026-11-19 — **Phase 12O-2k — MFA enroll / manage (Account & security).** Self-service two-factor
  management on a new `/account` page (reached from the account menu; no module permission — any
  authenticated member; the API authorizes every action). `<MfaSettings>` reads the authoritative
  `mfaEnabled` from `GET /v1/auth/me` and drives the already-contracted TOTP lifecycle: enroll
  (`POST /v1/auth/mfa/enroll` → otpauth URI; new `enrollMfa` action) shows the base32 setup key for
  manual authenticator entry → prove a 6-digit code to enable (`.../mfa/enable`; new `enableMfa`) →
  one-time recovery codes revealed once → step-up disable (`.../mfa/disable`; new `disableMfa`) in a
  confirm dialog requiring the current password AND a TOTP/recovery code. No QR dependency (setup key
  shown as copy-ready text). Account link added to the user menu. No contract change (endpoints already
  covered; response types aliased from the generated `operations`). +9 unit tests (web 120 → 129).
  **No backend/API/schema/DI change.** typecheck ✓, lint ✓, `next build` ✓. Deferred: a QR-code render
  for enrollment, a type-to-confirm guard for engine sync/rollback, a `cdr.read` permission.
- 2026-11-19 — **Phase 12O-2l — type-to-confirm guard on engine sync / rollback (ADR-0019 addendum).**
  The destructive engine actions (Sync, Roll back) now require the operator to type the exact engine
  name in the confirm dialog before the action is enabled — a mis-click guard for when a real connector
  is wired (today both still return the honest `501 NOT_IMPLEMENTED` under the Null connector). The CTA
  is disabled until the typed name matches exactly (case-sensitive, trimmed); the typed value resets
  when the dialog opens on a new action or closes. Health-check stays direct (non-destructive).
  `EngineActions` gains an `engineName` prop (passed from the detail view). UX only — the API re-checks
  permission + platform on every call. +2 unit tests (web 129 → 131). **No contract/backend/API/schema/
  DI change.** typecheck ✓, lint ✓, `next build` ✓. Deferred: a QR-code render for MFA enrollment,
  a `cdr.read` permission, the remaining tenant read screens.
- 2026-11-19 — **Phase 12O-2m — `cdr.read` permission (RBAC catalog).** Introduced a dedicated
  `cdr.read` permission (resource `cdr`, action `read`, billing group) so CDRs no longer borrow
  billing's `wallet.read`. Granted to the roles that can see billing today — owner (via `*`), operator,
  auditor — so CDR visibility is unchanged; admin stays without (it has no `wallet.read` either). The
  seed is catalog-driven and idempotent, so the key + role links land on the next `prisma db seed` (no
  migration — permissions are seeded rows, not schema). Frontend: the CDRs nav/route gate re-points from
  `wallet.read` to `cdr.read`. No contract change (`MeContext.permissions` is a free-form `string[]`;
  no CDR route exists yet — those land in Phase 14). Tests: API catalog +1 (`cdr.read` catalogued in
  billing and held by owner/operator/auditor); web nav/nav-list tests updated. **API unit 186 → 187,
  web 131 (updated). typecheck ✓, lint ✓, `next build` ✓.** API e2e not run here (the test DB on :5433
  is down; the change is additive, data-only, and unit-covered — no controller/guard/route touched).
  Deferred: a QR-code render for MFA enrollment, the remaining tenant read screens.
- 2026-11-19 — **Phase 12O-2n — QR-code render for MFA enrollment.** The MFA setup step now shows a
  scannable QR code of the `otpauth://` provisioning URI above the manual setup key (relabelled the
  scan fallback — "Can't scan? Enter this key manually"). Rendered with a new dependency,
  **`qrcode.react@4.2.0`** (pinned exact; zero transitive deps; React 19 peer support; SVG output —
  SSR-safe, crisp, themeable). The QR is drawn dark-on-white with a quiet zone regardless of app theme
  so it always scans, and carries an accessible `<title>`. Frontend-only; no contract/backend change.
  Tests: the enroll test asserts the QR is fed the full otpauth URI (qrcode.react stubbed) and the
  manual key remains the fallback (web still 131). typecheck ✓, lint ✓, `next build` ✓ (`/account`
  5.2 → 11.3 kB). Deferred: the remaining tenant read screens.
- 2026-11-19 — **Phase 12O-2o — carriers read screen (contract-first).** First tenant-connectivity
  screen: a read-only `/carriers` list of the session's visible carriers (own + system), gated on
  `carrier.read`. Contract-first (ADR-0002): authored `GET /v1/telecom/carriers` (cursor pagination;
  `limit`/`cursor`/`status`/`regionId`/`scope`/`q`) and schemas `Carrier`/`CarrierCredentialRef`/
  `CarrierHealth`/`CarrierPage` into `telvyn.v1.yaml` from the real backend view, then regenerated
  `schema.ts` (never hand-edited). Health is honest UNKNOWN (no carrier probe exists); secrets never
  appear (only a non-secret credential reference). New `carriers-actions.ts` (`listCarriers`), a
  `<CarriersView>` (first page + Load more, loading/empty/error states, scope/status/health badges),
  `/carriers` route + page, and a **Carriers** nav item (phase 10, `carrier.read`, not platform-only).
  Only the list endpoint was contracted (per-screen as consumed); `GET …/{id}` + create/update/delete
  stay for later. +4 web unit tests (131 → 135). **No backend/API change** (the carrier API already
  existed + was documented). typecheck ✓, lint ✓, `next build` ✓. Deferred: carrier detail drawer,
  list filters (scope/status/search), and the sip-trunk/did/routing/lcr read screens.
- 2026-11-19 — **Phase 12O-2p — SIP trunks read screen (contract-first).** A read-only `/sip-trunks`
  list of the tenant's own trunks, gated on `sip_trunk.read`. Contract-first (ADR-0002): authored
  `GET /v1/telecom/sip-trunks` (cursor pagination; `status`/`direction`/`transport`/`carrierId`/`q`) and
  schemas `SipTrunk`/`SipTrunkPage`/`SipTrunkCredentialRef`/`SipTrunkHealth`/`CarrierSummary` into
  `telvyn.v1.yaml` from the real backend view, then regenerated `schema.ts`. Control-plane config only —
  health is honest UNKNOWN (no live connectivity); secrets never appear (non-secret credential reference
  + carrier summary only). New `sip-trunks-actions.ts` (`listSipTrunks`), a `<SipTrunksView>` (first page
  + Load more; loading/empty/error states; carrier, direction, transport (+TLS), endpoint, status,
  health columns), `/sip-trunks` route + page, and a **SIP trunks** nav item (phase 11, `sip_trunk.read`,
  tenant-scoped). Only the list endpoint was contracted (per-screen as consumed); `…/{id}` + mutations
  stay for later. +4 web unit tests (135 → 139). **No backend/API change** (the SIP-trunk API already
  existed + was documented). typecheck ✓, lint ✓, `next build` ✓. Deferred: trunk detail drawer, list
  filters, and the did/routing/lcr read screens.
- 2026-11-19 — **Phase 12O-2q — DIDs (Numbers) read screen (contract-first).** The existing `/numbers`
  module placeholder is replaced by the real DID inventory — a read-only list of the tenant's own
  numbers with their lifecycle status, gated on `did.read` (the Numbers nav item already existed; no nav
  change). Contract-first (ADR-0002): authored `GET /v1/telecom/dids` (cursor pagination;
  `status`/`carrierId`/`sipTrunkId`/`routingProfileId`/`regionId`/`country`/`q`) and schemas `Did`/
  `DidPage`/`DidHealth` into `telvyn.v1.yaml` from the real backend view, then regenerated `schema.ts`.
  Control-plane only — health is honest UNKNOWN (no live SIP-path check). The DID API returns reference
  ids only (no embedded objects), so carrier/trunk render as short refs (full id on hover). New
  `dids-actions.ts` (`listDids`), a `<NumbersView>` (first page + Load more; loading/empty/error states;
  number, country, lifecycle status, carrier/trunk refs, assigned date, health), and the `/numbers`
  page swapped from `ModuleGate` to the live view. Only the list endpoint was contracted (per-screen as
  consumed); `…/{id}` + mutations stay for later. +4 web unit tests (139 → 143). **No backend/API change**
  (the DID API already existed + was documented). typecheck ✓, lint ✓, `next build` ✓. Deferred: DID
  detail drawer, list filters (status/country/search), and the routing/lcr read screens.
- 2026-11-19 — **Phase 12O-2r — routing profiles read screen (contract-first).** A read-only `/routing`
  list of the tenant's own routing profiles, gated on `routing.read`. Contract-first (ADR-0002): authored
  `GET /v1/telecom/routing-profiles` (cursor pagination; `status`/`direction`/`strategy`/`q`) and schemas
  `RoutingProfile`/`RoutingPolicy`/`RoutingRule`/`RoutingProfilePage` into `telvyn.v1.yaml` from the real
  backend view (the list returns each profile's full policy + ordered rules), then regenerated
  `schema.ts`. Declarative config only — nothing is executed. New `routing-actions.ts`
  (`listRoutingProfiles`), a `<RoutingView>` (per-profile summary — direction, status, selection
  strategy, failover on/off, rule count, version; first page + Load more; loading/empty/error states),
  `/routing` route + page, and a **Routing** nav item (phase 12, `routing.read`, tenant-scoped). The full
  rules belong in a detail drawer (deferred). Only the list endpoint was contracted (per-screen as
  consumed); `…/{id}` + mutations stay for later. +4 web unit tests (143 → 147). **No backend change**;
  docs-only API.md touch-up (added the `strategy` filter to the documented list query). typecheck ✓,
  lint ✓, `next build` ✓. Deferred: routing detail drawer + filters, and the LCR read screen.
- 2026-11-19 — **Phase 12O-2s — LCR policies read screen (contract-first).** A read-only `/lcr` list of
  the tenant's own least-cost-routing policies, gated on `routing.read` (LCR is part of the routing
  domain). Contract-first (ADR-0002): authored `GET /v1/telecom/lcr-policies` (cursor pagination;
  `enabled`/`strategy`/`q`) and schemas `LcrPolicy`/`LcrRoute`/`LcrPolicyPage` into `telvyn.v1.yaml` from
  the real backend view (the list returns each policy's route candidates in deterministic selection
  order; `costMicros` is a JSON-safe integer), then regenerated `schema.ts`. Declarative route selection
  only — nothing executed, rated or billed. New `lcr-actions.ts` (`listLcrPolicies`), an `<LcrView>`
  (per-policy summary — selection strategy, enabled state, candidate count, version; first page + Load
  more; loading/empty/error states), `/lcr` route + page, and an **LCR** nav item (phase 12,
  `routing.read`, tenant-scoped). The ordered candidates belong in a detail drawer (deferred). Only the
  list endpoint was contracted (per-screen as consumed); `…/{id}` + mutations stay for later. +4 web unit
  tests (147 → 151). **No backend/API change** (the LCR API already existed + was documented). typecheck
  ✓, lint ✓, `next build` ✓. This completes the telecom read-screen set (carriers, SIP trunks, numbers,
  routing, LCR). Deferred: detail drawers + list filters across all telecom read screens.
- 2026-11-19 — **Phase 12O-2t — carrier detail drawer (contract-first).** The first read-screen detail
  view: a "View" action on each carriers row opens a drawer with the full carrier, fetched fresh by id.
  Contract-first (ADR-0002): authored `GET /v1/telecom/carriers/{id}` into `telvyn.v1.yaml` (reusing the
  existing `Carrier` schema; 404 for foreign/removed — IDOR-safe), then regenerated `schema.ts`. New
  `getCarrier(id)` action; `<CarrierDetailDrawer>` (keyed by id → refetch per open; loading/error/404
  states) shows scope, type, country, status, health (honest UNKNOWN), priority, codecs, CPS/concurrency
  caps, the non-secret credential reference, and created/updated. Read-only; `carrier.read` re-checked
  server-side. +1 web unit test (151 → 152). **No backend/API change** (the endpoint already existed +
  was documented). typecheck ✓, lint ✓, `next build` ✓. Sets the detail-view pattern for trunks/DIDs/
  routing/LCR. Deferred: the remaining detail drawers + list filters.
- 2026-11-19 — **Phase 12O-2u — SIP trunk detail drawer (contract-first).** Applies the 2t detail-view
  pattern to SIP trunks: a "View" action on each `/sip-trunks` row opens a drawer with the full trunk,
  fetched fresh by id. Contract-first (ADR-0002): authored `GET /v1/telecom/sip-trunks/{id}` into
  `telvyn.v1.yaml` (reusing the existing `SipTrunk` schema; 404 for foreign/removed — IDOR-safe), then
  regenerated `schema.ts` (additive). New `getSipTrunk(id)` action; `<SipTrunkDetailDrawer>` (keyed by
  id → refetch per open; loading/error/404 states) shows the carrier summary (name + scope), direction,
  endpoint (host/SIP URI), port, transport (+ TLS), auth mode, allowed-IP ACL, codecs, SRTP, DTMF mode,
  CPS/concurrency caps, administrative status, health (honest UNKNOWN — no live connectivity), the
  non-secret credential reference, and created/updated. Read-only; `sip_trunk.read` re-checked
  server-side; secrets never rendered. +1 web unit test (152 → 153; full web suite 153 ✓). **No
  backend/API change** (the endpoint already existed + was documented in `API.md`). `next build` ✓.
  Deferred: detail drawers for DIDs/routing/LCR + list filters across the read screens.
- 2026-11-19 — **Phase 12O-2v — DID (number) detail drawer (contract-first).** Applies the 2t/2u
  detail-view pattern to the Numbers inventory: a "View" action on each `/numbers` row opens a drawer
  with the full DID, fetched fresh by id. Contract-first (ADR-0002): authored `GET /v1/telecom/dids/{id}`
  into `telvyn.v1.yaml` (reusing the existing `Did` schema; 404 for foreign/pool/removed — IDOR-safe),
  then regenerated `schema.ts` (additive). New `getDid(id)` action; `<NumberDetailDrawer>` (keyed by id →
  refetch per open; loading/error/404 states) shows country, lifecycle status, health (honest UNKNOWN —
  no live SIP-path check), and the related-resource **reference ids** (carrier / SIP trunk / routing
  profile / region) in full mono (the DID API returns ids only, never embedded objects — the list shows
  8-char refs, the drawer the full ids), plus assigned/created/updated. Read-only; `did.read` re-checked
  server-side. +1 web unit test (153 → 154; full web suite 154 ✓). **No backend/API change** (the endpoint
  already existed + was documented in `API.md`). `next build` ✓ (first run hit the known transient
  `next/font` Google-Fonts fetch failure in `layout.tsx`; a clean retry with no code change succeeded).
  Deferred: detail drawers for routing/LCR + list filters across the read screens.
- 2026-11-19 — **Phase 12O-2w — routing profile detail drawer (contract-first).** Applies the detail-view
  pattern to Routing, and surfaces what the 2r list deliberately summarized: a "View" action on each
  `/routing` row opens a drawer with the full profile — its complete selection/failover **policy** and
  its **ordered rule set** (priority ASC) — fetched fresh by id. Contract-first (ADR-0002): authored
  `GET /v1/telecom/routing-profiles/{id}` into `telvyn.v1.yaml` (reusing the existing `RoutingProfile`
  schema; 404 for foreign/removed — IDOR-safe), then regenerated `schema.ts` (additive). Added
  `RoutingRule`/`RoutingPolicy` ergonomic aliases to `contracts/index.ts`. New `getRoutingProfile(id)`
  action; `<RoutingDetailDrawer>` (keyed by id → refetch per open; loading/error/404 states) shows
  direction, status, description, selection strategy, failover on/off + conditions, max-attempts and
  overall-timeout caps, version, timestamps, and each rule (priority, destination type + value, enabled
  state, optional weight/timeout/failover) rendered in priority order. Declarative config only — nothing
  is executed. Read-only; `routing.read` re-checked server-side. +1 web unit test (154 → 155; full web
  suite 155 ✓). **No backend/API change** (the endpoint already existed + was documented in `API.md`).
  `next build` ✓ (a first run surfaced a missing `RoutingRule` export, fixed by the index alias, then
  clean). Deferred: the LCR detail drawer + list filters across the read screens.
- 2026-11-19 — **Phase 12O-2x — LCR policy detail drawer (contract-first).** Completes the read-screen
  detail-drawer set (carriers, SIP trunks, DIDs, routing, LCR). A "View" action on each `/lcr` row opens a
  drawer with the full least-cost-routing policy and its **route candidates in the server's deterministic
  selection order** (NOT re-sorted — order is strategy-dependent, e.g. LOWEST_COST), fetched fresh by id.
  Contract-first (ADR-0002): authored `GET /v1/telecom/lcr-policies/{id}` into `telvyn.v1.yaml` (reusing
  the existing `LcrPolicy` schema; 404 for foreign/removed — IDOR-safe), then regenerated `schema.ts`
  (additive). Added the `LcrRoute` ergonomic alias to `contracts/index.ts`. New `getLcrPolicy(id)` action;
  `<LcrDetailDrawer>` (keyed by id → refetch per open; loading/error/404 states) shows selection strategy,
  enabled state, description, version, timestamps, and each candidate (priority, prefix + country, cost
  formatted from integer `costMicros` millionths + currency — never float money, raw micros in the title,
  enabled state, optional weight + effective window). Declarative selection only — nothing executed, rated
  or billed. Read-only; `routing.read` re-checked server-side. +1 web unit test (155 → 156; full web suite
  156 ✓). **No backend/API change** (the endpoint already existed + was documented in `API.md`). `next
  build` ✓. Deferred: list filters across the read screens; the Admin/members read screen.
- 2026-11-20 — **Phase 12O-2y — list filters: shared primitive + carriers screen (contract-first).**
  First read-screen filter sub-phase. Adds a reusable `useDebouncedValue(value, delayMs)` hook and a
  presentational `<ListFilters>` primitive (a debounce-ready search box + any number of accessible native
  `<select>` controls + a Clear action shown only when a filter is active; `role="search"` landmark),
  then wires it into the **Carriers** screen: search (`q`, 300 ms debounced), status, and scope, each
  mapped to the list endpoint's **already-contracted** query params. No contract/schema change — pure
  UI→existing-param wiring (the carriers list already documented `status`/`scope`/`q`). Filter changes
  reset pagination and refetch (memoized params; Load-more carries the active filters); an active filter
  that returns nothing now shows an honest **"No carriers match your filters."** state (distinct from the
  "none configured yet" empty state) with Clear. `regionId` is left out of the UI (no region picker yet).
  Read-only; server still authoritative + auto-scoped. +9 web unit tests (156 → 165; full web suite 165 ✓,
  33 files): 3 for the hook (fake timers), 3 for the primitive, 3 for the carriers screen (status refetch,
  debounced search refetch, no-matches + Clear). `next build` ✓. Sets the filter pattern for the other
  read screens (SIP trunks, numbers, routing, LCR), each a following sub-phase.
- 2026-11-20 — **Phase 12O-2z — list filters: SIP trunks screen.** Applies the 12O-2y filter pattern
  (the `<ListFilters>` primitive + `useDebouncedValue` hook) to the **SIP trunks** read screen: search
  (`q`, 300 ms debounced), status, direction, and transport, each mapped to the list endpoint's
  **already-contracted** query params (`status`/`direction`/`transport`/`carrierId`/`q`). No
  contract/schema change — pure UI→existing-param wiring; verified the backend service genuinely applies
  all four filters (`sip-trunks.service.ts` `where`), so no filter is a dishonest no-op. Filter changes
  reset pagination and refetch (memoized params; Load-more carries the active filters); an active filter
  that returns nothing shows an honest **"No SIP trunks match your filters."** state (distinct from the
  "none configured yet" empty state) with Clear. `carrierId` is left out of the UI (no carrier picker yet,
  mirroring `regionId` on carriers). Read-only; server still authoritative + tenant-auto-scoped. +4 web
  unit tests (165 → 169; full web suite 169 ✓, 33 files): status refetch, direction refetch, debounced
  search refetch, no-matches + Clear. `next build` ✓ (/sip-trunks 5.79 kB). No new reusable code — reuses
  the 2y primitive. Next: numbers, routing, LCR.
- 2026-11-20 — **Phase 12O-2aa — list filters: numbers (DIDs) screen.** Applies the 12O-2y filter
  pattern (the `<ListFilters>` primitive + `useDebouncedValue` hook) to the **Numbers** read screen:
  search (`q`, 300 ms debounced — a substring match against the canonical E.164) and status (the 7-value
  DID lifecycle enum), each mapped to the list endpoint's **already-contracted** query params. No
  contract/schema change — pure UI→existing-param wiring; verified the backend service genuinely applies
  both (`dids.service.ts` `where.status` + `where.e164 contains`), so neither is a dishonest no-op. Filter
  changes reset pagination and refetch (memoized params; Load-more carries the active filters); an active
  filter that returns nothing shows an honest **"No numbers match your filters."** state (distinct from the
  "none in inventory yet" empty state) with Clear. The id-based filters (`carrierId`/`sipTrunkId`/
  `routingProfileId`/`regionId`) are left out — no picker exists yet (mirrors prior screens); `country` is
  also left out — it has no canonical option source (no countries endpoint) and its zod DTO demands exactly
  two uppercase chars, so a free-text box would be 400-prone, and `q` already covers finding a number.
  Read-only; server still authoritative + tenant-auto-scoped (the platform inventory pool and other
  tenants' numbers are never returned). +3 web unit tests (169 → 172; full web suite 172 ✓, 33 files):
  status refetch, debounced search refetch, no-matches + Clear. `next build` ✓ (/numbers 5.36 kB). No new
  reusable code — reuses the 2y primitive. Next: routing, LCR.
- 2026-11-20 — **Phase 12O-2ab — list filters: routing profiles screen.** Applies the 12O-2y filter
  pattern (the `<ListFilters>` primitive + `useDebouncedValue` hook) to the **Routing** read screen:
  search (`q`, 300 ms debounced — case-insensitive name), status, direction (inbound/outbound), and
  strategy (priority / weighted / round-robin / simultaneous), each mapped to the list endpoint's
  **already-contracted** query params (`status`/`direction`/`strategy`/`q`). No contract/schema change —
  pure UI→existing-param wiring; verified the backend service genuinely applies all four
  (`routing.service.ts` `where.status`/`direction`/`selectionStrategy` + case-insensitive `name contains`),
  so no filter is a dishonest no-op. Filter changes reset pagination and refetch (memoized params;
  Load-more carries the active filters); an active filter that returns nothing shows an honest **"No
  routing profiles match your filters."** state (distinct from the "none configured yet" empty state) with
  Clear. Declarative config only — nothing is executed. Read-only; server still authoritative +
  tenant-auto-scoped. +4 web unit tests (172 → 176; full web suite 176 ✓, 33 files): status refetch,
  strategy refetch, debounced search refetch, no-matches + Clear. `next build` ✓ (/routing 5.74 kB). No new
  reusable code — reuses the 2y primitive. Next: LCR.
- 2026-11-20 — **Phase 12O-2ac — list filters: LCR policies screen (+ a backend `enabled`-filter bug
  fix).** Completes the read-screen filter set (carriers / SIP trunks / numbers / routing / LCR). Applies
  the 12O-2y filter pattern (the `<ListFilters>` primitive + `useDebouncedValue` hook) to the **LCR** read
  screen: search (`q`, 300 ms debounced — case-insensitive name), strategy (lowest-cost / highest-priority
  / weighted / quality-first), and a tri-state **state** filter (enabled / disabled), each mapped to the
  list endpoint's **already-contracted** query params (`strategy`/`q`/`enabled`). **No contract change.**
  **Backend fix (the one deviation from the frontend-only pattern):** the list query's `enabled` used
  `z.coerce.boolean()` (`Boolean("false") === true`), so a contracted `enabled=false` silently inverted
  into `enabled=true` — a dishonest filter. Replaced with an explicit string→boolean parse
  (`"true"→true`, `"false"→false`, real booleans pass through, anything else → 400) in `lcr.dto.ts`, with a
  new `lcr.dto.test.ts` (5 unit tests) proving both directions. Verified `lcr.service.ts` genuinely applies
  `where.enabled`/`selectionStrategy` + case-insensitive `name contains`. The UI maps its state select to a
  real boolean (`enabled: value === "true"`). Filter changes reset pagination and refetch; an active filter
  that returns nothing shows an honest **"No LCR policies match your filters."** state (distinct from the
  "none configured yet" empty state) with Clear. Declarative selection only — nothing executed, rated or
  billed; `costMicros` stays an integer. Read-only; server still authoritative + tenant-auto-scoped. Tests:
  +4 web (176 → 180; full web suite 180 ✓, 33 files — strategy refetch, state=true/false → real boolean,
  debounced search, no-matches + Clear; one pre-existing summary assertion disambiguated badge-vs-option)
  and +5 API unit (187 → 192 unit, 20 files). `next build` ✓ (/lcr 5.48 kB); API `tsc`/eslint ✓. No
  `API.md` change — the contract already declared `enabled: boolean`; this made the implementation honour
  it. Next: the Admin/members read screen; landing the stack.
- 2026-11-20 — **Phase 12O-2ad — Admin / Members read screen (contract-first).** Replaces the `/admin`
  `ModuleGate` placeholder with a real read-only members list — the last NOC/admin read surface. The
  backend endpoint already existed (`GET /v1/members`, `member.read`, `authz.controller.ts` →
  `tenancy.listMembers()`); this phase **authored it into the contract** (new `Member` schema + path in
  `telvyn.v1.yaml`, from the real service shape) and regenerated `schema.ts` (additive — 0 removed lines) +
  added a `Member` alias in `contracts/index.ts`. The endpoint returns a JSON **array** (a team is small —
  no pagination, no query params), so the screen loads the full list via `useResource` (load-on-mount +
  Refresh + abort-on-unmount) — no Load-more. New `lib/admin/members-actions.ts` `listMembers()`; new
  `components/admin/members-view.tsx` `<MembersView>` (table: name / email / membership status ACTIVE·
  SUSPENDED / account status ACTIVE·INVITED·DISABLED / role-name badges; honest loading / empty / error;
  null full name → "—"; no secrets). `app/admin/page.tsx` now renders `<MembersView>` directly. The route
  is already gated — nav `member.read` + `RouteGuard` (not platform-only, so visible to any tenant member
  with `member.read`); the server auto-scopes to the session's tenant and re-checks every request.
  Read-only — member management (invite / role changes) is a later phase. +3 web unit tests (180 → 183;
  full web suite 183 ✓, 34 files — list render, empty, error). `next build` ✓ (/admin now a real 3.73 kB
  route). **No backend change** (the endpoint and its tenant-scoping already existed + were e2e-covered).
  `API.md` updated. Next: landing the stack.
- 2026-11-20 — **Phase 12O-2ae — carrier create / edit / delete (first write slice, contract-first).**
  The first mutating resource screen. The carrier POST/PATCH/DELETE endpoints already existed
  (`carriers.controller.ts`, perms `carrier.create` / `carrier.update` / `carrier.delete`, scope/ownership
  server-derived, mutations audited with a credential **reference** only); this phase **authored them into
  the contract** (new `CreateCarrier`, `UpdateCarrier`, `InlineCredentialInput` schemas + POST on the
  collection and PATCH/DELETE on the item path in `telvyn.v1.yaml`), regenerated `schema.ts` (additive —
  the only change was `post/patch/delete: never` placeholders becoming real operations) and added
  `CreateCarrier` / `UpdateCarrier` aliases. New `createCarrier` / `updateCarrier` / `deleteCarrier`
  actions. New `<CarrierForm>` modal (create + edit): name, type, status, country (ISO-2, uppercased +
  client-validated), priority, max CPS, max concurrent calls, and codec checkboxes — client-side
  range/format validation with per-field errors, server-side re-validation authoritative. The detail
  drawer gained **Edit** / **Delete** footer actions (gated on `carrier.update` / `carrier.delete` via
  `useSession`); carriers-view gained a **New carrier** button (gated on `carrier.create`) and a
  soft-delete confirm dialog; every mutation reloads the list. **Scope deliberately bounded:** `regionId`
  (no picker yet) and credential attachment (secret handling) are **deferred** to a later slice — both stay
  optional + fully available on the API; editing here never touches them. In edit mode, clearing an
  optional numeric leaves it unchanged (the DTO has no "unset" for those). All gating is UX-only; the API
  re-checks `carrier.*` and re-validates every call, and stays tenant/scope-authoritative. +3 web unit
  tests (183 → 186; full web suite 186 ✓, 34 files — create-and-reload, New-carrier hidden without
  `carrier.create`, delete-via-drawer-after-confirm; existing carrier tests now wrap `SessionProvider`).
  `next build` ✓ (/carriers 5.69 kB); eslint ✓. **No backend change** (endpoints + audit + tenant-scoping
  pre-existed, e2e-covered). `API.md` updated. Next: roll the write pattern to the other resources (one per
  sub-phase), or land the stack.
- 2026-11-22 — **Phase 12O-2af — SIP trunk create / edit / delete (second write slice, contract-first).**
  Rolls the 12O-2ae carrier mutation pattern to SIP trunks. The trunk POST/PATCH/DELETE endpoints already
  existed (`sip-trunks.controller.ts`, perms `sip_trunk.create` / `sip_trunk.update` / `sip_trunk.delete`;
  ownership server-derived, `carrierId` scope-validated, endpoint values SSRF-validated, mutations audited
  with credential **reference** only); this phase **authored them into the contract** (new `CreateSipTrunk`,
  `UpdateSipTrunk`, `InlineSipCredentialInput` schemas + POST on the collection and PATCH/DELETE on the item
  path in `telvyn.v1.yaml`), regenerated `schema.ts` (additive — `post/patch/delete: never` placeholders
  became real operations) and added `CreateSipTrunk` / `UpdateSipTrunk` aliases. New `createSipTrunk` /
  `updateSipTrunk` / `deleteSipTrunk` actions. New `<SipTrunkForm>` modal (create + edit): name, **carrier
  picker** (required FK — loaded from the first page of `listCarriers`, seeded in edit with the trunk's
  current carrier so it always shows), direction, host, SIP URI, port (1–65535, client-validated), transport,
  TLS/SRTP checkboxes, auth mode, allowed-IPs textarea (newline/comma → list; server validates IP/CIDR), max
  CPS / max concurrent calls, DTMF mode, codec checkboxes. The detail drawer gained **Edit** / **Delete**
  footer actions (gated on `sip_trunk.update` / `sip_trunk.delete` via `useSession`); sip-trunks-view gained
  a **New trunk** button (gated on `sip_trunk.create`) and a soft-delete confirm dialog; every mutation
  reloads the list. **Scope deliberately bounded:** credential attachment (`credentialId` / inline
  `credential` secret) is **deferred** to a later secret-handling slice — both stay optional + fully
  available on the API, and `authMode` can still be set. All gating is UX-only; the API re-checks
  `sip_trunk.*`, re-validates every field, and stays tenant/scope-authoritative. +3 web unit tests
  (186 → 189; full web suite 189 ✓, 34 files — create-with-carrier-picker-and-reload, New-trunk hidden
  without `sip_trunk.create`, delete-via-drawer-after-confirm; existing trunk tests now wrap
  `SessionProvider`). `next build` ✓ (/sip-trunks 7.08 kB); eslint ✓. **No backend change** (endpoints +
  audit + tenant-scoping + SSRF validation pre-existed, e2e-covered). `API.md` updated. Next: roll the
  pattern to numbers / routing / LCR / member management (one per sub-phase), the deferred carrier/trunk
  credential slice, or land the stack.
- 2026-11-22 — **Phase 12O-2ag — DID (Numbers) create / edit / delete (third write slice, contract-first).**
  Rolls the write pattern to Numbers. The DID POST/PATCH/DELETE endpoints already existed (`dids.controller.ts`,
  all gated by the single `did.manage` perm; ownership server-derived, `number` normalized to canonical E.164
  + `country` derived server-side, relationship refs validated for scope/existence with a carrier↔trunk
  consistency rule, duplicate number → 409, mutations audited with reference ids only); this phase **authored
  them into the contract** (new `CreateDid` / `UpdateDid` schemas + POST on the collection and PATCH/DELETE on
  the item path in `telvyn.v1.yaml`), regenerated `schema.ts` (additive — `never` placeholders became real
  operations) and added `CreateDid` / `UpdateDid` aliases. New `createDid` / `updateDid` / `deleteDid` actions.
  New `<NumberForm>` modal (create + edit): on create a raw number (normalized server-side) + optional status +
  optional carrier / SIP trunk / routing-profile **pickers** (each loads the first page of its list and merges a
  seeded current id labelled by id until the name loads, since the DID API returns ids only; a picker whose list
  can't load surfaces its error and leaves None/current); on edit the number is shown read-only (immutable),
  status + the three refs editable, and clearing a picker sends an explicit `null` to detach. Detail drawer
  gained **Edit** / **Delete** footer actions (gated on `did.manage` via `useSession`); numbers-view gained a
  **New number** button (gated on `did.manage`) and a soft-delete confirm dialog; every mutation reloads the
  list. **Scope deliberately bounded:** the `regionId` reference is **deferred** (optional on the API; editing
  never touches it). **Honesty note / constitution gap surfaced:** the 12G service does NOT enforce
  status-*transition* rules — `status` is a free administrative field, so the UI is a plain select, not a
  guarded state machine; this is pre-existing backend behavior, not introduced here, and is flagged for a future
  backend slice. All gating is UX-only; the API re-checks `did.manage`, re-normalizes the number, and
  re-validates every relationship on each call. +3 web unit tests (189 → 192; full web suite 192 ✓, 34 files —
  create-and-reload, New-number hidden without `did.manage`, delete-via-drawer-after-confirm; existing number
  tests now wrap `SessionProvider`). `next build` ✓ (/numbers 5.61 kB); eslint ✓. **No backend change**
  (endpoints + audit + tenant-scoping + E.164 normalization + relationship validation pre-existed, e2e-covered).
  `API.md` updated. Next: roll the pattern to routing / LCR / member management (one per sub-phase), the deferred
  carrier/trunk credential + DID region slice, or land the stack.
- 2026-11-22 — **Phase 12O-2ah — routing profile create / edit / delete, PROFILE + POLICY only (fourth write
  slice, contract-first).** Rolls the write pattern to Routing — but bounded (owner-chosen): this slice manages
  the profile envelope (name, direction, description, status) + the selection/failover POLICY
  (selectionStrategy, failoverEnabled, failoverConditions, maxAttempts, overallTimeoutSeconds); the ordered
  rules editor is a dedicated later slice (12O-2ai). The POST/PATCH/DELETE endpoints already existed (Phase
  12H/12I, `routing.controller.ts`, all gated by the single `routing.manage` perm; ownership server-derived,
  declarative config only — nothing executed, destinations SSRF/E.164/owned-trunk validated server-side, dup
  name → 409, atomic optimistic concurrency via `expectedVersion`, audited with counts/status only); this phase
  **authored them into the contract** (new `CreateRoutingProfile` / `UpdateRoutingProfile` + `RoutingRuleInput`
  / `RoutingScheduleInput` schemas — the contract now fully describes the `rules[]` body even though this UI
  doesn't send it — + POST on the collection and PATCH/DELETE on the item path in `telvyn.v1.yaml`),
  regenerated `schema.ts` (additive — `never` placeholders became real operations) and added
  `CreateRoutingProfile` / `UpdateRoutingProfile` / `RoutingRuleInput` aliases. New `createRoutingProfile` /
  `updateRoutingProfile` / `deleteRoutingProfile` actions. New `<RoutingForm>` modal (create + edit): profile
  fields + a Policy fieldset (strategy select, Enable-failover checkbox, failover-condition checkboxes, max
  attempts 1–20, overall timeout 1–3600) with client-side range validation and the "failover enabled ⇒ ≥1
  condition" rule mirrored. **Rules are intentionally never sent:** create omits `rules` (empty rule set to
  start) and edit omits `rules` so the backend preserves the existing set (it only replaces when `rules` is
  present) — so a policy/metadata edit can't accidentally wipe carefully-built rules. Edit sends
  `expectedVersion` (the loaded profile's version) for optimistic concurrency → a concurrent change surfaces the
  API's 409. Detail drawer gained **Edit** / **Delete** footer actions (gated on `routing.manage` via
  `useSession`); routing-view gained a **New profile** button (gated on `routing.manage`) and a soft-delete
  confirm dialog (notes rules go with it); every mutation reloads the list. All gating is UX-only; the API
  re-checks `routing.manage` and re-validates every call, staying tenant/scope-authoritative. +3 web unit tests
  (192 → 195; full web suite 195 ✓, 34 files — create-without-rules-and-reload incl. an assertion the body has
  no `rules` key, New-profile hidden without `routing.manage`, delete-via-drawer-after-confirm; existing routing
  tests now wrap `SessionProvider`). `next build` ✓ (/routing 6.25 kB; the usual `next/font/google` fetch flake
  needed one retry, not a code issue); eslint ✓. **No backend change** (endpoints + audit + tenant-scoping +
  optimistic concurrency + destination validation pre-existed, e2e-covered). `API.md` updated. Next: the
  routing rules editor (12O-2ai), roll the pattern to LCR / member management, the deferred credential/region
  slices, or land the stack.
- 2026-11-22 — **Phase 12O-2ai — routing rules editor (frontend only, no contract/backend change).** Completes
  the routing write surface that 12O-2ah deferred. New `<RoutingRulesEditor>` modal, opened by an **"Edit
  rules"** footer action on the routing detail drawer (gated on `routing.manage` alongside Edit/Delete). It
  loads the profile's full ordered rule set and, on save, PATCHes the **complete** `rules` array via the
  existing `updateRoutingProfile` action (no new action) with `expectedVersion` — so a concurrent change
  surfaces the API's 409 rather than clobbering. **Replace-semantics safety:** because PATCH replaces the whole
  set, the editor round-trips every rule; the per-rule advanced options this slice does NOT expose — carrier
  tag, typed failover (`failoverDestination`/`failoverDestinationType`/`failoverAfterSeconds`), and time-of-day
  `schedule` — are preserved verbatim on existing rules (a "+ advanced preserved" chip marks such a rule), so
  editing a rule's destination can't silently drop its failover/schedule. Editable per rule: destination type
  (PHONE_NUMBER / EXTENSION / SIP_TRUNK / VOICEMAIL / WEBHOOK, with a per-type hint), destination value,
  priority (sets ascending order), enabled, weight, timeout, retries; add / remove rules; client range
  validation per field with a per-row error; the server validates each destination per type (SSRF-safe
  webhooks, canonical E.164, owned trunk ids) and is authoritative. Saving an empty set removes all rules
  (valid). **No contract change** — the `RoutingRuleInput` / `RoutingScheduleInput` schemas were authored in
  12O-2ah; this is pure UI. +3 web unit tests (195 → 198; full web suite 198 ✓, 34 files — edit-rule-saves-full-
  set-with-expectedVersion-and-preserves-failover, add-rule-grows-the-set, Edit-rules-hidden-without-
  `routing.manage`). `next build` ✓ (/routing 6.25 → 8.03 kB); eslint ✓. **No backend change.** `API.md`
  updated. The routing write surface (profile + policy + rules) is now complete. Next: roll the pattern to LCR /
  member management, the deferred carrier/trunk credential + DID region (+ routing rule failover/schedule)
  slices, or land the stack.
- 2026-11-22 — **Phase 12O-2aj — LCR policy create / edit / delete, POLICY ONLY (fifth write slice,
  contract-first).** Rolls the write pattern to LCR — bounded (owner-chosen, mirroring the routing 2ah/2ai
  split): this slice manages the policy envelope (name, description, selection strategy, enabled); the ordered
  routes editor — which carries the integer `costMicros` money-handling — is a dedicated later slice (12O-2ak,
  owner chose raw-integer-micros entry). The POST/PATCH/DELETE endpoints already existed (Phase 12J,
  `lcr.controller.ts`, all gated by the single `routing.manage` perm — LCR reuses the routing domain's perms;
  ownership server-derived, declarative route SELECTION only — nothing executed/rated/billed, `costMicros` is an
  integer in millionths stored as BigInt, carrier accessible + trunk owned validated, dup name → 409, atomic
  optimistic concurrency via `expectedVersion`, audited with counts/status only); this phase **authored them
  into the contract** (new `CreateLcrPolicy` / `UpdateLcrPolicy` + `LcrRouteInput` schemas — the contract now
  fully describes the `routes[]` body with `costMicros` as a non-negative integer, even though this UI doesn't
  send it — + POST on the collection and PATCH/DELETE on the item path in `telvyn.v1.yaml`), regenerated
  `schema.ts` (additive — `never` placeholders became real operations) and added `CreateLcrPolicy` /
  `UpdateLcrPolicy` / `LcrRouteInput` aliases. New `createLcrPolicy` / `updateLcrPolicy` / `deleteLcrPolicy`
  actions. New `<LcrForm>` modal (create + edit): name (required), description, selection strategy, enabled.
  **Routes are intentionally never sent:** create omits `routes` (empty set to start) and edit omits `routes` so
  the backend preserves the existing route set (it only replaces when `routes` is present) — so a policy edit
  can't wipe route candidates (and their money values). Edit sends `expectedVersion` (the loaded policy's
  version) for optimistic concurrency → a concurrent change surfaces the API's 409. Detail drawer gained
  **Edit** / **Delete** footer actions (gated on `routing.manage` via `useSession`); lcr-view gained a **New
  policy** button (gated on `routing.manage`) and a soft-delete confirm dialog (notes routes go with it); every
  mutation reloads the list. All gating is UX-only; the API re-checks `routing.manage` and re-validates every
  call. +4 web unit tests (198 → 202; full web suite 202 ✓, 34 files — create-without-routes-and-reload incl. an
  assertion the body has no `routes` key, edit-sends-expectedVersion-and-no-routes, New-policy hidden without
  `routing.manage`, delete-via-drawer-after-confirm; existing LCR tests now wrap `SessionProvider`). `next
  build` ✓ (/lcr 5.09 kB); eslint ✓. **No backend change** (endpoints + audit + tenant-scoping + optimistic
  concurrency + costMicros integer handling + carrier/trunk validation pre-existed, e2e-covered). `API.md`
  updated. Next: the LCR routes editor (12O-2ak, raw-micros cost entry), member management write, the deferred
  credential/region/failover-schedule slices, or land the stack.
- 2026-11-22 — **Phase 12O-2ak — LCR routes editor (frontend only, no contract/backend change).** Completes
  the LCR write surface that 12O-2aj deferred. New `<LcrRoutesEditor>` modal, opened by an **"Edit routes"**
  footer action on the LCR detail drawer (gated on `routing.manage` alongside Edit/Delete). It loads the
  policy's full route set and, on save, PATCHes the **complete** `routes` array via the existing
  `updateLcrPolicy` action (no new action) with `expectedVersion` — a concurrent change surfaces the API's 409.
  **Money handling (owner-chosen): `costMicros` is entered as a RAW non-negative INTEGER in millionths of a
  currency unit — no floating point anywhere** (string → integer via a whole-number parse; a hint shows the
  convention, e.g. 12000 = 0.012/min). **Replace-semantics safety:** the editor round-trips every route; the
  per-route options it does NOT expose — `sipTrunkId` and `effectiveFrom`/`effectiveTo` — are preserved
  verbatim on existing routes (a "+ advanced preserved" chip marks such a route), so editing a route's cost/
  carrier can't silently drop its trunk or effective window. Editable per route: carrier (required — a picker
  loaded once from the first page of `listCarriers` and seeded with each route's current id, labelled by id
  until the name loads, since the LCR API returns ids only; a load failure surfaces inline), prefix (required,
  validated `^\+?[0-9]{1,15}$`), cost (required integer micros), currency (required select), priority, weight,
  country (ISO-2), enabled; add / remove routes; client validation per field with a per-row error. The server
  validates carrier accessibility + trunk ownership and is authoritative. Saving an empty set removes all routes
  (valid). **No contract change** — `LcrRouteInput` was authored in 12O-2aj; this is pure UI. +3 web unit tests
  (202 → 205; full web suite 205 ✓, 34 files — edit-saves-full-set-with-expectedVersion-raw-micros-and-preserves-
  trunk/effective, add-route, Edit-routes-hidden-without-`routing.manage`). `next build` ✓ (/lcr 5.09 → 7.45 kB);
  eslint ✓. **No backend change.** `API.md` updated. The LCR write surface (policy + routes) is now complete.
  Next: member management write, the deferred carrier/trunk credential + DID region + routing-rule
  failover/schedule slices, or land the stack.
- 2026-11-22 — **Phase 12O-2al — member management write: role assignment (contract-first).** Adds the member
  write surface to the Admin → Members screen. **Honest scope dictated by the backend:** the only member
  mutation `authz.controller.ts` exposes is `PUT /v1/members/:id/roles` (`member.manage`) — there is NO invite,
  suspend/activate or remove endpoint, so the UI offers only role assignment and none of those. The endpoint
  already existed (Phase 12B authz surface; scoped membership → 404 for foreign tenant, validates every
  `roleId` is a role valid for the tenant — system or custom — else 409, replaces the role set atomically,
  returns the full updated member list); this phase **authored it into the contract** along with the roles-list
  read it depends on (new `PUT /v1/members/{id}/roles` with `SetMemberRoles` `{roleIds: uuid[] max 20}` → returns
  `Member[]`, and `GET /v1/roles` → `Role[]` with permission keys), regenerated `schema.ts` (additive) and added
  `TenantRole` + `SetMemberRoles` aliases (the new contract `Role` is aliased `TenantRole` because the existing
  `Role` alias is the session's own role shape from `MeContext`). New `listRoles` / `setMemberRoles` actions
  (`setMemberRoles` uses the API client's `put`). New `<MemberRolesDialog>`: loads the tenant's assignable roles
  (system + custom, with a System badge + description), pre-checks the member's current roles, and on Save sends
  the COMPLETE selected set (replace semantics); a gentle note warns when nothing is selected (saving removes all
  roles — allowed by the API), and the server stays authoritative. `<MembersView>` gained a `member.manage`-gated
  "Manage roles" action per row (an Actions column that only appears with the permission) and reloads the list
  from the authoritative refetch on save. All gating is UX-only; the API re-checks `member.manage` on every call.
  +2 web unit tests (205 → 207; full web suite 207 ✓, 34 files — assign-roles-replace-set-and-reload incl. the
  exact roleIds sent, Manage-roles hidden without `member.manage`; existing members tests now wrap
  `SessionProvider`). `next build` ✓ (/admin 2.7 kB); eslint ✓. **No backend change** (endpoints + audit +
  tenant-scoping + role validation pre-existed, e2e-covered). `API.md` updated. **The NOC/admin write surface is
  now complete** across carriers, SIP trunks, numbers, routing (profile+policy+rules), LCR (policy+routes) and
  member roles. Next: the deferred enhancement slices (carrier/trunk credential, DID region, routing-rule
  failover/schedule editing, LCR per-route trunk/effective-date editing, friendlier LCR decimal cost), or land
  the stack.
- 2026-11-22 — **Phase 12O-2am — carrier inline credential (frontend only, no contract/backend change).** Fills
  the credential half of the carrier write slice that 12O-2ae deferred. `<CarrierForm>` gains an optional
  Credential fieldset that creates and attaches a credential inline — `credential` = `{type (SIP_PASSWORD /
  CARRIER_API / ENGINE_API), label, hint?, secret}`. **Secret handling:** the secret is a write-only field
  (`type="password"`, `autoComplete="off"`, never pre-filled) that goes straight to the vault; the carrier only
  ever carries back a non-secret reference (the detail drawer already shows `{label, type}`). All-or-nothing
  when engaged — type + label + secret are required together (per-field errors), hint optional; when not
  engaged the body omits `credential` entirely, so an edit that doesn't touch it leaves the carrier's credential
  unchanged. On edit the current credential shows as a reference with a "Replace credential" toggle (engaging it
  replaces); on create it's "Attach a credential". **Deliberately NOT offered:** attaching an existing
  credential by `credentialId` — there is NO credentials-list endpoint to pick from, so a picker would be
  dishonest (the field stays available on the API); detaching a credential — the API has no null for it; and
  `regionId` (no region picker). No contract change — `InlineCredentialInput` + `credential` were authored in
  12O-2ae; no new action (`createCarrier`/`updateCarrier` already carry it); pure UI. +3 web unit tests (207 →
  210; full web suite 210 ✓, 34 files — create-with-inline-credential asserting the exact `{type,label,secret}`
  body + that the Secret input is `type=password`, secret-required-once-engaged blocks submit, edit-without-
  touching-credential omits `credential`/`credentialId`). The credential field labels are "Credential type" /
  "Credential label" to stay distinct from the carrier's own Type field. `next build` ✓ (/carriers 5.69 → 6.7
  kB); eslint ✓. **No backend change.** `API.md` updated. Next: the remaining deferred slices (SIP trunk
  credential — same pattern; DID region; routing-rule failover/schedule; LCR per-route trunk/effective-date;
  friendlier LCR decimal cost), or land the stack.
- 2026-11-22 — **Phase 12O-2an — SIP trunk inline credential (frontend only, no contract/backend change).**
  Fills the credential half of the SIP trunk write slice that 12O-2af deferred — the same pattern as the carrier
  credential (12O-2am), with one difference: the SIP inline credential has **no `type` field** (the type is
  forced `SIP_PASSWORD` server-side), so the Credential fieldset asks only for a label, optional hint, and the
  secret. **Secret handling:** write-only password field (`type="password"`, `autoComplete="off"`, never
  pre-filled) → straight to the vault; the trunk carries back only a non-secret reference (the detail drawer
  already shows `{label, type}`). All-or-nothing when engaged (label + secret required, per-field errors; hint
  optional); when not engaged the body omits `credential`, so an edit that doesn't touch it leaves the trunk's
  credential unchanged. On edit the current credential shows as a reference with a "Replace credential" toggle;
  on create it's "Attach a credential". **Deliberately NOT offered** (same as carriers): attaching an existing
  `credentialId` (no credentials-list endpoint), detaching (no null on the API). No contract change —
  `InlineSipCredentialInput` + `credential` were authored in 12O-2af; no new action (`createSipTrunk`/
  `updateSipTrunk` already carry it); pure UI. +3 web unit tests (210 → 213; full web suite 213 ✓, 34 files —
  create-with-inline-credential asserting the `{label,secret}` body + that it has NO `type` key + the Secret
  input is `type=password`, secret-required-once-engaged blocks submit, edit-without-touching-credential omits
  `credential`/`credentialId`). The credential label field is "Credential label" (distinct from other labels).
  `next build` ✓ (/sip-trunks 7.08 → 7.88 kB); eslint ✓. **No backend change.** `API.md` updated. Remaining
  deferred slices: DID region, routing-rule failover/schedule editing, LCR per-route trunk/effective-date
  editing, friendlier LCR decimal cost — or land the stack.
- 2026-11-22 — **Phase 12O-2ao — DID region picker (frontend only, no contract/backend change).** Adds the
  `regionId` reference that 12O-2ag deferred to the number form. A fourth relationship picker ("Region") joins
  carrier / SIP trunk / routing-profile, using the same `useOptions` pattern — loaded from `listRegions` (a
  plain array, `GET /v1/telecom/regions`), labelled `name (code)`, and in edit seeded by the DID's current
  region id (shown by id until the list loads, since the DID API returns ids only). On create a selected region
  is sent; on edit the region is sent as id-or-null so clearing it detaches (matching the other refs). No
  contract change — `regionId` was authored into `CreateDid`/`UpdateDid` in 12O-2ag (`string?` on create,
  `string|null?` on update); no new action; pure UI. +2 web unit tests (213 → 215; full web suite 215 ✓, 34
  files — create-with-selected-region asserting `regionId` in the body, edit-clears-region sends
  `regionId: null`). `next build` ✓ (/numbers 5.61 → 6.21 kB); eslint ✓. **No backend change.** `API.md`
  updated. Remaining deferred slices: routing-rule failover/schedule editing, LCR per-route trunk/effective-date
  editing, friendlier LCR decimal cost — or land the stack.
- 2026-11-22 — **Phase 12O-2ap — routing-rule failover + schedule editing (frontend only, no contract/backend
  change).** Makes the two per-rule options the 12O-2ai rules editor had kept preserved-but-read-only editable:
  the typed **failover** (destinationType + destination, with an optional after-seconds 1–600) and the
  time-of-day **schedule** (timezone, days-of-week, start/end). `<RoutingRulesEditor>` gains, per rule card, a
  Failover sub-section (type select with a "— none" option; the destination + after-seconds inputs are disabled
  until a type is chosen) and a Schedule sub-section behind a "Restrict to a schedule" checkbox (timezone text,
  seven day checkboxes Sun–Sat, and two `<input type="time">` From/To). Times are entered as `HH:MM` and
  converted to minutes-of-day with integer math (`hhmmToMinutes`/`minutesToHHMM` — no float); existing rules
  are hydrated back from their stored minutes. **Validation (client, server still authoritative):** failover
  destination + type go together (either both or neither), after-seconds 1–600; schedule is all-or-nothing
  (timezone required, ≥1 day, valid start/end, start < end). The whole rule set is still sent on save (replace
  semantics) with `expectedVersion`; the server validates destinations per type, validates the IANA timezone,
  and rejects a rule failing over to its own destination. **Only field still not editable:** the per-rule
  `carrierId` tag (no per-rule carrier picker yet) — carried through verbatim, with a "+ carrier preserved" chip.
  No contract change — `RoutingRuleInput` (incl. `RoutingScheduleInput`) was authored in 12O-2ah; pure UI. +2
  web unit tests (215 → 217; full web suite 217 ✓, 34 files — add-failover-and-schedule asserting the exact
  `failover*` fields + `schedule {timezone, daysOfWeek:[1], startMinute:540, endMinute:1020}`, failover-type-
  without-destination blocks submit; the existing round-trip test still green). Failover field labels are
  "Failover type" / "Failover destination" to stay distinct from the rule's own destination fields. `next build`
  ✓ (/routing 8.03 → 9.2 kB); eslint ✓. **No backend change.** `API.md` updated. Remaining deferred slices: LCR
  per-route trunk/effective-date editing, friendlier LCR decimal cost — or land the stack.
- 2026-11-22 — **Phase 12O-2aq — LCR per-route SIP trunk + effective-date editing (frontend only, no
  contract/backend change).** Makes the two per-route options the 12O-2ak routes editor had kept
  preserved-but-read-only editable: an optional **SIP trunk** and the **effective-from/to** window.
  `<LcrRoutesEditor>` gains a second picker (SIP trunk, loaded once from `listSipTrunks`, seeded with the
  routes' current trunk ids and labelled by id until the names load — same pattern as the carrier picker, with
  a "— none" option) and two `<input type="datetime-local">` fields per route. Times are entered in the
  viewer's local timezone and converted to ISO-8601 instants on save (`localInputToIso` = `new Date(local)
  .toISOString()`), and existing routes are hydrated back to local with `isoToLocalInput` (minute precision,
  no float). Validation: both effective sides optional, but when both are set `from` must precede `to` (the
  server enforces the same). Because every per-route field is now editable, the "+ advanced preserved" chip is
  gone — nothing is carried through unseen. The whole route set is still sent on save (replace semantics) with
  `expectedVersion`; `costMicros` stays raw integer micros. No contract change — `LcrRouteInput` already had
  `sipTrunkId` / `effectiveFrom` / `effectiveTo` (authored 12O-2aj); pure UI. +1 web unit test (217 → 218; full
  web suite 218 ✓, 34 files — edit-a-route-to-set-trunk-and-effective-window asserting the chosen `sipTrunkId`
  and that the local datetimes become the matching ISO instants; the existing round-trip test still green with
  trunk/date now loaded into the editable fields). `next build` ✓ (/lcr 7.45 → 8.16 kB); eslint ✓. **No backend
  change.** `API.md` updated. **The LCR routes editor is now fully editable (no preserved fields).** Remaining
  deferred slice: friendlier LCR decimal cost entry — or land the stack.
- 2026-11-22 — **Phase 12O-2ar — friendlier LCR decimal cost entry (frontend only, no contract/backend
  change).** The LCR routes editor's cost field changes from a raw integer-micros box to a decimal "Cost / min"
  input: users type a per-minute amount in the chosen currency (e.g. `0.012`) and it is converted to the integer
  `costMicros` with **exact string math — no floating point**. `decimalToMicros` parses the whole part and up to
  six fractional digits as integers and combines them (`Number(whole) * 1_000_000 + Number(fracPaddedTo6)`);
  more than six decimal places, or any non-decimal input, is rejected with a clear message. `microsToDecimal`
  does the inverse by string slicing (pad to ≥7 digits, split the last six, trim trailing zeros) so an existing
  route's stored micros are shown back as the decimal and round-trip exactly (e.g. 1500 ⇄ "0.0015"). A live hint
  under the field shows the resulting micro count ("= 12,000 micros") so the exact stored integer stays visible.
  The stored/validated value is unchanged — still an integer `costMicros`, still bounded — so the money handling
  remains exact; this is purely a friendlier input over it. No contract change — pure UI. +2 web unit tests
  (218 → 220; full web suite 220 ✓, 34 files — >6-decimal-places rejected + not saved, existing-micros-hydrate-
  as-decimal-and-round-trip-exactly; the two prior cost tests updated to enter decimals asserting the exact
  micros, e.g. 0.012 → 12000, 0.05 → 50000). `next build` ✓ (/lcr 8.16 → 8.37 kB; the first attempt hit the
  known `next/font` fetch flake and passed on retry); eslint ✓. **No backend change.** `API.md` updated. **This
  is the last of the deferred Phase 12O enhancement slices — the NOC/admin frontend write surface and all its
  polish are now complete.** Next: land the stack.
- 2026-11-22 — **Phase 12O-2as — engine health-event history (read; first backend read-gap slice).** The first
  slice this run to touch the backend — a new READ endpoint closing one of the long-flagged read gaps.
  `GET /v1/telecom/engines/:id/health-events` (platform + `telecom.health.read`) returns the append-only
  history of an engine's honest health-status transitions (a `HealthEvent` is recorded only when the status
  actually changes, by `health-check`), newest first and cursor-paginated. **No schema change** — the
  `HealthEvent` model already existed (written by `EngineHealthService.recordTransition`); this adds the read
  path (`EngineHealthService.history`, using the shared `cursorArgs`/`toPage` over the uuidv7 id) + the
  controller endpoint (`engines.controller`, first `engines.get(id)` for a 404 then `health.history`), authored
  into the contract as `HealthEvent` / `HealthEventPage`. The event view is **safe** — `{id, fromStatus (null
  on the first event), toStatus, reason, correlationId, createdAt}`, never echoing `entityType`/`entityId`/
  `tenantId`. Frontend: a new `listEngineHealthEvents` action and a self-contained `<EngineHealthHistory>`
  "Health history" timeline section on the engine detail page (`/infrastructure/[id]`) — its own load / error /
  Load more, so it never blocks the detail render; renders each transition as `from → to` with its reason and
  timestamp. Contract regenerated (additive); `HealthEvent`/`HealthEventPage` aliases added. **Tests:** +3 API
  unit (192 → 195; `engine-health.service.test.ts` — query scoped to the engine with newest-first cursor args,
  the safe view omits entity/tenant fields, nextCursor on a full page, cursor passes through) and +4 web unit
  (220 → 224; `engine-health-history.test.tsx` — newest-first render with from→to + reason, empty state, load-
  more-appends, RFC 7807 error; the engine-detail-view test now defaults the history mock to empty). API `tsc`
  ✓, API eslint ✓, API unit 195 ✓ (21 files); web `next build` ✓ (/infrastructure/[id] 3.23 → 4.36 kB), web
  eslint ✓, full web suite 224 ✓ (34 files). e2e (platform gating, 404, real ordering) is CI-only. Docs
  updated (API.md, CHANGELOG.md, PROJECT_STATE.md, UI_UX.md). Next read-gap candidate: engine config-version
  history (`TelecomConfigVersion`), or node/carrier health history (same pattern); or land the stack.
- 2026-11-23 — **Phase 12O-2at — engine config-version history (read; second backend read-gap slice).** The
  richer read gap, mirroring 2as. `GET /v1/telecom/engines/:id/config-versions` (platform +
  `telecom.health.read`, consistent with `status` which already exposes version posture) returns the
  append-only history of the engine's desired/applied configuration versions, newest first, cursor-paginated.
  **No schema change** — `TelecomConfigVersion` already existed (written by `EngineSyncService.record` on sync /
  rollback, secret-free snapshots); this adds the read path (`EngineSyncService.history`, shared
  `cursorArgs`/`toPage` over the uuidv7 id) + the controller endpoint (`engines.get(id)` → 404 then
  `syncSvc.history`), authored into the contract as `ConfigVersion` / `ConfigVersionPage`. The view is a **safe
  projection** of the snapshot — `{id, changeType, kind, version (short fingerprint), previousVersion (short
  fingerprint), summary (resource counts), actorId, correlationId, createdAt}` — exposing only the fingerprint +
  counts, never the raw config body or any credential, and never the row's `entityType`/`entityId`/`tenantId`.
  Frontend: a new `listEngineConfigVersions` action and a self-contained `<EngineConfigHistory>` "Config version
  history" timeline section on the engine detail page, below the health history — its own load / error / Load
  more; each entry shows the change type + kind badges, `previous → version` short fingerprints, and the
  resource-count summary. Contract regenerated (additive); `ConfigVersion`/`ConfigVersionPage` aliases added.
  **Tests:** +3 API unit (195 → 198; `engine-sync.history.test.ts` — scoped query with newest-first cursor
  args, the safe view with `previousVersion` via `shortFingerprint` + summary passthrough + no entity/raw-config
  leak, null-previousConfig tolerated, nextCursor + cursor-passthrough) and +4 web unit (224 → 228;
  `engine-config-history.test.tsx` — newest-first render with change/kind/prev→version/summary, empty state,
  load-more-appends, RFC 7807 error; the engine-detail-view test now defaults the config-history mock to empty).
  API `tsc` ✓, API eslint ✓, API unit 198 ✓ (22 files); web `next build` ✓ (/infrastructure/[id] 4.36 → 4.71
  kB), web eslint ✓, full web suite 228 ✓ (34 files). e2e (platform gating, 404, ordering) is CI-only. Docs
  updated (API.md, CHANGELOG.md, PROJECT_STATE.md, UI_UX.md). The engine detail page now carries both read-gap
  histories (health + config-version). Next read-gap candidate: node/carrier health history (same pattern); or
  land the stack.
- 2026-11-23 — **Phase 12O-2au — node health probe (health-framework foundation; owner-chosen operator-probe
  model).** Investigated "node/carrier health history" and found it couldn't be built honestly — **nothing
  writes NODE/CARRIER `HealthEvent` rows** (the engine health service is the only writer; node health is an
  unpopulated 1:1 snapshot, not a log). Rather than ship a permanently-empty, misleading history, surfaced the
  gap; the owner chose to build the node health framework, and (given nodes have no auth/credential surface)
  the **operator-probe** model over a heartbeat-ingest (which would need a new node-identity/auth design,
  ADR-worthy). So this slice starts the framework: `POST /v1/telecom/nodes/:id/health-check` (platform +
  `telecom.health.read`), mirroring the engine probe. New `NodeHealthService.probe` resolves an **honest
  posture** from configuration — never fabricated HEALTHY, since there's no node liveness connector yet
  (DISABLED when administratively disabled, UNCONFIGURED with no `hostRef`, else UNVERIFIED → UNKNOWN) — writes
  that status to the node's health snapshot (`latencyMs` null, `lastHeartbeatAt` untouched — a probe is not a
  heartbeat), and records an append-only NODE `HealthEvent` only on a genuine transition (so node health events
  now actually get produced, making a future NODE history read non-empty). **No schema change** — reuses the
  existing `NodeHealth` snapshot + `HealthEvent` (which already supports NODE). Wired `NodeHealthService` into
  `telecom.module`; controller endpoint audits `telecom.node.health_checked`. Contract: authored the path +
  `NodeHealthReport` `{nodeId, status, reachability (UNCONFIGURED/DISABLED/UNVERIFIED), detail, correlationId,
  checkedAt}`. Frontend: new `checkNodeHealth` action + a `telecom.health.read`-gated per-row "Check" button on
  `<NodesView>` that probes and reloads (so the updated snapshot shows). **Tests:** +5 API unit (198 → 203;
  `node-health.service.test.ts` — UNVERIFIED/DISABLED/UNCONFIGURED posture mapping, first-transition recorded,
  no-event-when-unchanged, 404) and +2 web unit (228 → 230; `nodes-view.test.tsx` now wraps `SessionProvider` —
  probe-reloads-the-list, Check hidden without the perm). API `tsc` ✓, API eslint ✓, API unit 203 ✓ (23 files);
  web `next build` ✓ (/infrastructure/nodes 5.36 kB), web eslint ✓, full web suite 230 ✓ (36 files). e2e
  (platform gating, 404) is CI-only. Docs updated. **Node health is now real (operator-probed, honest UNKNOWN);
  follow-ups: the NODE health-history read + UI (now has data to show), and later a real reachability connector
  or the heartbeat/dead-man's-switch model (ADR).**
