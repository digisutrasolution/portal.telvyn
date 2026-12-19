import { describe, expect, it } from "vitest";
import { CreateSipTrunkDto, UpdateSipTrunkDto } from "./sip-trunks.dto";

/**
 * F-S13-TEL-06 (toll-fraud / egress steering). A tenant SIP trunk's `host` and
 * `sipUri` are the only tenant-controlled values that can ever become an egress
 * endpoint of the proposed SIP edge (ADR-0032 §2: inbound DID -> RoutingProfile ->
 * tenant trunk; C1 htable `trunk:<id>`). They are attacker-controlled input and
 * must never be able to name a target that is not a real external SIP endpoint:
 *  - never loopback / unspecified / link-local (incl. the cloud metadata address
 *    169.254.169.254) / multicast / 240/4 / IPv4-embedded IPv6 / internal names,
 *    in any numeric spelling;
 *  - never carry SIP URI headers (`?Route=...`) or `maddr`, never more than one
 *    `@`, and never embed a password in the URI userinfo.
 * Private RFC 1918 / CGNAT / ULA ranges are an OWNER decision (private
 * interconnect) and are deliberately NOT asserted here.
 */
const CARRIER = "11111111-1111-7111-8111-111111111111";
const trunk = (extra: Record<string, unknown>) => ({ name: "t", carrierId: CARRIER, ...extra });
const ok = (extra: Record<string, unknown>) => CreateSipTrunkDto.safeParse(trunk(extra)).success;

describe("SIP trunk endpoint validation — F-S13-TEL-06", () => {
  it("accepts real external SIP endpoints (approved commercial behaviour unchanged)", () => {
    for (const host of ["sip.example.com", "sbc.acme.example", "xn--bcher-kva.example", "carrier1.example.co.uk", "203.0.113.10", "8.8.8.8", "2001:db8::10", "10.20.30.40", "192.168.1.10"]) {
      expect(ok({ host }), host).toBe(true);
    }
    for (const sipUri of [
      "sip:sbc.acme.example",
      "sips:sbc.acme.example:5061",
      "sip:+15551234567@carrier.example;user=phone",
      "sip:trunk-a@203.0.113.10:5060;transport=tcp",
      "sips:pbx@[2001:db8::10]:5061",
      "SIP:pbx@sip.example.com",
      "sip:a%40b@host.example",
      "sip:xn--bcher-kva.example", // punycode IDN
      "sip:+15551234567@xn--bcher-kva.example;user=phone",
      "sip:x@h.example;transport=tcp;lr",
      "sip:x@h.example;tgrp=tg1;trunk-context=example.com", // RFC 4904 trunk-group params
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
      "localhost.localdomain",
      "metadata.google.internal",
      "printer.local",
      // non-canonical numeric IPv4 forms (inet_aton would resolve these internally)
      "2130706433",
      "127.1",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "0x7f000001",
      "0",
      "0251.0376.0251.0376",
      "169.254.43518",
      "010.0.0.1",
      // IPv4-embedded / internal IPv6, any spelling
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "::0:ffff:7f00:1",
      "0064:ff9b::a9fe:a9fe",
      "::7f00:1",
      "fec0::1",
      "dead:beef", // not an IPv6 address
    ]) {
      expect(ok({ host }), host).toBe(false);
    }
  });

  it("rejects single-label, cluster-internal and numeric-TLD names (review L-A)", () => {
    for (const host of [
      "redis",
      "postgres",
      "api",
      "metadata",
      "instance-data",
      "kamailio.svc",
      "sip.telvyn.svc",
      "edge.default.svc.cluster.local",
      "router.home.arpa",
      "box.localdomain",
      "localhost.localdomain",
      "256.1.1.1",
      "1.2.3.4.5",
      "999.999.999.999",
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
      "sip:x@2130706433",
      "sip:0:5060",
      "sip:x@[0:0:0:0:0:ffff:7f00:1]",
      "sip:x@redis:5060",
      "sip:x@kamailio.svc",
      "sip:x@256.1.1.1",
    ]) {
      expect(ok({ sipUri }), sipUri).toBe(false);
    }
  });

  it("rejects SIP URI headers (header injection into the egress INVITE)", () => {
    expect(ok({ sipUri: "sip:x@sip.example.com?Route=%3Csip:premium.example%3E" })).toBe(false);
    expect(ok({ sipUri: "sip:sip.example.com?X-Telvyn-Tenant=other" })).toBe(false);
  });

  it("rejects maddr (destination override) and malformed / duplicate parameters", () => {
    for (const sipUri of [
      "sip:x@sip.example.com;maddr=127.0.0.1",
      "sip:x@sip.example.com;MADDR=203.0.113.10",
      "sip:x@h.example;;lr",
      "sip:x@h.example;lr;lr",
      "sip:x@h.example;a=<b>",
    ]) {
      expect(ok({ sipUri }), sipUri).toBe(false);
    }
  });

  it("rejects ';' and '?' in the user part (review L-B parser differential)", () => {
    for (const sipUri of [
      "sip:127.0.0.1?x@good.example",
      "sip:127.0.0.1;maddr=x@good.example",
      "sip:alice;day=tue@host.example",
      "sip:a?b@host.example",
      "sip:+1;phone-context=+1@h.example;user=phone",
    ]) {
      expect(ok({ sipUri }), sipUri).toBe(false);
    }
  });

  it("rejects percent-encoded parameter names and encoded control characters (review L-C)", () => {
    for (const sipUri of [
      "sip:x@sip.example.com;m%61ddr=127.0.0.1",
      "sip:x@sip.example.com;ma%64dr=127.0.0.1",
      "sip:x@sip.example.com;transport=tcp%0d%0aRoute:evil",
      "sip:x@sip.example.com;x=a%0Ab",
      "sip:x@sip.example.com;x=a%00",
      "sip:a%0db@sip.example.com",
    ]) {
      expect(ok({ sipUri }), sipUri).toBe(false);
    }
  });

  it("rejects more than one '@' (parser-differential host confusion)", () => {
    for (const sipUri of ["sip:x@127.0.0.1?h=a@sip.example.com", "sip:x@127.0.0.1;a@sip.example.com", "sip:x@127.0.0.1>@sip.example.com"]) {
      expect(ok({ sipUri }), sipUri).toBe(false);
    }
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
