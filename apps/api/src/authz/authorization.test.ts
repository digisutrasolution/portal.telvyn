import { describe, expect, it } from "vitest";
import { grantCovers, isAuthorized, expandGrants } from "./authorization";

describe("grantCovers", () => {
  it("matches exact, resource-wildcard, and global grants", () => {
    expect(grantCovers("did.read", "did.read")).toBe(true);
    expect(grantCovers("did.*", "did.assign")).toBe(true);
    expect(grantCovers("*", "wallet.read")).toBe(true);
  });
  it("does not over-match", () => {
    expect(grantCovers("did.read", "did.assign")).toBe(false);
    expect(grantCovers("did.*", "wallet.read")).toBe(false);
    // A wildcard prefix must not leak across a resource boundary.
    expect(grantCovers("did.*", "didx.read")).toBe(false);
  });
});

describe("isAuthorized (deny-by-default)", () => {
  it("denies when grants are empty", () => {
    expect(isAuthorized([], ["did.read"])).toBe(false);
  });
  it("requires ALL required permissions", () => {
    expect(isAuthorized(["did.read"], ["did.read", "did.assign"])).toBe(false);
    expect(isAuthorized(["did.*"], ["did.read", "did.assign"])).toBe(true);
  });
  it("treats no-requirements as allowed", () => {
    expect(isAuthorized([], [])).toBe(true);
  });
});

describe("expandGrants", () => {
  it("expands wildcards to concrete catalog keys", () => {
    const expanded = expandGrants(["did.*"]);
    expect(expanded).toContain("did.read");
    expect(expanded).toContain("did.assign");
    expect(expanded).not.toContain("wallet.read");
  });
  it("expands the global grant to the full catalog", () => {
    expect(expandGrants(["*"]).length).toBeGreaterThan(5);
  });
});

// ---------------------------------------------------------------------------
// Phase 13-2B S1 — wildcard exclusion, MFA-for-finance and fail-closed
// assignment (ADR-0022 Amendment 5 BA-08; owner decisions G3/G4). No catalogued
// key is flagged yet (the first is named in S5), so these tests inject an
// excluded set — the production default is the catalog-derived set.
// ---------------------------------------------------------------------------
import {
  assertNoWildcardExcludedAssignment,
  effectivePermissions,
  WildcardExcludedAssignmentError,
} from "./authorization";

const FIN = "billing_account.provision"; // synthetic high-risk key (test catalog only)
const EXCL: ReadonlySet<string> = new Set([FIN]);
const CATALOG = ["billing_account.read", FIN, "did.read"];

describe("wildcard exclusion (BA-08)", () => {
  it("global and resource wildcards never cover a wildcard-excluded key", () => {
    expect(grantCovers("*", FIN, EXCL)).toBe(false);
    expect(grantCovers("billing_account.*", FIN, EXCL)).toBe(false);
    // ...while still covering the non-excluded siblings (no collateral denial)
    expect(grantCovers("billing_account.*", "billing_account.read", EXCL)).toBe(true);
    expect(grantCovers("*", "did.read", EXCL)).toBe(true);
  });
  it("only an exact, explicit grant satisfies a wildcard-excluded key", () => {
    expect(grantCovers(FIN, FIN, EXCL)).toBe(true);
    expect(isAuthorized(["*"], [FIN], EXCL)).toBe(false);
    expect(isAuthorized(["*", FIN], [FIN], EXCL)).toBe(true);
  });
  it("wildcard expansion (seed + runtime) never materializes a wildcard-excluded key", () => {
    expect(expandGrants(["*"], CATALOG, EXCL)).toEqual(["billing_account.read", "did.read"]);
    expect(expandGrants(["billing_account.*"], CATALOG, EXCL)).toEqual(["billing_account.read"]);
    expect(expandGrants([FIN], CATALOG, EXCL)).toEqual([FIN]); // explicit is kept (assignment is policed)
  });
  it("an unrelated prefix or near-miss key is not treated as excluded", () => {
    expect(grantCovers("*", "billing_account.provisionx", EXCL)).toBe(true);
  });
});

describe("MFA-for-finance (BA-08)", () => {
  it("drops wildcard-excluded keys from the effective set when MFA is not enabled", () => {
    expect([...effectivePermissions([FIN, "did.read"], false, EXCL)]).toEqual(["did.read"]);
  });
  it("keeps them when MFA is enabled; never affects ordinary keys", () => {
    expect([...effectivePermissions([FIN, "did.read"], true, EXCL)].sort()).toEqual(["billing_account.provision", "did.read"]);
    expect([...effectivePermissions(["did.read"], false, EXCL)]).toEqual(["did.read"]);
  });
  it("a non-MFA holder of an explicit high-risk grant is denied end-to-end", () => {
    expect(isAuthorized(effectivePermissions([FIN], false, EXCL), [FIN], EXCL)).toBe(false);
  });
});

describe("fail-closed assignment in S1 (owner decision G4)", () => {
  it("refuses any assignment conferring a wildcard-excluded key", () => {
    expect(() => assertNoWildcardExcludedAssignment(["did.read", FIN, FIN], EXCL)).toThrow(WildcardExcludedAssignmentError);
    let caught: unknown;
    try {
      assertNoWildcardExcludedAssignment([FIN, FIN], EXCL);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(WildcardExcludedAssignmentError);
    expect((caught as WildcardExcludedAssignmentError).keys).toEqual([FIN]); // de-duplicated
  });
  it("allows ordinary assignments (no regression for existing roles)", () => {
    expect(() => assertNoWildcardExcludedAssignment(["did.read", "member.manage"], EXCL)).not.toThrow();
    expect(() => assertNoWildcardExcludedAssignment([], EXCL)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Phase 13-3B (ADR-0024) — effective authority: protected `billing.*` keys come
// only from ACTIVE FinancialPermissionAssignments; role grants confer none.
// These tests use the PRODUCTION catalog (every billing.* key is excluded).
// ---------------------------------------------------------------------------
import { effectiveAuthority } from "./authorization";
import { WILDCARD_EXCLUDED_KEYS } from "./permission-catalog";
import { membershipAuthority, type MembershipAuthorityRow } from "./membership-authority";

const PROVISION = "billing.account.provision";
const GOV_APPROVE = "billing.governance.approve";

describe("effectiveAuthority (ADR-0024)", () => {
  it("ignores an explicit role grant of a billing key, with or without MFA", () => {
    expect(effectiveAuthority([PROVISION, "did.read"], [], true).has(PROVISION)).toBe(false);
    expect(effectiveAuthority([PROVISION], [], false).has(PROVISION)).toBe(false);
    expect(effectiveAuthority([GOV_APPROVE], [], true).has(GOV_APPROVE)).toBe(false);
    // the ordinary key on the same role is unaffected
    expect(effectiveAuthority([PROVISION, "did.read"], [], true).has("did.read")).toBe(true);
  });

  it("an assigned billing key is effective only with MFA", () => {
    expect(effectiveAuthority([], [PROVISION], true).has(PROVISION)).toBe(true);
    expect(effectiveAuthority([], [PROVISION], false).has(PROVISION)).toBe(false);
    expect(effectiveAuthority(["did.read"], [GOV_APPROVE], false)).toEqual(new Set(["did.read"]));
  });

  it("wildcards never expand to any billing key", () => {
    for (const grants of [["*"], ["billing.*"], ["billing.account.*"], ["billing.governance.*"]]) {
      const keys = effectiveAuthority(grants, [], true);
      for (const k of keys) expect(k.startsWith("billing.")).toBe(false);
      for (const k of WILDCARD_EXCLUDED_KEYS) expect(keys.has(k)).toBe(false);
    }
    expect(effectiveAuthority(["*"], [], true).has("did.read")).toBe(true);
  });

  it("ignores an assigned key that is not a catalogued protected financial key", () => {
    expect(effectiveAuthority([], ["did.read"], true).has("did.read")).toBe(false);
    expect(effectiveAuthority([], ["billing.unknown.key"], true).has("billing.unknown.key")).toBe(false);
    expect(effectiveAuthority([], ["*"], true).size).toBe(0);
  });

  it("assigned and role keys combine: assignment for finance, roles for everything else", () => {
    const keys = effectiveAuthority(["did.read", PROVISION], [PROVISION, GOV_APPROVE], true);
    expect([...keys].sort()).toEqual([GOV_APPROVE, PROVISION, "did.read"].sort());
  });
});

describe("membershipAuthority (TenantGuard / authorityOf derivation)", () => {
  const TENANT = "0193b6a0-0000-7000-8000-0000000000a1";
  const OTHER = "0193b6a0-0000-7000-8000-0000000000b2";
  const role = (keys: string[], o: { tenantId?: string | null; deletedAt?: Date | null } = {}) => ({
    role: { tenantId: o.tenantId ?? null, deletedAt: o.deletedAt ?? null, permissions: keys.map((key) => ({ permission: { key } })) },
  });
  const row = (o: Partial<Omit<MembershipAuthorityRow, "user">> & { user?: Partial<MembershipAuthorityRow["user"]> } = {}): MembershipAuthorityRow =>
    ({
      id: "0193b6a0-0000-7000-8000-0000000000c3",
      tenantId: TENANT,
      status: "ACTIVE",
      deletedAt: null,
      tenant: { type: "PLATFORM", status: "ACTIVE", deletedAt: null },
      roles: [role(["did.read"])],
      financialPermissionAssignments: [],
      ...o,
      user: { status: "ACTIVE", deletedAt: null, mfaEnabled: true, ...(o.user ?? {}) },
    }) as MembershipAuthorityRow;

  it("derives role keys plus assigned billing keys", () => {
    const keys = membershipAuthority(row({ financialPermissionAssignments: [{ permissionKey: PROVISION }] }));
    expect(keys && [...keys].sort()).toEqual([PROVISION, "did.read"].sort());
  });

  it("denies (null) an inactive or soft-deleted user, membership or tenant", () => {
    expect(membershipAuthority(null)).toBeNull();
    expect(membershipAuthority(row({ user: { status: "DISABLED" } }))).toBeNull();
    expect(membershipAuthority(row({ user: { deletedAt: new Date() } }))).toBeNull();
    expect(membershipAuthority(row({ status: "SUSPENDED" }))).toBeNull();
    expect(membershipAuthority(row({ deletedAt: new Date() }))).toBeNull();
    expect(membershipAuthority(row({ tenant: { type: "PLATFORM", status: "SUSPENDED", deletedAt: null } }))).toBeNull();
    expect(membershipAuthority(row({ tenant: { type: "PLATFORM", status: "ACTIVE", deletedAt: new Date() } }))).toBeNull();
  });

  it("ignores soft-deleted roles and roles of another tenant", () => {
    const keys = membershipAuthority(
      row({ roles: [role(["did.read"]), role(["member.manage"], { deletedAt: new Date() }), role(["audit.read"], { tenantId: OTHER }), role(["cdr.read"], { tenantId: TENANT })] }),
    );
    expect(keys && [...keys].sort()).toEqual(["cdr.read", "did.read"]);
  });

  it("an assigned billing key is dropped without MFA; a role-granted one never counts", () => {
    const keys = membershipAuthority(
      row({ user: { mfaEnabled: false }, roles: [role([PROVISION, "did.read"])], financialPermissionAssignments: [{ permissionKey: PROVISION }] }),
    );
    expect(keys && [...keys]).toEqual(["did.read"]);
  });
});
