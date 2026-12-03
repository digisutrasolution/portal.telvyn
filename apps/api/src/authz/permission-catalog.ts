/**
 * The permission + group + system-role catalog. This is the single source of
 * truth seeded into the DB (see prisma seed). Permissions are `resource.action`.
 * Adding a route's required permission here (and asserting coverage in tests)
 * is how we keep authorization deny-by-default and drift-free.
 */

export interface PermissionDef {
  key: string;
  resource: string;
  action: string;
  description: string;
  group: string;
  /**
   * High-risk financial authority (ADR-0022 Amendment 5 BA-08): never covered
   * by `*` or `x.*`, effective only with MFA enabled, and not assignable until
   * the governed assignment path exists (S1 fails closed). First key:
   * `billing.account.provision` (S5); then `billing.account.suspend` /
   * `billing.account.close` (S6); the read keys `billing.account.read`,
   * `billing.lifecycle.read` and `billing.audit.read` (S8).
   */
  wildcardExcluded?: true;
}

export interface PermissionGroupDef {
  key: string;
  name: string;
  description: string;
}

export interface SystemRoleDef {
  key: string;
  name: string;
  description: string;
  /** Permission keys or wildcards (e.g. "did.*", "*"). */
  permissions: string[];
}

export const PERMISSION_GROUPS: PermissionGroupDef[] = [
  { key: "tenant", name: "Tenant", description: "Tenant configuration and lifecycle" },
  { key: "iam", name: "Access management", description: "Users, memberships, roles" },
  { key: "numbers", name: "Numbers", description: "DID inventory & routing" },
  { key: "billing", name: "Billing", description: "Wallet, invoices, ledger" },
  { key: "audit", name: "Audit", description: "Audit and security trails" },
  { key: "telecom", name: "Telecom", description: "Engines, nodes, carriers, trunks, routing, health" },
  { key: "fraud", name: "Fraud", description: "Fraud & abuse controls" },
];

export const PERMISSIONS: PermissionDef[] = [
  // tenant
  { key: "tenant.read", resource: "tenant", action: "read", description: "View tenant settings", group: "tenant" },
  { key: "tenant.manage", resource: "tenant", action: "manage", description: "Update tenant settings", group: "tenant" },
  // iam
  { key: "member.read", resource: "member", action: "read", description: "View members", group: "iam" },
  { key: "member.invite", resource: "member", action: "invite", description: "Invite members", group: "iam" },
  { key: "member.manage", resource: "member", action: "manage", description: "Update/remove members & their roles", group: "iam" },
  { key: "role.read", resource: "role", action: "read", description: "View roles", group: "iam" },
  { key: "role.manage", resource: "role", action: "manage", description: "Create/update/delete custom roles", group: "iam" },
  // numbers (used by later phases; declared now so roles are stable)
  { key: "did.read", resource: "did", action: "read", description: "View DID inventory", group: "numbers" },
  { key: "did.assign", resource: "did", action: "assign", description: "Assign/release DIDs", group: "numbers" },
  { key: "did.manage", resource: "did", action: "manage", description: "Manage DID lifecycle & routing", group: "numbers" },
  // billing (declared for role stability). `wallet.credit` was RETIRED in Phase
  // 13-2B S1 (ADR-0022 Amendment 5 BA-08): it is removed from the catalog and its
  // stored row/grants are deleted by migration 20261127090000_financial_authz_foundation.
  // Must never be re-added — financial write authority uses wildcard-excluded keys.
  { key: "wallet.read", resource: "wallet", action: "read", description: "View balances", group: "billing" },
  // CDRs / usage are billing-adjacent; declared now (routes land in Phase 14) so
  // roles are stable and the frontend gates on cdr.read, not wallet.read.
  { key: "cdr.read", resource: "cdr", action: "read", description: "View call detail records (CDRs)", group: "billing" },
  // Phase 13-2B S5 (owner decision O4): open a zero-balance PREPAID BillingAccount for a
  // customer/reseller tenant. PLATFORM-only (route + database function), wildcard-excluded,
  // effective only with MFA, never auto-granted to any system role and never assignable
  // through member/role management (G4) — explicit assignment only.
  {
    key: "billing.account.provision",
    resource: "billing.account",
    action: "provision",
    description: "Provision PREPAID billing accounts for customer tenants (platform only)",
    group: "billing",
    wildcardExcluded: true,
  },
  // S6 lifecycle (ADR-0022 Amendment 6, S6-D3): platform only, MFA-only, explicit
  // assignment only; a fresh step-up grant on every transition.
  {
    key: "billing.account.suspend",
    resource: "billing.account",
    action: "suspend",
    description: "Suspend or unsuspend billing accounts (platform only)",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.account.close",
    resource: "billing.account",
    action: "close",
    description: "Start, cancel or complete billing-account closure (platform only)",
    group: "billing",
    wildcardExcluded: true,
  },
  // S8 restricted financial metadata reads (ADR-0022 BA-12, Amendment 7): explicit
  // assignment only — never via `*`/`billing.*`, MFA-only, assigned to no system role.
  {
    key: "billing.account.read",
    resource: "billing.account",
    action: "read",
    description: "View billing-account metadata and linked ledger-account identities (no balances)",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.lifecycle.read",
    resource: "billing.lifecycle",
    action: "read",
    description: "View billing-account lifecycle history",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.audit.read",
    resource: "billing.audit",
    action: "read",
    description: "View the financial audit trail (platform only)",
    group: "billing",
    wildcardExcluded: true,
  },
  // Phase 13-3B financial permission governance (ADR-0024). Delegation authority
  // is separate from every operational billing key; these keys are OWNER_ONLY in
  // FinancialPermissionPolicy (granted by scripts/db/fin-gov-bootstrap.sql only).
  {
    key: "billing.governance.request",
    resource: "billing.governance",
    action: "request",
    description: "Submit or cancel a financial-permission request (maker)",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.governance.approve",
    resource: "billing.governance",
    action: "approve",
    description: "Approve or reject another member's financial-permission request (checker)",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.governance.revoke",
    resource: "billing.governance",
    action: "revoke",
    description: "Revoke an effective financial-permission assignment immediately",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.governance.read",
    resource: "billing.governance",
    action: "read",
    description: "View financial-permission requests, assignments and governance history",
    group: "billing",
    wildcardExcluded: true,
  },
  // Phase 13-3C (ADR-0026): record and approve MANUALLY VERIFIED bank-transfer funding of a
  // PREPAID account (maker-checker, two different holders). Platform only, governed
  // (maker-checker assignment), wildcard-excluded, MFA-only, assigned to no system role.
  {
    key: "billing.funding.manual",
    resource: "billing.funding",
    action: "manual",
    description: "Record or approve manually verified bank-transfer funding of prepaid accounts (platform only)",
    group: "billing",
    wildcardExcluded: true,
  },
  // Phase 13-3D (ADR-0027): balances, transaction history and on-demand statements derived
  // from the ledger. Separate from billing.account.read ("no balances"). Governed,
  // wildcard-excluded, MFA-only, assigned to no system role.
  {
    key: "billing.balance.read",
    resource: "billing.balance",
    action: "read",
    description: "View ledger-derived balances, transaction history and on-demand statements",
    group: "billing",
    wildcardExcluded: true,
  },
  // Phase 13-3E (ADR-0028 R8): bank reconciliation and financial exception management.
  // PLATFORM only, governed (maker-checker assignment), wildcard-excluded, MFA-only,
  // assigned to no system role. Proposing and approving are separate keys.
  {
    key: "billing.recon.read",
    resource: "billing.recon",
    action: "read",
    description: "View bank statements, reconciliation matches, exceptions and summaries (platform only)",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.recon.import",
    resource: "billing.recon",
    action: "import",
    description: "Preview and import bank statement files (platform only)",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.recon.propose",
    resource: "billing.recon",
    action: "propose",
    description: "Propose receiving accounts, matches, reopenings and exception resolutions (maker)",
    group: "billing",
    wildcardExcluded: true,
  },
  {
    key: "billing.recon.approve",
    resource: "billing.recon",
    action: "approve",
    description: "Approve or reject another member's reconciliation proposal (checker)",
    group: "billing",
    wildcardExcluded: true,
  },
  // audit
  { key: "audit.read", resource: "audit", action: "read", description: "View the tenant audit log", group: "audit" },
  // telecom control plane (Phase 12). Platform infra = telecom.read/telecom.manage
  // (mutations further gated to PLATFORM tenants); tenant resources = carrier/sip_trunk/routing.
  { key: "telecom.read", resource: "telecom", action: "read", description: "View telecom engines, nodes & regions", group: "telecom" },
  { key: "telecom.manage", resource: "telecom", action: "manage", description: "Manage platform telecom engines, nodes & regions", group: "telecom" },
  { key: "telecom.health.read", resource: "telecom.health", action: "read", description: "View telecom health & heartbeats", group: "telecom" },
  { key: "carrier.read", resource: "carrier", action: "read", description: "View carriers", group: "telecom" },
  { key: "carrier.create", resource: "carrier", action: "create", description: "Create carriers", group: "telecom" },
  { key: "carrier.update", resource: "carrier", action: "update", description: "Update carriers", group: "telecom" },
  { key: "carrier.delete", resource: "carrier", action: "delete", description: "Delete carriers", group: "telecom" },
  { key: "sip_trunk.read", resource: "sip_trunk", action: "read", description: "View SIP trunks", group: "telecom" },
  { key: "sip_trunk.create", resource: "sip_trunk", action: "create", description: "Create SIP trunks", group: "telecom" },
  { key: "sip_trunk.update", resource: "sip_trunk", action: "update", description: "Update SIP trunks", group: "telecom" },
  { key: "sip_trunk.delete", resource: "sip_trunk", action: "delete", description: "Delete SIP trunks", group: "telecom" },
  { key: "routing.read", resource: "routing", action: "read", description: "View routing profiles", group: "telecom" },
  { key: "routing.manage", resource: "routing", action: "manage", description: "Manage routing profiles & rules", group: "telecom" },
  // fraud control plane (Phase 12R, ADR-0021). Foundation slice: read-only
  // access to the tenant's own fraud events. Enforcement permissions
  // (fraud.policy.manage, fraud.killswitch, platform read_all) land with their
  // slices — declared there, never as a `fraud.*` wildcard, so no escalation.
  { key: "fraud.events.read", resource: "fraud.events", action: "read", description: "View fraud events", group: "fraud" },
  // fraud policy authoring (Phase 12R-2a). Declarative config only — no
  // enforcement. `read` is oversight; `manage` creates/updates/deletes limits.
  { key: "fraud.policy.read", resource: "fraud.policy", action: "read", description: "View fraud policy (spend limits)", group: "fraud" },
  { key: "fraud.policy.manage", resource: "fraud.policy", action: "manage", description: "Manage fraud policy (spend limits)", group: "fraud" },
  // Emergency kill-switch (Phase 12R-3) — higher-stakes than policy authoring, so
  // its own permission (not fraud.policy.manage). GLOBAL scope additionally needs
  // the platform tenant (PlatformGuard).
  { key: "fraud.killswitch.manage", resource: "fraud.killswitch", action: "manage", description: "Activate / deactivate the fraud kill-switch", group: "fraud" },
  // Enforcing call authorization (Phase 12R-8) — the ENFORCING hook that commits
  // reservations/counters on ALLOW. A distinct, non-wildcard permission for the
  // tenant's trusted call-origination identity (the real SBC/engine identity is
  // wired behind the delivery model). Not a read/oversight perm — never auditor.
  { key: "fraud.call.authorize", resource: "fraud.call", action: "authorize", description: "Authorize live calls (enforcing fraud gate)", group: "fraud" },
  // Fraud maintenance sweep (Phase 12R-9) — PLATFORM-only system reconcile that
  // returns resources leaked by unfinalized calls. Additionally gated by
  // PlatformGuard; an external scheduler with a platform identity runs it.
  { key: "fraud.maintenance.run", resource: "fraud.maintenance", action: "run", description: "Run fraud maintenance sweeps (platform)", group: "fraud" },
];

export const SYSTEM_ROLES: SystemRoleDef[] = [
  {
    key: "owner",
    name: "Owner",
    description: "Full control of the tenant",
    permissions: ["*"],
  },
  {
    key: "admin",
    name: "Administrator",
    description: "Manage access, numbers, carriers, trunks, routing, and settings",
    permissions: [
      "tenant.*", "member.*", "role.*", "did.*", "audit.read",
      "carrier.*", "sip_trunk.*", "routing.*", "telecom.read", "telecom.health.read",
      // Explicit (not fraud.*) — events read + policy authoring + kill-switch +
      // call authorization; each enforcement perm is granted explicitly, never by wildcard.
      "fraud.events.read", "fraud.policy.read", "fraud.policy.manage", "fraud.killswitch.manage", "fraud.call.authorize", "fraud.maintenance.run",
    ],
  },
  {
    key: "operator",
    name: "Operator",
    description: "Operate numbers and connectivity, view billing & health",
    permissions: [
      "tenant.read", "member.read", "did.read", "did.assign", "wallet.read", "cdr.read",
      "carrier.read", "sip_trunk.read", "routing.read", "telecom.read", "telecom.health.read",
    ],
  },
  {
    key: "auditor",
    name: "Auditor",
    description: "Read-only across the tenant",
    permissions: [
      "tenant.read", "member.read", "role.read", "did.read", "wallet.read", "cdr.read", "audit.read",
      "carrier.read", "sip_trunk.read", "routing.read", "telecom.read", "telecom.health.read",
      "fraud.events.read", "fraud.policy.read",
    ],
  },
];

/** All permission keys — used to expand wildcards at seed/eval time. */
export const ALL_PERMISSION_KEYS: string[] = PERMISSIONS.map((p) => p.key);

/** Keys retired from the catalog — must never reappear (guarded by tests). */
export const RETIRED_PERMISSION_KEYS: readonly string[] = ["wallet.credit"];

/** Wildcard-excluded (high-risk financial) keys, derived from the catalog flag. */
export const WILDCARD_EXCLUDED_KEYS: ReadonlySet<string> = new Set(
  PERMISSIONS.filter((p) => p.wildcardExcluded).map((p) => p.key),
);
