import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * SHELL-MOBILE-OVERFLOW-001 regression guard.
 *
 * Root cause: Tailwind's `sr-only` is `position: absolute`. Inside a horizontal
 * scroller that is NOT itself positioned, such a span (e.g. the visually hidden
 * "Actions" column header in a wide table) is laid out against the initial
 * containing block instead of the scroller, so the scroller does not clip it and
 * it widens the whole document. At 375 px the shell then shows a blank strip to
 * the right on every page with a wide table (Reconciliation, Billing, …).
 *
 * jsdom has no layout engine, so this guard is static: every element whose class
 * list makes it a horizontal scroller (`overflow-x-auto` / `overflow-x-scroll` /
 * `overflow-auto` / `overflow-scroll`) must also be positioned (`relative`,
 * `absolute`, `fixed` or `sticky`), which makes it the containing block of its
 * absolutely positioned descendants.
 */
const SRC = path.resolve(__dirname, "../..");
const SCROLLER = /(^|\s)(overflow-x-(auto|scroll)|overflow-(auto|scroll))(\s|$)/;
const POSITIONED = /(^|\s)(relative|absolute|fixed|sticky)(\s|$)/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [full] : [];
  });
}

function classLiterals(source: string): string[] {
  return [...source.matchAll(/className="([^"]*)"/g)].map((m) => m[1]);
}

describe("horizontal scrollers contain their absolutely positioned descendants", () => {
  const files = sourceFiles(SRC);

  it("scans the web source tree", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("every horizontal scroller is positioned (no sr-only escape widening the page)", () => {
    const offenders: string[] = [];
    for (const file of files) {
      for (const cls of classLiterals(readFileSync(file, "utf8"))) {
        if (SCROLLER.test(cls) && !POSITIONED.test(cls)) {
          offenders.push(`${path.relative(SRC, file)}: "${cls}"`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
