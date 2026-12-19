<#
.SYNOPSIS
  Per-image verification for one locally built Telvyn image (WS-F, release gate R2 evidence).

.DESCRIPTION
  Read-only against the image; never pulls, pushes or publishes a port; never prints a secret value.
  Run AFTER the image is built (heavy-job) and alongside scripts/deploy/image-smoke.ps1.

  Checks (each PASS / FAIL, mandatory unless marked info):
    identity      image id (content digest), size, created, Config.User, healthcheck present
    uid           runtime uid / gid (probed with the image's node) = 1000 / 1000 (non-root)
    env-names     no secret-looking variable baked into the image config (names only are inspected)
    foreign       (api / authn / finance) the process refuses to start when a secret that belongs to
                  another service is present (ADR-0025 secret isolation); dummy value, no network
    trivy         fresh image scan (vuln + secret): 0 secrets, 0 fixable CRITICAL, and none of the six
                  preliminary fixable advisories (CVE-2026-90711, -111181, -77037, -77078, -82333,
                  -113872) present
    diff          (info) per-advisory diff against -BaselineDir\trivy-<service>-v2.json if present
    sbom          fresh CycloneDX image SBOM written, component count > 0

  Outputs into -OutDir: trivy-<service>.json, trivy-<service>.txt, trivy-diff-<service>.txt,
  image-<service>.cdx.json, verify-<service>.txt; prints VERIFY_OK / VERIFY_FAILED.

.EXAMPLE
  powershell -File scripts/deploy/verify-image.ps1 -Service api -Tag ws-f-74ef7bf -OutDir "D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\20261208-step7" -BaselineDir "D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\20261204-image-scan"
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('api', 'authn', 'finance', 'web')][string]$Service,
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9._-]+$')][string]$Tag,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string]$BaselineDir = '',
  [string]$TrivyPath = $(if ($env:TELVYN_TRIVY) { $env:TELVYN_TRIVY } else { 'C:\Users\user\ClaudeGlobalSkills\tools\trivy\0.76.2\trivy.exe' })
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$img = "telvyn-$($Service):$Tag"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$lines = New-Object System.Collections.Generic.List[string]
$failed = 0

function Log([string]$m) { $script:lines.Add($m); Write-Host $m }
function Check([string]$name, [bool]$ok, [string]$detail = '') {
  if (-not $ok) { $script:failed++ }
  Log ("{0}  {1}{2}" -f $(if ($ok) { 'PASS' } else { 'FAIL' }), $name, $(if ($detail) { "  ($detail)" } else { '' }))
}
function Docker-Out([string[]]$a) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $o = (& docker @a 2>&1 | ForEach-Object { "$_" }) -join "`n"; return @{ code = $LASTEXITCODE; out = $o } }
  finally { $ErrorActionPreference = $prev }
}

Log ("verify-image {0}  at {1}Z  repo HEAD {2}" -f $img, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss'), (& git -C $repoRoot rev-parse --short HEAD))

# ---- identity ----
$i = Docker-Out @('image', 'inspect', '--format', '{{json .}}', $img)
if ($i.code -ne 0) { Log "FAIL  image present ($img not found)"; Log 'VERIFY_FAILED'; exit 1 }
$meta = $i.out | ConvertFrom-Json
$sizeMB = [math]::Round($meta.Size / 1MB)
Log ("image id {0}  size {1} MB  created {2}  user '{3}'  revision label '{4}'" -f $meta.Id, $sizeMB, $meta.Created, $meta.Config.User,
  $(if ($meta.Config.Labels -and $meta.Config.Labels.PSObject.Properties.Name -contains 'org.opencontainers.image.revision') { $meta.Config.Labels.'org.opencontainers.image.revision' } else { '' }))
Check 'Config.User is numeric 1000:1000' ($meta.Config.User -eq '1000:1000') $meta.Config.User
$cfgNames = $meta.Config.PSObject.Properties.Name
$ep = if (($cfgNames -contains 'Entrypoint') -and $meta.Config.Entrypoint) { ($meta.Config.Entrypoint -join ' ') } else { '(none)' }
$cmd = if (($cfgNames -contains 'Cmd') -and $meta.Config.Cmd) { ($meta.Config.Cmd -join ' ') } else { '(none)' }
$baseName = if ($meta.Config.Labels -and $meta.Config.Labels.PSObject.Properties.Name -contains 'org.opencontainers.image.base.name') { $meta.Config.Labels.'org.opencontainers.image.base.name' } else { '(none)' }
Log ("info: entrypoint '{0}'  cmd '{1}'  base '{2}'  env SSL_CERT_FILE={3}" -f $ep, $cmd, $baseName, $(if (@($meta.Config.Env | Where-Object { $_ -like 'SSL_CERT_FILE=*' }).Count) { 'set' } else { 'unset' }))
$hasHc = ($meta.Config.PSObject.Properties.Name -contains 'Healthcheck') -and $meta.Config.Healthcheck -and $meta.Config.Healthcheck.Test
Check 'HEALTHCHECK defined' ([bool]$hasHc)

# ---- runtime uid ----
# Probed with the image's own `node` (no `id` binary in shell-less images, IMG-MIN-001).
$u = Docker-Out @('run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'node', $img, '-e', 'console.log(process.getuid())')
$g = Docker-Out @('run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', 'node', $img, '-e', 'console.log(process.getgid())')
Check 'runtime uid:gid = 1000:1000 (non-root)' (($u.out.Trim() -eq '1000') -and ($g.out.Trim() -eq '1000')) "$($u.out.Trim()):$($g.out.Trim())"

# ---- baked env names (names only) ----
$envNames = @($meta.Config.Env | ForEach-Object { ($_ -split '=', 2)[0] })
$bad = @($envNames | Where-Object { $_ -match '(SECRET|PASSWORD|PRIVATE|_KEY$|_KEY_|DATABASE_URL|REDIS_URL|TOKEN)' })
Check 'no secret-like variable baked into image config' ($bad.Count -eq 0) ("names: " + ($envNames -join ','))

# ---- secret isolation (foreign secret refused) ----
$foreign = @{ api = 'MFA_ENCRYPTION_KEY'; authn = 'DATABASE_URL'; finance = 'MFA_ENCRYPTION_KEY' }
if ($foreign.ContainsKey($Service)) {
  $name = $foreign[$Service]
  $f = Docker-Out @('run', '--rm', '--network', 'none', '--init', '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '-e', 'NODE_ENV=production', '-e', 'TRUSTED_PROXY_CIDRS=none', '-e', "$name=dummy-not-a-secret", $img)
  Check "refuses foreign secret $name (ADR-0025 isolation)" (($f.code -ne 0) -and ($f.out -match [regex]::Escape($name)) -and ($f.out -match 'another service')) "exit=$($f.code)"
}

# ---- trivy (vuln + secret), fresh ----
$trivy = (Get-Command -Name $TrivyPath -ErrorAction Stop).Source
$tj = Join-Path $OutDir "trivy-$Service.json"
$tt = Join-Path $OutDir "trivy-$Service.txt"
$prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
# --list-all-pkgs: the JSON also lists every DETECTED package per target (scanner-coverage evidence).
& $trivy image --image-src docker --skip-db-update --quiet --scanners vuln,secret --list-all-pkgs --format json --output $tj $img
$c1 = $LASTEXITCODE
& $trivy image --image-src docker --skip-db-update --quiet --scanners vuln,secret --severity CRITICAL,HIGH --format table --output $tt $img
$ErrorActionPreference = $prev
Check 'trivy image scan completed' (($c1 -eq 0) -and (Test-Path -LiteralPath $tj)) "exit=$c1"
if (Test-Path -LiteralPath $tj) {
  $doc = Get-Content -LiteralPath $tj -Raw | ConvertFrom-Json
  $sev = @{}; $secrets = 0; $fixC = 0; $fixH = 0; $ids = New-Object System.Collections.Generic.HashSet[string]
  foreach ($r in @($doc.Results)) {
    if ($r.PSObject.Properties.Name -contains 'Secrets' -and $r.Secrets) { $secrets += @($r.Secrets).Count }
    if ($r.PSObject.Properties.Name -contains 'Vulnerabilities' -and $r.Vulnerabilities) {
      foreach ($v in @($r.Vulnerabilities)) {
        $sev[$v.Severity] = 1 + $(if ($sev.ContainsKey($v.Severity)) { $sev[$v.Severity] } else { 0 })
        [void]$ids.Add($v.VulnerabilityID)
        $fx = ($v.PSObject.Properties.Name -contains 'FixedVersion') -and $v.FixedVersion
        if ($fx -and $v.Severity -eq 'CRITICAL') { $fixC++ }
        if ($fx -and $v.Severity -eq 'HIGH') { $fixH++ }
      }
    }
  }
  $n = { param($s) if ($sev.ContainsKey($s)) { $sev[$s] } else { 0 } }
  Log ("trivy: C={0} H={1} M={2} L={3} U={4}  fixable C/H={5}/{6}  secrets={7}  DB={8}" -f (& $n 'CRITICAL'), (& $n 'HIGH'), (& $n 'MEDIUM'), (& $n 'LOW'), (& $n 'UNKNOWN'), $fixC, $fixH, $secrets,
    $(if ($doc.PSObject.Properties.Name -contains 'Metadata') { 'see json' } else { '' }))
  Check 'trivy secret scan: 0 secrets' ($secrets -eq 0)
  Check 'no fixable CRITICAL (gate R2)' ($fixC -eq 0)
  foreach ($cve in 'CVE-2026-90711', 'CVE-2026-111181', 'CVE-2026-77037', 'CVE-2026-77078', 'CVE-2026-82333', 'CVE-2026-113872') {
    Check "preliminary finding $cve absent at image level" (-not $ids.Contains($cve))
  }
  Log ("info: fixable HIGH remaining = {0} (owner decision; not an automatic gate)" -f $fixH)
}

# ---- diff vs preliminary scan (info) ----
$base = if ($BaselineDir) { Join-Path $BaselineDir "trivy-$Service-v2.json" } else { '' }
if ($base -and (Test-Path -LiteralPath $base) -and (Test-Path -LiteralPath $tj)) {
  $d = Join-Path $OutDir "trivy-diff-$Service.txt"
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  & node (Join-Path $repoRoot 'scripts/deploy/trivy-diff.cjs') $base $tj | Set-Content -LiteralPath $d -Encoding utf8
  $ErrorActionPreference = $prev
  Get-Content -LiteralPath $d -TotalCount 2 | ForEach-Object { Log "diff: $_" }
  Log "info: per-advisory diff written to $(Split-Path $d -Leaf)"
} else {
  Log 'info: no preliminary baseline for this image (diff not applicable)'
}

# ---- SBOM, fresh ----
$sb = Join-Path $OutDir "image-$Service.cdx.json"
$prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
& $trivy image --image-src docker --skip-db-update --quiet --format cyclonedx --output $sb $img
$c2 = $LASTEXITCODE
$ErrorActionPreference = $prev
$comp = 0
if (($c2 -eq 0) -and (Test-Path -LiteralPath $sb)) {
  $sd = Get-Content -LiteralPath $sb -Raw | ConvertFrom-Json
  if ($sd.PSObject.Properties.Name -contains 'components' -and $sd.components) { $comp = @($sd.components).Count }
  Log ("sbom: {0} components  sha256 {1}" -f $comp, (Get-FileHash -Algorithm SHA256 -LiteralPath $sb).Hash.ToLowerInvariant())
}
Check 'fresh image SBOM written (components > 0)' ($comp -gt 0) "exit=$c2"

Log $(if ($failed -eq 0) { "VERIFY_OK $img" } else { "VERIFY_FAILED $img failures=$failed" })
Set-Content -LiteralPath (Join-Path $OutDir "verify-$Service.txt") -Value $lines -Encoding utf8
if ($failed -ne 0) { exit 1 }
