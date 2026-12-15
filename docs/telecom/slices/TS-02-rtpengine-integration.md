# TS-02 — RTPengine integration (PROPOSED, design only)

- **Status:** Proposed slice plan. Parent: ADR-0032 §1 (media tier), §7 (media security), §8 (media
  HA); ADR-0033 §1 (media correlation via ng `label` / `metadata`). Nothing built.
- **Constitution rule:** no business logic or static dialplans in media servers. RTPengine holds **no**
  tenant, number, price or route data; it is driven only by Kamailio over the ng protocol on a
  private interface.

## Goal

Always-anchored media for every admitted call: Kamailio calls RTPengine `offer` / `answer` /
`delete` (via the `rtpengine` module) with flags derived only from the ALLOW `media` block
(`anchor: true`, `ingressSrtp`, `egressSrtp`), labels each stream with `callSessionId` and
`callLegId`, and folds RTPengine's per-leg statistics into the CDR (`mediaNodeId`, `mediaStats`).

## Preconditions (exact ids)

- ADR-0032 acceptance; TS-01 script skeleton; TS-03 leg ids.
- **OD-B02** (media failover / media-state replication: proposed default "no replication, in-flight
  media loss on RTPengine failure accepted and documented").
- **OD-B03** (customer transport; SRTP toward customers requires TLS signalling for SDES).
- Carrier media profile (codecs, SRTP or not): **P-2**.
- Public RTP range on hosts with direct public IPs: **P-3**. Kernel forwarding (`xt_RTPENGINE`)
  requires a host that permits loading the kernel module — a hosting constraint to record under P-3.

## Interfaces (proposal, versioned)

- `media-control.v1` (script-internal, not an HTTP API): the mapping table from ALLOW `media` flags to
  ng flags is the only media "policy", versioned with the script (`edge-script.v1`).
- ng `label` = `callLegId`; `metadata` = `cs=<callSessionId>` (private interface only; never emitted
  in SIP/SDP toward either party).
- Stats source: the ng `delete` response (and `query` for interim records if OD-B06 enables interim
  CDRs) → mapped to `CallLegRecord.mediaStats` (`packetsSent`, `packetsReceived`, `packetsLost`,
  `jitterMs`, `mosX10`) and `codec`.
- Backstop timers (configuration, not business logic): RTPengine `timeout` / `silent-timeout` detect
  dead media; a global `final-timeout` set **above** the maximum permitted call duration acts as a
  last-resort media teardown if signalling-side EP3 failed. Its value depends on the owner-set maximum
  call duration (ADR-0022 decision 3; ADR-0033 Q11, PR #69). It never replaces EP3.

## Failure, retry, idempotency

- `offer` failure on one instance → the `rtpengine` set skips it (new calls only); all instances
  failed → the call is failed before egress (no un-anchored media — anchoring is mandatory).
- Instance loss mid-call → media lost for its calls (OD-B02 default); Kamailio dialog keep-alives
  (`dialog` `ka_timer`) and RTPengine timeouts end the dialog; the session ends `TERMINATED` with
  `EDGE_ERROR` (or `LOST` if the SIG node is also gone) — TS-12.
- ng commands are idempotent per call-id/tag pair in RTPengine; Kamailio retransmits ng requests over
  UDP with its configured retry; a duplicate `delete` is harmless.

## Test strategy (isolated lab, synthetic media only)

- SIPp with RTP (pcap playback of synthetic tones) customer ↔ carrier-simulator through the edge;
  verify anchoring (no direct media between the two simulators: lab firewall drops it), SRTP ↔ RTP
  bridging when flags demand it, labels and stats arrive in the CDR.
- Kill one RTPengine instance mid-call; confirm new calls avoid it, affected calls end within the
  documented bound, CDRs show `EDGE_ERROR`.
- Kernel vs userspace forwarding throughput test (capacity input for the **OD-B01** / **P-3** sizing decisions).
- Static gate: RTPengine config contains no tenant, number or price literal; ng listener bound only to
  the private interface.

## Security and toll-fraud controls

- Media anchoring hides both parties' addresses; RTP accepted only for negotiated streams (RTPengine
  strict-source / learning limits configured; lab-verified).
- ng control plane on the private interface only; no public exposure of ng.
- SRTP keys (SDES) only over TLS signalling; never logged.
- No Cloudflare / HTTP proxy on RTP (D2); L3/L4 scrubbing only if OD-B07 chooses it.

## Deploy / drain

- RTPengine restarts drop in-flight media on that instance: drain an instance by removing it from the
  `rtpengine` set (new calls stop) and waiting for its sessions to end (bounded by caps) before
  upgrade. Media flag mapping changes ride with the script release (TS-01 deploy rules).

## Can start now / blocked on

| Can start now (after ADR-0032 acceptance + slice authorization) | Blocked on |
|---|---|
| Flag-mapping table, label/stats mapping to `CallLegRecord`, isolated-lab media tests with synthetic RTP | Lab creation; failover policy: **OD-B02**; customer SRTP: **OD-B03**; carrier media profile: **P-2**; hosting/kernel module: **P-3**; `final-timeout` value: maximum call duration (ADR-0033 Q11, PR #69); interim stats: **OD-B06** |
