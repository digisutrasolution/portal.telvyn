/**
 * Step 13 RLS verification lane — fixed ids of the parent rows seeded by
 * scripts/db/rls-verification/ci-rls-fixtures.sql (keep both in sync), and the id
 * generator for the protected-table rows written by the fixture role in the gates.
 * Test-only; the lane runs only against the ephemeral ci-rls database.
 */
export const TENANT_P = "01960000-0000-7000-8000-000000000a00"; // PLATFORM, member USER_P
export const TENANT_A = "01960000-0000-7000-8000-000000000a01"; // CUSTOMER, member USER_A
export const TENANT_B = "01960000-0000-7000-8000-000000000a02"; // CUSTOMER
export const USER_P = "01960000-0000-7000-8000-000000000b00";
export const USER_A = "01960000-0000-7000-8000-000000000b01";
export const CARRIER = "01960000-0000-7000-8000-000000000c00";
/** A well-formed tenant id that exists nowhere. */
export const NO_SUCH_TENANT = "01960000-0000-7000-8000-000000000aff";

/** Deterministic row id: group (0..255) and sequence (0..65535) → a unique v7-shaped uuid. */
export function rowId(group: number, seq: number): string {
  const tail = (0xd0000000 + group * 0x10000 + seq).toString(16).padStart(12, "0");
  return `01960000-0000-7000-8000-${tail}`;
}
