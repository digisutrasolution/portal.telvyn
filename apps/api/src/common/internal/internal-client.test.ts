import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import { HttpException, InternalServerErrorException } from "@nestjs/common";
import { INTERNAL_ASSERTION_HEADER, JtiReplayCache, verifyCallerAssertion } from "./caller-assertion";
import { InternalServiceClient, UpstreamUnavailableException } from "./internal-client";

/**
 * ADR-0025 I3/I9 — the general API's internal client against a local loopback
 * stub (no database, no real service): every call carries a verifiable caller
 * assertion over the exact body; timeouts, transport failures and 502-504 become
 * 503 + Retry-After; an upstream 500 stays a generic 500; 4xx business refusals are relayed with their public title.
 */
const caller = generateKeyPairSync("ed25519");
let server: Server;
let base = "";
let handler: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void = () => undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks), res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const client = (timeoutMs = 5_000, url = base) =>
  new InternalServiceClient({ authnUrl: url, financeUrl: url, callerSigningKey: caller.privateKey, authnTimeoutMs: timeoutMs, financeTimeoutMs: timeoutMs });

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
}

describe("InternalServiceClient (ADR-0025 I3/I9)", () => {
  it("sends a caller assertion bound to the callee, the operation route and the exact body", async () => {
    let seen: { path?: string; ok?: boolean } = {};
    handler = (req, body, res) => {
      const claims = verifyCallerAssertion(req.headers[INTERNAL_ASSERTION_HEADER], {
        callerKey: caller.publicKey,
        expectedIssuer: "api",
        audience: "finance",
        operation: "billing_account.provision",
        rawBody: body,
        replay: new JtiReplayCache(),
      });
      seen = { path: req.url, ok: claims.op === "billing_account.provision" };
      json(res, 200, { result: { ok: true } });
    };
    const out = await client().callFinance("billing_account.provision", { a: 1 });
    expect(out).toEqual({ status: 200, body: { result: { ok: true } } });
    expect(seen).toEqual({ path: "/internal/v1/billing_account.provision", ok: true });
  });

  it("a timeout becomes 503 (never success, never retried)", async () => {
    let calls = 0;
    handler = () => {
      calls += 1; // never answers
    };
    const e = await rejection(client(200).callFinance("billing_account.provision", {}));
    expect(e).toBeInstanceOf(UpstreamUnavailableException);
    expect((e as UpstreamUnavailableException).getStatus()).toBe(503);
    expect((e as UpstreamUnavailableException).retryAfterSeconds).toBe(5);
    expect(calls).toBe(1);
  });

  it("a refused connection becomes 503", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    const e = await rejection(client(2_000, `http://127.0.0.1:${port}`).callAuthn("mfa.enroll", {}));
    expect(e).toBeInstanceOf(UpstreamUnavailableException);
  });

  it("an upstream 500 stays a generic 500 (no detail); 502/504 become 503; a titled 503 keeps its public title and code", async () => {
    handler = (_req, _body, res) => json(res, 500, { code: "internal_error", title: "secret detail" });
    const internal = (await rejection(client().callFinance("billing_account.provision", {}))) as HttpException;
    expect(internal).toBeInstanceOf(InternalServerErrorException);
    expect(JSON.stringify(internal.getResponse())).not.toContain("secret detail");
    handler = (_req, _body, res) => json(res, 502, { code: "bad_gateway" });
    expect(await rejection(client().callFinance("billing_account.provision", {}))).toBeInstanceOf(UpstreamUnavailableException);
    handler = (_req, _body, res) => json(res, 503, { code: "account_busy", title: "Billing account is busy; retry shortly", problemCode: "account_busy" });
    const e = (await rejection(client().callFinance("billing_account.transition", {}))) as UpstreamUnavailableException;
    expect(e).toBeInstanceOf(UpstreamUnavailableException);
    expect(e.getResponse()).toMatchObject({ message: "Billing account is busy; retry shortly", code: "account_busy" });
  });

  it("relay(): a titled 4xx becomes the same public HttpException; an untitled one is a deployment fault (503)", () => {
    const c = client();
    let e: unknown = null;
    try {
      c.relay({ status: 409, body: { code: "conflict", title: "Already exists", problemCode: "billing_account_exists" } });
    } catch (err) {
      e = err;
    }
    expect(e).toBeInstanceOf(HttpException);
    expect((e as HttpException).getStatus()).toBe(409);
    expect((e as HttpException).getResponse()).toMatchObject({ message: "Already exists", code: "billing_account_exists" });
    expect(() => c.relay({ status: 401, body: { code: "bad_signature" } })).toThrow(UpstreamUnavailableException);
  });
});
