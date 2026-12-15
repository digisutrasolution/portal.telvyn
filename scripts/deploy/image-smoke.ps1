<#
.SYNOPSIS
  Disposable smoke test of the Telvyn control-plane images (api / authn / finance) and, optionally,
  the web image. WS-F / ADR-0031 (Proposed). LOCAL ONLY.

.DESCRIPTION
  Static checks (no network, no secrets):
    - runtime UID/GID is 1000:1000;
    - final-layer contents: no TypeScript sources, no tests, no source maps, no .env files, no
      devDependencies (swc / typescript / prisma CLI / vitest / tsx / supertest), no npm;
    - fail-fast: started with an EMPTY environment, each process exits non-zero naming the missing
      variables (read-only root FS, no network, all capabilities dropped).
  Live checks (disposable, isolated):
    - creates ONE internal Docker network (no route out, NO published host port) and throwaway
      postgres:18-alpine + redis:7-alpine containers on it (empty database, no Telvyn schema);
    - generates throwaway Ed25519 pairs, 32-byte keys and a random DB password into a temp folder
      (never printed, deleted at the end); each service gets only its own files under /run/secrets;
    - starts finance, authn, api with --read-only, tmpfs /tmp, --cap-drop ALL, no-new-privileges,
      --init, and waits for the image HEALTHCHECK to report healthy;
    - verifies the running process UID and that the root filesystem is not writable.
  Every container and the network carry the run prefix and are removed at the end. Nothing else is
  touched: no protected port (PostgreSQL 5432-5434, Redis 6379-6381) is used or published.

.EXAMPLE
  powershell -File scripts/deploy/image-smoke.ps1 -Tag ws-f-local -EvidenceFile "D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\image-smoke.txt"
#>
[CmdletBinding()]
param(
  [string]$Tag = 'ws-f-local',
  [string]$WebImage = '',
  [int]$HealthTimeoutSec = 120,
  [string]$EvidenceFile = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$runId = -join ((1..6) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })
$prefix = "telvyn-wsfsmoke-$runId"
$tmp = Join-Path ([IO.Path]::GetTempPath()) $prefix
$lines = New-Object System.Collections.Generic.List[string]
$fails = 0
$pgPassword = $null

function Log([string]$s) { $script:lines.Add($s); Write-Host $s }
function Check([string]$name, [bool]$ok, [string]$detail = '') {
  if (-not $ok) { $script:fails++ }
  Log ("{0}  {1}{2}" -f ($(if ($ok) { 'PASS' } else { 'FAIL' })), $name, $(if ($detail) { "  -- $detail" } else { '' }))
}
function Redact([string]$s) {
  if ($script:pgPassword) { $s = $s.Replace($script:pgPassword, '***') }
  return $s
}
function Docker-Out([string[]]$a) {
  # Windows PowerShell 5.1 turns redirected native stderr into ErrorRecords; with
  # ErrorActionPreference=Stop that would abort the script, so relax it for docker calls only.
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $out = & docker @a 2>&1 | ForEach-Object { "$_" }; $code = $LASTEXITCODE }
  finally { $ErrorActionPreference = $prev }
  return @{ code = $code; out = (Redact (($out -join "`n"))) }
}

$images = @{ api = "telvyn-api:$Tag"; authn = "telvyn-authn:$Tag"; finance = "telvyn-finance:$Tag" }
foreach ($k in $images.Keys) {
  $r = Docker-Out @('image', 'inspect', '--format', '{{.Id}}', $images[$k])
  if ($r.code -ne 0) { throw "SMOKE_IMAGE_MISSING: $($images[$k])" }
  Log ("image {0} {1}" -f $images[$k], $r.out.Trim())
}

$hard = @('--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges')
# `node -e <this> <base64>` runs a base64-encoded script (no shell needed in the image).
$nodeEvalB64 = "eval(Buffer.from(process.argv[1],'base64').toString())"
# uid + read-only probe without `id`/`touch` (works on shell-less images).
$probeJs = "console.log(process.getuid());try{require('fs').writeFileSync('/app/.w','x');console.log('WRITABLE')}catch(e){console.log('READONLY')}"
# Final-layer content inspection. Written in JavaScript and run with the image's own `node` so the
# same checks work on images WITHOUT a shell or coreutils (distroless, IMG-MIN-001); every value is
# computed exactly like the former `sh`/`find` version (symlinks are not followed, as with `find`).
# Added (stricter): npm module directories, CA bundle, shell presence (info), Node.js version (info).
$contentScript = @'
const fs = require("node:fs"), path = require("node:path");
const walk = (root, out = []) => { let es; try { es = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of es) { const p = path.join(root, e.name); out.push(p); if (e.isDirectory()) walk(p, out); } return out; };
const ls = (d) => { try { return fs.readdirSync(d).sort(); } catch { return []; } };
const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const noNm = (p) => !p.split(path.sep).includes("node_modules");
const api = walk("/app/apps/api"), all = walk("/app");
const onPath = (b) => (process.env.PATH || "").split(":").map((d) => path.join(d, b)).find(exists) || "absent";
const pnpm = ls("/app/node_modules/.pnpm");
const out = {
  app_top: ls("/app").join(" "),
  api_dir: ls("/app/apps/api").join(" "),
  pnpm_packages: pnpm.length,
  dev_packages: pnpm.filter((n) => /^(@swc|@swc-node|typescript@|prisma@|vitest@|@vitest|tsx@|supertest@|esbuild@)/.test(n)).length,
  ts_sources: api.filter((p) => noNm(p) && p.endsWith(".ts") && !p.endsWith(".d.ts")).length,
  tests: api.filter((p) => noNm(p) && /\.test\./.test(path.basename(p))).length,
  source_maps: api.filter((p) => noNm(p) && p.endsWith(".map")).length,
  env_files: all.filter((p) => noNm(p) && path.basename(p).startsWith(".env")).length,
  migrations: all.filter((p) => p.includes("prisma/migrations")).length,
  prisma_engine: walk("/app/node_modules/.pnpm").filter((p) => path.basename(p) === "libquery_engine-debian-openssl-3.0.x.so.node").length,
  npm: onPath("npm"),
  npm_modules: ["/usr/local/lib/node_modules/npm", "/nodejs/lib/node_modules/npm", "/usr/local/lib/node_modules/corepack", "/nodejs/lib/node_modules/corepack"].filter(exists).join(",") || "absent",
  dist_files: walk("/app/apps/api/dist").filter((p) => p.endsWith(".js")).length,
  ca_bundle: exists("/etc/ssl/certs/ca-certificates.crt") ? "present" : "absent",
  shell: exists("/bin/sh") ? "present" : "absent",
  node: process.version + " (" + process.execPath + ")",
};
for (const [k, v] of Object.entries(out)) console.log(k + "=" + v);
'@

try {
  # ---------------- static checks ----------------
  foreach ($k in @('api', 'authn', 'finance')) {
    $img = $images[$k]
    $u = Docker-Out @('run', '--rm', '--network', 'none', '--entrypoint', 'node', $img, '-e', 'console.log(process.getuid())')
    $g = Docker-Out @('run', '--rm', '--network', 'none', '--entrypoint', 'node', $img, '-e', 'console.log(process.getgid())')
    Check "$k uid:gid = 1000:1000" (($u.out.Trim() -eq '1000') -and ($g.out.Trim() -eq '1000')) "$($u.out.Trim()):$($g.out.Trim())"

    # Passed as base64 argv: Windows PowerShell 5.1 mangles embedded double quotes in native arguments.
    $b64 = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(($contentScript -replace "`r", '')))
    $c = Docker-Out (@('run', '--rm', '--network', 'none') + $hard + @('--entrypoint', 'node', $img, '-e', $nodeEvalB64, $b64))
    foreach ($l in ($c.out -split "`n")) { if ($l) { Log "  $k $l" } }
    $kv = @{}; foreach ($l in ($c.out -split "`n")) { if ($l -match '^([a-z_]+)=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
    Check "$k no devDependencies" ($kv['dev_packages'] -eq '0')
    Check "$k no TS sources / tests / source maps / .env" (($kv['ts_sources'] -eq '0') -and ($kv['tests'] -eq '0') -and ($kv['source_maps'] -eq '0') -and ($kv['env_files'] -eq '0'))
    Check "$k no migrations, no npm" (($kv['migrations'] -eq '0') -and ($kv['npm'] -eq 'absent') -and ($kv['npm_modules'] -eq 'absent'))
    Check "$k prisma engine (openssl-3) present" ([int]$kv['prisma_engine'] -ge 1)
    Check "$k CA certificate bundle present" ($kv['ca_bundle'] -eq 'present')

    $f = Docker-Out (@('run', '--rm', '--network', 'none', '--init') + $hard + @('-e', 'NODE_ENV=production', $img))
    $names = ([regex]::Matches($f.out, '\b[A-Z][A-Z0-9_]{5,}\b') | ForEach-Object { $_.Value } | Where-Object { $_ -ne 'NODE_ENV' } | Sort-Object -Unique) -join ','
    Check "$k fail-fast on empty env (exit<>0)" ($f.code -ne 0) "exit=$($f.code) names=$names"
  }

  # F-07 deployment boundary (WS-E resolver, ADR-0031 TRUSTED_PROXY.md): production api must refuse
  # an absent / blank proxy declaration and a trust-everything CIDR before touching any secret.
  foreach ($case in @(@{ n = 'absent'; e = @() }, @{ n = 'blank'; e = @('-e', 'TRUSTED_PROXY_CIDRS=') },
                      @{ n = '0.0.0.0/0'; e = @('-e', 'TRUSTED_PROXY_CIDRS=0.0.0.0/0') })) {
    $f = Docker-Out (@('run', '--rm', '--network', 'none', '--init') + $hard + @('-e', 'NODE_ENV=production') + $case.e + @($images['api']))
    Check "api refuses TRUSTED_PROXY_CIDRS $($case.n)" (($f.code -ne 0) -and ($f.out -match 'TRUSTED_PROXY_CIDRS')) "exit=$($f.code)"
  }

  # ---------------- live checks ----------------
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  foreach ($d in 'pg', 'api', 'authn', 'finance') { New-Item -ItemType Directory -Force -Path (Join-Path $tmp $d) | Out-Null }
  $gen = @'
const { generateKeyPairSync, randomBytes } = require("node:crypto");
const fs = require("node:fs"); const path = require("node:path");
const [dir, prefix] = process.argv.slice(2);
const w = (sub, name, v) => fs.writeFileSync(path.join(dir, sub, name), v, { mode: 0o644 });
const pair = () => { const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return [privateKey.export({ format: "pem", type: "pkcs8" }).toString(), publicKey.export({ format: "pem", type: "spki" }).toString()]; };
const [callerPriv, callerPub] = pair(); const [attPriv, attPub] = pair();
const pw = randomBytes(24).toString("hex");
const db = `postgresql://postgres:${pw}@${prefix}-pg:5432/smoke`;
w("pg", "pg_password", pw);
w("api", "database_url", db); w("api", "redis_url", `redis://${prefix}-redis:6379/0`);
w("api", "jwt_access_secret", randomBytes(48).toString("hex")); w("api", "app_encryption_key", randomBytes(32).toString("base64"));
w("api", "api_caller_signing_key", callerPriv);
w("authn", "authn_database_url", db); w("authn", "mfa_encryption_key", randomBytes(32).toString("base64"));
w("authn", "attestation_signing_key", attPriv); w("authn", "api_caller_public_key", callerPub);
w("finance", "finance_database_url", db); w("finance", "attestation_public_key", attPub); w("finance", "api_caller_public_key", callerPub);
'@
  $genFile = Join-Path $tmp 'gen.cjs'
  Set-Content -LiteralPath $genFile -Value $gen -Encoding ascii
  $ErrorActionPreference = 'Continue'; & node $genFile $tmp $prefix; $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE -ne 0) { throw 'SMOKE_KEYGEN_FAILED' }
  Remove-Item -LiteralPath $genFile
  $script:pgPassword = (Get-Content -LiteralPath (Join-Path (Join-Path $tmp 'pg') 'pg_password') -Raw).Trim()

  $net = "$prefix-net"
  $r = Docker-Out @('network', 'create', '--internal', '--label', "telvyn.smoke=$runId", $net); if ($r.code -ne 0) { throw "SMOKE_NETWORK: $($r.out)" }
  $r = Docker-Out @('run', '-d', '--name', "$prefix-pg", '--label', "telvyn.smoke=$runId", '--network', $net,
    '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/pg_password', '-e', 'POSTGRES_DB=smoke',
    '-v', "$(Join-Path $tmp 'pg'):/run/secrets:ro", 'postgres:18-alpine'); if ($r.code -ne 0) { throw "SMOKE_PG: $($r.out)" }
  $r = Docker-Out @('run', '-d', '--name', "$prefix-redis", '--label', "telvyn.smoke=$runId", '--network', $net,
    'redis:7-alpine', 'redis-server', '--save', '', '--appendonly', 'no'); if ($r.code -ne 0) { throw "SMOKE_REDIS: $($r.out)" }
  $deadline = (Get-Date).AddSeconds(60)
  do { Start-Sleep -Seconds 2; $p = Docker-Out @('exec', "$prefix-pg", 'pg_isready', '-U', 'postgres', '-d', 'smoke') } while ($p.code -ne 0 -and (Get-Date) -lt $deadline)
  Check 'disposable postgres ready (internal network, no published port)' ($p.code -eq 0)

  $svc = [ordered]@{
    finance = @('-e', 'FINANCE_BIND_HOST=0.0.0.0', '-e', 'FINANCE_DATABASE_URL_FILE=/run/secrets/finance_database_url',
                '-e', 'ATTESTATION_PUBLIC_KEY_FILE=/run/secrets/attestation_public_key', '-e', 'ATTESTATION_KEY_ID=smoke-1',
                '-e', 'API_CALLER_PUBLIC_KEY_FILE=/run/secrets/api_caller_public_key')
    authn   = @('-e', 'AUTHN_BIND_HOST=0.0.0.0', '-e', 'AUTHN_DATABASE_URL_FILE=/run/secrets/authn_database_url',
                '-e', 'MFA_ENCRYPTION_KEY_FILE=/run/secrets/mfa_encryption_key', '-e', 'ATTESTATION_SIGNING_KEY_FILE=/run/secrets/attestation_signing_key',
                '-e', 'ATTESTATION_KEY_ID=smoke-1', '-e', 'API_CALLER_PUBLIC_KEY_FILE=/run/secrets/api_caller_public_key')
    api     = @('-e', 'API_PORT=3311', '-e', 'TRUSTED_PROXY_CIDRS=none', '-e', "AUTHN_SERVICE_URL=http://$prefix-authn:3312", '-e', "FINANCE_SERVICE_URL=http://$prefix-finance:3313",
                '-e', 'DATABASE_URL_FILE=/run/secrets/database_url', '-e', 'REDIS_URL_FILE=/run/secrets/redis_url',
                '-e', 'JWT_ACCESS_SECRET_FILE=/run/secrets/jwt_access_secret', '-e', 'APP_ENCRYPTION_KEY_FILE=/run/secrets/app_encryption_key',
                '-e', 'API_CALLER_SIGNING_KEY_FILE=/run/secrets/api_caller_signing_key')
  }
  foreach ($k in $svc.Keys) {
    $args1 = @('run', '-d', '--name', "$prefix-$k", '--label', "telvyn.smoke=$runId", '--network', $net, '--init') + $hard +
             @('-e', 'NODE_ENV=production') + $svc[$k] + @('-v', "$(Join-Path $tmp $k):/run/secrets:ro", $images[$k])
    $r = Docker-Out $args1
    Check "$k container started" ($r.code -eq 0) $(if ($r.code -ne 0) { $r.out } else { '' })
  }
  foreach ($k in $svc.Keys) {
    $deadline = (Get-Date).AddSeconds($HealthTimeoutSec); $status = ''
    do {
      Start-Sleep -Seconds 3
      $s = Docker-Out @('inspect', '--format', '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}', "$prefix-$k")
      $status = $s.out.Trim()
    } while ($status -notmatch '/healthy$' -and $status -notmatch '^(exited|dead)' -and (Get-Date) -lt $deadline)
    Check "$k HEALTHCHECK healthy (read-only FS, cap-drop ALL)" ($status -match '/healthy$') $status
    if ($status -notmatch '/healthy$') {
      $lg = Docker-Out @('logs', '--tail', '25', "$prefix-$k")
      foreach ($l in ($lg.out -split "`n")) { Log "    log $k | $l" }
    } else {
      $u = Docker-Out @('exec', "$prefix-$k", 'node', '-e', $probeJs)
      $parts = $u.out -split "`n"
      Check "$k running as uid 1000, /app not writable" (($parts[0].Trim() -eq '1000') -and ($u.out -match 'READONLY')) ($u.out -replace "`n", ' ')
    }
  }
  $hz = Docker-Out @('exec', "$prefix-api", 'node', '-e', "fetch('http://127.0.0.1:3311/healthz').then(async r=>{console.log(r.status+' '+(await r.text()))})")
  Check 'api GET /healthz = 200' ($hz.out -match '^200') $hz.out.Trim()
  foreach ($k in 'authn', 'finance') {
    $port = if ($k -eq 'authn') { 3312 } else { 3313 }
    $rz = Docker-Out @('exec', "$prefix-$k", 'node', '-e', "fetch('http://127.0.0.1:$port/readyz').then(r=>console.log(r.status))")
    Check "$k GET /readyz = 200 (SELECT 1 on its own identity)" ($rz.out.Trim() -eq '200') $rz.out.Trim()
  }

  if ($WebImage) {
    $r = Docker-Out (@('run', '-d', '--name', "$prefix-web", '--label', "telvyn.smoke=$runId", '--network', $net, '--init') + $hard + @($WebImage))
    $deadline = (Get-Date).AddSeconds($HealthTimeoutSec); $status = ''
    do { Start-Sleep -Seconds 3; $status = (Docker-Out @('inspect', '--format', '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}', "$prefix-web")).out.Trim() }
    while ($status -notmatch '/healthy$' -and $status -notmatch '^(exited|dead)' -and (Get-Date) -lt $deadline)
    Check 'web HEALTHCHECK healthy (read-only FS)' ($status -match '/healthy$') $status
    $u = Docker-Out @('exec', "$prefix-web", 'node', '-e', 'console.log(process.getuid())')
    Check 'web running as uid 1000' ($u.out.Trim() -eq '1000') $u.out.Trim()
  }

  # ---------------- graceful shutdown (IMG-MIN-001) ----------------
  # info: PID 1 behaviour WITHOUT an init. A second api container (same hardening, no --init) is
  # stopped with SIGTERM; exit code and duration are recorded. Not a gate: the documented runtime
  # contract is "run with an init" (docs/deploy/IMAGES.md).
  $noInit = "$prefix-api-noinit"
  $r = Docker-Out (@('run', '-d', '--name', $noInit, '--label', "telvyn.smoke=$runId", '--network', $net) + $hard +
       @('-e', 'NODE_ENV=production') + $svc['api'] + @('-v', "$(Join-Path $tmp 'api'):/run/secrets:ro", $images['api']))
  if ($r.code -eq 0) {
    $deadline = (Get-Date).AddSeconds($HealthTimeoutSec); $status = ''
    do { Start-Sleep -Seconds 3; $status = (Docker-Out @('inspect', '--format', '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}', $noInit)).out.Trim() }
    while ($status -notmatch '/healthy$' -and $status -notmatch '^(exited|dead)' -and (Get-Date) -lt $deadline)
    $t0 = Get-Date; [void](Docker-Out @('stop', '-t', '20', $noInit)); $dt = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
    $ec = (Docker-Out @('inspect', '--format', '{{.State.ExitCode}}', $noInit)).out.Trim()
    Log ("info: api WITHOUT --init (node is PID 1): before stop '{0}', SIGTERM -> exit {1} after {2}s (137 = killed after the 20 s grace period)" -f $status, $ec, $dt)
  } else { Log "info: api WITHOUT --init could not be started: $($r.out)" }

  # gate: every service started with --init (the documented contract) exits 0 or 143 on SIGTERM within the
  # grace period, i.e. it is not SIGKILLed (exit 137) by `docker stop`.
  $order = @('api', 'authn', 'finance'); if ($WebImage) { $order += 'web' }
  foreach ($k in $order) {
    $t0 = Get-Date; [void](Docker-Out @('stop', '-t', '20', "$prefix-$k")); $dt = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
    $ec = (Docker-Out @('inspect', '--format', '{{.State.ExitCode}}', "$prefix-$k")).out.Trim()
    Check "$k SIGTERM -> clean exit (0 or 143) within grace period (with --init)" ((($ec -eq '0') -or ($ec -eq '143')) -and ($dt -lt 20)) "exit=$ec after ${dt}s"
  }
}
finally {
  $ErrorActionPreference = 'Continue'
  $ids = & docker ps -aq --filter "label=telvyn.smoke=$runId" 2>$null
  if ($ids) { & docker rm -f @ids 2>$null | Out-Null }
  for ($i = 0; $i -lt 5; $i++) {
    $nets = & docker network ls -q --filter "label=telvyn.smoke=$runId" 2>$null
    if (-not $nets) { break }
    & docker network rm @nets 2>$null | Out-Null
    Start-Sleep -Seconds 2
  }
  if (& docker network ls -q --filter "label=telvyn.smoke=$runId" 2>$null) { Log "WARN cleanup: network $prefix-net still present" }
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force }
  Log "cleanup: removed containers/network with label telvyn.smoke=$runId and the temp key folder"
  Log ("SMOKE_RESULT fails={0}" -f $fails)
  if ($EvidenceFile) { Set-Content -LiteralPath $EvidenceFile -Value $lines -Encoding utf8 }
}
if ($fails -gt 0) { exit 1 }
