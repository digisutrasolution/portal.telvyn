<#
  ADR-0030 prototype - run the section 7 gates 1-3 against profile ws-e WITHOUT persisting any
  fixture: BEGIN; [<prototype migration> unless installed]; <gates.sql>; ROLLBACK. Fixed target (no parameters):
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

# Persistent mode (Step 6): if the prototype migration is installed, run the gates against it;
# otherwise apply it inside the same rolled-back transaction (step-1 mode).
$installed = ("SELECT count(*) FROM _prisma_migrations WHERE migration_name = '20261211000000_rls_telecom_fraud_prototype' AND finished_at IS NOT NULL;" | & docker exec -i $container psql -U telvyn -d $db -X -q -At -f - 2>&1) -join ''
$body = if ($installed -eq '1') { '' } else { (Get-Content -Raw -Encoding UTF8 $migration) }
"mode: $(if ($installed -eq '1') { 'persistent (policies installed)' } else { 'rollback-only (migration inside the transaction)' })"
$sql = "BEGIN;`n" + $body + "`n" + (Get-Content -Raw -Encoding UTF8 $gates) + "`nROLLBACK;`n"
$ErrorActionPreference = 'Continue'
$out = $sql | & docker exec -i $container psql -U telvyn -d $db -X -q -v ON_ERROR_STOP=1 -f - 2>&1
$code = $LASTEXITCODE
$out | ForEach-Object { "$_" }
"gates exit: $code"

# Sent on stdin: Windows PowerShell 5.1 strips embedded double quotes from native-command arguments.
$check = 'SELECT (SELECT count(*) FROM pg_policies) || '' policies, '' || (SELECT count(*) FROM pg_namespace WHERE nspname = ''telvyn_rls'') || '' telvyn_rls schema, '' || (SELECT count(*) FROM pg_class WHERE relrowsecurity) || '' tables with RLS, '' || (SELECT count(*) FROM "Tenant" WHERE slug LIKE ''rls-gate-%'') || '' gate tenants'';'
$left = ($check | & docker exec -i $container psql -U telvyn -d $db -X -q -At -f - 2>&1) -join ' '
"after rollback: $left"
$expected = if ($installed -eq '1') { '33 policies, 1 telvyn_rls schema, 8 tables with RLS, 0 gate tenants' } else { '0 policies, 0 telvyn_rls schema, 0 tables with RLS, 0 gate tenants' }
if ($left -ne $expected) { throw "ABORT: unexpected state after rollback ('$left', expected '$expected') - investigate before any other ws-e use" }
exit $code
