/**
 * Architecture test — trusted ledger-context minting boundary
 * (Phase 13-2B S7; ADR-0022 BA-09, Amendment 8 S7-R1).
 *
 * Source inspection of every production module under apps/api/src:
 *   - exactly ONE production module (financial-authorization.service.ts) uses
 *     createTrustedLedgerContext — any import form, alias or re-export counts;
 *   - nothing in production provides a test operation catalog;
 *   - the minting service and the posting service have no production caller
 *     (S7 is inert: no commercial posting caller exists).
 * The ESLint rule in eslint.config.mjs enforces the same import restriction.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { FINANCIAL_OPERATIONS } from "./financial-authorization.contract";

const SRC = join(__dirname, "..");

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...productionFiles(p));
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const files = productionFiles(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join("/"), text: readFileSync(p, "utf8") }));
const users = (needle: RegExp, except: string[] = []) => files.filter((f) => needle.test(f.text) && !except.includes(f.rel)).map((f) => f.rel);

describe("ledger-context minting boundary (BA-09)", () => {
  it("scans the real source tree", () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.rel === "billing/financial-authorization.service.ts")).toBe(true);
  });

  it("only FinancialAuthorizationService constructs trusted ledger contexts", () => {
    expect(users(/createTrustedLedgerContext/, ["billing/ledger-contract.ts"])).toEqual(["billing/financial-authorization.service.ts"]);
  });

  it("nothing re-exports the ledger contract module wholesale", () => {
    expect(users(/export\s+\*\s+from\s+["'][^"']*ledger-contract["']/)).toEqual([]);
  });

  it("no production module injects a test operation catalog", () => {
    expect(users(/provide:\s*FINANCIAL_OPERATION_CATALOG/)).toEqual([]);
  });

  it("the production operation catalog is empty (no BA-11 posting-matrix entry is approved)", () => {
    expect(FINANCIAL_OPERATIONS.size).toBe(0);
  });

  it("S7 is inert: no production caller mints a context or posts to the ledger", () => {
    expect(users(/\.mintLedgerContext\(/, ["billing/financial-authorization.service.ts"])).toEqual([]);
    expect(users(/\.postInTransaction\(|\.post\(\s*ctx/, ["billing/ledger-posting.service.ts"])).toEqual([]);
  });
});
