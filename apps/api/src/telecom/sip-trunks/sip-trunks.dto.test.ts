import { describe, expect, it } from "vitest";
import { CreateSipTrunkDto, UpdateSipTrunkDto } from "./sip-trunks.dto";

/**
 * F-S13-TEL-06 (toll-fraud / egress steering). A tenant SIP trunk's `host` and
 * `sipUri` are the only tenant-controlled values that can ever become an egress
 * endpoint of the proposed SIP edge (ADR-0032 §2: inbound DID -> RoutingProfile ->
 * tenant trunk; C1 htable `trunk:<id>`). They are attacker-controlled input and
 * must never be able to name a target that is not a real external SIP endpoint:
 *  - never loopback / unspecified / link-local (incl. the cloud metadata address
 *    169.254.169.254) / multicast / reserved / IPv4-embedded IPv6 / `localhost`;
 *  - never carry SIP URI headers (`?Route=...`) that would be injected into the
 *    egress INVITE, and never embed a password in the URI userinfo.
 * Private RFC 1918 / CGNAT / ULA ranges are an OWNER decision (private
 * interconnect) and are deliberately NOT asserted here.
 */
const CARRIER = "11111111-1111-7111-8111-111111111111";
const trunk = (extra: Record<string, unknown>) => ({ name: "t", carrierId: CARRIER, ...extra });
const ok = (extra: Record<string, unknown>) => CreateSipTrunkDto.safeParse(trunk(extra)).success;

describe("SIP trunk endpoint validation — F-S13-TEL-06", () => {
  it("accepts real external SIP endpoints (approved commercial behaviour unchanged)", () => {
    for (const host of ["sip.example.com", "sbc.acme.example", "203.0.113.10", "8.8.8.8", "2001:db8::10", "10.20.30.40", "192.168.1.10"]) {
      expect(ok({ host }), host).toBe(true);
    }
    for (const sipUri of [
      "sip:sbc.acme.example",
      "sips:sbc.acme.example:5061",
      "sip:+15551234567@carrier.example;user=phone",
      "sip:trunk-a@203.0.113.10:5060;transport=tcp",
      "sips:pbx@[2001:db8::10]:5061",
      "SIP:pbx@sip.example.com",
    ]) {
      expect(ok({ sipUri }), sipUri).toBe(true);
    }
  });

  it("rejects never-routable / internal-only hosts", () => {
    for (const host of [
      "127.0.0.1",
      "127.10.0.1",
      "0.0.0.0",
      "169.254.169.254",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "localhost",
      "LOCALHOST",
      "edge.localhost",
    ]) {
      expect(ok({ host }), host).toBe(false);
    }
  });

  it("rejects a sipUri whose host is never-routable / internal-only", () => {
    for (const sipUri of [
      "sip:x@127.0.0.1",
      "sip:x@169.254.169.254:5060",
      "sips:x@[::1]:5061",
      "sip:localhost",
      "sip:+447000000000@0.0.0.0;user=phone",
    ]) {
      expect(ok({ sipUri }), sipUri).toBe(false);
    }
  });

  it("rejects SIP URI headers (header injection into the egress INVITE)", () => {
    expect(ok({ sipUri: "sip:x@sip.example.com?Route=%3Csip:premium.example%3E" })).toBe(false);
    expect(ok({ sipUri: "sip:sip.example.com?X-Telvyn-Tenant=other" })).toBe(false);
  });

  it("rejects a password in the SIP URI userinfo (secrets belong in the vault)", () => {
    expect(ok({ sipUri: "sip:user:hunter2@sip.example.com" })).toBe(false);
  });

  it("rejects a sipUri without a valid host", () => {
    for (const sipUri of ["sip:", "sip:x@", "sip:x@bad_host!", "sip:x@[::1", "sip:x@host:99999"]) {
      expect(ok({ sipUri }), sipUri).toBe(false);
    }
  });

  it("applies the same rules on update", () => {
    expect(UpdateSipTrunkDto.safeParse({ host: "169.254.169.254" }).success).toBe(false);
    expect(UpdateSipTrunkDto.safeParse({ sipUri: "sip:x@127.0.0.1" }).success).toBe(false);
    expect(UpdateSipTrunkDto.safeParse({ host: "sip.example.com" }).success).toBe(true);
  });
});
