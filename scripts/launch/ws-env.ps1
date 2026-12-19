<#
  Launch control (C0) - provision and check a disposable WORKSTREAM data plane
  (E2E profiles ws-a / ws-e). See docs/LAUNCH_CONTROL.md and docs/DEVOPS.md.

  Fixed, non-overridable targets (there is no host/port/database parameter):
    ws-a  Compose project telvyn-ws-a (docker-compose.ws-a.yml): PG 127.0.0.1:5437 DB telvyn_ws_a,
          Redis 127.0.0.1:6384 db 0, marker telvyn-launch/ws-a, secrets .env.ws-a
    ws-e  Compose project telvyn-ws-e (docker-compose.ws-e.yml): PG 127.0.0.1:5438 DB telvyn_ws_e,
          Redis 127.0.0.1:6385 db 0, marker telvyn-launch/ws-e, secrets .env.ws-e

  Actions (run from a Telvyn worktree root; the env file is per worktree and gitignored)
    init-secrets  create .env.ws-x with fresh random secrets (refuses to overwrite; never prints values)
    up            check ports are free or already ours, then `docker compose up -d`, wait for health,
                  then harden-auth
    harden-auth   install scripts/launch/ws-pg-hba.conf (WS-ENV-HBA-001) into the container's data
                  directory, validate it, reload the config, assert it (idempotent; data kept)
    auth-check    negative + positive authentication probes: passwordless / wrong-password logins as
                  every LOGIN role must be refused; each LOGIN role logs in with its own password;
                  runtime roles hold no role membership (no SET ROLE path to the migrator/superuser)
    bootstrap     ONLY on a verified, EMPTY database: CI role bootstrap, trust roles, passwords (stdin),
                  pre-migration, `prisma migrate deploy` + seed as telvyn_migrator, post-migration
                  (always), runtime grants, drift + privilege checks, instance markers
    migrate       additive: pre -> migrate deploy (+seed) -> post -> grants -> checks (never a reset)
    checks        drift check (admin), privilege check (telvyn_app), migration count, marker
    status        container identity/health, migration count, marker
    stop          `docker compose stop` for THIS workstream's two containers only (data kept)
  There is deliberately no action that deletes a volume, resets or drops a database.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('ws-a', 'ws-e')][string]$Workstream,
  [Parameter(Mandatory = $true)][ValidateSet('init-secrets', 'up', 'harden-auth', 'auth-check', 'bootstrap', 'migrate', 'migrate-only', 'checks', 'status', 'stop')][string]$Action
)
# 'Continue': native tools (docker, psql, prisma) write progress to stderr; every step checks
# its exit code explicitly and throws, which still terminates the script.
$ErrorActionPreference = 'Continue'
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $repo

$cfgs = @{
  'ws-a' = @{ pg = 5437; redis = 6384; db = 'telvyn_ws_a'; project = 'telvyn-ws-a'; marker = 'telvyn-launch/ws-a'; identity = 'launch/ws-a' }
  'ws-e' = @{ pg = 5438; redis = 6385; db = 'telvyn_ws_e'; project = 'telvyn-ws-e'; marker = 'telvyn-launch/ws-e'; identity = 'launch/ws-e' }
}
$c = $cfgs[$Workstream]
$envFile = ".env.$Workstream"; $compose = "docker-compose.$Workstream.yml"
$pgC = "$($c.project)-pg"; $redisC = "$($c.project)-redis"
# Defence in depth: never the protected data planes (INC-DB-001, owner decision D9).
if (@(5432, 5433, 5434, 5435, 5436) -contains $c.pg -or @(6379, 6380, 6381, 6382, 6383) -contains $c.redis) { throw 'ABORT: protected or foreign port in workstream config' }

function Read-Env {
  if (-not (Test-Path $envFile)) { throw "ABORT: $envFile not found; run -Action init-secrets first" }
  $kv = @{}
  Get-Content $envFile | Where-Object { $_ -match '^[A-Z_]+=' } | ForEach-Object { $k, $v = $_ -split '=', 2; $kv[$k] = $v }
  foreach ($k in 'POSTGRES_PASSWORD', 'MIGRATOR_PASSWORD', 'APP_PASSWORD', 'AUTHN_PASSWORD', 'FINANCE_PASSWORD', 'JWT_ACCESS_SECRET') {
    if ($kv[$k] -notmatch '^[0-9a-f]{32,}$') { throw "ABORT: $k in $envFile must be a hex secret of at least 32 characters" }
  }
  return $kv
}
function New-Hex([int]$bytes) { $b = New-Object byte[] $bytes; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return (($b | ForEach-Object { $_.ToString('x2') }) -join '') }

# Container identity: image, loopback binding and Compose project must all match exactly.
function Get-ContainerIdentity([string]$name, [string]$internalPort) {
  # Parsed from `docker inspect` JSON (Windows PowerShell mangles quoted Go templates).
  $raw = (docker inspect $name 2>$null | Out-String)
  if ($LASTEXITCODE -ne 0 -or -not $raw.Trim()) { return 'missing' }
  $j = @($raw | ConvertFrom-Json)[0]
  $b = @($j.NetworkSettings.Ports."$internalPort")
  $bind = 'unpublished'; if ($b.Count -eq 1 -and $b[0]) { $bind = "$($b[0].HostIp):$($b[0].HostPort)" } elseif ($b.Count -gt 1) { $bind = 'multiple' }
  $health = 'none'; if ($j.State.PSObject.Properties['Health'] -and $j.State.Health) { $health = $j.State.Health.Status }
  return "$($j.Config.Image)|$bind|$($j.Config.Labels.'com.docker.compose.project')|$health"
}
# Container identity: image, single loopback binding, Compose project and health must all match exactly.
# Every database action also requires the hardened client authentication (WS-ENV-HBA-001) unless
# -SkipHba (only harden-auth itself, which installs it).
function Assert-Identity([switch]$SkipHba) {
  $got = Get-ContainerIdentity $pgC '5432/tcp'
  $want = "postgres:18-alpine|127.0.0.1:$($c.pg)|$($c.project)|healthy"
  if ($got -ne $want) { throw "ABORT: container identity mismatch for $pgC (got $got; expected $want)" }
  $rgot = Get-ContainerIdentity $redisC '6379/tcp'
  $rwant = "redis:7-alpine|127.0.0.1:$($c.redis)|$($c.project)|healthy"
  if ($rgot -ne $rwant) { throw "ABORT: container identity mismatch for $redisC (got $rgot; expected $rwant)" }
  $db = (Invoke-Admin -Sql 'SELECT current_database() || ''|'' || current_user || ''|'' || current_setting(''server_version_num'')' -Quiet)
  if ($db -notmatch "^$($c.db)\|telvyn\|18\d{4}$") { throw "ABORT: connected database identity mismatch" }
  if (-not $SkipHba) { Assert-HardenedHba; Assert-HbaLoaded }
}

# WS-ENV-HBA-001 / GOV-AUTH-001: the stock postgres image trusts the socket and loopback TCP for
# every role. The canonical file keeps socket trust for the bootstrap superuser `telvyn` only (the
# sanctioned admin path) and requires SCRAM for everything else. pg_hba_file_rules reads the file on
# disk, so it is validated BEFORE the reload; a reload never applies a file that has errors.
$hbaSource = Join-Path $PSScriptRoot 'ws-pg-hba.conf'
function Get-HbaViolations {
  # Rules allowed: local/all/{telvyn}/trust; anything else must be scram-sha-256 and not replication.
  return (Invoke-Admin -Sql @"
SELECT coalesce(string_agg(format('%s:%s/%s/%s/%s%s', line_number, coalesce(type, '?'), coalesce(array_to_string(database, ','), '?'), coalesce(array_to_string(user_name, ','), '?'), coalesce(auth_method, '?'), coalesce(' ERR ' || error, '')), '; ' ORDER BY line_number), '')
  FROM pg_hba_file_rules
 WHERE error IS NOT NULL
    OR 'replication' = ANY (database)
    OR NOT ((type = 'local' AND database = '{all}' AND user_name = '{telvyn}' AND auth_method = 'trust')
            OR auth_method = 'scram-sha-256')
"@ -Quiet)
}
function Assert-HardenedHba {
  $v = Get-HbaViolations
  $n = Invoke-Admin -Sql "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NULL" -Quiet
  if ($v -or [int]$n -lt 1) { throw "ABORT: $pgC client authentication is not hardened (WS-ENV-HBA-001): $v. Run -Action harden-auth." }
}
# pg_hba_file_rules shows the file ON DISK, not the rules the server has loaded: a reload silently
# keeps the previous rules when the new file has any error (2026-12-15: a BOM on line 1 did exactly
# that). The loaded state is therefore proven by behaviour with a canary role that does NOT exist,
# so no session is ever established: under `trust` the server accepts the authentication step and
# then reports "role ... does not exist"; under scram-sha-256 it first demands a password (mock
# authentication), which psql -w reports as "no password supplied".
function Assert-HbaLoaded([int]$Tries = 1) {
  $canary = 'telvyn_hba_canary'
  $exists = Invoke-Admin -Sql "SELECT count(*) FROM pg_roles WHERE rolname = '$canary'" -Quiet
  if ($exists -ne '0') { throw "ABORT: canary role $canary must not exist" }
  for ($i = 1; $i -le $Tries; $i++) {
    # Stringify each line: Out-String would wrap a long native stderr ErrorRecord at the console width.
    $res = @()
    foreach ($h in @(@('-h', '127.0.0.1'), @())) {
      $o = (& docker exec $pgC psql @h -U $canary -d $c.db -w -X -At -c 'SELECT 1' 2>&1 | ForEach-Object { "$_" }) -join ' '
      $res += $(if ($o -match 'no password supplied') { 'scram' } elseif ($o -match 'does not exist') { 'TRUST' } else { 'UNKNOWN' })
    }
    if (($res -join ',') -eq 'scram,scram') { return }
    if ($i -lt $Tries) { Start-Sleep -Seconds 2 }
  }
  throw "ABORT: $pgC LOADED client authentication is not hardened (canary tcp,socket = $($res -join ',')); the server kept older rules - check the hba file and the server log"
}
function Set-HardenedHba {
  if (-not (Test-Path $hbaSource)) { throw "ABORT: $hbaSource not found" }
  $want = ((Get-Content -Raw -Encoding UTF8 $hbaSource) -replace "`r", '')
  if ($want -match '[^\x09\x0A\x20-\x7E]') { throw 'ABORT: ws-pg-hba.conf must be printable ASCII' }
  $path = Invoke-Admin -Sql 'SHOW hba_file' -Quiet
  if ($path -notmatch '^/var/lib/postgresql/[0-9]+/docker/pg_hba\.conf$') { throw "ABORT: unexpected hba_file path '$path'" }
  # Byte-exact comparison (md5 of the file in the container vs the canonical LF bytes): a decoded text
  # comparison would hide a BOM, which makes the whole file invalid for the server.
  $want = $want.TrimEnd("`n") + "`n"
  $md5 = [System.Security.Cryptography.MD5]::Create()
  $wantMd5 = (($md5.ComputeHash([System.Text.Encoding]::ASCII.GetBytes($want)) | ForEach-Object { $_.ToString('x2') }) -join '')
  $curMd5 = ((docker exec $pgC md5sum $path 2>&1 | Out-String).Trim() -split '\s+')[0]
  if ($LASTEXITCODE -ne 0) { throw "ABORT: cannot read $path in $pgC" }
  if ($curMd5 -eq $wantMd5) { "== hba: $pgC already has the canonical file ($path, md5 $wantMd5)" }
  else {
    # Keep the first pre-hardening original next to it (never overwritten), then replace atomically
    # as the postgres OS user (owner 0600, as initdb creates it).
    # No double quotes in sh scripts: Windows PowerShell 5.1 strips them from native arguments
    # (the validated path contains no blanks or shell metacharacters).
    $sh = 'f=$1; [ -f $f.pre-ws-hardening ] || cp -p $f $f.pre-ws-hardening || exit 11; tr -d ''\r\357\273\277'' > $f.tmp && chmod 600 $f.tmp && mv $f.tmp $f'
    # Windows PowerShell appends a newline (and may prepend a BOM) when piping to a native program:
    # send the text without its final newline; tr removes CR and BOM bytes (the source is ASCII-only).
    $null = $want.TrimEnd("`n") | & docker exec -i -u postgres $pgC sh -c $sh sh $path 2>&1
    if ($LASTEXITCODE -ne 0) { throw "ABORT: writing $path in $pgC failed (exit $LASTEXITCODE)" }
    $newMd5 = ((docker exec $pgC md5sum $path 2>&1 | Out-String).Trim() -split '\s+')[0]
    $v = Get-HbaViolations
    if ($newMd5 -ne $wantMd5) { $v = "$v content md5 $newMd5 differs from canonical $wantMd5" }
    if ($v) {
      $null = & docker exec -u postgres $pgC sh -c 'cp -p $1.pre-ws-hardening $1' sh $path 2>&1
      throw "ABORT: installed hba file failed validation ($v); original restored, nothing reloaded"
    }
    "== hba: canonical file installed in $pgC ($path; original kept as pg_hba.conf.pre-ws-hardening)"
  }
  $r = Invoke-Admin -Sql 'SELECT pg_reload_conf()' -Quiet
  if ($r -ne 't') { throw 'ABORT: pg_reload_conf() did not return true' }
  Assert-HardenedHba
  Assert-HbaLoaded -Tries 5
  '== hba: reloaded; rules = local telvyn trust (socket admin path only), scram-sha-256 for every other connection, no replication'
}

# Authentication probes run INSIDE the container (`docker exec ... psql -h <loopback>`): the paths the
# 2026-12-14 incident used. Passwords travel only through the PGPASSWORD environment of this process
# (docker exec -e PGPASSWORD, value not on the command line) and are never printed.
$loginRoles = @(@{ r = 'telvyn_migrator'; k = 'MIGRATOR_PASSWORD' }, @{ r = 'telvyn_app'; k = 'APP_PASSWORD' },
  @{ r = 'telvyn_authn'; k = 'AUTHN_PASSWORD' }, @{ r = 'telvyn_finance'; k = 'FINANCE_PASSWORD' })
function Invoke-Probe([string]$role, [string[]]$hostArgs, $password) {
  $a = @('exec', '-i')
  # $null = no password at all (PGPASSWORD is not passed into the container).
  if ($null -ne $password) { $env:PGPASSWORD = $password; $a += @('-e', 'PGPASSWORD') }
  try {
    $out = (& docker @($a + @($pgC, 'psql') + $hostArgs + @('-U', $role, '-d', $c.db, '-w', '-X', '-At', '-c', "SELECT current_user || '|' || session_user")) 2>&1 | ForEach-Object { "$_" }) -join "`n"
    $code = $LASTEXITCODE
  } finally { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
  return @{ code = $code; out = $out }
}
function Invoke-AuthCheck($kv) {
  # Never probe a real LOGIN role unless the LOADED rules are proven hardened first: under trust a
  # passwordless probe would itself be the forbidden login (GOV-AUTH-001).
  Assert-HbaLoaded
  $fail = 0
  $paths = @(@{ n = 'tcp 127.0.0.1'; a = @('-h', '127.0.0.1') }, @{ n = 'tcp ::1'; a = @('-h', '::1') }, @{ n = 'unix socket'; a = @() })
  foreach ($lr in $loginRoles) {
    foreach ($p in $paths) {
      # 1. No password at all (-w: never prompt). Must be refused BY AUTHENTICATION, not by any other error.
      $x = Invoke-Probe $lr.r $p.a $null
      if ($x.code -ne 0 -and $x.out -match 'no password supplied') { "  NEG_OK   $($lr.r) passwordless via $($p.n): refused (password required)" }
      elseif ($x.code -ne 0 -and $p.n -eq 'tcp ::1' -and $x.out -match 'Address not available|Connection refused|could not connect') { "  NEG_NA   $($lr.r) via $($p.n): no IPv6 loopback listener (not reachable)" }
      else { $fail++; "  NEG_FAIL $($lr.r) passwordless via $($p.n): exit $($x.code) ($(($x.out -split "`n")[0]))" }
    }
    # 2. Wrong password over loopback TCP.
    $x = Invoke-Probe $lr.r @('-h', '127.0.0.1') (New-Hex 24)
    if ($x.code -ne 0 -and $x.out -match 'password authentication failed') { "  NEG_OK   $($lr.r) wrong password via tcp 127.0.0.1: refused" }
    else { $fail++; "  NEG_FAIL $($lr.r) wrong password via tcp 127.0.0.1: exit $($x.code)" }
    # 3. Own password over loopback TCP: the supported credential path still works, as that role.
    $x = Invoke-Probe $lr.r @('-h', '127.0.0.1') $kv[$lr.k]
    if ($x.code -eq 0 -and $x.out -eq "$($lr.r)|$($lr.r)") { "  POS_OK   $($lr.r) with its password via tcp 127.0.0.1: current_user = session_user = $($lr.r)" }
    else { $fail++; "  POS_FAIL $($lr.r) with its password via tcp 127.0.0.1: exit $($x.code)" }
  }
  # 4. No role-membership path from a runtime/migrator LOGIN role to the migrator, superuser or another identity.
  $m = Invoke-Admin -Sql "SELECT coalesce(string_agg(u.rolname || '->' || g.rolname, ',' ORDER BY u.rolname, g.rolname), '') FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname IN ('telvyn_app','telvyn_authn','telvyn_finance','telvyn_migrator')" -Quiet
  $s = Invoke-Admin -Sql "SELECT coalesce(string_agg(rolname, ','), '') FROM pg_roles WHERE rolname IN ('telvyn_app','telvyn_authn','telvyn_finance','telvyn_migrator') AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)" -Quiet
  if ($m) { $fail++; "  MEMBER_FAIL login roles hold memberships: $m" } else { '  MEMBER_OK no membership for telvyn_app / telvyn_authn / telvyn_finance / telvyn_migrator (no SET ROLE path)' }
  if ($s) { $fail++; "  ATTR_FAIL elevated attributes on: $s" } else { '  ATTR_OK  no SUPERUSER / CREATEROLE / CREATEDB / BYPASSRLS / REPLICATION on the LOGIN roles' }
  if ($fail -gt 0) { throw "ABORT: auth-check found $fail failure(s)" }
  "AUTH_CHECK_OK: $pgC"
}
function Invoke-Admin([string]$Sql = '', [string]$File = '', [string[]]$Vars = @(), [switch]$Quiet, [switch]$Secret) {
  $a = @('exec', '-i', $pgC, 'psql', '-U', 'telvyn', '-d', $c.db, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1')
  foreach ($v in $Vars) { $a += @('-v', $v) }
  if ($File) { $out = (Get-Content -Raw -Encoding UTF8 $File) | & docker @($a + @('-f', '-')) 2>&1 }
  else { $out = $Sql | & docker @($a + @('-f', '-')) 2>&1 }
  if ($LASTEXITCODE -ne 0 -and $Secret) { throw 'ABORT: admin psql failed (secret-bearing statement; output suppressed)' }
  if ($LASTEXITCODE -ne 0) { $out | Select-Object -Last 15 | ForEach-Object { "  $_" }; throw "ABORT: admin psql failed ($File$(if(-not $File){'inline SQL'}))" }
  if ($Quiet) { return (($out | Out-String).Trim()) }
  $out | Where-Object { "$_" -match '_OK|OK$|NOTICE' } | ForEach-Object { "  $_" }
}
function Invoke-AsApp([string]$File, $kv) {
  $env:PGPASSWORD = $kv.APP_PASSWORD
  try {
    $out = (Get-Content -Raw -Encoding UTF8 $File) | & docker exec -i -e PGPASSWORD $pgC psql -h 127.0.0.1 -U telvyn_app -d $c.db -X -q -At -v ON_ERROR_STOP=1 -f - 2>&1
    $code = $LASTEXITCODE
  } finally { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
  $out | Where-Object { "$_" -match '_OK|FAIL|ERROR' } | ForEach-Object { "  $_" }
  if ($code -ne 0) { throw "ABORT: privilege check failed (exit $code)" }
}
function Invoke-Prisma([string[]]$PArgs, $kv) {
  $env:DATABASE_URL = "postgresql://telvyn_migrator:$($kv.MIGRATOR_PASSWORD)@127.0.0.1:$($c.pg)/$($c.db)"
  try {
    $out = & npx --yes pnpm@9.12.0 --filter '@telvyn/api' exec prisma @PArgs 2>&1
    $code = $LASTEXITCODE
  } finally { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue }
  # Write-Host: echoed lines must not become part of the function's return value.
  $out | Where-Object { "$_" -match 'applied|migrations found|No pending|Error|error|P\d{4}|seed' } | Select-Object -Last 8 | ForEach-Object { Write-Host "  $_" }
  return $code
}
function Get-MigrationCount { return (Invoke-Admin -Sql "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL" -Quiet) }
# C0.1 (WS-A window incident): at rest telvyn_migrator must hold NO role membership. A
# deployment that was interrupted before its always-run post step (for example a caller piping
# this script into `Select-Object -First`, which stops the child early) would otherwise leave a
# temporary SET/INHERIT grant open without any check noticing.
function Get-OpenMigratorMemberships {
  return (Invoke-Admin -Sql "SELECT coalesce(string_agg(g.rolname, ',' ORDER BY g.rolname), '') FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'telvyn_migrator'" -Quiet)
}
function Assert-NoOpenMigratorMembership {
  $open = Get-OpenMigratorMemberships
  if ($open) { throw "ABORT: telvyn_migrator still holds temporary membership(s): $open. A deployment window was left open; close it with its post script, then re-run." }
  '== migrator memberships: none (deployment window closed)'
}
function Invoke-Checks($kv) {
  Assert-NoOpenMigratorMembership
  '== drift (admin)'; Invoke-Admin -File scripts/db/ledger-drift-check.sql
  '== privilege (telvyn_app)'; Invoke-AsApp scripts/db/ci-privilege-check.sql $kv
  "== migrations applied: $(Get-MigrationCount)"
  $m = Invoke-Admin -Sql "SELECT coalesce(string_agg(s, ','), '') FROM pg_db_role_setting r JOIN pg_database d ON d.oid = r.setdatabase, unnest(r.setconfig) s WHERE d.datname = current_database() AND r.setrole = 0 AND s LIKE 'telvyn.e2e_instance=%'" -Quiet
  "== db marker: $m"
}
# Migration bytes must equal the LF repository blobs (.gitattributes eol=lf): a CRLF checkout
# would apply CR bytes into function bodies and record CRLF checksums (launch C0 finding).
function Assert-MigrationBytes {
  $bad = @(Get-ChildItem -Path apps/api/prisma/migrations -Recurse -Include migration.sql, migration_lock.toml |
    Where-Object { ([System.IO.File]::ReadAllBytes($_.FullName)) -contains [byte]13 })
  if ($bad.Count -gt 0) {
    throw "ABORT: $($bad.Count) migration file(s) contain CR bytes on disk. Re-check them out as LF (delete the working copies, then git checkout -- apps/api/prisma/migrations) before migrating."
  }
}
function Invoke-Migrate($kv) {
  Assert-MigrationBytes
  # C0.1: close any ledger window a previously interrupted run left open before opening a new one
  # (idempotent revoke + assertions).
  '== post-migration (pre-flight close)'; Invoke-Admin -File scripts/db/ledger-migration-post.sql -Vars @("db_name=$($c.db)", 'allow_ci=1')
  '== pre-migration'; Invoke-Admin -File scripts/db/ledger-migration-pre.sql -Vars @("db_name=$($c.db)", 'allow_ci=1')
  $mrc = 1
  try {
    '== prisma migrate deploy (telvyn_migrator)'; $mrc = Invoke-Prisma @('migrate', 'deploy') $kv
    if ($mrc -eq 0) { '== prisma db seed'; $mrc = Invoke-Prisma @('db', 'seed') $kv }
  } finally {
    '== post-migration (always)'; Invoke-Admin -File scripts/db/ledger-migration-post.sql -Vars @("db_name=$($c.db)", 'allow_ci=1')
  }
  if ($mrc -ne 0) { throw "ABORT: migrate/seed failed (exit $mrc)" }
  '== runtime grants'; Invoke-Admin -File scripts/db/ci-bootstrap-grants.sql -Vars @('ci_ephemeral=1', "db_name=$($c.db)")
}

switch ($Action) {
  'init-secrets' {
    if (Test-Path $envFile) { "REFUSED: $envFile already exists (never overwritten)"; exit 3 }
    $key = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($key)
    $lines = @(
      "# Launch C0 - disposable $Workstream environment secrets. Gitignored. Never print, copy or commit.",
      "POSTGRES_PASSWORD=$(New-Hex 24)", "MIGRATOR_PASSWORD=$(New-Hex 24)", "APP_PASSWORD=$(New-Hex 24)",
      "AUTHN_PASSWORD=$(New-Hex 24)", "FINANCE_PASSWORD=$(New-Hex 24)", "JWT_ACCESS_SECRET=$(New-Hex 32)",
      "APP_ENCRYPTION_KEY=$([Convert]::ToBase64String($key))")
    [System.IO.File]::WriteAllText((Join-Path $repo $envFile), (($lines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))
    $ignored = (git check-ignore $envFile)
    if (-not $ignored) { Remove-Item $envFile; throw "ABORT: $envFile is not gitignored; removed" }
    "CREATED: $envFile (7 secrets; values not shown; gitignored)"
  }
  'up' {
    $null = Read-Env
    foreach ($p in $c.pg, $c.redis) {
      $l = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue
      if ($l) {
        $owner = (docker ps --filter "publish=$p" --format '{{.Names}}')
        if (@($pgC, $redisC) -notcontains $owner) { throw "ABORT: port $p is in use by something other than $($c.project) - nothing started" }
      }
    }
    docker compose --env-file $envFile -p $c.project -f $compose up -d 2>&1 | ForEach-Object { "  $_" }
    if ($LASTEXITCODE -ne 0) { throw 'ABORT: docker compose up failed' }
    for ($i = 0; $i -lt 30; $i++) {
      if ((Get-ContainerIdentity $pgC '5432/tcp') -like '*|healthy' -and (Get-ContainerIdentity $redisC '6379/tcp') -like '*|healthy') { break }
      Start-Sleep -Seconds 2
    }
    Assert-Identity -SkipHba
    Set-HardenedHba
    Assert-Identity
    "UP: $($c.project) healthy (PG 127.0.0.1:$($c.pg) $($c.db), Redis 127.0.0.1:$($c.redis))"
  }
  'bootstrap' {
    $kv = Read-Env
    Assert-Identity
    $objs = Invoke-Admin -Sql "SELECT (SELECT count(*) FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')) || '|' || (SELECT count(*) FROM pg_db_role_setting) || '|' || (SELECT count(*) FROM pg_roles WHERE rolname IN ('telvyn_migrator','telvyn_app','telvyn_authn','telvyn_finance','telvyn_ledger_fn','telvyn_fin_gov'))" -Quiet
    if ($objs -ne '0|0|0') { "REFUSED: $($c.db) is not an empty, never-bootstrapped database (objects|settings|roles = $objs). Use -Action migrate for additive changes."; exit 3 }
    # Server-identity declaration (S13 bootstrap identity): mark the verified-empty database, then
    # declare that identity, the container's server port 5432 and no other database to both role
    # bootstraps; they refuse before any role change if the live server differs.
    '== server-identity marker'; $null = Invoke-Admin -Sql "ALTER DATABASE $($c.db) SET telvyn.env_identity = '$($c.identity)'" -Quiet
    $idVars = @("env_identity=$($c.identity)", 'server_port=5432')
    '== CI role bootstrap'; Invoke-Admin -File scripts/db/ci-bootstrap-roles.sql -Vars (@('ci_ephemeral=1', "db_name=$($c.db)") + $idVars)
    '== trust roles (ADR-0023 TB-R1)'; Invoke-Admin -File scripts/db/trust-roles-bootstrap.sql -Vars (@('confirm_target=1', "db_name=$($c.db)") + $idVars)
    '== login passwords (stdin; not shown)'
    $pw = "ALTER ROLE telvyn_migrator PASSWORD '$($kv.MIGRATOR_PASSWORD)'; ALTER ROLE telvyn_app PASSWORD '$($kv.APP_PASSWORD)'; ALTER ROLE telvyn_authn PASSWORD '$($kv.AUTHN_PASSWORD)'; ALTER ROLE telvyn_finance PASSWORD '$($kv.FINANCE_PASSWORD)';"
    $null = Invoke-Admin -Sql $pw -Quiet -Secret; $pw = $null
    Invoke-Migrate $kv
    Invoke-Checks $kv
    '== instance markers'
    & powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test/e2e-local.ps1 -Profile $Workstream -Mark | Where-Object { "$_" -match 'exit|OK|marker|Gate|REFUS|ABORT' } | ForEach-Object { "  $_" }
    if ($LASTEXITCODE -ne 0) { throw 'ABORT: marking failed' }
    Invoke-Checks $kv | Select-Object -Last 2
    "BOOTSTRAPPED: $($c.db)"
  }
  # WS-ENV-HBA-001: idempotent; needs no secrets. Data and container are kept (config reload only).
  'harden-auth' { Assert-Identity -SkipHba; Set-HardenedHba }
  'auth-check' { $kv = Read-Env; Assert-Identity; Invoke-AuthCheck $kv }
  'migrate' { $kv = Read-Env; Assert-Identity; Invoke-Migrate $kv; Invoke-Checks $kv }
  # Additive (SEC-RLS-001 / C0 tooling): the same migration path (identity, LF bytes, pre/post
  # ledger scripts, deploy, seed, runtime grants) WITHOUT the checks, for callers that must
  # revoke temporary deployment memberships before verifying. Run -Action checks next.
  'migrate-only' { $kv = Read-Env; Assert-Identity; Invoke-Migrate $kv; '== checks NOT run (migrate-only); run -Action checks next' }
  'checks' { $kv = Read-Env; Assert-Identity; Invoke-Checks $kv }
  'status' {
    docker ps -a --filter "label=com.docker.compose.project=$($c.project)" --format '{{.Names}}  {{.Status}}  {{.Ports}}'
    try {
      Assert-Identity; "migrations applied: $(Get-MigrationCount)"
      $open = Get-OpenMigratorMemberships
      if ($open) { "WARNING: telvyn_migrator holds open membership(s): $open (deployment window left open)"; exit 4 }
      'migrator memberships: none'
    } catch { "not ready: $($_.Exception.Message)" }
  }
  'stop' {
    docker compose --env-file $envFile -p $c.project -f $compose stop 2>&1 | ForEach-Object { "  $_" }
    "STOPPED: $($c.project) (volume kept)"
  }
}
