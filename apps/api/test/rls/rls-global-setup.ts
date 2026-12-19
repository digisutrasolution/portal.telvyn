/**
 * Vitest globalSetup of the Step 13 RLS verification lane (vitest.rls.config.ts).
 *
 * Same fail-closed order as test/e2e-global-setup.ts, restricted to the `ci-rls` profile:
 *   1. Gate A (pure, no socket) — and refuse any profile other than ci-rls.
 *   2. Gate B with the ci-rls additions: server port, every migration checksum equal to
 *      the repository's migration.sql (sha256), the NOLOGIN table owner without members,
 *      ENABLE + FORCE RLS on exactly the protected set, no object owned by a test LOGIN
 *      role, a restricted non-owner fixture role (ADR-0030 §11 A1.2-A1.4).
 *   3. Close every probe connection.
 *   4. Take the EXCLUSIVE run lease (test/e2e-run-lease.ts), as the E2E lane does.
 *   5. Provide the fingerprint, run id and lease identity to the workers (the worker guard
 *      and execution fence in test/setup-e2e.ts check them).
 * Any failure throws before a gate file is collected.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { TestProject } from "vitest/node";
import {
  E2eTargetError,
  MIGRATION_CHECKSUM_SQL,
  MIGRATION_STATE_SQL,
  PG_IDENTITY_SQL,
  REDIS_MARKER_KEY,
  type GateBProbes,
  type MigrationChecksumRow,
  type PgIdentityRow,
  type RlsStateRow,
  rlsStateSql,
  validateGateA,
  verifyGateB,
} from "../e2e-target-guard";
import {
  FENCE_DRAIN_TRY_SQL,
  FENCE_DRAIN_UNLOCK_SQL,
  LEASE_HELD_SQL,
  LEASE_IDENTITY_SQL,
  LEASE_TRY_SQL,
  LEASE_UNLOCK_SQL,
  acquireRunLease,
  pinnedSessionUrl,
  type LeaseDriver,
} from "../e2e-run-lease";
// Re-uses the E2E lane's lease session name and its ProvidedContext declarations.
import { LEASE_APPLICATION_NAME } from "../e2e-global-setup";

const MIGRATIONS_DIR = path.resolve(__dirname, "../../prisma/migrations");

/** Repository migrations and the sha256 of each migration.sql (Prisma's applied checksum). */
export function repositoryMigrationChecksums(dir: string = MIGRATIONS_DIR): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir).filter((n) => statSync(path.join(dir, n)).isDirectory()).sort()) {
    const sql = readFileSync(path.join(dir, name, "migration.sql"));
    out.set(name, createHash("sha256").update(sql).digest("hex"));
  }
  return out;
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const gateA = validateGateA(process.env);
  if (gateA.profile.name !== "ci-rls" || !gateA.profile.rls) {
    throw new E2eTargetError("A", "WRONG_LANE", "the RLS verification lane runs only on profile ci-rls.");
  }
  const checksums = repositoryMigrationChecksums();

  const { PrismaClient } = await import("@prisma/client");
  const { default: Redis } = await import("ioredis");
  const appDb = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL as string } } });
  const fixDb = new PrismaClient({ datasources: { db: { url: process.env.E2E_FIXTURE_DATABASE_URL as string } } });
  const authnDb = new PrismaClient({ datasources: { db: { url: process.env.AUTHN_DATABASE_URL as string } } });
  const financeDb = new PrismaClient({ datasources: { db: { url: process.env.FINANCE_DATABASE_URL as string } } });
  const redis = new Redis(process.env.REDIS_URL as string, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });

  const identity = async (c: InstanceType<typeof PrismaClient>): Promise<PgIdentityRow> => {
    const rows = await c.$queryRawUnsafe<PgIdentityRow[]>(PG_IDENTITY_SQL);
    if (rows.length !== 1) throw new Error("identity row count");
    return rows[0];
  };
  const stateSql = rlsStateSql(gateA.profile);
  const probes: GateBProbes = {
    appIdentity: () => identity(appDb),
    fixtureIdentity: () => identity(fixDb),
    authnIdentity: () => identity(authnDb),
    financeIdentity: () => identity(financeDb),
    migrationState: async () => {
      const rows = await fixDb.$queryRawUnsafe<{ name: string; ok: boolean }[]>(MIGRATION_STATE_SQL);
      return { applied: rows.filter((r) => r.ok).map((r) => r.name), unfinished: rows.filter((r) => !r.ok).length };
    },
    redisIdentity: async () => {
      await redis.connect();
      const info = String(await redis.call("CLIENT", "INFO"));
      const m = /\bdb=(\d+)\b/.exec(info);
      return { marker: await redis.get(REDIS_MARKER_KEY), db: m ? Number(m[1]) : -1 };
    },
    migrationChecksums: () => fixDb.$queryRawUnsafe<MigrationChecksumRow[]>(MIGRATION_CHECKSUM_SQL),
    rlsState: async () => {
      const rows = await fixDb.$queryRawUnsafe<RlsStateRow[]>(stateSql);
      if (rows.length !== 1) throw new Error("rls state row count");
      return rows[0];
    },
  };

  try {
    const result = await verifyGateB(gateA, probes, [...checksums.keys()], checksums);
    console.info(
      `[rls-lane] Gate A+B (ci-rls) passed: db=${gateA.app.database} published-port=${gateA.app.port} ` +
        `server-port=${result.serverPort ?? "n/a"} migrations=${result.migrations} checksums=${checksums.size} ` +
        `owner=${gateA.profile.rls.ownerRole} forced-tables=${gateA.profile.rls.protectedTables.length}`,
    );
  } finally {
    await Promise.allSettled([appDb.$disconnect(), fixDb.$disconnect(), authnDb.$disconnect(), financeDb.$disconnect()]);
    redis.disconnect();
  }

  const leaseDb = new PrismaClient({
    datasources: { db: { url: pinnedSessionUrl(process.env.E2E_FIXTURE_DATABASE_URL as string, LEASE_APPLICATION_NAME) } },
  });
  const one = async (sql: string, col: string): Promise<boolean> =>
    Boolean((await leaseDb.$queryRawUnsafe<Record<string, boolean>[]>(sql))[0]?.[col]);
  const driver: LeaseDriver = {
    tryLock: () => one(LEASE_TRY_SQL, "ok"),
    stillHeld: () => one(LEASE_HELD_SQL, "held"),
    unlock: async () => {
      await one(LEASE_UNLOCK_SQL, "ok");
    },
    identity: async () => {
      const rows = await leaseDb.$queryRawUnsafe<{ pid: number; started: string }[]>(LEASE_IDENTITY_SQL);
      if (rows.length !== 1) throw new Error("lease identity row count");
      return { pid: Number(rows[0].pid), started: String(rows[0].started) };
    },
    drainTry: () => one(FENCE_DRAIN_TRY_SQL, "ok"),
    drainUnlock: async () => {
      await one(FENCE_DRAIN_UNLOCK_SQL, "ok");
    },
    close: () => leaseDb.$disconnect(),
  };
  const lease = await acquireRunLease(driver);
  console.info("[rls-lane] exclusive run lease acquired; worker drain fence clear.");

  project.provide("telvynE2eFingerprint", gateA.fingerprint);
  project.provide("telvynE2eRunId", `r${randomBytes(4).toString("hex")}`);
  project.provide("telvynE2eLease", lease.token);

  return async () => {
    await lease.release();
  };
}
