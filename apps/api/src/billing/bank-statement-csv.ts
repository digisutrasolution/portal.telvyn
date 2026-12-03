import { createHash } from "node:crypto";
import { Currency } from "@prisma/client";
import { currencyMinorDigits } from "./prepaid-funding.contract";
import {
  ACCOUNT_IDENTIFIER_PATTERN,
  BANK_TRANSACTION_ID_PATTERN,
  CONTROL_CHARACTERS,
  STATEMENT_MAX_BYTES,
  STATEMENT_MAX_ROWS,
  isSafeReconText,
  normalizeReconText,
} from "./bank-reconciliation.contract";

/**
 * Strict bank-statement CSV parser (Phase 13-3E, ADR-0028 R3). Pure: bytes in, typed
 * rows or ONE precise refusal out. The database (billing.bank_recon_import) re-validates
 * every row, so this parser is a usability and defence-in-depth layer, not the authority.
 *
 *   - ≤ 1 MiB, strict UTF-8 (a leading BOM is tolerated), no NUL / control characters
 *     other than the CR / LF line breaks (so no tab anywhere);
 *   - the exact header row below, then 1–2,000 data rows of exactly 9 fields;
 *   - RFC 4180 quoting on one line only (`""` escapes a quote; no multi-line fields);
 *   - a cell starting with = + - @ is refused, never rewritten (formula injection);
 *   - amounts are positive decimals with at most the currency's minor digits, converted to
 *     integer micros with string arithmetic only (no float, no rounding);
 *   - one receiving account and one currency per file.
 */
export const STATEMENT_HEADER = [
  "bank_transaction_id",
  "receiving_account",
  "bank_reference",
  "booking_date",
  "value_date",
  "currency",
  "direction",
  "amount",
  "description",
] as const;

/** ≤ 10^9 major units = 10^15 micros (the money bound). */
const MAX_MICROS = 10n ** 15n;
const MICROS_PER_UNIT = 10n ** 6n;
const EARLIEST_DATE = "2000-01-01";

export interface StatementRow {
  bankTransactionId: string | null;
  accountIdentifier: string;
  bankReference: string;
  bookingDate: string;
  valueDate: string;
  currency: Currency;
  direction: "CREDIT" | "DEBIT";
  /** Positive integer micros as a decimal string. */
  amountMicros: string;
  description: string | null;
}

export interface StatementFileError {
  /** 1-based line of the file (the header is line 1); 0 = the file as a whole. */
  line: number;
  column: (typeof STATEMENT_HEADER)[number] | null;
  problem: string;
}

export type ParsedStatement =
  | { ok: true; contentSha256: string; rows: StatementRow[]; currency: Currency; accountIdentifier: string }
  | { ok: false; contentSha256: string; error: StatementFileError };

class FileRefusal extends Error {
  constructor(readonly detail: StatementFileError) {
    super(detail.problem);
  }
}
const refuse = (line: number, column: StatementFileError["column"], problem: string): never => {
  throw new FileRefusal({ line, column, problem });
};

/** Today's date (UTC) as YYYY-MM-DD; injectable for tests. */
export type Today = () => string;
const utcToday: Today = () => new Date().toISOString().slice(0, 10);

export function parseBankStatementCsv(bytes: Buffer, today: Today = utcToday): ParsedStatement {
  const contentSha256 = createHash("sha256").update(bytes).digest("hex");
  try {
    return { ok: true, contentSha256, ...parse(bytes, today()) };
  } catch (e) {
    if (e instanceof FileRefusal) return { ok: false, contentSha256, error: e.detail };
    throw e;
  }
}

function parse(bytes: Buffer, today: string): { rows: StatementRow[]; currency: Currency; accountIdentifier: string } {
  if (bytes.length === 0) refuse(0, null, "the file is empty");
  if (bytes.length > STATEMENT_MAX_BYTES) refuse(0, null, "the file is larger than 1 MiB");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return refuse(0, null, "the file is not valid UTF-8");
  }
  const lines = text.split(/\r\n|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  lines.forEach((l, i) => {
    if (CONTROL_CHARACTERS.test(l)) refuse(i + 1, null, "control or invisible formatting characters (including tabs and stray carriage returns) are not allowed");
  });
  if (lines.length === 0) refuse(0, null, "the file is empty");

  const header = splitLine(lines[0], 1);
  if (header.length !== STATEMENT_HEADER.length || header.some((h, i) => h !== STATEMENT_HEADER[i])) {
    refuse(1, null, `the header must be exactly: ${STATEMENT_HEADER.join(",")}`);
  }
  const dataLines = lines.slice(1);
  if (dataLines.length === 0) refuse(0, null, "the file has no data rows");
  if (dataLines.length > STATEMENT_MAX_ROWS) refuse(0, null, `the file has more than ${STATEMENT_MAX_ROWS} data rows`);

  const rows: StatementRow[] = [];
  let currency: Currency | null = null;
  let account: string | null = null;
  dataLines.forEach((raw, i) => {
    const line = i + 2;
    if (raw === "") refuse(line, null, "blank lines are not allowed");
    const cells = splitLine(raw, line);
    if (cells.length !== STATEMENT_HEADER.length) refuse(line, null, `expected ${STATEMENT_HEADER.length} fields, found ${cells.length}`);
    const v = cells.map((c) => c.trim());
    v.forEach((c, k) => {
      if (/^[=+\-@]/.test(c)) refuse(line, STATEMENT_HEADER[k], "a cell must not start with = + - @ (formula injection)");
    });
    const row = parseRow(v, line, today);
    if (currency !== null && row.currency !== currency) refuse(line, "currency", "a statement file holds one currency only");
    if (account !== null && row.accountIdentifier !== account) refuse(line, "receiving_account", "a statement file holds one receiving account only");
    currency = row.currency;
    account = row.accountIdentifier;
    rows.push(row);
  });
  return { rows, currency: currency as unknown as Currency, accountIdentifier: account as unknown as string };
}

/** RFC 4180 fields of ONE line (no multi-line quoted fields). */
export function splitLine(line: string, lineNo: number): string[] {
  const out: string[] = [];
  let i = 0;
  for (;;) {
    if (line[i] === '"') {
      let value = "";
      i += 1;
      for (;;) {
        if (i >= line.length) refuse(lineNo, null, "unterminated quoted field (multi-line fields are not supported)");
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += line[i];
        i += 1;
      }
      out.push(value);
      if (i === line.length) return out;
      if (line[i] !== ",") refuse(lineNo, null, "unexpected character after a closing quote");
      i += 1;
      if (out.length > STATEMENT_HEADER.length) refuse(lineNo, null, "too many fields");
    } else {
      const next = line.indexOf(",", i);
      const end = next === -1 ? line.length : next;
      const value = line.slice(i, end);
      if (value.includes('"')) refuse(lineNo, null, "a quote is allowed only around a whole field");
      out.push(value);
      if (next === -1) return out;
      i = next + 1;
      if (out.length > STATEMENT_HEADER.length) refuse(lineNo, null, "too many fields");
    }
  }
}

function parseRow(v: string[], line: number, today: string): StatementRow {
  const [txn, acct, ref, booking, valueDate, cur, dir, amount, desc] = v;
  if (txn !== "" && !BANK_TRANSACTION_ID_PATTERN.test(txn)) refuse(line, "bank_transaction_id", "1-64 of letters, digits and . _ : / -");
  const accountIdentifier = acct.replace(/[\s-]/g, "").toUpperCase();
  if (!ACCOUNT_IDENTIFIER_PATTERN.test(accountIdentifier)) refuse(line, "receiving_account", "8-34 letters and digits");
  if (!isSafeReconText(ref, 140) || normalizeReconText(ref) === "") {
    refuse(line, "bank_reference", "1-140 printable characters with at least one letter or digit");
  }
  checkDate(booking, line, "booking_date", today);
  checkDate(valueDate, line, "value_date", today);
  if (!Object.hasOwn(Currency, cur)) refuse(line, "currency", `one of ${Object.keys(Currency).join(", ")}`);
  const currency = cur as Currency;
  if (dir !== "CREDIT" && dir !== "DEBIT") refuse(line, "direction", "CREDIT or DEBIT");
  const amountMicros = decimalToMicros(amount, currencyMinorDigits(currency), line);
  if (desc !== "" && !isSafeReconText(desc, 140)) refuse(line, "description", "at most 140 printable characters");
  return {
    bankTransactionId: txn === "" ? null : txn,
    accountIdentifier,
    bankReference: ref,
    bookingDate: booking,
    valueDate,
    currency,
    direction: dir as "CREDIT" | "DEBIT",
    amountMicros,
    description: desc === "" ? null : desc,
  };
}

function checkDate(s: string, line: number, column: "booking_date" | "value_date", today: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) refuse(line, column, "a date as YYYY-MM-DD");
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) refuse(line, column, "not a real calendar date");
  if (s < EARLIEST_DATE) refuse(line, column, "dates before 2000-01-01 are not accepted");
  if (s > today) refuse(line, column, "dates in the future are not accepted");
}

/** Positive decimal (no sign, exponent, separator or space) → integer micros string. */
export function decimalToMicros(s: string, minorDigits: number, line: number): string {
  const m = /^(0|[1-9][0-9]{0,9})(?:\.([0-9]+))?$/.exec(s);
  if (!m) refuse(line, "amount", "a positive decimal such as 2500.00 (no sign, exponent, separators or spaces)");
  const [, whole, frac = ""] = m as RegExpExecArray;
  if (frac.length > minorDigits) refuse(line, "amount", `more decimal places than the currency allows (${minorDigits})`);
  const micros = BigInt(whole) * MICROS_PER_UNIT + (frac === "" ? 0n : BigInt(frac.padEnd(6, "0")));
  if (micros <= 0n) refuse(line, "amount", "the amount must be greater than zero");
  if (micros > MAX_MICROS) refuse(line, "amount", "the amount exceeds 1,000,000,000 currency units");
  return micros.toString();
}

/** A bank-declared balance (signed major-unit decimal, ≤ 6 fraction digits) → integer micros string. */
export function declaredBalanceToMicros(s: string): string {
  const neg = s.startsWith("-");
  const [whole, frac = ""] = (neg ? s.slice(1) : s).split(".");
  const micros = BigInt(whole) * MICROS_PER_UNIT + (frac === "" ? 0n : BigInt(frac.padEnd(6, "0")));
  return (neg ? -micros : micros).toString();
}
