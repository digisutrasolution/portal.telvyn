# Trusted proxy boundary (F-07) — Telvyn DID Portal PROMAX

> Status: **PROPOSED** — deployment boundary owned by WS-F (ADR-0031, Proposed); the application
> implementation is owned by **WS-E** (finding F-07, queue `a0b8ae84d4`). Contract **agreed with WS-E**
> 2026-12-04 with two amendments (variable name, explicit resolver instead of Express `trust proxy`);
> WS-E implementation: `feat/ws-e-security-baseline` @ `59697cd` (not merged; E2E not run). **This document alone does
> not close F-07**: it closes when WS-E's implementation honours the contract in §3 with tests, and a
> staging check (§6) passes.

## 1. Problem (SOURCE-INSPECTED)

`apps/api/src/common/request-context.ts` takes the client address from `req.socket.remoteAddress`
("proxy headers are a deploy-time decision"). Behind any load balancer or reverse proxy every request
then carries the **proxy's** address, so:

- per-IP authentication rate limits (`rate-limit.service.ts`, e.g. `reset-request-ip`) collapse into
  one shared bucket — one attacker can lock everyone out, and per-IP limits stop limiting attackers;
- audit and security events (`ipAddress` on sessions, security events, audit rows) record the proxy,
  not the client.

Trusting forwarding headers naïvely is worse: a client could set `X-Forwarded-For` and choose its own
audit IP and rate-limit bucket. The fix is an **exact** trust boundary.

## 2. Deployment topology (boundary definition)

```
client ──TLS──▶ [EDGE: TLS-terminating reverse proxy / load balancer]  ──private network──▶ api :3311
                     (the ONLY trusted hop)                                  (not publicly reachable)
          optional, outside: CDN/WAF ──▶ EDGE   (HTTP control plane only; never SIP/RTP — D2)
```

| Rule | Requirement |
|---|---|
| B1 — one trusted hop | The API trusts **exactly one** hop: the platform's edge proxy / load balancer, identified by the **source CIDR(s) of its private interface** facing the API. Nothing else (no CDN range, no "private networks" wildcard, no `true`, no hop count alone). |
| B2 — API not directly reachable | The API listener accepts connections **only** from the edge's private network (network policy / security group / compose `edge` network). A client that could reach the API directly from inside the trusted CIDR could forge the header. |
| B3 — edge overwrites | The edge **overwrites** (never appends to) `X-Forwarded-For` with the TCP peer address it observed, and strips inbound `Forwarded`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP` and any other client-IP header before forwarding. Result: the API receives `X-Forwarded-For: <client-ip>` with exactly one entry. |
| B4 — CDN/WAF in front (multi-hop) | If a CDN/WAF is placed in front of the edge, the **edge** (not the API) validates that the TCP peer is in the CDN's published ranges, takes the CDN's verified client-IP header, and writes it as the single `X-Forwarded-For` value (still overwrite). Connections to the edge from outside the CDN ranges are refused (or treated as direct clients, their peer address used). The API's trust list does not change — it still trusts only the edge. |
| B5 — header | Only `X-Forwarded-For` is consumed by the API. `Forwarded` (RFC 7239) and vendor headers are ignored by the API. `X-Forwarded-Proto` / `-Host` are not used for security decisions (cookies are `Secure` by configuration, not by header). |
| B6 — IPv6 | Trusted CIDRs may be IPv4 and/or IPv6. IPv4-mapped IPv6 peers (`::ffff:a.b.c.d`) are normalised to IPv4 both when matching the trust list and when storing/keying the client address. |
| B7 — internal services | `authn` and `finance` are never behind the edge and never read forwarding headers; client context reaches them only inside the api's signed caller assertion / request body. |
| B8 — web tier | The Next.js console does not use client IPs for security; the edge in front of it follows B3 for consistency. |

## 3. Configuration contract (API) — agreed; implemented by WS-E

| Item | Contract |
|---|---|
| Variable | `TRUSTED_PROXY_CIDRS` (api process only) |
| Format | comma-separated IPv4/IPv6 addresses or CIDRs (e.g. `10.20.0.0/24,fd00:20::/64`) |
| Unset / empty (non-production) | **trust nothing** — client address = socket peer; `X-Forwarded-For` ignored |
| Production | `NODE_ENV=production` refuses to boot unless the value is a CIDR list or the literal `none` (explicitly direct-exposed). Absent **or blank** → `ConfigError` naming the variable. `none` must be the only entry; `NONE`, `true`, `*`, numbers refused. |
| Refused at boot | unparsable entries, `0.0.0.0/0`, `::/0`, IPv4 wider than /8, IPv6 wider than /32, zone ids |
| Mechanism | explicit resolver `resolveClientIp()` in `apps/api/src/common/client-ip.ts` (**not** Express `trust proxy`): walks `X-Forwarded-For` right-to-left while each hop is inside a trusted CIDR (same semantics as proxy-addr), folds `::ffff:` before matching, caps the walk at 20 hops, stops at a malformed hop; trust decision kept out of global Express state |
| Normalisation | IPv4-mapped IPv6 folded to IPv4; only `isIP`-valid literals returned (≤ 45 chars) |
| Rate-limit key | IPv4 full address; IPv6 the /64 prefix — all six per-IP auth limits; audit keeps the full address |

WS-E evidence (reported, not re-run by WS-F): client-ip tests 29, API unit 1048/1048, tsc + lint clean;
E2E not run. Decision table: `docs/security/WS-E-STEP5-REMEDIATION.md` §C.1 (WS-E branch).

### 3.1 Value per environment (set by the deployment — WS-F)

| Environment | `TRUSTED_PROXY_CIDRS` |
|---|---|
| local / CI / verify | unset (trust nothing) |
| staging | the **exact egress CIDR(s) of staging's edge proxy / LB** towards the API network — recorded in the staging environment's reviewed configuration once ADR-0031 selects a platform |
| production | the **exact egress CIDR(s) of production's edge proxy / LB**; or `none` only if the API is exposed directly (not proposed) |

Never a whole CDN/WAF range — the CDN is resolved at the edge (B4), not by the API — and never a
broad private range (e.g. all of `10.0.0.0/8`) when the edge has a narrower subnet. A change of edge
subnet is a configuration change that goes through release gate R6 (security review).

Hop chain proposed by WS-F (confirmed with WS-E): **client → [optional CDN/WAF] → edge proxy/LB → api**;
the API trusts only the edge/LB hop.

## 4. Per-platform mapping (provider-neutral)

| ADR-0031 option | Trusted CIDR source | Overwrite rule B3 implemented by |
|---|---|---|
| C-1 VMs + Compose | the reverse proxy container's address range on the `edge` network (fixed subnet in compose) | reverse-proxy config (`set` the header to the peer address; drop client-IP headers) |
| C-2 managed containers | the platform's documented LB/ingress source ranges — accepted **only** if the platform documents that it overwrites (or appends exactly one entry to) XFF; otherwise insert our own edge proxy | platform or our edge |
| C-3 Kubernetes | the ingress controller pods' CIDR (dedicated node pool / pod range), `externalTrafficPolicy: Local` to preserve the client address at the ingress | ingress controller config |

## 5. Other edge duties (for completeness)

- TLS termination (TLS 1.2+), HSTS on the web origin, HTTP→HTTPS redirect.
- Request body limit: default small; **≥ 1,536 KiB on `/v1/platform/bank-reconciliation/imports*` only**
  (`DEVOPS.md`, 13-3E).
- Timeouts above the API's own budgets (financial writes up to 15 s).
- No caching of `/v1/*` responses.

## 6. Verification before F-07 is closed

1. WS-E implementation (`59697cd`) merged with its tests and the E2E lane green.
2. Staging (once it exists): from an external client, send `X-Forwarded-For: 203.0.113.7` → the
   session / security-event `ipAddress` equals the client's real address, not `203.0.113.7` and not the
   edge; two different clients get different rate-limit buckets.
3. Direct connection to the API port from outside the edge network is refused.
