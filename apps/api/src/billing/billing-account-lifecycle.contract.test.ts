import { describe, expect, it } from "vitest";
import {
  BILLING_ACCOUNT_LIFECYCLE_PERMISSIONS,
  edgePermission,
  LIFECYCLE_EDGES,
  LIFECYCLE_MAX_RETRIES,
  LIFECYCLE_RETRYABLE_SQLSTATES,
  LIFECYCLE_TX_TIMEOUT_MS,
  lifecycleBackoffMs,
  transitionFingerprint,
  TransitionAuditAfterSchema,
  TransitionAuditDetailsSchema,
  TransitionBillingAccountDto,
} from "./billing-account-lifecycle.contract";
import { sqlstateOf } from "./billing-account-lifecycle.service";

const ATT = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl"; // shape only (not a valid signature): the DTO checks the compact-JWS form
const STATUSES = ["ACTIVE", "SUSPENDED", "CLOSING", "CLOSED"] as const;
const UUID = "0193b6a0-0000-7000-8000-000000000001";

describe("transition matrix (S6-D4)", () => {
  it("allows exactly the six approved edges", () => {
    const allowed = STATUSES.flatMap((f) => STATUSES.filter((t) => edgePermission(f, t)).map((t) => `${f}->${t}`));
    expect(allowed.sort()).toEqual(
      [
        "ACTIVE->SUSPENDED",
        "SUSPENDED->ACTIVE",
        "ACTIVE->CLOSING",
        "SUSPENDED->CLOSING",
        "CLOSING->ACTIVE",
        "CLOSING->CLOSED",
      ].sort(),
    );
    expect(LIFECYCLE_EDGES).toHaveLength(6);
  });

  it("CLOSED is terminal and no self-edge exists", () => {
    for (const t of STATUSES) expect(edgePermission("CLOSED", t)).toBeNull();
    for (const s of STATUSES) expect(edgePermission(s, s)).toBeNull();
    expect(edgePermission("ACTIVE", "CLOSED")).toBeNull();
    expect(edgePermission("SUSPENDED", "CLOSED")).toBeNull();
    expect(edgePermission("CLOSING", "SUSPENDED")).toBeNull();
  });

  it("suspend covers only ACTIVE<->SUSPENDED; close covers every closure edge (S6-D3)", () => {
    expect(edgePermission("ACTIVE", "SUSPENDED")).toBe("billing.account.suspend");
    expect(edgePermission("SUSPENDED", "ACTIVE")).toBe("billing.account.suspend");
    for (const [f, t] of [
      ["ACTIVE", "CLOSING"],
      ["SUSPENDED", "CLOSING"],
      ["CLOSING", "ACTIVE"],
      ["CLOSING", "CLOSED"],
    ] as const)
      expect(edgePermission(f, t)).toBe("billing.account.close");
    expect([...BILLING_ACCOUNT_LIFECYCLE_PERMISSIONS]).toEqual(["billing.account.suspend", "billing.account.close"]);
  });
});

describe("locking / retry values (S6-D1)", () => {
  it("10 s transaction, 3 retries on lock/deadlock/serialization only", () => {
    expect(LIFECYCLE_TX_TIMEOUT_MS).toBe(10_000);
    expect(LIFECYCLE_MAX_RETRIES).toBe(3);
    expect([...LIFECYCLE_RETRYABLE_SQLSTATES].sort()).toEqual(["40001", "40P01", "55P03"]);
  });

  it("backoff is jittered in [25, 100] ms × retry", () => {
    expect(lifecycleBackoffMs(1, () => 0)).toBe(25);
    expect(lifecycleBackoffMs(1, () => 1)).toBe(100);
    expect(lifecycleBackoffMs(3, () => 0)).toBe(75);
    expect(lifecycleBackoffMs(3, () => 1)).toBe(300);
  });

  it("extracts SQLSTATEs from Prisma raw errors; P2034 is a serialization failure", () => {
    expect(sqlstateOf({ code: "P2010", meta: { code: "55P03" } })).toBe("55P03");
    expect(sqlstateOf({ code: "P2034" })).toBe("40001");
    expect(sqlstateOf({ code: "P2002" })).toBeUndefined();
    expect(sqlstateOf(new Error("x"))).toBeUndefined();
  });
});

describe("fingerprint", () => {
  const base = { actorUserId: UUID, actorTenantId: UUID, billingAccountId: UUID, toStatus: "SUSPENDED" as const, reasonCode: "NON_PAYMENT" };
  it("is versioned, deterministic and case-insensitive on ids", () => {
    const f = transitionFingerprint(base);
    expect(f).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(transitionFingerprint({ ...base, billingAccountId: UUID.toUpperCase() })).toBe(f);
  });
  it("changes with the target status, the reason or the account", () => {
    const f = transitionFingerprint(base);
    expect(transitionFingerprint({ ...base, toStatus: "CLOSING" })).not.toBe(f);
    expect(transitionFingerprint({ ...base, reasonCode: "FRAUD_SUSPECTED" })).not.toBe(f);
    expect(transitionFingerprint({ ...base, billingAccountId: "0193b6a0-0000-7000-8000-000000000002" })).not.toBe(f);
  });
});

describe("request and audit schemas", () => {
  it("the DTO is strict and needs an approved reason code and a uuid grant", () => {
    expect(TransitionBillingAccountDto.safeParse({ toStatus: "SUSPENDED", reasonCode: "NON_PAYMENT", stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(true);
    expect(TransitionBillingAccountDto.safeParse({ toStatus: "SUSPENDED", reasonCode: "WHATEVER", stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(false);
    expect(TransitionBillingAccountDto.safeParse({ toStatus: "SUSPENDED", reasonCode: "NON_PAYMENT" }).success).toBe(false);
    expect(TransitionBillingAccountDto.safeParse({ toStatus: "DELETED", reasonCode: "NON_PAYMENT", stepUpGrantId: UUID, stepUpAttestation: ATT }).success).toBe(false);
    expect(
      TransitionBillingAccountDto.safeParse({ toStatus: "SUSPENDED", reasonCode: "NON_PAYMENT", stepUpGrantId: UUID, stepUpAttestation: ATT, tenantId: UUID }).success,
    ).toBe(false);
  });
  it("audit metadata is strict", () => {
    expect(TransitionAuditAfterSchema.safeParse({ status: "SUSPENDED", accountNumber: "BA-2026-X", ip: "1.2.3.4" }).success).toBe(false);
    expect(TransitionAuditDetailsSchema.safeParse({ fingerprintVersion: "v1", transitionId: UUID }).success).toBe(true);
    expect(TransitionAuditDetailsSchema.safeParse({ fingerprintVersion: "v2", transitionId: UUID }).success).toBe(false);
  });
});
