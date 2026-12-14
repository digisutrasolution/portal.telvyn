# Contract proposals (WS-B / WS-C, launch Wave 1)

**Status: PROPOSALS — not implemented, not part of the generated client, not in
`packages/contracts/openapi/telvyn.v1.yaml`.** They exist so the owner and other workstreams can
review the shapes before anything is built. They move into `telvyn.v1.yaml` only after ADR-0032 /
ADR-0033 are accepted, under a controller lease on that shared file.

| File | Kind | Covers | ADR |
|---|---|---|---|
| `edge-control.v1.proposal.yaml` | OpenAPI 3.1 | edge node → edge-gateway: admission, abandon, call events, re-authorization (owner-gated), CDR batches | 0032, 0033 |
| `telecom-events.v1.asyncapi.yaml` | AsyncAPI 3.0 | internal outbox events: call lifecycle, CDR recorded/quarantined, usage rated/settled, edge config applied | 0032, 0033 |
| `usage-rating.v1.proposal.yaml` | OpenAPI 3.1 | tariffs, rating policies (policy fields valueless until owner decides), tariff assignments, tenant call/CDR reads | 0033 |
| `fraud-call-authorization.v1.proposal.yaml` | OpenAPI 3.1 | Part A: as-built `/v1/fraud/authorize`, `/complete`, `/abandon` (closes F-BC-01 drift). Part B: money-safe target (`Money` = currency + canonical micros string), fingerprinted idempotency, single-transition finalization (F-BC-02/03/05/06/07) | 0032, 0033 |

Related (prose): `docs/telecom/EDGE_SERVICE_PRINCIPAL_PROPOSAL.md` — node mTLS principal (F-BC-04).

Validation performed: YAML parse + resolution of every local `$ref` (EXECUTED, Python `yaml`,
3/3 files OK). Not run: an OpenAPI/AsyncAPI linter (none installed in the repository; adding one is
a `package.json` / lockfile change, which is a leased shared file).

## Conventions carried from `telvyn.v1.yaml`

- Money: integer micros as canonical decimal strings (`^(0|[1-9][0-9]{0,15})$`, server bound 1e15
  per ADR-0022 R5), currency-tagged — the billing contract's encoding, **not** the JS-number encoding
  of the current fraud DTOs (finding F-BC-02). Micros rather than ISO-4217 minor units because
  per-second usage prices need sub-minor-unit precision; funding uses `amountMinor` at the provider
  boundary (ADR-0022). If the owner wants minor units on the fraud boundary instead, that is OD-C16.
- Errors: RFC 7807 `application/problem+json`. IDs: UUID (v7 where Telvyn mints them).
- Deny-by-default RBAC; tenant derived server-side, never accepted from a body.

## Proposed permission / identity surface (for WS-E review — nothing seeded)

| Key / identity | Scope | Who | Purpose |
|---|---|---|---|
| node mTLS identity (`EdgeNodeGuard`) | PLATFORM service principal | ACTIVE `TelecomNode` on a `KAMAILIO` engine, same environment | `/v1/edge/*` only; not usable on any user route; users cannot reach `/v1/edge/*` (EDGE_SERVICE_PRINCIPAL_PROPOSAL.md) |
| `tariff.read` | PLATFORM | platform finance/ops | read tariffs, versions, policies |
| `tariff.manage` | PLATFORM | platform finance | draft tariffs/versions/policies, assign tariffs |
| `tariff.publish` | PLATFORM, maker-checker, step-up MFA | platform finance approver | publish (immutable) tariff versions and rating policies |
| `cdr.read` (exists) | tenant | owner/operator/auditor | tenant's own sessions, legs, ratings |
| `cdr.quarantine.manage` | PLATFORM, maker-checker | platform ops | resolve quarantined records |

Every route above must be classified in WS-E's `route-coverage.test.ts` when implemented
(PermissionGuard now fails closed for unannotated routes).
