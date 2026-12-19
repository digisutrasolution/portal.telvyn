#!/usr/bin/env node
/*
 * NODE-SBOM-001 — Node.js runtime SBOM component + advisory match for the image evidence of
 * .github/workflows/image-build-scan.yml (IMG-DL-001, docs/deploy/IMAGE_REVIEW.md §4 and §11 A6).
 *
 * Gap it closes: Trivy reports Debian packages and the npm tree, but not the Node.js runtime binary
 * (`/nodejs/bin/node` from the official nodejs.org tarball) nor the OpenSSL statically linked into it.
 * This script writes that runtime as explicit SBOM components and matches its release against the
 * Node.js project's own security data.
 *
 * Inputs (all in <evidence-dir>; every network-sourced file is optional — a missing or unparsable file
 * gives UNAVAILABLE, never a guess):
 *   node-runtime-<svc>.json   `process.versions` / `process.release` / execPath / binary sha256, captured
 *                             from each built image by the workflow (no app code runs).
 *   nodejs-dist-index.json    https://nodejs.org/dist/index.json (release list: date, lts, security flag)
 *   nodejs-schedule.json      https://raw.githubusercontent.com/nodejs/Release/main/schedule.json
 *   nodejs-core-vulns.json    https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json
 *   nodejs-SHASUMS256.txt     https://nodejs.org/dist/v<version>/SHASUMS256.txt (official tarball digests)
 *
 * Outputs: <evidence-dir>/node-runtime.cdx.json (CycloneDX 1.5) and Markdown on stdout.
 * Verdicts (info; the workflow does not gate on them):
 *   runtime_parity      SAME (all images run one release) | DIFFERS
 *   known_advisories    NONE | <n> (security-wg entries whose `vulnerable` range matches and `patched` does not)
 *   security_release    CURRENT | NEWER_SECURITY_RELEASE (a later release on the same major has security=true)
 *   lifecycle           <phase> until <end> | EOL
 * The security-wg database lags the release blog (observed 2026-12-19: the December 2026 release is not in
 * it yet), so `security_release` from the dist index is the primary signal and both are reported.
 *
 * Read-only; no network; no dependencies. Usage: node scripts/deploy/node-runtime-sbom.cjs <evidence-dir> [label] [now-iso]
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const [dir, label = "", nowArg] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node-runtime-sbom.cjs <evidence-dir> [label] [now-iso]");
  process.exit(64);
}
const now = nowArg ? new Date(nowArg) : new Date();
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, p), "utf8"));
  } catch {
    return null;
  }
};
const readText = (p) => {
  try {
    return fs.readFileSync(path.join(dir, p), "utf8");
  } catch {
    return null;
  }
};

// ---- minimal semver range evaluation (the forms used by nodejs/security-wg vuln/core) ----------------
// Supported: `||` alternatives; space-separated AND; `N`, `N.x`, `N.N.x`, `N.N.N`, `^N.N.N`, `>=`, `<=`,
// `>`, `<` (an operator may be separated from its version by spaces). Anything else → null (unknown).
const parseV = (s) => {
  const m = /^v?(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/.exec(s);
  if (!m) return null;
  return [m[1], m[2], m[3]].map((p) => (p === undefined || p === "x" ? null : Number(p)));
};
const cmp = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
};
const fill = (p) => p.map((n) => (n === null ? 0 : n));
function comparator(tok, v) {
  const m = /^(\^|>=|<=|>|<)?(.+)$/.exec(tok);
  const op = m[1] || "";
  const p = parseV(m[2]);
  if (!p) return null;
  const lo = fill(p);
  if (op === "^") return cmp(v, lo) >= 0 && v[0] === lo[0];
  if (op === ">=") return cmp(v, lo) >= 0;
  if (op === ">") return cmp(v, lo) > 0;
  if (op === "<") return cmp(v, lo) < 0;
  if (op === "<=") return cmp(v, lo) <= 0;
  // bare version or wildcard: every specified part must match
  return p.every((n, i) => n === null || n === v[i]);
}
function satisfies(range, v) {
  if (range === undefined || range === null || String(range).trim() === "") return null;
  let unknown = false;
  const anyOf = String(range)
    .split("||")
    .map((alt) => {
      const toks = alt.replace(/(>=|<=|>|<|\^)\s+/g, "$1").trim().split(/\s+/).filter(Boolean);
      if (!toks.length) return null;
      const r = toks.map((t) => comparator(t, v));
      if (r.includes(null)) {
        unknown = true;
        return false;
      }
      return r.every(Boolean);
    });
  if (anyOf.some((x) => x === true)) return true;
  return unknown ? null : false;
}

// ---- runtime facts captured from the images --------------------------------------------------------
const services = ["api", "authn", "finance", "web"];
const runtimes = services
  .map((s) => ({ svc: s, doc: readJson(`node-runtime-${s}.json`) }))
  .filter((r) => r.doc && r.doc.versions && r.doc.versions.node);
const out = [];
const p = (s = "") => out.push(s);
p(`# Node.js runtime SBOM + advisory match (NODE-SBOM-001)${label ? ` — ${label}` : ""}`);
p();
p(`Generated ${now.toISOString()}. Info only: the image workflow does not gate on these verdicts.`);
p();
if (!runtimes.length) {
  p("runtime_capture=UNAVAILABLE (no node-runtime-<svc>.json)");
  process.stdout.write(out.join("\n") + "\n");
  process.exit(0);
}
p("| Image | node | openssl | release | execPath | node binary sha256 |");
p("|---|---|---|---|---|---|");
for (const r of runtimes) {
  const d = r.doc;
  p(`| telvyn-${r.svc} | ${d.versions.node} | ${d.versions.openssl || "?"} | ${d.release?.name || "?"}${d.release?.lts ? ` (LTS ${d.release.lts})` : ""} | ${d.execPath || "?"} | \`${d.binarySha256 || "UNAVAILABLE"}\` |`);
}
p();
const nodeVersions = [...new Set(runtimes.map((r) => r.doc.versions.node))];
const sslVersions = [...new Set(runtimes.map((r) => r.doc.versions.openssl).filter(Boolean))];
const bins = [...new Set(runtimes.map((r) => r.doc.binarySha256).filter(Boolean))];
p(`runtime_parity=${nodeVersions.length === 1 && bins.length <= 1 ? "SAME" : "DIFFERS"} (node ${nodeVersions.join(", ")}; ${bins.length} distinct binary digest(s))`);
const version = nodeVersions[0].replace(/^v/, "");
const v = fill(parseV(version) || [0, 0, 0]);
const major = v[0];

// ---- official tarball digest (record only: the image holds the extracted binary, not the tarball) ----
const shasums = readText("nodejs-SHASUMS256.txt");
const tarLine = shasums && shasums.split(/\r?\n/).find((l) => l.endsWith(`node-v${version}-linux-x64.tar.gz`));
const tarSha = tarLine ? tarLine.split(/\s+/)[0] : null;
p(`official_tarball=${tarSha ? `node-v${version}-linux-x64.tar.gz sha256 ${tarSha} (nodejs.org SHASUMS256.txt)` : "UNAVAILABLE"}`);

// ---- release list: is there a later security release on this major? ---------------------------------
const index = readJson("nodejs-dist-index.json");
let securityRelease = "UNAVAILABLE";
const ours = Array.isArray(index) ? index.find((r) => r.version === `v${version}`) : null;
if (Array.isArray(index)) {
  const later = index.filter((r) => {
    const pv = parseV(r.version);
    return pv && pv[0] === major && cmp(fill(pv), v) > 0;
  });
  const laterSec = later.filter((r) => r.security);
  securityRelease = laterSec.length
    ? `NEWER_SECURITY_RELEASE (${laterSec.map((r) => `${r.version} ${r.date}`).join(", ")})`
    : `CURRENT (${later.length ? `newer non-security: ${later.map((r) => r.version).join(", ")}` : `v${version} is the latest v${major} release`})`;
  p(`release_record=${ours ? `v${version} date=${ours.date} lts=${ours.lts || "no"} security=${ours.security} openssl=${ours.openssl} npm=${ours.npm} v8=${ours.v8}` : `NOT_FOUND in dist index`}`);
  if (ours && sslVersions.length && ours.openssl && !sslVersions.includes(ours.openssl)) {
    p(`::warning:: bundled OpenSSL ${sslVersions.join(",")} differs from the release record ${ours.openssl}`);
  }
}
p(`security_release=${securityRelease}`);

// ---- lifecycle ------------------------------------------------------------------------------------
const sched = readJson("nodejs-schedule.json");
let lifecycle = "UNAVAILABLE";
const line = sched && sched[`v${major}`];
if (line) {
  const t = (d) => (d ? new Date(`${d}T00:00:00Z`) : null);
  const phase =
    now >= t(line.end) ? "EOL"
      : line.maintenance && now >= t(line.maintenance) ? "Maintenance LTS"
        : line.lts && now >= t(line.lts) ? "Active LTS"
          : "Current";
  const days = Math.ceil((t(line.end) - now) / 86400000);
  lifecycle = phase === "EOL" ? `EOL since ${line.end}` : `${phase}${line.codename ? ` (${line.codename})` : ""} until ${line.end} (${days} days)`;
}
p(`lifecycle=${lifecycle}`);

// ---- security-wg advisories -----------------------------------------------------------------------
const vulns = readJson("nodejs-core-vulns.json");
const matched = [];
const undetermined = [];
let advisories = "UNAVAILABLE";
if (vulns && typeof vulns === "object") {
  for (const [id, e] of Object.entries(vulns)) {
    const vul = satisfies(e.vulnerable, v);
    if (vul === false) continue;
    const pat = e.patched ? satisfies(e.patched, v) : false;
    if (vul === true && pat === false) matched.push([id, e]);
    else if (vul === null || pat === null) undetermined.push(id);
  }
  advisories = matched.length ? String(matched.length) : "NONE";
  p(`known_advisories=${advisories} (nodejs/security-wg vuln/core: ${Object.keys(vulns).length} entries; undetermined ranges: ${undetermined.length ? undetermined.join(",") : "none"})`);
  for (const [id, e] of matched) {
    p(`  - #${id} ${(e.cve || []).join(",")} ${e.severity || "?"} vulnerable="${e.vulnerable}" patched="${e.patched || "none"}" ${e.ref || ""}`);
  }
} else {
  p("known_advisories=UNAVAILABLE");
}

// ---- CycloneDX 1.5 -------------------------------------------------------------------------------
const nodeRef = `pkg:generic/nodejs@${version}?download_url=https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.gz`;
const props = (o) => Object.entries(o).filter(([, x]) => x !== undefined && x !== null && x !== "").map(([name, value]) => ({ name, value: String(value) }));
const bom = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  version: 1,
  metadata: {
    timestamp: now.toISOString(),
    tools: { components: [{ type: "application", name: "telvyn node-runtime-sbom.cjs (NODE-SBOM-001)" }] },
    component: { type: "container", name: `telvyn images ${label}`.trim() },
  },
  components: [
    {
      "bom-ref": nodeRef,
      type: "application",
      name: "nodejs",
      version,
      purl: nodeRef,
      supplier: { name: "OpenJS Foundation (Node.js project)", url: ["https://nodejs.org"] },
      hashes: bins.length === 1 ? [{ alg: "SHA-256", content: bins[0] }] : undefined,
      externalReferences: [
        { type: "distribution", url: `https://nodejs.org/dist/v${version}/` },
        { type: "release-notes", url: `https://nodejs.org/en/blog/release/v${version}` },
        { type: "advisories", url: "https://github.com/nodejs/security-wg/tree/main/vuln/core" },
      ],
      properties: props({
        "telvyn:images": runtimes.map((r) => `telvyn-${r.svc}`).join(","),
        "telvyn:execPath": runtimes[0].doc.execPath,
        "telvyn:officialTarballSha256": tarSha,
        "telvyn:lts": ours ? ours.lts : runtimes[0].doc.release?.lts,
        "telvyn:releaseDate": ours ? ours.date : undefined,
        "telvyn:lifecycle": lifecycle,
        "telvyn:securityRelease": securityRelease,
        "telvyn:knownAdvisories": advisories,
      }),
      components: [
        ...sslVersions.map((s) => ({
          "bom-ref": `pkg:generic/openssl@${s}?bundled-in=nodejs`,
          type: "library",
          name: "openssl",
          version: s,
          purl: `pkg:generic/openssl@${s}`,
          description: "Statically linked into the Node.js binary (process.versions.openssl); not the Debian libssl3t64 package",
        })),
        ...["v8", "uv", "zlib", "brotli", "nghttp2", "ngtcp2", "nghttp3", "llhttp", "undici", "ares", "icu", "sqlite"]
          .filter((k) => runtimes[0].doc.versions[k])
          .map((k) => ({ "bom-ref": `pkg:generic/${k}@${runtimes[0].doc.versions[k]}?bundled-in=nodejs`, type: "library", name: k, version: runtimes[0].doc.versions[k] })),
      ],
    },
  ],
};
fs.writeFileSync(path.join(dir, "node-runtime.cdx.json"), JSON.stringify(bom, null, 2) + "\n");
p();
p(`sbom=node-runtime.cdx.json (CycloneDX 1.5; nodejs ${version} + ${bom.components[0].components.length} bundled components)`);
process.stdout.write(out.join("\n") + "\n");
