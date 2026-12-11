#!/usr/bin/env node
/*
 * Per-advisory comparison of two Trivy JSON image reports (WS-F, release gate R2 evidence).
 * Usage: node scripts/deploy/trivy-diff.cjs <previous.json> <current.json>
 * Prints: severity totals for each report, fixable HIGH/CRITICAL in each, and the advisories
 * (VulnerabilityID + package + installed version) that were REMOVED, ADDED or are still present
 * with a fix available. Exit 0 always (a report tool; the gate decision is made by the reader).
 */
"use strict";
const fs = require("node:fs");

function load(file) {
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  const out = new Map();
  for (const r of doc.Results || []) {
    for (const v of r.Vulnerabilities || []) {
      const key = `${v.VulnerabilityID} ${v.PkgName}@${v.InstalledVersion}`;
      out.set(key, { id: v.VulnerabilityID, pkg: v.PkgName, ver: v.InstalledVersion, sev: v.Severity, fixed: v.FixedVersion || "", cls: r.Class });
    }
  }
  return out;
}
const ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];
function totals(m) {
  const t = Object.fromEntries(ORDER.map((s) => [s, 0]));
  for (const v of m.values()) t[v.sev] = (t[v.sev] || 0) + 1;
  return ORDER.map((s) => `${s[0]}=${t[s]}`).join(" ");
}
const fixableHC = (m) => [...m.values()].filter((v) => v.fixed && (v.sev === "CRITICAL" || v.sev === "HIGH"));
const line = (v) => `  ${v.sev.padEnd(8)} ${v.id.padEnd(20)} ${v.pkg}@${v.ver}${v.fixed ? ` (fixed ${v.fixed})` : ""} [${v.cls}]`;
const sort = (a, b) => ORDER.indexOf(a.sev) - ORDER.indexOf(b.sev) || a.id.localeCompare(b.id);

const [prevFile, curFile] = process.argv.slice(2);
if (!prevFile || !curFile) { console.error("usage: trivy-diff.cjs <previous.json> <current.json>"); process.exit(2); }
const prev = load(prevFile), cur = load(curFile);
console.log(`previous: ${totals(prev)}  fixable C/H=${fixableHC(prev).length}`);
console.log(`current:  ${totals(cur)}  fixable C/H=${fixableHC(cur).length}`);
const removed = [...prev.keys()].filter((k) => !cur.has(k)).map((k) => prev.get(k)).sort(sort);
const added = [...cur.keys()].filter((k) => !prev.has(k)).map((k) => cur.get(k)).sort(sort);
console.log(`REMOVED (${removed.length}):`); removed.forEach((v) => console.log(line(v)));
console.log(`ADDED (${added.length}):`); added.forEach((v) => console.log(line(v)));
const still = fixableHC(cur).sort(sort);
console.log(`FIXABLE HIGH/CRITICAL STILL PRESENT (${still.length}):`); still.forEach((v) => console.log(line(v)));
