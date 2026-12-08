import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import { UnauthorizedException, type ExecutionContext } from "@nestjs/common";
import { JwtAuthGuard, type AuthedRequest } from "./jwt-auth.guard";
import type { TokenService, AccessClaims } from "./token.service";
import type { AuthService } from "./auth.service";

const CLAIMS = { sub: "u-1", sid: "s-1", tid: "t-1", purpose: "access" } as unknown as AccessClaims;

function setup(opts: { verify?: (t: string) => AccessClaims; live?: boolean } = {}) {
  const tokens = {
    verifyAccess: vi.fn(
      opts.verify ??
        ((t: string) => {
          if (t !== "good") throw new UnauthorizedException("Invalid or expired access token");
          return CLAIMS;
        }),
    ),
  } as unknown as TokenService;
  const auth = { isSessionLive: vi.fn(async () => opts.live ?? true) } as unknown as AuthService;
  return { guard: new JwtAuthGuard(tokens, auth), tokens, auth };
}

function ctxFor(headers: Record<string, string>): { ctx: ExecutionContext; req: Partial<AuthedRequest> } {
  const req = { headers } as Partial<AuthedRequest>;
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { ctx, req };
}

describe("JwtAuthGuard (unauthorized callers)", () => {
  it("refuses a request with no Authorization header", async () => {
    const { guard, tokens } = setup();
    await expect(guard.canActivate(ctxFor({}).ctx)).rejects.toThrow(UnauthorizedException);
    expect(tokens.verifyAccess).not.toHaveBeenCalled();
  });

  it("refuses a non-Bearer scheme (e.g. Basic, or a bare token)", async () => {
    const { guard } = setup();
    await expect(guard.canActivate(ctxFor({ authorization: "Basic dTpw" }).ctx)).rejects.toThrow("Missing bearer token");
    await expect(guard.canActivate(ctxFor({ authorization: "good" }).ctx)).rejects.toThrow("Missing bearer token");
  });

  it("refuses an invalid, expired or wrong-purpose token", async () => {
    const { guard, auth } = setup();
    await expect(guard.canActivate(ctxFor({ authorization: "Bearer forged" }).ctx)).rejects.toThrow(UnauthorizedException);
    expect(auth.isSessionLive).not.toHaveBeenCalled();
  });

  it("refuses a valid token whose session was revoked", async () => {
    const { guard } = setup({ live: false });
    await expect(guard.canActivate(ctxFor({ authorization: "Bearer good" }).ctx)).rejects.toThrow("Session revoked or expired");
  });

  it("does not accept the refresh cookie as authentication", async () => {
    const { guard } = setup();
    const { ctx } = ctxFor({ cookie: "tv_refresh=abc" });
    await expect(guard.canActivate(ctx)).rejects.toThrow("Missing bearer token");
  });

  it("admits a valid token on a live session and attaches its claims", async () => {
    const { guard, auth } = setup();
    const { ctx, req } = ctxFor({ authorization: "Bearer good" });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(auth.isSessionLive).toHaveBeenCalledWith("s-1");
    expect(req.auth).toBe(CLAIMS);
  });
});
