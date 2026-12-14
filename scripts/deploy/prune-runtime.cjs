#!/usr/bin/env node
/*
 * Prune the production pnpm tree of the API image to what the runtime can reach (WS-F, IMG-PRUNE-001).
 *
 * Why: `pnpm install --prod --frozen-lockfile` still installs `prisma` (the CLI) and `typescript`,
 * because the lockfile resolves them as OPTIONAL PEERS of `@prisma/client` (autoInstallPeers).
 * `--no-optional` is not usable: `@nestjs/core` receives `@nestjs/platform-express` the same way and
 * loads it at run time.
 *
 * What: walk the pnpm virtual store from apps/api's production dependencies, following every
 * dependency link EXCEPT the excluded optional-peer names below, then delete every store entry
 * that is not reachable and every symlink left dangling. Prints counts only.
 *
 * Usage (build stage): node scripts/deploy/prune-runtime.cjs /prod
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const EXCLUDED_LINKS = new Set(["prisma", "typescript"]);

const root = path.resolve(process.argv[2] || "");
const store = path.join(root, "node_modules", ".pnpm");
const appModules = path.join(root, "apps", "api", "node_modules");
if (!fs.existsSync(store) || !fs.existsSync(appModules)) {
  console.error(`PRUNE_FAILED: pnpm store or apps/api/node_modules not found under ${root}`);
  process.exit(1);
}

/** Store entry id ("<name>@<version>...") that contains a resolved package directory. */
function storeEntryOf(realDir) {
  const rel = path.relative(store, realDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep)[0];
}

/** Dependency links (name -> target) inside a node_modules directory (handles @scopes). */
function links(nodeModulesDir) {
  const out = [];
  if (!fs.existsSync(nodeModulesDir)) return out;
  for (const e of fs.readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const p = path.join(nodeModulesDir, e.name);
    if (e.name.startsWith("@") && e.isDirectory() && !e.isSymbolicLink()) {
      for (const s of fs.readdirSync(p, { withFileTypes: true })) out.push([`${e.name}/${s.name}`, path.join(p, s.name)]);
    } else {
      out.push([e.name, p]);
    }
  }
  return out;
}

const reachable = new Set();
const queue = [];
function visit(name, linkPath) {
  if (EXCLUDED_LINKS.has(name)) return;
  let real;
  try { real = fs.realpathSync(linkPath); } catch { return; }
  const id = storeEntryOf(real);
  if (!id || reachable.has(id)) return;
  reachable.add(id);
  queue.push(id);
}

for (const [name, p] of links(appModules)) visit(name, p);
while (queue.length) {
  const id = queue.shift();
  for (const [name, p] of links(path.join(store, id, "node_modules"))) visit(name, p);
}

let removed = 0;
for (const id of fs.readdirSync(store)) {
  if (id === "node_modules" || id === "lock.yaml" || id.startsWith(".")) continue;
  if (!reachable.has(id)) {
    fs.rmSync(path.join(store, id), { recursive: true, force: true });
    removed++;
  }
}

// Remove dangling symlinks (hoisted .pnpm/node_modules, excluded peer links, app links).
let dangling = 0;
function sweep(dir, depth) {
  if (depth > 6 || !fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      if (!fs.existsSync(p)) { fs.unlinkSync(p); dangling++; }
    } else if (e.isDirectory() && (e.name === "node_modules" || e.name.startsWith("@") || dir.endsWith("node_modules") || dir === store)) {
      sweep(p, depth + 1);
    }
  }
}
sweep(path.join(root, "node_modules"), 0);
sweep(appModules, 0);

const left = fs.readdirSync(store).filter((n) => n !== "node_modules" && n !== "lock.yaml");
const bad = left.filter((n) => /^(prisma@|typescript@)/.test(n));
if (bad.length) {
  console.error(`PRUNE_FAILED: excluded packages still reachable: ${bad.join(", ")}`);
  process.exit(1);
}
console.log(`PRUNE_OK kept=${left.length} removed=${removed} dangling_links_removed=${dangling}`);
