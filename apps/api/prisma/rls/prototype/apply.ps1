<#
  ADR-0030 prototype - install the step-1 RLS migrations PERSISTENTLY on profile ws-e ONLY
  (owner-approved Step 6). Fixed target, no parameters: container telvyn-ws-e-pg on 127.0.0.1:5438,
  database telvyn_ws_e, marker telvyn-launch/ws-e. Additive only (prisma migrate deploy through
  scripts/launch/ws-env.ps1 -Action migrate-only; the existing drift and privilege checks then run
  unchanged via -Action checks). Never reset, never a shadow database.
  Order: roles-pre.sql (admin) -> ws-env -Action migrate-only (no checks) -> roles-post.sql (admin,
  always) -> ws-env -Action checks (ALL existing drift + privilege checks, after the temporary
  membership is revoked) -> rls-checks.sql. Any failure fails this script.
  Preconditions: the database is bootstrapped (CI roles + trust roles, scripts/launch/ws-env.ps1
  -Action bootstrap) AND the DB instance marker telvyn.e2e_instance=telvyn-launch/ws-e already exists:
  roles-pre.sql and rls-checks.sql refuse without it. From an empty database: bootstrap (which marks),
  or re-mark with scripts/test/e2e-local.ps1 -Profile ws-e -Mark, BEFORE running this script.
  Usage (repository root):  powershell -File apps/api/prisma/rls/prototype/apply.ps1
  Cleanup: see evidence/ws-e/rls/ENVIRONMENT.md (cleanup.sql + re-run checks).
#>
$ErrorActionPreference = 'Stop'
$container = 'telvyn-ws-e-pg'
$db = 'telvyn_ws_e'
$here = $PSScriptRoot
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))))

function Invoke-AdminFile([string]$file) {
  $ErrorActionPreference = 'Continue'
  $out = (Get-Content -Raw -Encoding UTF8 $file) | & docker exec -i $container psql -U telvyn -d $db -X -q -At -v ON_ERROR_STOP=1 -f - 2>&1
  $code = $LASTEXITCODE
  $out | ForEach-Object { "  $_" }
  if ($code -ne 0) { throw "ABORT: $([IO.Path]::GetFileName($file)) failed (exit $code)" }
}

$port = (& docker port $container 5432/tcp) -join ' '
if ($LASTEXITCODE -ne 0 -or $port -notmatch '127\.0\.0\.1:5438$') { throw "ABORT: $container is not the ws-e Postgres on 127.0.0.1:5438 (got '$port')" }

'== roles-pre (admin)'
Invoke-AdminFile (Join-Path $here 'roles-pre.sql')
try {
  '== ws-env migrate-only (additive; checks run below, after roles-post)'
  Push-Location $repo
  try {
    & powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action migrate-only
    if ($LASTEXITCODE -ne 0) { throw "ABORT: ws-env migrate-only failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
} finally {
  '== roles-post (admin, always)'
  Invoke-AdminFile (Join-Path $here 'roles-post.sql')
}
'== ws-env checks (existing drift + privilege, unchanged; membership already revoked)'
Push-Location $repo
try {
  & powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action checks
  if ($LASTEXITCODE -ne 0) { throw "ABORT: ws-env checks failed (exit $LASTEXITCODE)" }
} finally { Pop-Location }
'== RLS checks (additive)'
Invoke-AdminFile (Join-Path $here 'rls-checks.sql')
'APPLY_OK'
