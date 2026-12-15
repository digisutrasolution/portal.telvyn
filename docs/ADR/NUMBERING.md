# ADR numbering map

This file records ADR numbers that are **reserved** for planned or draft ADRs that have no file in
`docs/ADR/` yet, and the old references they replace. It is a numbering record only. It does not
accept, propose or change any decision.

## Rules

1. A number is used once. An ADR file is never renamed or renumbered, Accepted or not.
2. A reserved number has no file until its ADR is written. When the file lands, its row below moves
   to "file exists" and the ADR index (`README.md`) gains a row with the file's own status.
3. A reservation that is abandoned is marked **Withdrawn** here. Its number is not reused.
4. Historical records (CHANGELOG entries, session logs, checkpoints) are not rewritten. They keep the
   number they used at the time. This map is how a reader resolves them.
5. New ADRs take the next number after the highest file **or** reservation. After this map, that is
   **0038**.

## Collision resolved (Step 13, 2026-12-15)

The WS-B/WS-C design drafts (PR #52, 2026-12-07) cited **"ADR-0034"** for a planned WS-A ADR on the
billing gate (`UsageReservation`, reservations and checkpoints). That ADR was never written. On
2026-12-14 the number 0034 was used for the Next.js 16 ADR
(`0034-frontend-framework-nextjs-16.md`), which is **Accepted** (2026-12-14). The Next.js 16 ADR keeps
0034. The planned billing-gate ADR moves to **0035**.

## Reserved numbers

| Number | Old reference | Subject | Status | Source |
|---|---|---|---|---|
| **0035** | "ADR-0034" in the WS-B/WS-C drafts (ADR-0032, ADR-0033, `docs/telecom/WS-BC-OWNER-DECISIONS.md` P-4, `docs/telecom/CDR_SCHEMA_PROPOSAL.md`) | Billing gate: `UsageReservation` design (prepaid admission reservation, checkpoints) | **Planned** — no file, no draft. Owner prerequisite P-4 (WS-A). Not proposed, not accepted | `portal.telvyn-launch\checkpoints\RATING-DECISIONS-CLOSURE-2026-12-14.md` §4.2 |
| **0036** | none (new) | Separate rating / tariff-policy ADR, **only if** the owner wants one apart from ADR-0033 | **Planned, optional** — no file, no draft. Withdrawn if the owner keeps rating policy in ADR-0033 | same, §4.2 |
| **0037** | "ADR-[TBD]" (draft) | RLS transaction model and trusted tenant context (refines ADR-0030 §4 and §10 Q1) | **Draft** — outside the repository, not Proposed, not accepted, nothing implemented. Planned file `0037-rls-transaction-model-and-trusted-tenant-context.md` | `portal.telvyn-launch\checkpoints\ADR-DRAFT-RLS-TXN-AND-TENANT-CONTEXT-2026-12-14.md` |

## Where the old "ADR-0034" reference was re-pointed

| File | Before | After |
|---|---|---|
| `docs/ADR/0032-sip-edge-architecture.md` (4 places) | ADR-0034 (WS-A billing gate) | ADR-0035 (reserved; was cited as ADR-0034) |
| `docs/telecom/CDR_SCHEMA_PROPOSAL.md` | `-- ADR-0034 (when built)` | `-- ADR-0035 (reserved; when built)` |
| `docs/PROJECT_STATE.md` (current-phase note) | "cited as ADR-0034 … needs a new number" | reserved as ADR-0035 |

Not re-pointed here, because the files are held by open pull requests at the time of this change
(they will follow this map when those land, or in a later docs change):

- `docs/ADR/0033-call-identity-cdr-tariff-rating.md` (3 places) and
  `docs/telecom/WS-BC-OWNER-DECISIONS.md` (P-4) — rating PR #69;
- `docs/CHANGELOG.md` 2026-12-07 WS-B/C entry ("implementation is WS-A, ADR-0034") — a historical
  record, kept as written (rule 4).

Every other "ADR-0034" reference in `docs/` means the Next.js 16 ADR and is correct.
