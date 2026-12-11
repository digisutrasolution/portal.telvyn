#!/usr/bin/env node
/*
 * Ahead-of-time compile of apps/api/src → apps/api/dist for container images (WS-F, IMG-PRUNE-001).
 *
 * PARITY: the runtime used by every test lane and the previous image is
 * `node -r @swc-node/register src/<entry>.ts`. This script uses @swc-node/register's OWN
 * functions — readDefaultTsConfig(apps/api/tsconfig.json) and tsCompilerOptionsToSwcConfig() — and
 * @swc-node/core's transformSync(), with module forced to CommonJS exactly as register() does.
 * The emitted code is therefore the code the register hook produces at run time (same decorator
 * metadata, useDefineForClassFields, target, interop and `@/` alias rewriting), minus source maps.
 *
 * Fail closed: any transform error, any remaining `@/` specifier, any absolute build path in the
 * output, or any bare import that is not a production dependency of @telvyn/api aborts the build.
 *
 * Usage (from the repository root, after `pnpm install`):
 *   node scripts/deploy/compile-api.cjs
 */
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");

const repoRoot = path.resolve(__dirname, "..", "..");
const apiRoot = path.join(repoRoot, "apps", "api");
const srcDir = path.join(apiRoot, "src");
const outDir = path.join(apiRoot, "dist");
const apiRequire = createRequire(path.join(apiRoot, "package.json"));

const { readDefaultTsConfig, tsCompilerOptionsToSwcConfig } = apiRequire("@swc-node/register/read-default-tsconfig");
const { transformSync } = apiRequire(apiRequire.resolve("@swc-node/core", { paths: [path.dirname(apiRequire.resolve("@swc-node/register/read-default-tsconfig"))] }));
const ts = apiRequire("typescript");

function fail(msg) {
  console.error(`COMPILE_API_FAILED: ${msg}`);
  process.exit(1);
}

// Same option derivation as register(): read tsconfig, force CommonJS. No source maps in images.
delete process.env.SWC_NODE_SOURCE_MAP_MODE;
delete process.env.SWC_NODE_INLINE_SOURCE_MAP;
delete process.env.SWCRC;
const options = { ...readDefaultTsConfig(path.join(apiRoot, "tsconfig.json")) };
options.module = ts.ModuleKind.CommonJS;
options.sourceMap = false;
options.inlineSourceMap = false;
if (!options.paths || !options.paths["@/*"]) fail("tsconfig paths '@/*' not found — alias rewriting would be skipped");

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else if (/\.ts$/.test(entry.name) && !/\.(test|spec|e2e)\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(p);
  }
  return out;
}

const pkg = JSON.parse(fs.readFileSync(path.join(apiRoot, "package.json"), "utf8"));
const prodDeps = new Set(Object.keys(pkg.dependencies || {}));
const builtin = new Set(require("node:module").builtinModules);
const bareSpecifier = /(?:require\(|import\()\s*["']([^"'.\/][^"']*)["']/g;

fs.rmSync(outDir, { recursive: true, force: true });
const files = walk(srcDir);
if (files.length === 0) fail("no source files");
const externals = new Set();
const absMarkers = [repoRoot, repoRoot.replace(/\\/g, "/"), srcDir, srcDir.replace(/\\/g, "/")];

for (const file of files) {
  const code = fs.readFileSync(file, "utf8");
  let result;
  try {
    result = transformSync(code, file, tsCompilerOptionsToSwcConfig(options, file));
  } catch (e) {
    fail(`${path.relative(repoRoot, file)}: ${e && e.message ? e.message : e}`);
  }
  const js = result.code;
  if (/["']@\/[^"']*["']/.test(js)) fail(`unresolved '@/' alias in ${path.relative(repoRoot, file)}`);
  for (const m of absMarkers) if (js.includes(m)) fail(`absolute build path in ${path.relative(repoRoot, file)}`);
  if (/sourceMappingURL/.test(js)) fail(`source map emitted for ${path.relative(repoRoot, file)}`);
  for (const match of js.matchAll(bareSpecifier)) {
    const spec = match[1];
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
    externals.add(name);
  }
  const target = path.join(outDir, path.relative(srcDir, file)).replace(/\.ts$/, ".js");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, js);
}

const notProd = [...externals].filter((n) => !n.startsWith("node:") && !builtin.has(n) && !prodDeps.has(n));
// reflect-metadata / rxjs are prod deps; @swc/helpers would indicate externalHelpers (not used).
if (notProd.length) fail(`imports outside production dependencies: ${notProd.sort().join(", ")}`);
for (const entry of ["main.js", "authn/main.js", "finance/main.js"]) {
  if (!fs.existsSync(path.join(outDir, entry))) fail(`missing entry dist/${entry}`);
}
console.log(`COMPILE_API_OK files=${files.length} externals=${[...externals].filter((n) => !n.startsWith("node:")).sort().join(",")}`);
