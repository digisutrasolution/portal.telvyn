# TS-01 — SIP signalling edge (Kamailio) (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0032 §1, §2 (C1/C2/C3), §4 (EP1, EP3), §7, §8, §9;
  ADR-0006 (control vs data plane), ADR-0007 (engine abstraction, Kamailio `originate:false`),
  ADR-0011 (connector, SSRF/private allowlist), ADR-0013 (htable diff-and-apply). Nothing built,
  deployed or exposed.
- **Constitution rules enforced by this slice:** SIP/RTP on directly reachable public-IP hosts, never
  behind Cloudflare or any HTTP proxy; no business logic or static dialplans in media servers;
  toll-fraud controls from day one.

## Goal

A **generic, versioned, tenant-agnostic** `kamailio.cfg` release artifact (parse → sanity → ACL →
admit → relay per instructions → account) for a stateful proxy with `dialog`, plus the htable
namespaces it reads. It contains no number, prefix, tenant, carrier, price or schedule; every
per-tenant fact arrives as a verified htable entry (C1) or in the per-call admission response (C2).

## Preconditions (exact ids)

- ADR-0032 acceptance (the whole edge depends on it).
- Lab work: an isolated lab (README §4) — needs owner authorization to create; workstation cannot
  host it (memory).
- Any non-lab exposure: **P-1** (market/regulatory), **P-2** (carrier), **P-3** (hosting with direct
  public IPs, L3/L4 only), **P-6** (threat model + pen-test), **OD-B01** (sites), **OD-B02** (HA
  addressing), **OD-B03** (customer transport), **OD-B04** (digest auth), **OD-B07** (volumetric
  protection), **OD-B11** / **OD-B12** (node identity to the control plane).
- C2 depends on TS-09; C3 on TS-04 / TS-05; config namespaces on ADR-0013 (Accepted, built).

## Interfaces (proposal, versioned)

- **Script contract** `edge-script.v1`: a semantic version in `meta:script_version`; the control
  plane refuses to mark a node ready unless the node reports a supported script version.
- **htable namespaces** (C1, ADR-0032 §9; deny-only cache): `acl:<cidr|ip>` (ingress allow-list of
  carrier and trunk sources), `trunk:<id>:cps`, `trunk:<id>:conc`, `carrier:<id>:<n>` (egress
  endpoint), `ks:global`, `ks:tenant:<id>`, `meta:fingerprint`. A missing or mismatched fingerprint
  ⇒ **reject all** (monotonic deny).
- **C2** call from the script: `http_async_client` to `POST /v1/edge/admissions` on the private
  management network (mTLS), transaction suspended, bounded timeout (OD-B05), resumed on response;
  any non-200 or timeout ⇒ SIP 503 + async abandon (TS-07).
- **Instructions applied from ALLOW only:** ordered `targets[]` (`targetRef` = htable key — the script
  resolves the endpoint only from htable, never from free text in the response; **F-S13-TEL-06**
  remediated in edge-control v0.0.2-proposal: `targets[].uri` / `transport` dropped, `targetRef`
  pattern-bounded to `carrier:<uuid>:<n>` / `trunk:<uuid>`; a `targetRef` absent from the verified
  htable ⇒ that attempt sends no INVITE, none resolvable ⇒ reject; E.164-only `egressNumber`,
  required on every `carrier:` target, is the R-URI user part — the raw ingress user part is never
  sent to a carrier; authorized per TS-09). **Invariant:** the edge resolves endpoints only from the
  verified htable and never re-parses a stored trunk `sipUri` (the control plane compiles the htable
  entry from validated fields), `maxAttempts`,
  failover classes, `maxDurationSeconds` (→ dialog timeout, EP3), `media` (anchor always true;
  SRTP flags) — consumed by TS-02.
- **Management RPC surface** (ADR-0011 typed ops): today the connector uses `core.version`,
  `htable.dump`, `htable.sets`, `htable.delete`. This slice proposes adding **only** `dlg.list`
  (reconciliation, TS-12) and `dlg.end_dlg` (EP5, TS-08) as typed operations; any other RPC stays
  unreachable (Kamailio `jsonrpcs` bound to the private interface, mTLS, method allow-list).

## Failure, retry, idempotency

- `edgeCallRef` minted on the first INVITE and stored as a dialog/transaction variable; a SIP
  retransmission of the INVITE is absorbed by `tm` and never triggers a second admission.
- Boot: empty `telvyn` htable ⇒ reject all until the first verified apply.
- Control plane unreachable ⇒ no new calls; admitted calls run to their cap (ADR-0032 §3 matrix).
- Kamailio worker exhaustion is prevented by async admission (synchronous `http_client` rejected in
  ADR-0032 "Alternatives").

## Test strategy (isolated lab, synthetic traffic only)

- SIPp scenarios: customer UAC → edge → carrier-simulator UAS (SIPp), all on lab-private addresses;
  egress to anything else is dropped by the lab firewall.
- Script unit-level: `kamailio -c` syntax check in CI-like lab job; scenario tests per routing block
  (sanity failure, ACL miss, oversized message, `Max-Forwards` floor, REGISTER refused, OPTIONS
  answered locally, inbound `X-Telvyn-*` stripped, topology hidden in every outbound header).
- Fail-closed tests: empty htable, wrong fingerprint, admission timeout, admission 5xx, TLS failure to
  gateway → expected SIP codes and zero egress INVITEs.
- TEL-06 tests: an ALLOW whose `targetRef` is not in the verified htable, or whose target carries any
  extra field, produces zero egress INVITEs; egress to loopback / link-local / RFC 1918 management
  ranges is dropped by the edge egress firewall even when DNS resolves a trunk host there (F-S13-TEL-09).
- Flood/CPS: `pike` / `pipelimit` thresholds under SIPp load; kill-switch mirror entry blocks before
  admission.
- Golden check that no number/prefix/tenant literal exists in the script (static grep gate).

## Security and toll-fraud controls

- EP1 pre-filter (ACL, scanner/UA drop, `pike`, `pipelimit`, concurrency mirror, kill-switch mirror)
  — deny-only; EP2 is always authoritative.
- TLS 1.2+ toward customers (OD-B03); UDP/TCP 5060 only for carriers that require it, ACL-bound.
- `topos` topology hiding; no internal ids or `X-Telvyn-*` headers cross the boundary.
- Secrets: TLS keys and node client certificates from the secret manager (ADR-0031 / OD-B11), never in
  the script or htable (HA1 only if OD-B04 allows digest).
- Public exposure only SIP + RTP range; JSON-RPC, ng and gateway traffic on the private management
  network. **No HTTP proxy, CDN or Cloudflare** anywhere on the SIP/RTP path (D2).

## Deploy / drain

- The script is a release artifact. A script change that alters admission, cap or accounting
  behaviour is a call-admission contract change → §5A drain / §7A rollback; with two SIG nodes,
  drain one node at a time by removing it from SRV/NAPTR (OD-B02) and waiting for its dialogs to end
  (bounded by caps), then reload.
- htable data changes are C1 configuration: mixed-version safe; kill-switch entries use the priority
  lane (ADR-0032 §9).

## Can start now / blocked on

| Can start now (after ADR-0032 acceptance + slice authorization) | Blocked on |
|---|---|
| Generic script skeleton and SIPp scenario suite **in the isolated lab only**, using the proposed defaults of OD-B03 (TLS-only) and OD-B04 (IP-auth only) as lab settings; htable namespace spec; RPC allow-list proposal | Lab creation (owner authorization); any non-lab use: **P-1**, **P-2**, **P-3**, **P-6**, **OD-B01**, **OD-B02**, **OD-B03**, **OD-B04**, **OD-B07**, **OD-B11**, **OD-B12**; C2 live: TS-09 |
