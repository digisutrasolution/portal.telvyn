import { z } from "zod";
import { Codec, SipAuthMode, SipTransport, SipTrunkDirection, TelecomStatus } from "@prisma/client";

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

const isValidHost = (v: string) => isIPv4(v) || isIPv6(v) || isHostname(v);

/**
 * F-S13-TEL-06: a trunk endpoint is a future egress target of the SIP edge
 * (ADR-0032 §2). Hosts that can never be a real external SIP endpoint are
 * rejected: loopback, unspecified, link-local (incl. cloud metadata
 * 169.254.169.254), multicast / reserved / broadcast, IPv4-embedded IPv6, and
 * `localhost` names. Private RFC 1918 / CGNAT / ULA ranges are NOT rejected
 * here — private interconnect is an owner decision (docs/telecom/slices/README.md §5).
 */
export function isNonRoutableHost(host: string): boolean {
  const h = host.replace(/\.$/, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (isIPv4(h)) {
    const [a, b] = h.split(".").map(Number);
    if (a === 0 || a === 127) return true; // this-network, loopback
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a >= 224) return true; // multicast, reserved, broadcast
    return false;
  }
  if (isIPv6(h)) {
    if (/^[0:]+$/.test(h) || /^[0:]+1$/.test(h)) return true; // ::, ::1 (any zero spelling)
    if (/^fe[89ab][0-9a-f]?:/.test(h)) return true; // link-local fe80::/10
    if (h.startsWith("ff")) return true; // multicast
    if (h.includes("::ffff:") || h.startsWith("64:ff9b:")) return true; // IPv4-mapped / NAT64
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
  .refine((v) => !isNonRoutableHost(v), "host must be an external SIP endpoint (no loopback / link-local / multicast / localhost)");

/**
 * Structural SIP-URI check (RFC 3261 §19.1.1): `sip(s):[user@]host[:port][;params]`.
 * `@` cannot appear unescaped after the userinfo, so the LAST `@` splits it.
 * Returns an error message or null.
 */
export function sipUriProblem(v: string): string | null {
  const m = /^sips?:/i.exec(v);
  if (!m) return "must be a sip: or sips: URI";
  const rest = v.slice(m[0].length);
  const at = rest.lastIndexOf("@");
  const userinfo = at >= 0 ? rest.slice(0, at) : "";
  const hostpart = at >= 0 ? rest.slice(at + 1) : rest;
  if (at >= 0 && userinfo.length === 0) return "SIP URI userinfo is empty";
  if (userinfo.includes(":")) return "a password in the SIP URI is not allowed (use a vault credential)";
  if (hostpart.includes("?")) return "SIP URI headers are not allowed";
  const hostport = hostpart.split(";")[0];
  let host: string;
  let port: string | undefined;
  if (hostport.startsWith("[")) {
    const close = hostport.indexOf("]");
    if (close < 0) return "SIP URI has an unterminated IPv6 reference";
    host = hostport.slice(1, close);
    const tail = hostport.slice(close + 1);
    if (tail !== "" && !tail.startsWith(":")) return "SIP URI host is invalid";
    port = tail ? tail.slice(1) : undefined;
    if (!isIPv6(host)) return "SIP URI host is invalid";
  } else {
    const colon = hostport.indexOf(":");
    host = colon >= 0 ? hostport.slice(0, colon) : hostport;
    port = colon >= 0 ? hostport.slice(colon + 1) : undefined;
    if (!isValidHost(host)) return "SIP URI host is invalid";
  }
  if (port !== undefined && !(/^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return "SIP URI port is invalid";
  if (isNonRoutableHost(host)) return "SIP URI host must be an external SIP endpoint (no loopback / link-local / multicast / localhost)";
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
