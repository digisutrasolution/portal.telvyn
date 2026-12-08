import { BlockList, isIP } from "node:net";

/**
 * Trusted-proxy boundary for the client IP (WS-E, F-07).
 *
 * The client IP feeds per-IP rate limits (login, MFA, refresh, reset) and audit records,
 * so it must be neither spoofable nor collapsed onto a proxy's address. Rules:
 *
 *  - Default: trust NOBODY. `X-Forwarded-For` is ignored and the socket peer is the client.
 *  - `TRUSTED_PROXY_CIDRS` lists the exact proxy networks (e.g. the load balancer subnet).
 *    Only when the socket peer is inside one of them is `X-Forwarded-For` consulted, and it
 *    is walked RIGHT-TO-LEFT, skipping addresses that are themselves trusted proxies; the
 *    first untrusted address is the client. Anything a client wrote further left is never
 *    reached, so a spoofed `X-Forwarded-For` from an untrusted peer — or prepended by the
 *    client in front of a trusted proxy — has no effect.
 *  - IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is normalised to IPv4 before matching and in the
 *    result, so `::ffff:10.0.0.1` cannot slip past an IPv4 rule (cf. GHSA-jqcg-44mw-7w3h) and
 *    one client never gets two rate-limit buckets.
 *  - A malformed hop from a trusted proxy stops the walk at the last trusted hop (fail safe:
 *    attributed to the proxy, never to attacker-chosen text). At most MAX_HOPS are examined.
 *  - Express's `trust proxy` / `req.ip` are deliberately not used.
 *  - Breadth limits: a trusted network may not be wider than IPv4 /8 or IPv6 /32 (a proxy
 *    tier is never that large; a wider entry is a configuration error). The literal `none`
 *    (alone) means trust nobody and is how production states "directly exposed".
 *  - Rate-limit keys (`rateLimitIpKey`): full address for IPv4, the /64 prefix for IPv6
 *    (one subscriber controls a whole /64 and could otherwise rotate freely). Audit keeps
 *    the full address.
 */

const MAX_HOPS = 20;
const MIN_PREFIX = { ipv4: 8, ipv6: 32 } as const;
/** Explicit "trust nobody" value (required form in production when no proxy is in front). */
export const TRUST_NONE_LITERAL = "none";
const MAPPED_V4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

export type TrustedProxies = {
  readonly cidrs: readonly string[];
  readonly list: BlockList;
};

export class TrustedProxyConfigError extends Error {}

/** Canonical form of an IP literal, or null if it is not exactly one IP address. */
export function normaliseIp(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null) return null;
  let ip = raw.trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const mapped = MAPPED_V4.exec(ip);
  if (mapped) ip = mapped[1]!;
  const family = isIP(ip);
  if (family === 0) return null;
  return family === 6 ? ip.toLowerCase() : ip;
}

/** Parse the comma-separated TRUSTED_PROXY_CIDRS value. Empty ⇒ trust nobody. */
export function parseTrustedProxies(value: string | undefined): TrustedProxies {
  const list = new BlockList();
  const cidrs: string[] = [];
  const items = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 1 && items[0] === TRUST_NONE_LITERAL) return Object.freeze({ cidrs: Object.freeze(cidrs), list });
  for (const item of items) {
    const slash = item.lastIndexOf("/");
    const addrPart = slash === -1 ? item : item.slice(0, slash);
    const addr = normaliseIp(addrPart);
    if (!addr || addrPart.includes("%")) throw new TrustedProxyConfigError(`TRUSTED_PROXY_CIDRS: "${item}" is not an IP or CIDR`);
    const family = isIP(addr) === 6 ? "ipv6" : "ipv4";
    const max = family === "ipv6" ? 128 : 32;
    const prefixText = slash === -1 ? String(max) : item.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefixText)) throw new TrustedProxyConfigError(`TRUSTED_PROXY_CIDRS: "${item}" has an invalid prefix`);
    const prefix = Number(prefixText);
    if (prefix > max) throw new TrustedProxyConfigError(`TRUSTED_PROXY_CIDRS: "${item}" prefix exceeds /${max}`);
    if (prefix === 0) throw new TrustedProxyConfigError(`TRUSTED_PROXY_CIDRS: "${item}" would trust every address`);
    if (prefix < MIN_PREFIX[family]) {
      throw new TrustedProxyConfigError(`TRUSTED_PROXY_CIDRS: "${item}" is wider than /${MIN_PREFIX[family]} (too broad for a proxy network)`);
    }
    list.addSubnet(addr, prefix, family);
    cidrs.push(`${addr}/${prefix}`);
  }
  return Object.freeze({ cidrs: Object.freeze(cidrs), list });
}

export const TRUST_NONE: TrustedProxies = parseTrustedProxies("");

/** Expand an IPv6 literal (already validated by isIP) into eight 16-bit groups. */
function ipv6Groups(ip: string): number[] {
  // Trailing embedded IPv4 (e.g. 64:ff9b::192.0.2.1) becomes two hex groups.
  const text = ip.replace(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, (_m, a, b, c, d) =>
    `${((Number(a) << 8) | Number(b)).toString(16)}:${((Number(c) << 8) | Number(d)).toString(16)}`,
  );
  const groups = (part: string) => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const gap = text.indexOf("::");
  if (gap === -1) return groups(text);
  const left = groups(text.slice(0, gap));
  const right = groups(text.slice(gap + 2));
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * Per-IP rate-limit key: IPv4 → the address; IPv6 → its /64 prefix (`2001:db8:1:2::/64`).
 * Anything that is not an IP literal (or no address) shares the single "unknown" bucket.
 */
export function rateLimitIpKey(ip: string | null | undefined): string {
  const addr = normaliseIp(ip);
  if (addr === null) return "unknown";
  if (isIP(addr) === 4) return addr;
  const g = ipv6Groups(addr);
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(":")}::/64`;
}

function isTrusted(ip: string, trusted: TrustedProxies): boolean {
  if (trusted.cidrs.length === 0) return false;
  return trusted.list.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

/**
 * The client address for rate limiting and audit.
 * @param socketAddress the TCP peer (`req.socket.remoteAddress`)
 * @param forwardedFor  the raw `X-Forwarded-For` header (Node joins repeated headers with ", ")
 */
export function resolveClientIp(
  socketAddress: string | undefined | null,
  forwardedFor: string | string[] | undefined,
  trusted: TrustedProxies,
): string | null {
  const peer = normaliseIp(socketAddress);
  if (peer === null) return null;
  if (!isTrusted(peer, trusted) || forwardedFor === undefined) return peer;

  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
  const hops = header.split(",").map((h) => h.trim()).filter(Boolean);
  let current = peer;
  for (let i = hops.length - 1, seen = 0; i >= 0 && seen < MAX_HOPS; i--, seen++) {
    const hop = normaliseIp(hops[i]);
    if (hop === null) return current; // malformed: stop at the last trusted hop
    if (!isTrusted(hop, trusted)) return hop; // first untrusted address = the client
    current = hop;
  }
  return current; // every listed hop was a trusted proxy
}

// Boot-time configuration (set once by createApp from the validated env). Until configured,
// the module trusts nobody — an unconfigured process can only under-trust, never over-trust.
let configured: TrustedProxies = TRUST_NONE;

export function configureTrustedProxies(trusted: TrustedProxies): void {
  configured = trusted;
}

export function trustedProxies(): TrustedProxies {
  return configured;
}
