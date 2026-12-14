# ADR-0034 — Frontend framework version: Next.js 16 (supersedes the version clause of ADR-0002)

- **Status:** Proposed (WS-D, WEB-NEXT16-001). Owner acceptance is required before merge.
- **Date:** 2026-12-14
- **Deciders:** Product owner (acceptance), architect
- **Supersedes:** ADR-0002 §Decision, first bullet, **only for the framework major version** ("Next.js 15"). All
  other ADR-0002 decisions are unchanged: App Router, React 19, TypeScript 5, Tailwind v4 tokens, the
  Radix/shadcn-style component layer, `next-themes`, Vitest + Testing Library, and `next build` as the build
  gate. ADR-0002 itself is not edited.

## Context

- **Next.js 15 is end of line.** Next.js 15.5.29 is the last 15.x release (npm dist-tag `backport`).
- **It carries vulnerable PostCSS.** Next 15.5.29 pins `postcss@8.4.31`, which has four advisories:
  - CVE-2026-45623 and CVE-2026-73646 (HIGH);
  - CVE-2026-69153 and CVE-2026-41305 (MEDIUM).

  All four are fixed in `postcss@8.5.23`. Until now the runtime image kept PostCSS out of its trace
  (SEC-IMG-POSTCSS-001), but the build toolchain and the lockfile audit still carried it.
- **Next.js 16.5.1 is the npm `latest`.** It was published 2026-12-07 and pins `postcss@8.5.23`. Its
  requirements:
  - Node `>=20.9.0`;
  - React `^18.2.0 || ^19.0.0`;
  - TypeScript `>=5.1`.

  The official upgrade guide (https://nextjs.org/docs/app/guides/upgrading/version-16, last updated
  2026-12-04) recommends the latest React and `@types/react*`.
- **The relevant breaking changes:**
  - `middleware` is renamed to `proxy`, and the proxy runs on the Node.js runtime only.
  - Turbopack is the default for `next build`; a custom `webpack` config fails the build.
  - Synchronous request APIs are removed. Telvyn already awaits `params`, `searchParams` and `headers()`.
  - `next lint` is removed. Telvyn already runs `eslint .` directly.
- The full assessment is `portal.telvyn-launch/checkpoints/NEXT16-COMPATIBILITY-ASSESSMENT-2026-12-14.md`.

## Decision

1. **Use Next.js 16.** Pin `next` to an exact 16.x version: **16.5.1** at adoption. Patch upgrades within 16.x
   are routine dependency changes with the normal CI gates. A move to 17 needs a new ADR.
2. **React and typings:** React / React DOM **19.3.x** (^19.3.1), and `@types/react` / `@types/react-dom`
   19.3.x, as the upgrade guide recommends. React stays on major 19.
3. **CSP proxy:** the nonce CSP lives in **`apps/web/src/proxy.ts`** (export `proxy`) on the Node.js runtime.
   Its contract is pinned by:
   - `apps/web/src/csp.test.ts` (unit);
   - `apps/web/e2e/csp.spec.ts` (production server: header nonce, the same nonce on every script, a new
     nonce per request, no CSP violation).

   `cacheComponents` / PPR stay **off**, because they are incompatible with a per-request nonce CSP.
4. **Bundler:** Turbopack, the Next 16 default, for `next build` and `next dev`. `next build --webpack` is
   allowed only as a recorded, temporary decision.
5. **Node version:**
   - CI (`ci.yml`) moves from Node 20, which is EOL (2026-04-30), to **Node 22**.
   - The browser-acceptance workflow and the Dockerfiles already use Node 22.
   - The root `engines` floor (`>=20.11.0`) stays, because it still meets Next 16's `>=20.9.0`.
6. **PostCSS trace exclusion:** `outputFileTracingExcludes` keeps PostCSS out of the standalone trace as
   defence in depth, using Next 16's keys: the route glob `"/**"` and `"next-server"`.
7. **Browser floor:** Chrome / Edge / Firefox 111+ and Safari 16.4+, as Next 16 supports. This is acceptable
   for an operator console.

## Consequences

- **Security:** the four PostCSS advisories leave the lockfile and the build toolchain. The image keeps
  PostCSS out of the runtime trace (verified by the image SBOM / Trivy in CI).
- **Proxy runtime:** the proxy moves from the Edge sandbox to the Node.js server process. The CSP directives
  are unchanged, and the policy now has explicit unit and browser tests, which did not exist before.
- **New runtime dependency:** Next 16 adds `@next/safe-image-optimization` (0.0.5). The console uses no
  `next/image` (`images.unoptimized: true`); the package is covered by the lockfile audit and the image scan.
- **Build output:** Turbopack's build memory differs from webpack's, so the local heavy-job estimate must be
  re-measured. CI is the authoritative build gate.
- **Rollback:** before deployment, one revert of the merge commit restores Next 15.5.29, `middleware.ts`, Node
  20 in CI and the lockfile. There is no database coupling.
- **Docker:** the standalone `server.js` output is unchanged, so `apps/web/Dockerfile` needs no functional
  change. Its "Next.js 15" comment is left to the Dockerfile owner (WS-F, Debian 13 images).
- **Follow-ups:**
  - Run the browser lane against the standalone image (a gap in the assessment, §2.5).
  - Browser coverage of the telecom screens.
