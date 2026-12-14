import { afterEach, describe, expect, it } from "vitest";
import type { Request } from "express";
import {
  TRUST_NONE,
  TrustedProxyConfigError,
  configureTrustedProxies,
  normaliseIp,
  parseTrustedProxies,
  rateLimitIpKey,
  resolveClientIp,
} from "./client-ip";
import { requestContext } from "./request-context";
import { RATE_RULES, RateLimitService } from "@/auth/rate-limit.service";
import type { RedisService } from "@/infra/redis.service";
import { ApiEnvSchema, assertTrustedProxiesDeclared, parseApiEnv } from "@/config/api-env";
import { ConfigError } from "@/config/secrets";

// Documentation ranges (RFC 5737 / RFC 3849) — never real clients.
const LB = parseTrustedProxies("10.0.0.0/24, fd00:1::/64");
const CLIENT_V4 = "203.0.113.7";
const CLIENT_V6 = "2001:db8::42";

describe("normaliseIp", () => {
  it("accepts IPv4, IPv6 and bracketed IPv6; folds IPv4-mapped IPv6 to IPv4", () => {
    expect(normaliseIp("203.0.113.7")).toBe("203.0.113.7");
    expect(normaliseIp("2001:DB8::42")).toBe("2001:db8::42");
    expect(normaliseIp("[2001:db8::42]")).toBe("2001:db8::42");
    expect(normaliseIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normaliseIp("::FFFF:10.0.0.5")).toBe("10.0.0.5");
  });
  it("rejects anything that is not exactly one IP literal", () => {
    for (const bad of ["", "unknown", "203.0.113.7:443", "203.0.113.7 evil", "999.1.1.1", "<script>", undefined, null]) {
      expect(normaliseIp(bad as string)).toBeNull();
    }
  });
});

describe("parseTrustedProxies (TRUSTED_PROXY_CIDRS)", () => {
  it("empty means trust nobody", () => {
    expect(parseTrustedProxies("").cidrs).toEqual([]);
    expect(parseTrustedProxies(undefined).cidrs).toEqual([]);
  });
  it("accepts IPv4/IPv6 CIDRs and bare addresses (as /32, /128)", () => {
    expect(parseTrustedProxies("10.0.0.0/24, 192.0.2.10, fd00:1::/64, 2001:db8::1").cidrs).toEqual([
      "10.0.0.0/24",
      "192.0.2.10/32",
      "fd00:1::/64",
      "2001:db8::1/128",
    ]);
  });
  it("refuses /0, malformed entries and oversize prefixes (boot failure, never silent)", () => {
    for (const bad of ["0.0.0.0/0", "::/0", "10.0.0.0/33", "fd00::/129", "10.0.0/24", "10.0.0.0/x", "proxy.internal", "fe80::1%eth0/64"]) {
      expect(() => parseTrustedProxies(bad)).toThrow(TrustedProxyConfigError);
    }
  });
  it("refuses networks wider than IPv4 /8 or IPv6 /32 (WS-F contract); accepts exactly those bounds", () => {
    for (const bad of ["10.0.0.0/7", "128.0.0.0/1", "2001::/31", "fd00::/16"]) {
      expect(() => parseTrustedProxies(bad)).toThrow(/too broad/);
    }
    expect(parseTrustedProxies("10.0.0.0/8, 2001:db8::/32").cidrs).toEqual(["10.0.0.0/8", "2001:db8::/32"]);
  });
  it("the literal `none` (alone) means trust nobody; mixed with CIDRs or as a keyword it is refused", () => {
    expect(parseTrustedProxies("none").cidrs).toEqual([]);
    expect(parseTrustedProxies(" none ").cidrs).toEqual([]);
    for (const bad of ["none, 10.0.0.0/24", "NONE", "true", "loopback", "1", "*"]) {
      expect(() => parseTrustedProxies(bad)).toThrow(TrustedProxyConfigError);
    }
  });
  it("NODE_ENV=production requires TRUSTED_PROXY_CIDRS to be stated (CIDR list or `none`); absent/blank refuses boot", () => {
    expect(() => assertTrustedProxiesDeclared({ NODE_ENV: "production" })).toThrow(ConfigError);
    expect(() => assertTrustedProxiesDeclared({ NODE_ENV: "production" })).toThrow(/TRUSTED_PROXY_CIDRS is required/);
    expect(() => assertTrustedProxiesDeclared({ NODE_ENV: "production", TRUSTED_PROXY_CIDRS: "  " })).toThrow(/TRUSTED_PROXY_CIDRS/);
    expect(() => assertTrustedProxiesDeclared({ NODE_ENV: "production", TRUSTED_PROXY_CIDRS: "none" })).not.toThrow();
    expect(() => assertTrustedProxiesDeclared({ NODE_ENV: "production", TRUSTED_PROXY_CIDRS: "10.0.0.0/24" })).not.toThrow();
    // outside production the default stays "trust nobody"
    expect(() => assertTrustedProxiesDeclared({ NODE_ENV: "development" })).not.toThrow();
    expect(() => assertTrustedProxiesDeclared({})).not.toThrow();
    // the boot path enforces it before anything else is parsed
    expect(() => parseApiEnv({ NODE_ENV: "production" })).toThrow(/TRUSTED_PROXY_CIDRS is required/);
  });
  it("is validated by the API env schema", () => {
    const base = { DATABASE_URL: "x", REDIS_URL: "x", JWT_ACCESS_SECRET: "x".repeat(32), APP_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") };
    expect(ApiEnvSchema.parse(base).TRUSTED_PROXY_CIDRS.cidrs).toEqual([]);
    expect(ApiEnvSchema.parse({ ...base, TRUSTED_PROXY_CIDRS: "10.0.0.0/24" }).TRUSTED_PROXY_CIDRS.cidrs).toEqual(["10.0.0.0/24"]);
    expect(() => ApiEnvSchema.parse({ ...base, TRUSTED_PROXY_CIDRS: "0.0.0.0/0" })).toThrow(/would trust every address/);
    expect(() => ApiEnvSchema.parse({ ...base, TRUSTED_PROXY_CIDRS: "::/0" })).toThrow(/would trust every address/);
    expect(ApiEnvSchema.parse({ ...base, TRUSTED_PROXY_CIDRS: "none" }).TRUSTED_PROXY_CIDRS.cidrs).toEqual([]);
  });
});

describe("resolveClientIp", () => {
  it("direct request: the socket peer is the client; X-Forwarded-For is ignored by default", () => {
    expect(resolveClientIp(CLIENT_V4, undefined, TRUST_NONE)).toBe(CLIENT_V4);
    expect(resolveClientIp(CLIENT_V4, "198.51.100.1", TRUST_NONE)).toBe(CLIENT_V4);
  });

  it("spoofed X-Forwarded-For from an UNTRUSTED peer has no effect, even with proxies configured", () => {
    expect(resolveClientIp(CLIENT_V4, "198.51.100.1", LB)).toBe(CLIENT_V4);
    expect(resolveClientIp(CLIENT_V4, "10.0.0.9, 198.51.100.1", LB)).toBe(CLIENT_V4);
  });

  it("trusted proxy: the client is the right-most untrusted X-Forwarded-For entry", () => {
    expect(resolveClientIp("10.0.0.5", CLIENT_V4, LB)).toBe(CLIENT_V4);
  });

  it("a client-forged prefix in front of a trusted proxy is never reached", () => {
    // client sends "X-Forwarded-For: 1.1.1.1"; the LB appends the real peer.
    expect(resolveClientIp("10.0.0.5", `1.1.1.1, ${CLIENT_V4}`, LB)).toBe(CLIENT_V4);
  });

  it("multiple trusted hops are skipped right-to-left", () => {
    expect(resolveClientIp("10.0.0.5", `${CLIENT_V4}, 10.0.0.7, 10.0.0.6`, LB)).toBe(CLIENT_V4);
    // repeated headers arrive joined, or as an array
    expect(resolveClientIp("10.0.0.5", [CLIENT_V4, "10.0.0.6"], LB)).toBe(CLIENT_V4);
  });

  it("IPv6 peers, IPv6 proxies and IPv6 clients", () => {
    expect(resolveClientIp("fd00:1::5", CLIENT_V6, LB)).toBe(CLIENT_V6);
    expect(resolveClientIp(CLIENT_V6, "198.51.100.1", LB)).toBe(CLIENT_V6);
    expect(resolveClientIp("fd00:1::5", `[${CLIENT_V6}]`, LB)).toBe(CLIENT_V6);
  });

  it("IPv4-mapped IPv6 is normalised on the peer and on hops (no rule bypass, one bucket per client)", () => {
    expect(resolveClientIp("::ffff:10.0.0.5", CLIENT_V4, LB)).toBe(CLIENT_V4);
    expect(resolveClientIp("::ffff:203.0.113.7", "198.51.100.1", LB)).toBe(CLIENT_V4);
    expect(resolveClientIp("10.0.0.5", "::ffff:203.0.113.7", LB)).toBe(CLIENT_V4);
    expect(resolveClientIp("10.0.0.5", "::ffff:10.0.0.6, 10.0.0.7", LB)).toBe("10.0.0.6");
  });

  it("a malformed hop stops at the last trusted hop (never attacker text)", () => {
    expect(resolveClientIp("10.0.0.5", `${CLIENT_V4}, not-an-ip`, LB)).toBe("10.0.0.5");
    expect(resolveClientIp("10.0.0.5", "", LB)).toBe("10.0.0.5");
  });

  it("all hops trusted: the left-most trusted address", () => {
    expect(resolveClientIp("10.0.0.5", "10.0.0.6", LB)).toBe("10.0.0.6");
  });

  it("caps the walk at 20 hops", () => {
    const many = Array.from({ length: 30 }, (_, i) => `10.0.0.${i + 10}`).join(", ");
    expect(resolveClientIp("10.0.0.5", `${CLIENT_V4}, ${many}`, LB)).toBe("10.0.0.20");
  });

  it("no socket address yields null", () => {
    expect(resolveClientIp(undefined, CLIENT_V4, LB)).toBeNull();
  });
});

describe("rateLimitIpKey", () => {
  it("IPv4: the full address; IPv4-mapped folds to the same key", () => {
    expect(rateLimitIpKey(CLIENT_V4)).toBe(CLIENT_V4);
    expect(rateLimitIpKey(`::ffff:${CLIENT_V4}`)).toBe(CLIENT_V4);
  });
  it("IPv6: the /64 prefix, whatever the interface id or spelling", () => {
    expect(rateLimitIpKey("2001:db8:1:2::42")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIpKey("2001:0DB8:0001:0002:ffff:eeee:dddd:cccc")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIpKey("2001:db8::42")).toBe("2001:db8:0:0::/64");
    expect(rateLimitIpKey("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitIpKey("64:ff9b:1:2::192.0.2.1")).toBe("64:ff9b:1:2::/64");
    expect(rateLimitIpKey("2001:db8:1:2:3:4:192.0.2.1")).toBe("2001:db8:1:2::/64");
    expect(rateLimitIpKey("2001:db8:1:3::42")).toBe("2001:db8:1:3::/64");
  });
  it("no or non-IP address shares the single 'unknown' bucket", () => {
    expect(rateLimitIpKey(null)).toBe("unknown");
    expect(rateLimitIpKey(undefined)).toBe("unknown");
    expect(rateLimitIpKey("not-an-ip")).toBe("unknown");
  });
});

function fakeReq(peer: string, xff?: string): Request {
  return { socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { "x-forwarded-for": xff } } as unknown as Request;
}

function limiter() {
  const counts = new Map<string, number>();
  const redis = {
    client: {
      incr: async (k: string) => {
        counts.set(k, (counts.get(k) ?? 0) + 1);
        return counts.get(k)!;
      },
      expire: async () => 1,
    },
  } as unknown as RedisService;
  return { rate: new RateLimitService(redis), counts };
}

describe("requestContext + rate-limit bucket isolation and audit IP integrity", () => {
  afterEach(() => configureTrustedProxies(TRUST_NONE));

  it("unconfigured process trusts nobody: the audit IP is the socket peer, XFF ignored", () => {
    expect(requestContext(fakeReq("10.0.0.5", CLIENT_V4)).ipAddress).toBe("10.0.0.5");
  });

  it("behind a configured proxy, two clients get separate login buckets", async () => {
    configureTrustedProxies(LB);
    const { rate, counts } = limiter();
    for (const ip of [CLIENT_V4, "198.51.100.9"]) {
      await rate.consume(RATE_RULES.loginIp, rateLimitIpKey(requestContext(fakeReq("10.0.0.5", ip)).ipAddress));
    }
    expect([...counts.keys()].sort()).toEqual(["rl:login-ip:198.51.100.9", `rl:login-ip:${CLIENT_V4}`]);
  });

  it("an attacker rotating spoofed XFF from an untrusted peer stays in ONE bucket and is throttled", async () => {
    configureTrustedProxies(LB);
    const { rate, counts } = limiter();
    const attempts = RATE_RULES.loginIp.limit + 1;
    let throttled = 0;
    for (let i = 0; i < attempts; i++) {
      try {
        await rate.consume(RATE_RULES.loginIp, rateLimitIpKey(requestContext(fakeReq(CLIENT_V4, `198.51.100.${i}`)).ipAddress));
      } catch {
        throttled++;
      }
    }
    expect([...counts.keys()]).toEqual([`rl:login-ip:${CLIENT_V4}`]);
    expect(throttled).toBe(1);
  });

  it("the same client over IPv4 and IPv4-mapped IPv6 shares one bucket", async () => {
    const { rate, counts } = limiter();
    await rate.consume(RATE_RULES.loginIp, rateLimitIpKey(requestContext(fakeReq(CLIENT_V4)).ipAddress));
    await rate.consume(RATE_RULES.loginIp, rateLimitIpKey(requestContext(fakeReq(`::ffff:${CLIENT_V4}`)).ipAddress));
    expect(counts.get(`rl:login-ip:${CLIENT_V4}`)).toBe(2);
  });

  it("an IPv6 client rotating interface ids inside its /64 stays in ONE bucket and is throttled; audit keeps the full address", async () => {
    const { rate, counts } = limiter();
    const attempts = RATE_RULES.loginIp.limit + 1;
    let throttled = 0;
    const audited = new Set<string>();
    for (let i = 0; i < attempts; i++) {
      const ip = requestContext(fakeReq(`2001:db8:1:2::${(i + 1).toString(16)}`)).ipAddress;
      audited.add(ip!);
      try {
        await rate.consume(RATE_RULES.loginIp, rateLimitIpKey(ip));
      } catch {
        throttled++;
      }
    }
    expect([...counts.keys()]).toEqual(["rl:login-ip:2001:db8:1:2::/64"]);
    expect(throttled).toBe(1);
    expect(audited.size).toBe(attempts);
  });

  it("different IPv6 /64s get separate buckets", async () => {
    const { rate, counts } = limiter();
    await rate.consume(RATE_RULES.loginIp, rateLimitIpKey(requestContext(fakeReq("2001:db8:1:2::1")).ipAddress));
    await rate.consume(RATE_RULES.loginIp, rateLimitIpKey(requestContext(fakeReq("2001:db8:1:3::1")).ipAddress));
    expect(counts.size).toBe(2);
  });
});
