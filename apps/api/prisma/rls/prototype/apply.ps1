<#
  ADR-0030 prototype - install the step-1 RLS migrations PERSISTENTLY on profile ws-e ONLY
  (owner-approved Step 6). Fixed target, no parameters: container telvyn-ws-e-pg on 127.0.0.1:5438,
  database telvyn_ws_e, marker telvyn-launch/ws-e. Additive only (prisma migrate deploy through
  scripts/launch/ws-env.ps1 -Action migrate, which also re-runs the existing drift and privilege
  checks unchanged). Never reset, never a shadow database.
  Order: roles-pre.sql (admin) -> ws-env migrate -> roles-post.sql (admin, always) -> rls-checks.sql.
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
  '== ws-env migrate (additive; existing drift + privilege checks)'
  Push-Location $repo
  try {
    & powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launch/ws-env.ps1 -Workstream ws-e -Action migrate
    if ($LASTEXITCODE -ne 0) { throw "ABORT: ws-env migrate failed (exit $LASTEXITCODE)" }
  } finally { Pop-Location }
} finally {
  '== roles-post (admin, always)'
  Invoke-AdminFile (Join-Path $here 'roles-post.sql')
}
'== RLS checks (additive)'
Invoke-AdminFile (Join-Path $here 'rls-checks.sql')
'APPLY_OK'
