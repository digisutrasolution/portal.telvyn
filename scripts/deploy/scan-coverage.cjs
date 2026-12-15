#!/usr/bin/env node
/*
 * Scanner-coverage report for the image evidence of .github/workflows/image-build-scan.yml (IMG-DL-001).
 *
 * Question it answers: is "0 HIGH / CRITICAL" a real removal of packages, or did the scanner stop
 * seeing them? For every image it reads the Trivy JSON (`trivy-<svc>.json`, ideally written with
 * --list-all-pkgs) and the CycloneDX SBOM (`image-<svc>.cdx.json`) and reports:
 *   - the OS Trivy detected (family / name; "none" means OS packages were NOT scanned at all);
 *   - per Trivy result target: class, type, detected package count, vulnerability count;
 *   - SBOM components by purl type (deb / npm / other) and the operating-system component;
 *   - whether the Node.js runtime itself appears as a component (purl or name), in either source;
 *   - optional `rootfs-<svc>.json` (trivy rootfs --list-all-pkgs over the exported image filesystem):
 *     the same counts, to see whether any analyzer picks up the node binary.
 * Read-only; no network; prints Markdown to stdout.
 *
 * Usage: node scripts/deploy/scan-coverage.cjs <evidence-dir> [label]
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const [dir, label = ""] = process.argv.slice(2);
if (!dir) {
  console.error("usage: scan-coverage.cjs <evidence-dir> [label]");
  process.exit(64);
}
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
// The Node.js runtime itself, not an npm package that happens to be called `node` (e.g. @types/node,
// whose CycloneDX name is "node" with purl pkg:npm/%40types/node@...).
const isNodeRuntime = (name, purl) =>
  !/^pkg:npm\//i.test(purl || "") &&
  (/^(node|nodejs|node\.js)$/i.test(name || "") || /^pkg:(generic|github|binary)\/(nodejs\/)?node(js)?@/i.test(purl || ""));

function trivySummary(doc) {
  if (!doc) return null;
  const os = doc.Metadata && doc.Metadata.OS ? `${doc.Metadata.OS.Family} ${doc.Metadata.OS.Name}` : "none";
  const results = (doc.Results || []).map((r) => {
    const pk = Array.isArray(r.Packages) ? r.Packages : null;
    return {
      target: r.Target,
      cls: r.Class,
      type: r.Type || "",
      packages: pk ? pk.length : "n/a",
      vulns: (r.Vulnerabilities || []).length,
      nodeRuntime: pk ? pk.filter((p) => isNodeRuntime(p.Name, p.Identifier && p.Identifier.PURL)).map((p) => `${p.Name}@${p.Version}`) : [],
    };
  });
  return { os, results };
}

function sbomSummary(doc) {
  if (!doc) return null;
  const comps = doc.components || [];
  const by = {};
  let osComp = "none";
  const nodeRuntime = [];
  for (const c of comps) {
    if (c.type === "operating-system") osComp = `${c.name} ${c.version || ""}`.trim();
    const t = c.purl ? c.purl.slice(4, c.purl.indexOf("/")) : `(${c.type || "no-purl"})`;
    by[t] = (by[t] || 0) + 1;
    if (isNodeRuntime(c.name, c.purl)) nodeRuntime.push(`${c.name}@${c.version}`);
  }
  return { total: comps.length, by, osComp, nodeRuntime };
}

const files = fs.readdirSync(dir);
const services = [...new Set(files.map((f) => (f.match(/^(?:trivy|image|rootfs)-([a-z]+)\.(?:json|cdx\.json)$/) || [])[1]).filter(Boolean))].sort();
const out = [];
out.push(`# Scanner coverage ${label}`.trim(), "", `Evidence directory: \`${path.basename(path.resolve(dir))}\``, "");
out.push("| Image | Trivy OS detected | SBOM total | SBOM by purl type | SBOM OS component | Node.js runtime as a component |");
out.push("|---|---|---:|---|---|---|");
const details = [];
for (const s of services) {
  const t = trivySummary(readJson(path.join(dir, `trivy-${s}.json`)));
  const b = sbomSummary(readJson(path.join(dir, `image-${s}.cdx.json`)));
  const rf = trivySummary(readJson(path.join(dir, `rootfs-${s}.json`)));
  const nodeHits = [...(b ? b.nodeRuntime : []), ...(t ? t.results.flatMap((r) => r.nodeRuntime) : [])];
  out.push(
    `| ${s} | ${t ? t.os : "(no trivy json)"} | ${b ? b.total : "-"} | ${b ? Object.entries(b.by).map(([k, v]) => `${k} ${v}`).join(", ") : "-"} | ${
      b ? b.osComp : "-"
    } | ${nodeHits.length ? [...new Set(nodeHits)].join(", ") : "**absent**"} |`,
  );
  for (const [kind, sum] of [["image", t], ["rootfs", rf]]) {
    if (!sum) continue;
    details.push(`### ${s} — trivy ${kind} (OS: ${sum.os})`, "", "| Target | Class | Type | Packages detected | Vulnerabilities | Node.js runtime package |", "|---|---|---|---:|---:|---|");
    for (const r of sum.results) details.push(`| ${r.target} | ${r.cls} | ${r.type} | ${r.packages} | ${r.vulns} | ${r.nodeRuntime.join(", ") || "-"} |`);
    details.push("");
  }
}
out.push("", ...details);
process.stdout.write(out.join("\n") + "\n");
