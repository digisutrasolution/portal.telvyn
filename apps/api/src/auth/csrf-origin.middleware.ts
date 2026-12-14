import { ForbiddenException, Injectable, UnsupportedMediaTypeException, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { loadEnv } from "@/config/env";

/**
 * CSRF defence for the cookie-bearing authentication surface (`/v1/auth/*`), WS-E.
 *
 * The refresh token is an httpOnly `SameSite=Strict` cookie scoped to `/v1/auth`.
 * SameSite stops cross-SITE senders, but (a) any sibling host of the same registrable
 * domain is "same-site", and (b) a cross-site top-level form POST to `/login` is still
 * accepted (Nest registers an urlencoded parser) and its `Set-Cookie` is stored — a
 * login-CSRF that would sign the victim's browser into an attacker's account.
 *
 * Every unsafe request to this surface must therefore:
 *  1. carry no `Origin`, or exactly the configured web origin (`WEB_ORIGIN`);
 *  2. not be marked `Sec-Fetch-Site: cross-site` by the browser;
 *  3. carry a JSON body or no body — form / multipart / text bodies (the only kinds a
 *     page can send cross-origin without a CORS preflight) are refused.
 *
 * Non-browser clients send neither `Origin` nor `Sec-Fetch-Site` and cannot be the
 * victim of a CSRF; they are unaffected. Bearer-authenticated routes elsewhere are not
 * CSRF-exposed (a page cannot attach the Authorization header cross-origin).
 */
export type CsrfRequestFacts = {
  method: string;
  origin: string | undefined;
  secFetchSite: string | undefined;
  contentType: string | undefined;
};

export type CsrfRefusal = { kind: "origin" | "fetch-site" | "content-type"; detail: string };

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Pure decision: null when the request may proceed, otherwise why it is refused. */
export function csrfRefusal(facts: CsrfRequestFacts, allowedOrigins: readonly string[]): CsrfRefusal | null {
  if (SAFE_METHODS.has(facts.method.toUpperCase())) return null;

  if (facts.origin !== undefined && !allowedOrigins.includes(facts.origin)) {
    return { kind: "origin", detail: "Request origin is not allowed" };
  }
  if (facts.secFetchSite !== undefined && facts.secFetchSite.toLowerCase() === "cross-site") {
    return { kind: "fetch-site", detail: "Cross-site request refused" };
  }
  if (facts.contentType !== undefined && facts.contentType.trim() !== "") {
    const mediaType = facts.contentType.split(";")[0]!.trim().toLowerCase();
    if (mediaType !== "application/json") {
      return { kind: "content-type", detail: "Only application/json request bodies are accepted" };
    }
  }
  return null;
}

/** Normalise a configured origin (URL) to the exact serialisation browsers send. */
export function normaliseOrigin(configured: string): string {
  return new URL(configured).origin;
}

const header = (req: Request, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(",") : v;
};

@Injectable()
export class CsrfOriginMiddleware implements NestMiddleware {
  private readonly allowedOrigins: readonly string[] = [normaliseOrigin(loadEnv().WEB_ORIGIN)];

  use(req: Request, _res: Response, next: NextFunction): void {
    const refusal = csrfRefusal(
      {
        method: req.method,
        origin: header(req, "origin"),
        secFetchSite: header(req, "sec-fetch-site"),
        contentType: header(req, "content-type"),
      },
      this.allowedOrigins,
    );
    if (!refusal) return next();
    if (refusal.kind === "content-type") throw new UnsupportedMediaTypeException(refusal.detail);
    throw new ForbiddenException(refusal.detail);
  }
}
