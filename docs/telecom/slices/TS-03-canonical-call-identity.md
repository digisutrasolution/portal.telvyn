# TS-03 — Canonical call identity (PROPOSED, design only)

- **Status:** Proposed slice plan (Step 13, Priority 6). Nothing built. Parent: ADR-0033 §1 (Proposed),
  ADR-0032 §5/§6 (Proposed). No owner decision is taken here.
- **Contract proposed (Step 14, 2026-12-20; Proposed, not implemented):**
  [`docs/contracts/proposals/call-identity.v1.proposal.yaml`](../../contracts/proposals/call-identity.v1.proposal.yaml), CI source guard
  `apps/api/src/telecom/call-cdr-contracts-proposal.guard.test.ts`. No runtime code, no migration, no value.
- **Lab traffic:** none needed (pure functions + DB uniqueness).

## Goal

One library, used identically by the edge-gateway, the CDR ingest, rating, settlement and the edge
simulator, that mints or derives every call identifier in ADR-0033 §1 and nothing else:
`edgeCallRef` (edge), `callSessionId` (UUIDv7, control plane at admission), `callKey = "cs:" + callSessionId`,
usage key `"usage:" + callSessionId`, `callLegId = UUIDv5(TELVYN_LEG_NS, callSessionId ‖ legRole ‖ attemptIndex)`,
`eventId` / `cdrRecordId` (UUIDv7), renewal segment keys `cs:{id}:ext:{n}` / `usage:{id}:ext:{n}`
(`RESERVATION-RENEWAL-DESIGN.md` §5.2, PR #69), and the CDR dedup key
(`sourceSystem`, `callLegId`, `recordKind`, `recordVersion`).

## Preconditions

- Owner acceptance of ADR-0033 §1 (identities). No OD-B / OD-C row gates the identity shapes.
- `TELVYN_LEG_NS` (a fixed UUID namespace) must be generated once, reviewed and recorded in ADR-0033
  on acceptance. It is **not** a secret; it is a permanent constant — changing it later re-keys every
  leg and breaks dedup (treat as a schema-level decision).
- The renewal keys apply only if OD-C05 / OD-B06 are accepted (see TS-11); the functions can exist
  without being called.

## Interfaces (proposal, versioned)

```
callIdentity.v1
  newCallSessionId(): UUIDv7                      -- control plane only
  fraudCallKey(callSessionId): "cs:<uuid>"         -- <= 128 chars (existing callKey limit)
  usageKey(callSessionId): "usage:<uuid>"
  segmentKeys(callSessionId, n): { fraud: "cs:<uuid>:ext:<n>", usage: "usage:<uuid>:ext:<n>" }, 1 <= n <= 1000
  callLegId(callSessionId, legRole: INGRESS|EGRESS, attemptIndex: 0..20): UUIDv5
  cdrDedupKey(record): (sourceSystem, callLegId, recordKind, recordVersion)
  canonicalJson(value): bytes                     -- for cdrContentHash and request fingerprints
```

- Byte-exact encoding of the UUIDv5 name: lowercase canonical UUID text of `callSessionId`, `|`,
  `legRole`, `|`, decimal `attemptIndex` (the edge-control proposal writes
  `UUIDv5(ns, callSessionId|EGRESS|n)`). ADR-0033 §1 writes `‖`; the separator must be fixed in the
  accepted text so the Kamailio-side and TypeScript-side derivations agree (finding
  **F-S13-TEL-07**, README).
- `INGRESS` leg is always `attemptIndex = 0`; egress attempts are `1..maxAttempts`.
- Kamailio derives `callLegId` too (to label RTPengine and the CDR). If no in-script UUIDv5 exists in
  the lab-verified module set, the admission response returns the precomputed leg ids for the
  ordered targets (a v1.1 additive field `targets[].callLegId`) — preferred, because it removes a
  second implementation of the derivation from the data plane.

## Failure, retry, idempotency

- Pure functions: no failure mode except input validation (bad UUID, `attemptIndex` out of range →
  programming error, never a call outcome).
- `callSessionId` is minted **once** per admission idempotency key (`edgeNodeId`, `edgeCallRef`); a
  retried admission returns the stored id (TS-07). The mint happens inside the admission transaction
  that stores the key.
- DB: `callLegId` is a unique natural key column, not the PK (constitution: UUIDv7 PKs).

## Test strategy (no traffic)

- Golden vectors: a fixed table of (`callSessionId`, role, index) → `callLegId`, checked in both the
  TypeScript library and, in the lab, against the value Kamailio labels in RTPengine and writes to
  the CDR.
- Property tests: leg ids distinct across roles and indices; keys ≤ 128 chars; `cs:` prefix
  rejected on the tenant route (existing F-BC-07 behaviour stays green).
- Canonical JSON: key order, number formatting and Unicode normalization vectors; hash stability.

## Security and toll-fraud controls

- SIP `Call-ID`, tags and branches are **attributes, never identities** (ADR-0033 §1); stored only as
  `sipCallIdSha256` / bounded forensics.
- No internal id crosses the public edge boundary (ADR-0032 §7); identities appear only on the
  private management network and in RTPengine labels.
- The `cs:` prefix stays reserved to the edge principal (tenant callers get 400).

## Deploy / drain

- Library-only: mixed-version safe **as long as `TELVYN_LEG_NS` and the name encoding never change**.
  A change to either is not mixed-version safe and is forbidden after the first CDR is stored.

## Can start now / blocked on

| Can start now (after ADR-0033 §1 acceptance + slice authorization) | Blocked on |
|---|---|
| Library, golden vectors, property tests, canonical JSON | Nothing beyond ADR-0033 acceptance. Renewal keys are used only after OD-C05 / OD-B06 (TS-11). Kamailio-side golden check needs the isolated lab (README §4) |
