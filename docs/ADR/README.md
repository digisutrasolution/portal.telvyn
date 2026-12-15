# Architecture Decision Records

One file per decision, numbered sequentially: `NNNN-short-slug.md`.
A decision, once **Accepted**, is not re-litigated — superseding requires a new
ADR that references the old one. Template: `template.md`.

Numbers are never reused or renamed. Numbers held for planned or draft ADRs that
have no file yet (0035, 0036, 0037), and the old references they replace, are
listed in [`NUMBERING.md`](NUMBERING.md). The status column below is copied from
each file's own status line.

| # | Title | Status |
|---|---|---|
| 0001 | Telvyn is a fully independent product and codebase | Accepted |
| 0002 | Frontend stack: Next.js + TypeScript + Tailwind + shadcn/ui | Accepted (framework major-version clause superseded by 0034) |
| 0003 | Backend stack: NestJS + Prisma + PostgreSQL 18 + Redis | Accepted |
| 0004 | Tenant isolation: server-derived context + mandatory data-layer scoping (RLS as defense-in-depth) | Accepted |
| 0005 | PostgreSQL RLS: deferred as staged defense-in-depth | Accepted |
| 0006 | Control plane vs telecom data plane | Accepted |
| 0007 | Provider-neutral telecom engine abstraction | Accepted |
| 0008 | Carrier abstraction: platform/wholesale vs tenant | Accepted |
| 0009 | Telecom credential vault (secret material separation) | Accepted |
| 0010 | Telecom node: configuration vs runtime, and the health model | Accepted |
| 0011 | Engine runtime integration boundary | Accepted |
| 0012 | Engine ↔ resource assignment model | Accepted |
| 0013 | Kamailio configuration apply mechanism | Accepted |
| 0014 | Authorization context endpoint (`/v1/me/context`) | Accepted |
| 0015 | Frontend typed API client + contract type generation | Accepted |
| 0016 | Auth frontend: sign-in gate + login/MFA flow | Accepted |
| 0017 | Permission-aware navigation + route gating | Accepted |
| 0018 | NOC read pages: telecom read contract + data-fetching | Accepted |
| 0019 | NOC mutating actions (engine health-check / sync / rollback) | Accepted |
| 0020 | Node & carrier liveness health: heartbeat vs reachability probe | Accepted |
| 0021 | Fraud-event foundation & authorization-infrastructure direction | Accepted |
| 0022 | Hybrid prepaid wallet & postpaid credit billing | Accepted (runtime-grant parts superseded by 0023) |
| 0023 | Financial trust boundary: separate runtime database identities | Accepted (TB-R3 meaning of a role-held `billing.*` key superseded in part by 0024) |
| 0024 | Financial permission governance: governed assignments and maker-checker | Accepted |
| 0025 | Process isolation of authentication trust and financial execution (TB-RR-1) | Accepted (amends 0023 RR-1; closes the 0024 actor-race residual) |
| 0026 | Prepaid manual funding: counterparty treatment, transaction-bound authorization (13-3C) | Accepted (supersedes 0022 S4 D2 for `cash_clearing` and 0023 TB-R11 for `prepaid.funding.manual`; closes RR-2, RR-TXSIG-001, PLATFORM-POST-001, POL-REFUND-001) |
| 0027 | Financial balances, transaction history and on-demand statements (13-3D) | Accepted (implements 0022 BA-12 balance / statement functions without a projection; new governed read key `billing.balance.read`) |
| 0028 | Bank reconciliation and financial exception management (13-3E, FUND-RECON-001) | Accepted (development scope; receiving-account registry, strict CSV import, deterministic candidates, maker-checker matches and exceptions; never touches the ledger) |
| 0029 | Funding reversal and customer refund accounting (FUND-REV-001, FUND-REFUND-001) | **Proposed** (2026-12-07; not accepted, nothing implemented; owner decisions D1, D2, D4, D5 and D7 recorded 2026-12-14; D3, D6, D8–D12 open; D11 accountant sign-off gates acceptance) |
| 0030 | PostgreSQL Row-Level Security for tenant isolation (data-layer enforcement) | **Proposed** (WS-E, launch Wave 1; not accepted; would supersede 0005; prototype on profile `ws-e` only after owner approval) |
| 0031 | Production hosting options (provider-neutral) | **Proposed** (2026-12-04; not accepted; no provider selected, no account, nothing deployed; owner decisions in its §7) |
| 0032 | SIP edge architecture: signalling, media, admission, call lifecycle | Proposed (WS-B; not accepted; owner decisions OD-B01…OD-B12) |
| 0033 | Call/leg identity, CDR delivery, tariffs, rating, reservation and settlement contracts | Proposed (WS-C; not accepted; no monetary policy chosen — OD-C01…OD-C17) |
| 0034 | Frontend framework version: Next.js 16 | **Accepted** 2026-12-14 (WS-D, WEB-NEXT16-001; supersedes only the version clause of 0002; PR #62 merged before the status was corrected) |
