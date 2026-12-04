<#
  WS-D browser acceptance lane (WEB-E2E-001; docs/launch/WS-D-PLAYWRIGHT-LANE.md).
  Same disposable profiles, fixed targets and secret handling as scripts/test/e2e-local.ps1
  (INC-DB-001B). Never targets PostgreSQL 5432/5433/5434 or Redis 6379/6380/6381.

  Steps:
    1. production build of the web (NEXT_DIST_DIR=.next-acceptance, API at 127.0.0.1:3411)
       unless -SkipBuild; the build's edits to apps/web/tsconfig.json and next-env.d.ts are
       restored afterwards (only when those files were clean before) and the dist dir removed;
    2. the guarded Vitest harness (vitest.web-acceptance.config.ts: Gate A + Gate B + the
       exclusive run lease) boots the API on 127.0.0.1:3411, seeds run-scoped synthetic users
       and runs every apps/web/e2e/*.spec.ts with Playwright (next start on 127.0.0.1:3421).
  Credentials are read from the profile's gitignored file and never printed. A heavy job:
  run it only through scripts/launch/heavy-job.ps1. Exit code = the lane's result.

  Usage (from the repository root):
    powershell -File scripts/test/web-acceptance-local.ps1 -Profile verify-clean -OutDir "D:\Claude Dev\portal.telvyn-evidence\ws-d\web-e2e\<stamp>"
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('local-verify', 'verify-clean', 'ws-a', 'ws-e')][string]$Profile,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [switch]$SkipBuild
)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $repo

$outFull = [System.IO.Path]::GetFullPath($OutDir)
if ($outFull.StartsWith([System.IO.Path]::GetFullPath($repo), [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "ABORT: -OutDir must be outside the repository (evidence never goes into Git)"
}
New-Item -ItemType Directory -Force $outFull | Out-Null

function Read-KeyValueFile([string]$path) {
  if (-not (Test-Path $path)) { throw "ABORT: $path not found (see docs/DEVOPS.md)" }
  $kv = @{}
  Get-Content $path | Where-Object { $_ -match '^[A-Z_]+=' } | ForEach-Object { $k, $v = $_ -split '=', 2; $kv[$k] = $v.Trim('"') }
  return $kv
}

switch ($Profile) {
  'local-verify' { $envFile = '.env.inc-db-001b-verify'; $port = 5435; $dbName = 'telvyn_safety_verify'; $redisUrl = 'redis://127.0.0.1:6382/0' }
  'verify-clean' { $envFile = '.env.verify-clean'; $port = 5436; $dbName = 'telvyn_clean_verify'; $redisUrl = 'redis://127.0.0.1:6383/0' }
  'ws-a' { $envFile = '.env.ws-a'; $port = 5437; $dbName = 'telvyn_ws_a'; $redisUrl = 'redis://127.0.0.1:6384/0' }
  'ws-e' { $envFile = '.env.ws-e'; $port = 5438; $dbName = 'telvyn_ws_e'; $redisUrl = 'redis://127.0.0.1:6385/0' }
}
$kv = Read-KeyValueFile $envFile
foreach ($k in 'MIGRATOR_PASSWORD', 'APP_PASSWORD', 'AUTHN_PASSWORD', 'FINANCE_PASSWORD') {
  if ($kv[$k] -notmatch '^[0-9a-f]{32,}$') { throw "ABORT: $k in $envFile must be a hex secret of at least 32 characters" }
}
if ($kv.JWT_ACCESS_SECRET -notmatch '^[0-9a-f]{32,}$') { throw "ABORT: JWT_ACCESS_SECRET in $envFile must be a hex secret of at least 32 characters" }
if ($kv.APP_ENCRYPTION_KEY -notmatch '^[A-Za-z0-9+/]{43}=$') { throw "ABORT: APP_ENCRYPTION_KEY in $envFile must be 32 bytes base64" }
$app = "postgresql://telvyn_app:$($kv.APP_PASSWORD)@127.0.0.1:$port/$dbName"
$fix = "postgresql://telvyn_migrator:$($kv.MIGRATOR_PASSWORD)@127.0.0.1:$port/$dbName"
$authn = "postgresql://telvyn_authn:$($kv.AUTHN_PASSWORD)@127.0.0.1:$port/$dbName"
$finance = "postgresql://telvyn_finance:$($kv.FINANCE_PASSWORD)@127.0.0.1:$port/$dbName"
$pattern = "@127\.0\.0\.1:$port/$dbName`$"
foreach ($u in $app, $fix, $authn, $finance) {
  if ($u -notmatch $pattern) { throw "ABORT: derived URL is not the approved $Profile database target" }
}

$webDir = Join-Path $repo 'apps\web'
$distDir = '.next-acceptance'
$code = 1
try {
  if (-not $SkipBuild) {
    $buildTouched = @('apps/web/tsconfig.json', 'apps/web/next-env.d.ts')
    $dirtyBefore = @(git status --porcelain -- $buildTouched)
    $env:NEXT_DIST_DIR = $distDir; $env:NEXT_PUBLIC_API_URL = 'http://127.0.0.1:3411'; $env:NEXT_TELEMETRY_DISABLED = '1'
    Push-Location $webDir
    node node_modules/next/dist/bin/next build 2>&1
    $buildCode = $LASTEXITCODE
    Pop-Location
    Remove-Item Env:NEXT_PUBLIC_API_URL -ErrorAction SilentlyContinue
    "web build exit: $buildCode"
    if ($dirtyBefore.Count -eq 0) { git checkout -- $buildTouched 2>&1 }
    if ($buildCode -ne 0) { exit $buildCode }
  }
  $env:TELVYN_E2E_PROFILE = $Profile
  $env:DATABASE_URL = $app
  $env:E2E_FIXTURE_DATABASE_URL = $fix
  $env:AUTHN_DATABASE_URL = $authn
  $env:FINANCE_DATABASE_URL = $finance
  $env:REDIS_URL = $redisUrl
  $env:JWT_ACCESS_SECRET = $kv.JWT_ACCESS_SECRET; $env:APP_ENCRYPTION_KEY = $kv.APP_ENCRYPTION_KEY; $env:COOKIE_SECURE = 'false'
  $env:NEXT_DIST_DIR = $distDir
  $env:TELVYN_WEB_ACCEPTANCE_OUT = $outFull
  npx --yes pnpm@9.12.0 --filter @telvyn/api exec vitest run --config vitest.web-acceptance.config.ts 2>&1
  $code = $LASTEXITCODE
  "web acceptance exit: $code"
} finally {
  Remove-Item Env:TELVYN_E2E_PROFILE, Env:DATABASE_URL, Env:E2E_FIXTURE_DATABASE_URL, Env:AUTHN_DATABASE_URL, Env:FINANCE_DATABASE_URL, Env:REDIS_URL, Env:JWT_ACCESS_SECRET, Env:APP_ENCRYPTION_KEY, Env:COOKIE_SECURE, Env:NEXT_DIST_DIR, Env:TELVYN_WEB_ACCEPTANCE_OUT, Env:NEXT_TELEMETRY_DISABLED -ErrorAction SilentlyContinue
  $dist = Join-Path $webDir $distDir
  if (Test-Path $dist) { Remove-Item -Recurse -Force $dist }
}
exit $code
