import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import type { BillingAccountStatus, Currency, FinancialAuditDecision, Prisma } from "@prisma/client";
import type { RequestContext } from "@/common/request-context";
import type { TenantContext } from "@/authz/tenant-context";
import { AuditService } from "@/authz/audit.service";
import { PrismaService } from "@/infra/prisma.service";
import { financialReadErrorKind, financialReadHttpError } from "./financial-read.errors";
import {
  FINANCIAL_READ_STATEMENT_TIMEOUT_MS,
  pageOf,
  type BillingAccountDetailView,
  type BillingAccountTransitionView,
  type BillingAccountView,
  type FinancialAuditEventView,
  type LedgerAccountIdentityView,
  type ListFinancialAuditInput,
  type ListOwnBillingAccountsInput,
  type ListPlatformBillingAccountsInput,
  type ListTransitionsInput,
  type Page,
} from "./financial-read.contract";

export type ReadScope = "TENANT" | "PLATFORM";

export interface ReadCaller {
  ctx: TenantContext;
  req: RequestContext;
}

type AccountRow = {
  id: string;
  tenant_id: string;
  account_number: string;
  label: string;
  currency: Currency;
  mode: string;
  status: BillingAccountStatus;
  status_changed_at: Date;
  is_default: boolean;
  created_at: Date;
};
type LedgerRow = {
  id: string;
  code: string;
  currency: Currency;
  type: string;
  normal_balance: string;
  status: string;
  created_at: Date;
};
type TransitionRow = {
  found: boolean;
  id: string | null;
  from_status: BillingAccountStatus;
  to_status: BillingAccountStatus;
  reason_code: string;
  created_at: Date;
  actor_user_id: string | null;
  actor_tenant_id: string | null;
};
type AuditRow = {
  id: string;
  created_at: Date;
  operation: string;
  decision: FinancialAuditDecision;
  tenant_id: string;
  billing_account_id: string | null;
  actor_user_id: string;
  actor_tenant_id: string;
  permission: string | null;
  reason_code: string;
  before: unknown;
  after: unknown;
  details: unknown;
  correlation_id: string | null;
};

const iso = (d: Date) => new Date(d).toISOString();
const accountView = (r: AccountRow): BillingAccountView => ({
  id: r.id,
  tenantId: r.tenant_id,
  accountNumber: r.account_number,
  label: r.label,
  currency: r.currency,
  mode: r.mode,
  status: r.status,
  statusChangedAt: iso(r.status_changed_at),
  isDefault: r.is_default,
  createdAt: iso(r.created_at),
});

/**
 * Restricted financial metadata reads (Phase 13-2B S8; ADR-0022 BA-01 / BA-12,
 * Amendment 7).
 *
 * Every read is a call of a SECURITY DEFINER read function inside a READ ONLY
 * transaction with a 5 s statement timeout; the runtime role holds no table
 * privilege on any financial table. The function re-verifies the actor (active
 * MFA member holding the explicit, wildcard-excluded read key) and applies the
 * scope: TENANT = the caller's own tenant, PLATFORM = cross-tenant, only for a
 * member acting under the PLATFORM tenant. Unknown and out-of-scope ids are the
 * same 404. Platform reads are recorded in the operational audit log (BA-12).
 */
@Injectable()
export class FinancialReadService {
  private readonly logger = new Logger("FinancialRead");

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listAccounts(
    caller: ReadCaller,
    scope: ReadScope,
    q: ListOwnBillingAccountsInput | ListPlatformBillingAccountsInput,
  ): Promise<Page<BillingAccountView>> {
    const { ctx } = caller;
    const tenantFilter = "tenantId" in q ? (q.tenantId ?? null) : null;
    const rows = await this.read((tx) =>
      tx.$queryRaw<AccountRow[]>`
        SELECT * FROM billing.billing_account_read_list(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${tenantFilter}::uuid,
          ${q.status ?? null}::"BillingAccountStatus", ${q.currency ?? null}::"Currency",
          ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const page = pageOf(rows.map(accountView), q.limit);
    await this.auditPlatformRead(caller, scope, "billing_account.list_read", undefined, {
      tenantId: tenantFilter,
      status: q.status ?? null,
      currency: q.currency ?? null,
      returned: page.items.length,
    });
    return page;
  }

  async getAccount(caller: ReadCaller, scope: ReadScope, id: string): Promise<BillingAccountDetailView> {
    const { ctx } = caller;
    const [accounts, ledger] = await this.read(async (tx) => {
      const a = await tx.$queryRaw<AccountRow[]>`
        SELECT * FROM billing.billing_account_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${id}::uuid)`;
      const l = await tx.$queryRaw<LedgerRow[]>`
        SELECT * FROM billing.billing_account_ledger_accounts_read(${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${id}::uuid)`;
      return [a, l] as const;
    });
    const a = accounts[0];
    if (!a) {
      await this.auditPlatformRead(caller, scope, "billing_account.read", id, { found: false });
      throw new NotFoundException("Billing account not found");
    }
    const ledgerAccounts: LedgerAccountIdentityView[] = ledger.map((r) => ({
      id: r.id,
      code: r.code,
      currency: r.currency,
      type: r.type,
      normalBalance: r.normal_balance,
      status: r.status,
      createdAt: iso(r.created_at),
    }));
    await this.auditPlatformRead(caller, scope, "billing_account.read", id, { found: true, tenantId: a.tenant_id });
    return { ...accountView(a), ledgerAccounts };
  }

  async listTransitions(
    caller: ReadCaller,
    scope: ReadScope,
    id: string,
    q: ListTransitionsInput,
  ): Promise<Page<BillingAccountTransitionView>> {
    const { ctx } = caller;
    const rows = await this.read((tx) =>
      tx.$queryRaw<TransitionRow[]>`
        SELECT * FROM billing.billing_account_transitions_read(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${scope}, ${id}::uuid, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    if (rows.length === 1 && rows[0].found === false) {
      await this.auditPlatformRead(caller, scope, "billing_account.lifecycle_read", id, { found: false });
      throw new NotFoundException("Billing account not found");
    }
    const items: BillingAccountTransitionView[] = rows.map((r) => ({
      id: r.id as string,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      reasonCode: r.reason_code,
      createdAt: iso(r.created_at),
      ...(scope === "PLATFORM" ? { actorUserId: r.actor_user_id as string, actorTenantId: r.actor_tenant_id as string } : {}),
    }));
    const page = pageOf(items, q.limit);
    await this.auditPlatformRead(caller, scope, "billing_account.lifecycle_read", id, { returned: page.items.length });
    return page;
  }

  async listAuditEvents(caller: ReadCaller, q: ListFinancialAuditInput): Promise<Page<FinancialAuditEventView>> {
    const { ctx } = caller;
    const rows = await this.read((tx) =>
      tx.$queryRaw<AuditRow[]>`
        SELECT * FROM billing.financial_audit_read(
          ${ctx.userId}::uuid, ${ctx.tenantId}::uuid, ${q.tenantId ?? null}::uuid, ${q.billingAccountId ?? null}::uuid,
          ${q.operation ?? null}, ${q.decision ?? null}::"FinancialAuditDecision",
          ${q.from ?? null}::timestamptz, ${q.to ?? null}::timestamptz, ${q.cursor ?? null}::uuid, ${q.limit + 1}::int)`,
    );
    const items: FinancialAuditEventView[] = rows.map((r) => ({
      id: r.id,
      createdAt: iso(r.created_at),
      operation: r.operation,
      decision: r.decision,
      tenantId: r.tenant_id,
      billingAccountId: r.billing_account_id,
      actorUserId: r.actor_user_id,
      actorTenantId: r.actor_tenant_id,
      permission: r.permission,
      reasonCode: r.reason_code,
      before: r.before ?? null,
      after: r.after ?? null,
      details: r.details ?? null,
      correlationId: r.correlation_id,
    }));
    const page = pageOf(items, q.limit);
    await this.auditPlatformRead(caller, "PLATFORM", "financial_audit.read", undefined, {
      tenantId: q.tenantId ?? null,
      billingAccountId: q.billingAccountId ?? null,
      operation: q.operation ?? null,
      decision: q.decision ?? null,
      returned: page.items.length,
    });
    return page;
  }

  /**
   * READ ONLY transaction + statement timeout; maps authority / input / capacity errors
   * (financial-read.errors). `snapshot: true` (13-3D, ADR-0027 D8) runs the reads at
   * REPEATABLE READ, so every query inside `fn` sees one snapshot.
   */
  async read<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, opts: { snapshot?: boolean } = {}): Promise<T> {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
          await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${FINANCIAL_READ_STATEMENT_TIMEOUT_MS}`);
          return fn(tx);
        },
        {
          timeout: FINANCIAL_READ_STATEMENT_TIMEOUT_MS * 2,
          maxWait: 5_000,
          ...(opts.snapshot ? { isolationLevel: "RepeatableRead" as const } : {}),
        },
      );
    } catch (e) {
      const mapped = financialReadHttpError(e);
      if (mapped && mapped.getStatus() === 503) this.logger.warn(`financial read at capacity: ${financialReadErrorKind(e)}`);
      if (mapped) throw mapped;
      this.logger.error(`financial read failed: ${financialReadErrorKind(e)}`);
      throw e;
    }
  }

  /** BA-12: platform cross-tenant reads are audited (operational audit log). */
  async auditPlatformRead(
    caller: ReadCaller,
    scope: ReadScope,
    action: string,
    resourceId: string | undefined,
    metadata: Record<string, unknown>,
    resource = "billing_account",
  ) {
    if (scope !== "PLATFORM") return;
    await this.audit.log({ ctx: caller.ctx, req: caller.req, action, resource, resourceId, metadata });
  }
}
