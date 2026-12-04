<#
  ADR-0030 prototype step 1 - run the section 7 gates 1-3 against profile ws-e WITHOUT persisting
  anything: BEGIN; <prototype migration>; <gates.sql>; ROLLBACK. Fixed target (no parameters):
  container telvyn-ws-e-pg published on 127.0.0.1:5438, database telvyn_ws_e, instance marker
  telvyn-launch/ws-e (re-checked inside the SQL). Afterwards it verifies that no policy and no
  telvyn_rls schema remain. DB-backed: run it through scripts/launch/heavy-job.ps1.
  Usage (repository root):
    powershell -File apps/api/prisma/rls/prototype/run-gates.ps1
#>
$ErrorActionPreference = 'Stop'
$container = 'telvyn-ws-e-pg'
$db = 'telvyn_ws_e'
$root = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$migration = Join-Path $root 'prisma\migrations\20261211000000_rls_telecom_fraud_prototype\migration.sql'
$gates = Join-Path $PSScriptRoot 'gates.sql'

$port = (& docker port $container 5432/tcp) -join ' '
if ($LASTEXITCODE -ne 0 -or $port -notmatch '127\.0\.0\.1:5438$') { throw "ABORT: $container is not the ws-e Postgres on 127.0.0.1:5438 (got '$port')" }

$sql = "BEGIN;`n" + (Get-Content -Raw -Encoding UTF8 $migration) + "`n" + (Get-Content -Raw -Encoding UTF8 $gates) + "`nROLLBACK;`n"
$ErrorActionPreference = 'Continue'
$out = $sql | & docker exec -i $container psql -U telvyn -d $db -X -q -v ON_ERROR_STOP=1 -f - 2>&1
$code = $LASTEXITCODE
$out | ForEach-Object { "$_" }
"gates exit: $code"

# Sent on stdin: Windows PowerShell 5.1 strips embedded double quotes from native-command arguments.
$check = 'SELECT (SELECT count(*) FROM pg_policies) || '' policies, '' || (SELECT count(*) FROM pg_namespace WHERE nspname = ''telvyn_rls'') || '' telvyn_rls schema, '' || (SELECT count(*) FROM pg_class WHERE relrowsecurity) || '' tables with RLS, '' || (SELECT count(*) FROM "Tenant" WHERE slug LIKE ''rls-gate-%'') || '' gate tenants'';'
$left = ($check | & docker exec -i $container psql -U telvyn -d $db -X -q -At -f - 2>&1) -join ' '
"after rollback: $left"
if ($left -ne '0 policies, 0 telvyn_rls schema, 0 tables with RLS, 0 gate tenants') { throw 'ABORT: prototype state persisted - investigate before any other ws-e use' }
exit $code
