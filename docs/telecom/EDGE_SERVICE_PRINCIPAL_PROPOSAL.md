# Edge node service principal (`EdgeNodeGuard`) — proposal (resolves F-BC-04)

Status: **PROPOSAL** (WS-B, under ADR-0032 §6, Proposed). Nothing is implemented, seeded or deployed.
Provider-neutral: no certificate authority, host, carrier or market is selected. For WS-E security
review (P-6) before any implementation.

## 1. Problem (F-BC-04, SOURCE-INSPECTED)

`POST /v1/fraud/authorize` and its `/complete` and `/abandon` routes run under `JwtAuthGuard`,
`TenantGuard` and `PermissionGuard`. The caller has to be a **user** with an active tenant holding
`fraud.call.authorize`. A SIP edge node is not a user, and it serves many tenants. It must never
assert which tenant a call belongs to: the tenant is a *result* of resolving the ingress trunk or the
called DID. Giving the edge a user token would either pin it to one tenant or require a
"platform user" that can act as any tenant. Either option weakens tenant isolation and RBAC, which
INC-DB-001 forbids.

## 2. Precedent reused (SOURCE-INSPECTED)

ADR-0020 already defines a machine authentication seam. In
`apps/api/src/telecom/nodes/heartbeat/heartbeat-authenticator.ts`, `HeartbeatAuthenticator.verify(req)`
returns a `VerifiedNodeIdentity` (the client-certificate SHA-256 fingerprint) **only** when a real mTLS
terminator verified the certificate. Today it is `NullHeartbeatAuthenticator`, which always returns
`null`, so every request fails closed. `NodeHeartbeatService` then matches the fingerprint against
`TelecomNode.credential.hint`: 401 when unauthenticated, 403 on a mismatch. The heartbeat route carries
no user guards and is rate limited per node, failing closed when Redis is down.

`EdgeNodeGuard` generalizes this seam. It adds no new identity mechanism.

## 3. Proposed design

| Aspect | Proposal |
|---|---|
| Authenticator | Rename or generalize `HeartbeatAuthenticator` → `NodeIdentityAuthenticator` (one interface, the same fail-closed null default). Heartbeat and edge routes share it. The identity is derived **only** from a verified client certificate, never from a header or body field a client can set. |
| Principal | `EdgePrincipal { nodeId, engineId, regionId, environment, credentialId, fingerprint }`. This is a distinct type from `TenantContext`. It cannot be passed to tenant-scoped services and carries no `tenantId`, roles or permissions. |
| Eligibility | All of the following: `TelecomNode.status = ACTIVE`, not soft-deleted; the engine `type = KAMAILIO` (signalling nodes only; media relays never call the control plane); `TelecomNode.environment` equals the deployment environment, so a STAGING node is rejected by PRODUCTION; `credential` present, active and matching the fingerprint; `credential` not expired or revoked. |
| Route surface | `EdgeNodeGuard` protects exactly `/v1/edge/*` (`edge-control.v1.proposal.yaml`), and those routes carry **no** user guards. Every user route rejects an `EdgePrincipal`, and `/v1/edge/*` rejects a user JWT. Both directions get a negative test. Route classification is added to WS-E's `route-coverage.test.ts` as a new class `NODE_MTLS`. |
| Body binding | Every edge request carries `edgeNodeId`; a body whose `edgeNodeId` ≠ `principal.nodeId` is 403 and a security event. |
| Tenant derivation | The edge-gateway resolves the tenant server-side from facts the edge observed: source address, TLS client-certificate fingerprint of the *customer* trunk, digest-auth result, called DID. It then constructs a `TenantContext` **internally** with a fixed system actor (`actorType = EDGE_NODE`, `actorId = nodeId`). It calls `CallAuthorizationService` in-process with that context. It does not call `/v1/fraud/*` over HTTP. Unresolvable ingress is DENY `UNKNOWN_INGRESS`. |
| Authorization | Node principals have no permission keys. Their capability set is fixed in code per route (admit, abandon, report events, ship CDR batches, request re-authorization if OD-B06 is approved). They cannot read or mutate any tenant resource outside the call they are admitting. |
| Data-layer isolation | The edge-gateway connects as its own NOLOGIN-owned least-privilege role `telvyn_edge` (ADR-0025 pattern, OD-B09). It gets INSERT on call-session, leg, event and CDR-ingest tables, EXECUTE on the narrow admission functions, and no UPDATE or DELETE on financial tables. RLS still applies to every tenant row it writes, using the server-derived tenant. |
| Rate limits | Per node (admission QPS, event QPS, CDR batch size and rate), failing closed when Redis is down. Values are OD-B05 operational parameters, not chosen here. |
| Audit | Each authentication failure, binding mismatch, ineligible node and successful admission (as call events) is recorded with nodeId, fingerprint (non-secret), route and correlationId. Certificate material is never logged. |
| Revocation | Setting the node's status to SUSPENDED or DISABLED, or revoking the credential, takes effect on the next request. A short positive cache (≤ 5 s, proposed) is allowed; it has no negative-result bypass. |
| Credential lifecycle | Certificate issuance, rotation and CA are **OPEN** (OD-B11). Only references live in `TelecomCredential` / the vault (ADR-0009). Rotation overlaps two fingerprints per node for a bounded window. |
| mTLS terminator | **OPEN** (OD-B12): the app terminates inbound mTLS itself, or a private ingress forwards a verified fingerprint over an authenticated hop. Either way it sits on the private management network (ADR-0032 §1), never on the public SIP address and never behind an HTTP CDN. Until one exists, the null authenticator keeps `/v1/edge/*` closed. |

## 4. What stays as built

The user-facing `/v1/fraud/authorize`, `/complete` and `/abandon` routes stay for tenant-originated
callers and tests (with the F-BC-02/03 money revision in `fraud-call-authorization.v1.proposal.yaml`).
`fraud.call.authorize` is not granted to any node principal.

## 5. Negative tests required when built (for WS-E)

1. `/v1/edge/*` with a valid user JWT and no node certificate → 401.
2. User route with a valid node identity and no JWT → 401.
3. Node identity of a DISABLED, SUSPENDED or soft-deleted node, of the wrong environment, or of a
   non-KAMAILIO engine → 403.
4. A fingerprint that matches no credential → 403. A revoked credential → 403 within the cache bound.
5. Body `edgeNodeId` ≠ principal → 403 and a security event.
6. A body containing `tenantId` → 400 (`additionalProperties: false`). The tenant is never accepted
   from a node.
7. The null authenticator (the default) rejects every `/v1/edge/*` request.
8. Rate-limit store down → 503 (fail-closed).

## 6. Owner decisions added

- **OD-B11:** the CA and certificate lifecycle for edge nodes. Options: a private CA run by Telvyn, a
  hosting-provider PKI, or vault-issued short-lived certificates. Also certificate lifetime and the
  rotation overlap.
- **OD-B12:** the inbound mTLS terminator. Options: app-terminated TLS socket, or a private ingress
  forwarding a verified fingerprint.
