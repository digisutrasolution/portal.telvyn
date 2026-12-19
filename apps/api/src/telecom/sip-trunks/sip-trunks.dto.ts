import { z } from "zod";
import { isIP } from "node:net";
import { Codec, SipAuthMode, SipTransport, SipTrunkDirection, TelecomStatus } from "@prisma/client";
import { isForbiddenHostname, looksNumericButNotCanonicalIp, normalizeIpv6Exact } from "../engines/runtime/engine-endpoint";

/**
 * SIP trunk DTOs (Phase 12F) — CONTROL-PLANE CONFIGURATION ONLY. Ownership
 * (tenantId) is derived server-side and is NOT a field here (mass-assignment
 * protection). Endpoint values are validated as SSRF-hostile input: no control
 * characters, no CRLF/header injection, no arbitrary schemes. Nothing here
 * establishes live connectivity.
 */

// ---- endpoint validators (treat host/URI as attacker-controlled) ----
/** True if the string contains any C0/C1 control character (incl. CR/LF/TAB/NUL) or DEL. */
const hasControlChar = (v: string): boolean => {
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
};
const isIPv4 = (v: string) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  return !!m && m.slice(1).every((o) => Number(o) >= 0 && Number(o) <= 255);
};
const isIPv6 = (v: string) => /^[0-9a-fA-F:]{2,45}$/.test(v) && v.includes(":");
const isHostname = (v: string) =>
  v.length <= 253 && /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/.test(v);

/** Valid host syntax. IPv6 uses the platform parser (no regex look-alikes such as `dead:beef`). */
const isValidHost = (v: string) => isIPv4(v) || isIP(v) === 6 || isHostname(v);

const NON_ROUTABLE_MSG = "must be an external SIP endpoint (no loopback / unspecified / link-local / multicast / IPv4-embedded IPv6 / internal names / non-canonical IP forms)";

/**
 * F-S13-TEL-06: a trunk endpoint is a future egress target of the SIP edge
 * (ADR-0032 §2), so hosts that can never be a real external SIP endpoint are
 * rejected. Reuses the canonical SSRF helpers of `engine-endpoint.ts`:
 *  - non-canonical numeric IPv4 forms (decimal / octal / hex / short / leading
 *    zero: `2130706433`, `0x7f.0.0.1`, `0177.0.0.1`, `127.1`, `010.0.0.1`);
 *  - internal names: `localhost`, `*.localhost`, `*.local` (incl. `*.svc.cluster.local`),
 *    `*.internal`, `*.lan`, `*.localdomain`, `*.svc`, `*.home.arpa`, `ip6-localhost`,
 *    `ip6-loopback`, and ANY single-label name (`redis`, `postgres`, `metadata`) —
 *    an external SIP endpoint is always a dotted FQDN or an IP literal (trunk-only
 *    rule; the engine-endpoint policy is unchanged);
 *  - all-numeric dotted names that are not a canonical IPv4 (`256.1.1.1`): a TLD
 *    is never numeric;
 *  - IPv4 0/8, 127/8, 169.254/16 (incl. cloud metadata), 224/4 and 240/4;
 *  - IPv6 (canonicalized first) ::, ::1, IPv4-compatible ::/96, IPv4-mapped
 *    ::ffff:0:0/96, NAT64 64:ff9b::/96, fe80::/10, fec0::/10, ff00::/8, and any
 *    dotted embedded IPv4.
 * Private RFC 1918 / CGNAT / ULA ranges are NOT rejected here — private
 * interconnect is an owner decision (docs/telecom/slices/README.md §5, F-S13-TEL-09).
 */
const INTERNAL_SUFFIXES = [".localdomain", ".svc", ".cluster.local", ".home.arpa"] as const;

export function isNonRoutableHost(host: string): boolean {
  const h = host.replace(/\.$/, "").toLowerCase();
  if (looksNumericButNotCanonicalIp(h)) return true;
  if (isForbiddenHostname(h) || h === "ip6-localhost" || h === "ip6-loopback") return true;
  if (!isIPv4(h) && isIP(h) === 0) {
    // Trunk-specific name rules (F-S13-TEL-06 review L-A).
    if (!h.includes(".")) return true; // single-label: resolves via search domains / internal DNS
    if (INTERNAL_SUFFIXES.some((sfx) => h === sfx.slice(1) || h.endsWith(sfx))) return true;
    const labels = h.split(".");
    if (/^[0-9]+$/.test(labels[labels.length - 1])) return true; // numeric TLD ⇒ not a hostname, not a canonical IPv4
  }
  if (isIPv4(h)) {
    const [a, b] = h.split(".").map(Number);
    if (a === 0 || a === 127) return true; // this-network, loopback
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a >= 224) return true; // multicast 224/4, reserved 240/4, broadcast
    return false;
  }
  if (isIP(h) === 6) {
    if (h.includes(".")) return true; // dotted IPv4 embedded in IPv6 (mapped / compatible)
    const full = normalizeIpv6Exact(h);
    if (!full) return true; // unparseable → fail closed
    const g = full.split(":");
    if (g.slice(0, 6).every((x) => x === "0000")) return true; // ::, ::1, IPv4-compatible ::/96
    if (g.slice(0, 5).every((x) => x === "0000") && g[5] === "ffff") return true; // IPv4-mapped
    if (g[0] === "0064" && g[1] === "ff9b") return true; // NAT64
    if (/^fe[89a-f]/.test(g[0])) return true; // link-local fe80::/10, site-local fec0::/10
    if (g[0].startsWith("ff")) return true; // multicast
    return false;
  }
  return false;
}

const hostSchema = z
  .string()
  .min(1)
  .max(253)
  .refine((v) => !hasControlChar(v), "control characters are not allowed")
  .refine((v) => !/\s/.test(v), "whitespace is not allowed")
  .refine(isValidHost, "must be a valid hostname or IP address")
  .refine((v) => !isNonRoutableHost(v), `host ${NON_ROUTABLE_MSG}`);

/**
 * SIP user part: RFC 3261 unreserved / user-unreserved / escaped characters,
 * deliberately WITHOUT `;` and `?` (review L-B). RFC 3261 allows them in the user
 * part, but a lenient or first-delimiter parser would then read `sip:127.0.0.1?x@good`
 * or `sip:127.0.0.1;maddr=x@good` as targeting 127.0.0.1. Never `@` or `:`.
 * Invariant (TS-01): the edge resolves endpoints only from the verified htable and
 * never re-parses a stored sipUri.
 */
const SIP_USER_RE = /^(?:[A-Za-z0-9\-_.!~*'()&=+$,/]|%[0-9A-Fa-f]{2})+$/;
/** Parameter NAMES are plain tokens — no `%` escapes (review L-C: `;m%61ddr=` evaded the maddr ban). */
const SIP_PARAM_NAME_RE = /^[A-Za-z0-9\-_.!~*'+]+$/;
/** Percent-encoded C0 controls / DEL (`%00`, `%0d`, `%0a`, …) are never allowed anywhere. */
const ENCODED_CONTROL_RE = /%(?:[01][0-9a-f]|7f)/i;
/** RFC 3261 `paramchar` (param-unreserved / unreserved / escaped). */
const SIP_PARAM_RE = /^(?:[A-Za-z0-9\-_.!~*'()[\]/:&+$]|%[0-9A-Fa-f]{2})+$/;

/**
 * Structural SIP-URI check (RFC 3261 §19.1.1): `sip(s):[user@]host[:port][;params]`.
 * Returns an error message or null. Rejects, beyond syntax:
 *  - more than one `@` (parser-differential host confusion) and a userinfo
 *    password (`user:pw@`) — credentials belong in the vault;
 *  - URI headers (`?Route=…`) — header injection into the egress INVITE;
 *  - the `maddr` parameter (it overrides the destination address) and
 *    duplicate / empty / malformed parameters;
 *  - a host that fails `isNonRoutableHost`.
 */
export function sipUriProblem(v: string): string | null {
  const m = /^sips?:/i.exec(v);
  if (!m) return "must be a sip: or sips: URI";
  if (ENCODED_CONTROL_RE.test(v)) return "percent-encoded control characters are not allowed";
  const rest = v.slice(m[0].length);
  const at = rest.indexOf("@");
  if (at !== rest.lastIndexOf("@")) return "a SIP URI may contain only one '@'";
  const userinfo = at >= 0 ? rest.slice(0, at) : "";
  const hostpart = at >= 0 ? rest.slice(at + 1) : rest;
  if (at >= 0) {
    if (userinfo.includes(":")) return "a password in the SIP URI is not allowed (use a vault credential)";
    if (!SIP_USER_RE.test(userinfo)) return "SIP URI user part is invalid";
  }
  if (hostpart.includes("?")) return "SIP URI headers are not allowed";
  const [hostport, ...params] = hostpart.split(";");
  const seen = new Set<string>();
  for (const p of params) {
    const eq = p.indexOf("=");
    const name = (eq >= 0 ? p.slice(0, eq) : p).toLowerCase();
    const value = eq >= 0 ? p.slice(eq + 1) : null;
    if (!name || !SIP_PARAM_NAME_RE.test(name) || (value !== null && !SIP_PARAM_RE.test(value))) return "SIP URI parameter is invalid";
    if (seen.has(name)) return "duplicate SIP URI parameter";
    seen.add(name);
    if (name === "maddr") return "the SIP URI maddr parameter is not allowed (it overrides the destination)";
  }
  let host: string;
  let port: string | undefined;
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    if (close < 0) return "SIP URI has an unterminated IPv6 reference";
    host = hostport.slice(1, close);
    const tail = hostport.slice(close + 1);
    if (tail !== "" && !tail.startsWith(":")) return "SIP URI host is invalid";
    port = tail ? tail.slice(1) : undefined;
    if (isIP(host) !== 6) return "SIP URI host is invalid";
  } else {
    const colon = hostport.indexOf(":");
    host = colon >= 0 ? hostport.slice(0, colon) : hostport;
    port = colon >= 0 ? hostport.slice(colon + 1) : undefined;
    if (!isValidHost(host)) return "SIP URI host is invalid";
  }
  if (port !== undefined && !(/^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return "SIP URI port is invalid";
  if (isNonRoutableHost(host)) return `SIP URI host ${NON_ROUTABLE_MSG}`;
  return null;
}

const sipUriSchema = z
  .string()
  .max(512)
  .refine((v) => /^sips?:/i.test(v), "must be a sip: or sips: URI")
  .refine((v) => !hasControlChar(v) && !/\s/.test(v), "control characters / whitespace are not allowed")
  .superRefine((v, ctx) => {
    if (!/^sips?:/i.test(v) || hasControlChar(v) || /\s/.test(v)) return; // already reported above
    const problem = sipUriProblem(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

const ipOrCidr = z.string().refine((v) => {
  const [addr, mask] = v.split("/");
  if (mask !== undefined) {
    const m = Number(mask);
    if (!Number.isInteger(m) || m < 0 || m > 128) return false;
  }
  return isIPv4(addr) || isIPv6(addr);
}, "must be a valid IPv4/IPv6 address or CIDR");

// ---- inline SIP credential (secret goes straight to the vault; type is forced SIP_PASSWORD) ----
const InlineSipCredential = z.object({
  label: z.string().min(1).max(120),
  hint: z.string().max(120).optional(),
  secret: z.string().min(1).max(4096),
});

const base = {
  name: z.string().min(1).max(120),
  carrierId: z.string().uuid(),
  direction: z.nativeEnum(SipTrunkDirection).optional(),
  sipUri: sipUriSchema.optional(),
  host: hostSchema.optional(),
  port: z.number().int().min(1).max(65535).optional(),
  transport: z.nativeEnum(SipTransport).optional(),
  tls: z.boolean().optional(),
  authMode: z.nativeEnum(SipAuthMode).optional(), // IP | CREDENTIALS (12B) — NONE/REGISTRATION are future
  allowedIps: z.array(ipOrCidr).max(64).optional(),
  codecs: z.array(z.nativeEnum(Codec)).max(32).optional(),
  srtp: z.boolean().optional(),
  dtmfMode: z.enum(["rfc2833", "info", "inband"]).optional(), // declarative enum, not a free string
  maxCps: z.number().int().min(0).max(1_000_000).optional(),
  maxConcurrentCalls: z.number().int().min(0).max(10_000_000).optional(),
  status: z.nativeEnum(TelecomStatus).optional(),
  credentialId: z.string().uuid().optional(),
  credential: InlineSipCredential.optional(),
};

const notBoth = (d: { credentialId?: string; credential?: unknown }) => !(d.credentialId && d.credential);
const credMsg = { message: "Provide credentialId or credential, not both", path: ["credential"] };

export const CreateSipTrunkDto = z.object(base).refine(notBoth, credMsg);
export const UpdateSipTrunkDto = z.object({ ...base, carrierId: base.carrierId.optional() }).partial().refine(notBoth, credMsg);

export const ListSipTrunksQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().uuid().optional(),
  status: z.nativeEnum(TelecomStatus).optional(),
  direction: z.nativeEnum(SipTrunkDirection).optional(),
  transport: z.nativeEnum(SipTransport).optional(),
  carrierId: z.string().uuid().optional(),
  q: z.string().max(120).optional(),
});

export type CreateSipTrunkInput = z.infer<typeof CreateSipTrunkDto>;
export type UpdateSipTrunkInput = z.infer<typeof UpdateSipTrunkDto>;
export type ListSipTrunksInput = z.infer<typeof ListSipTrunksQuery>;
