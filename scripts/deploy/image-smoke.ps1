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
$contentScript = @'
set -u
echo "app_top=$(ls -1A /app | tr '\n' ' ')"
echo "api_dir=$(ls -1A /app/apps/api | tr '\n' ' ')"
echo "pnpm_packages=$(ls -1 /app/node_modules/.pnpm | wc -l)"
echo "dev_packages=$(ls -1 /app/node_modules/.pnpm | grep -cE '^(@swc|@swc-node|typescript@|prisma@|vitest@|@vitest|tsx@|supertest@|esbuild@)' || true)"
echo "ts_sources=$(find /app/apps/api -name '*.ts' ! -name '*.d.ts' ! -path '*/node_modules/*' | wc -l)"
echo "tests=$(find /app/apps/api -name '*.test.*' ! -path '*/node_modules/*' | wc -l)"
echo "source_maps=$(find /app/apps/api -name '*.map' ! -path '*/node_modules/*' | wc -l)"
echo "env_files=$(find /app -name '.env*' ! -path '*/node_modules/*' | wc -l)"
echo "migrations=$(find /app -path '*prisma/migrations*' | wc -l)"
echo "prisma_engine=$(find /app/node_modules/.pnpm -name 'libquery_engine-debian-openssl-3.0.x.so.node' | wc -l)"
echo "npm=$(command -v npm || echo absent)"
echo "dist_files=$(find /app/apps/api/dist -name '*.js' | wc -l)"
'@

try {
  # ---------------- static checks ----------------
  foreach ($k in @('api', 'authn', 'finance')) {
    $img = $images[$k]
    $u = Docker-Out @('run', '--rm', '--network', 'none', '--entrypoint', 'id', $img, '-u')
    $g = Docker-Out @('run', '--rm', '--network', 'none', '--entrypoint', 'id', $img, '-g')
    Check "$k uid:gid = 1000:1000" (($u.out.Trim() -eq '1000') -and ($g.out.Trim() -eq '1000')) "$($u.out.Trim()):$($g.out.Trim())"

    # Passed as base64: Windows PowerShell 5.1 mangles embedded double quotes in native arguments.
    $b64 = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(($contentScript -replace "`r", '')))
    $c = Docker-Out (@('run', '--rm', '--network', 'none') + $hard + @('--entrypoint', 'sh', $img, '-c', "echo $b64 | base64 -d | sh"))
    foreach ($l in ($c.out -split "`n")) { if ($l) { Log "  $k $l" } }
    $kv = @{}; foreach ($l in ($c.out -split "`n")) { if ($l -match '^([a-z_]+)=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
    Check "$k no devDependencies" ($kv['dev_packages'] -eq '0')
    Check "$k no TS sources / tests / source maps / .env" (($kv['ts_sources'] -eq '0') -and ($kv['tests'] -eq '0') -and ($kv['source_maps'] -eq '0') -and ($kv['env_files'] -eq '0'))
    Check "$k no migrations, no npm" (($kv['migrations'] -eq '0') -and ($kv['npm'] -eq 'absent'))
    Check "$k prisma engine (openssl-3) present" ([int]$kv['prisma_engine'] -ge 1)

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
      $u = Docker-Out @('exec', "$prefix-$k", 'sh', '-c', 'id -u; touch /app/.w 2>/dev/null && echo WRITABLE || echo READONLY')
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
    $u = Docker-Out @('exec', "$prefix-web", 'id', '-u')
    Check 'web running as uid 1000' ($u.out.Trim() -eq '1000') $u.out.Trim()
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
