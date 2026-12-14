# ADR-0034 — Frontend framework version: Next.js 16 (supersedes the version clause of ADR-0002)

- **Status:** **Accepted** — owner acceptance recorded 2026-12-14 (Step 12 final decision closure). PR #62
  merged first (2026-12-14T14:34:23Z, `960c131`) while this line still read "Proposed"; see
  §"Acceptance record". (Previously: Proposed, WS-D, WEB-NEXT16-001.)
- **Date:** 2026-12-14 (proposed); accepted 2026-12-14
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

## Acceptance record (2026-12-14)

- **Owner acceptance:** given 2026-12-14 in the Step 12 final decision closure, "subject to verifying that its
  complete scope matches the actual implementation and contains no additional unapproved architecture
  decisions". The date is the real acceptance date; it is not backdated to the merge.
- **Order of events:** PR #62 (WEB-NEXT16-001) merged 2026-12-14T14:34:23Z as `960c131` while this ADR's status
  still read "Proposed … owner acceptance is required before merge". The status is corrected by this record;
  nothing in the decision text above is changed.
- **Scope check (SOURCE-INSPECTED against `main` `960c131`):** decisions 1–7 match the implementation and add
  no architecture decision outside the framework upgrade:

  | # | Decision | Implementation on `main` |
  |---|---|---|
  | 1 | Next.js 16, exact pin | `apps/web/package.json` `"next": "16.5.1"`; lockfile `next@16.5.1` |
  | 2 | React 19.3.x | `react` / `react-dom` `^19.3.1`, lockfile `19.3.1`; `@types/react` `^19.3.3`, `@types/react-dom` `^19.3.0` |
  | 3 | CSP in `proxy.ts`, Node runtime | `apps/web/src/proxy.ts`, `apps/web/src/csp.test.ts`, `apps/web/e2e/csp.spec.ts`; no `middleware.ts` |
  | 4 | Turbopack | Next 16 default build; no custom webpack config |
  | 5 | Node 22 in CI | `.github/workflows/ci.yml` lines 82 and 254: `node-version: 22` |
  | 6 | PostCSS trace exclusion | `outputFileTracingExcludes` keys `"/**"` and `"next-server"` |
  | 7 | Browser floor | Next 16's own support matrix |

  Two clauses were reviewed as possible extra decisions and judged inherent to the upgrade, not additional
  architecture: the 16.x patch-upgrade rule in decision 1 (exact pin plus the normal CI gates; a major still
  needs an ADR) and the browser floor in decision 7 (set by Next 16 itself; it cannot be chosen separately
  while on Next 16).
- **Verification evidence (EXECUTED in GitHub Actions):**

  | Check | Result | Evidence |
  |---|---|---|
  | Required checks on the PR #62 head `28a2c15` | all 4 pass, plus the advisory dependency audit | CI run 49301697993; web acceptance run 49301697945; image run 49301698020 |
  | Authentication / session regression | API restricted-role E2E pass; browser `session` 4/4, `tenant` 3/3 | CI run 49301697993; web acceptance run 49301697945 |
  | CSP | unit `csp.test.ts` (CI); browser `csp` 2/2 on the production server | runs 49301697993 and 49301697945 |
  | Browser acceptance | 23/23 specs pass (a11y 6, csp 2, forms 2, keyboard 2, layout 4, session 4, tenant 3) | run 49301697945 |
  | Accessibility | axe WCAG 2.0 A – 2.2 AA, 36 scans, 0 violations of any impact | run 49301697945 `axe/summary.json` |
  | Production image | `telvyn-web` builds (105 MB), runs as uid 1000, HEALTHCHECK healthy on a read-only filesystem | run 49301698020 `image-smoke.txt` |
  | PostCSS absent from the runtime SBOM | `image-web.cdx.json`: 109 components, no `postcss`; `next` 16.5.1, `react` / `react-dom` 19.3.1 | run 49301698020 |
  | Post-merge CI on `main` | success | CI run 49310512737 (`960c131`) |

  Copies of the image and browser artifacts are kept outside the repository in
  `portal.telvyn-launch/evidence/adr-0034-acceptance/`.
- **Not covered, still open (unchanged by acceptance):**
  - the browser lane is not yet run against the standalone image (assessment §2.5);
  - browser coverage of the telecom screens;
  - the Debian 12 OS findings in the `telvyn-web` image (Trivy: 1 CRITICAL, 8 HIGH) belong to the base-image
    decision (WS-F), not to this ADR.
- **Number collision:** ADR-0032, ADR-0033, `docs/telecom/WS-BC-OWNER-DECISIONS.md`,
  `docs/telecom/CDR_SCHEMA_PROPOSAL.md` and `docs/PROJECT_STATE.md` use "ADR-0034" for the planned WS-A usage-
  reservation / billing-gate ADR. That ADR is not written yet and needs a new number. Those references are not
  this ADR; renumbering them is a separate docs-accuracy fix.
