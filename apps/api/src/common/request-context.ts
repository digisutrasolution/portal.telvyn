import type { Request } from "express";
import { resolveClientIp, trustedProxies } from "./client-ip";

export interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

/**
 * Extract audit / rate-limit context. The client IP is the socket peer unless that peer is a
 * configured trusted proxy (TRUSTED_PROXY_CIDRS), in which case X-Forwarded-For is walked
 * right-to-left over trusted hops only — see common/client-ip.ts (F-07).
 */
export function requestContext(req: Request): RequestContext {
  return {
    ipAddress: resolveClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], trustedProxies()),
    userAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 512) : null,
  };
}

/** Compact human device label from a user agent — display only, never security. */
export function deviceLabel(userAgent: string | null): string | null {
  if (!userAgent) return null;
  const os = /Windows NT/.test(userAgent)
    ? "Windows"
    : /Mac OS X/.test(userAgent)
      ? "macOS"
      : /Android/.test(userAgent)
        ? "Android"
        : /iPhone|iPad/.test(userAgent)
          ? "iOS"
          : /Linux/.test(userAgent)
            ? "Linux"
            : null;
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /Chrome\//.test(userAgent)
      ? "Chrome"
      : /Firefox\//.test(userAgent)
        ? "Firefox"
        : /Safari\//.test(userAgent)
          ? "Safari"
          : null;
  if (!os && !browser) return null;
  return [browser, os].filter(Boolean).join(" · ");
}
