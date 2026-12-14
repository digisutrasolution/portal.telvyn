import "./e2e-guard"; // INC-DB-001B: two-stage target guard — must stay the FIRST import
import { RUN_EMAIL_SUFFIX, ownedUserWhere } from "./e2e-run";
import { fixturePrisma } from "./fixture-db";
/**
 * Phase 13-3F / WS-A — EMAIL-VERIFY-001 (migration 20261210000500).
 *
 *  - An email change clears "emailVerifiedAt" for every writer and invalidates the open
 *    VERIFY_EMAIL tokens (never the RESET_PASSWORD ones).
 *  - The general runtime (telvyn_app) cannot record a verification: no UPDATE privilege
 *    on the column (42501) and the EV001 guard on INSERT / UPDATE.
 *  - billing.email_verification_confirm (SECURITY DEFINER, owner telvyn_identity_fn) is
 *    the only writer: one open, unexpired VERIFY_EMAIL token, consumed atomically.
 *
 * The HTTP happy path, replay and unknown-token refusals live in auth.e2e. Users are
 * run-scoped (RUN_EMAIL_SUFFIX) and removed in afterAll.
 */
import { afterAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { randomToken, sha256 } from "../src/common/crypto.util";

const fix = fixturePrisma;
const app = new PrismaClient(); // DATABASE_URL → telvyn_app
const authn = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
const finance = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });

let seq = 0;
const email = (p: string) => `ev-${p}-${Date.now().toString(36)}-${++seq}${RUN_EMAIL_SUFFIX}`;
const sqlstate = (e: unknown) => (e as { meta?: { code?: string } }).meta?.code ?? (e as Error).message;
async function code(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    return sqlstate(e);
  }
  return "OK";
}

async function user(o: { verified?: boolean; deleted?: boolean } = {}) {
  return fix.user.create({
    data: {
      email: email("u"),
      passwordHash: "x",
      status: "ACTIVE",
      emailVerifiedAt: o.verified ? new Date() : null,
      deletedAt: o.deleted ? new Date() : null,
    },
  });
}
/** A token row as the general API would create it; returns the raw token's hash. */
async function token(userId: string, o: { type?: "VERIFY_EMAIL" | "RESET_PASSWORD"; ttlMs?: number } = {}) {
  const hash = sha256(randomToken());
  await fix.emailToken.create({
    data: { userId, type: o.type ?? "VERIFY_EMAIL", tokenHash: hash, expiresAt: new Date(Date.now() + (o.ttlMs ?? 3_600_000)) },
  });
  return hash;
}
const confirm = (hash: string) =>
  app.$queryRawUnsafe<Array<{ u: string }>>(`SELECT "billing"."email_verification_confirm"($1)::text AS u`, hash);
const state = async (id: string) =>
  fix.user.findUniqueOrThrow({ where: { id }, select: { email: true, emailVerifiedAt: true } });
const tokenUsed = async (hash: string) => (await fix.emailToken.findUniqueOrThrow({ where: { tokenHash: hash } })).usedAt !== null;

afterAll(async () => {
  await fix.user.deleteMany({ where: { ...ownedUserWhere(), email: { startsWith: "ev-", endsWith: RUN_EMAIL_SUFFIX } } });
  await Promise.all([app.$disconnect(), authn.$disconnect(), finance.$disconnect()]);
});

describe("EMAIL-VERIFY-001 — the general runtime cannot record a verification", () => {
  it("V1 UPDATE of emailVerifiedAt by telvyn_app is refused by privilege (42501); clearing is refused too", async () => {
    const u = await user();
    expect(await code(() => app.$executeRawUnsafe(`UPDATE "User" SET "emailVerifiedAt" = now() WHERE "id" = $1::uuid`, u.id))).toBe("42501");
    expect((await state(u.id)).emailVerifiedAt).toBeNull();
  });

  it("V2 INSERT of an already-verified user by telvyn_app is refused (EV001); an unverified one is not", async () => {
    const run = (verified: boolean) =>
      code(() =>
        app.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            `INSERT INTO "User" ("email","passwordHash","status","emailVerifiedAt","updatedAt")
             VALUES ($1,'x','ACTIVE'::"UserStatus",${verified ? "now()" : "NULL"},now())`,
            email("ins"),
          );
          throw new Error("ROLLBACK_OK");
        }),
      );
    expect(await run(true)).toBe("EV001");
    expect(await run(false)).toBe("ROLLBACK_OK");
  });
});

describe("EMAIL-VERIFY-001 — an email change clears the verification", () => {
  it("V3 telvyn_app changing the email clears emailVerifiedAt and invalidates open VERIFY_EMAIL tokens only", async () => {
    const u = await user({ verified: true });
    const verify = await token(u.id);
    const reset = await token(u.id, { type: "RESET_PASSWORD" });
    expect((await state(u.id)).emailVerifiedAt).not.toBeNull();
    const next = email("changed");
    await app.$executeRawUnsafe(`UPDATE "User" SET "email" = $2, "updatedAt" = now() WHERE "id" = $1::uuid`, u.id, next);
    expect(await state(u.id)).toEqual({ email: next, emailVerifiedAt: null });
    expect(await tokenUsed(verify)).toBe(true);
    expect(await tokenUsed(reset)).toBe(false);
    // The link sent to the old address cannot verify the new one.
    expect(await code(() => confirm(verify))).toBe("EV003");
  });

  it("V4 even the fixture owner cannot keep a verification across an email change", async () => {
    const u = await user({ verified: true });
    await fix.$executeRawUnsafe(
      `UPDATE "User" SET "email" = $2, "emailVerifiedAt" = now(), "updatedAt" = now() WHERE "id" = $1::uuid`,
      u.id,
      email("owner"),
    );
    expect((await state(u.id)).emailVerifiedAt).toBeNull();
  });
});

describe("EMAIL-VERIFY-001 — billing.email_verification_confirm", () => {
  it("V5 an open token verifies its user exactly once", async () => {
    const u = await user();
    const t = await token(u.id);
    expect(await confirm(t)).toEqual([{ u: u.id }]);
    expect((await state(u.id)).emailVerifiedAt).not.toBeNull();
    expect(await tokenUsed(t)).toBe(true);
    expect(await code(() => confirm(t))).toBe("EV003");
  });

  it("V6 malformed (EV002), unknown, expired, reset-type and deleted-user tokens are refused (EV003)", async () => {
    expect(await code(() => confirm("not-a-hash"))).toBe("EV002");
    expect(await code(() => confirm(sha256(randomToken())))).toBe("EV003");
    const u = await user();
    expect(await code(() => confirm(sha256("x").toUpperCase()))).toBe("EV002");
    expect(await code(async () => confirm(await token(u.id, { ttlMs: -1_000 })))).toBe("EV003");
    expect(await code(async () => confirm(await token(u.id, { type: "RESET_PASSWORD" })))).toBe("EV003");
    const gone = await user({ deleted: true });
    expect(await code(async () => confirm(await token(gone.id)))).toBe("EV003");
    expect((await state(u.id)).emailVerifiedAt).toBeNull();
  });

  it("V7 two concurrent confirmations of one token: exactly one succeeds", async () => {
    const u = await user();
    const t = await token(u.id);
    const out = await Promise.all([code(() => confirm(t)), code(() => confirm(t))]);
    expect(out.sort()).toEqual(["EV003", "OK"]);
  });

  it("V8 only telvyn_app may execute the definer; the owner is NOLOGIN, unelevated and unreachable", async () => {
    for (const c of [authn, finance]) {
      expect(await code(() => c.$queryRawUnsafe(`SELECT "billing"."email_verification_confirm"($1)::text`, sha256("x")))).toBe("42501");
    }
    const [r] = await fix.$queryRawUnsafe<Array<{ login: boolean; sup: boolean; rls: boolean; inh: boolean; n: number }>>(`
      SELECT r.rolcanlogin AS login, r.rolsuper AS sup, r.rolbypassrls AS rls, r.rolinherit AS inh,
             (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid) AS n
        FROM pg_roles r WHERE r.rolname = 'telvyn_identity_fn'`);
    expect(r).toEqual({ login: false, sup: false, rls: false, inh: false, n: 0 });
    for (const c of [app, authn, finance]) {
      expect(await code(() => c.$transaction((tx) => tx.$executeRawUnsafe(`SET LOCAL ROLE telvyn_identity_fn`)))).toBe("42501");
    }
    const [p] = await fix.$queryRawUnsafe<Array<{ email: boolean; pw: boolean; mfa: boolean; ins: boolean }>>(`
      SELECT has_column_privilege('telvyn_identity_fn', 'public."User"', 'email', 'UPDATE') AS email,
             has_column_privilege('telvyn_identity_fn', 'public."User"', 'passwordHash', 'SELECT') AS pw,
             has_column_privilege('telvyn_identity_fn', 'public."User"', 'mfaSecretEnc', 'SELECT') AS mfa,
             has_table_privilege('telvyn_identity_fn', 'public."EmailToken"', 'INSERT') AS ins`);
    expect(p).toEqual({ email: false, pw: false, mfa: false, ins: false });
  });
});
