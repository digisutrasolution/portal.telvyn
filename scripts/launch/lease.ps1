<#
  Launch control (C0) - shared-file ownership leases. See docs/LAUNCH_CONTROL.md.

  A shared file (docs/CHANGELOG.md, docs/PROJECT_STATE.md, the OpenAPI contract,
  schema.prisma, ci.yml, ...) may be edited by a workstream only while it holds a
  controller-issued lease. Workstreams REQUEST a lease through the queue
  (queue.ps1 -Kind lease-request); only the controller GRANTS one. A lease is the file
  LEASES\<encoded-path>.json, created exclusively, so two leases on one file can never
  coexist. Released or expired leases are moved (never deleted) to LEASES\released.

  Actions
    grant    (controller) -Path <repo-relative path> -Workstream ws-x [-Hours 8] [-Reason "..."]
             [-ReplaceExpired]  (move an EXPIRED lease to released first; a live one is never replaced)
    check    -Path <path> -Workstream ws-x   exit 0 = held by that workstream and unexpired, else 3
    release  -Path <path> -Workstream ws-x   (the holder, or the controller)
    list
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('grant', 'check', 'release', 'list')][string]$Action,
  [string]$Path = '',
  [string]$Workstream = '',
  [int]$Hours = 8,
  [string]$Reason = '',
  [switch]$ReplaceExpired
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launch-common.ps1')
$home_ = Get-LaunchHome
$lDir = Join-Path $home_ 'LEASES'; $rDir = Join-Path $home_ 'LEASES\released'

function Get-LeaseFile([string]$rel) {
  $norm = (($rel -replace '\\', '/').Trim()) -replace '^(\./)+', ''
  if (-not $norm -or $norm -match '\.\.') { throw "ABORT: invalid repository-relative path '$rel'" }
  return @{ norm = $norm; file = (Join-Path $lDir (($norm -replace '[/:]', '__') + '.json')) }
}
function Test-Expired($lease) { return ([datetime]::Parse($lease.expiresAt).ToUniversalTime() -lt (Get-Date).ToUniversalTime()) }
function Move-ToReleased([string]$file, [string]$why) {
  $dest = Join-Path $rDir ((Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ') + '-' + [System.IO.Path]::GetFileName($file))
  [System.IO.File]::Move($file, $dest)
  $h = Read-JsonFile $dest
  $h | Add-Member -NotePropertyName 'endedAt' -NotePropertyValue (Get-UtcStamp) -Force
  $h | Add-Member -NotePropertyName 'endReason' -NotePropertyValue $why -Force
  Write-FileAtomic $dest (ConvertTo-LaunchJson $h)
}

switch ($Action) {
  'list' {
    Get-ChildItem -Path $lDir -Filter '*.json' | ForEach-Object {
      $l = Read-JsonFile $_.FullName
      $state = 'LIVE'; if (Test-Expired $l) { $state = 'EXPIRED' }
      [pscustomobject]@{ path = $l.path; workstream = $l.workstream; state = $state; grantedAt = $l.grantedAt; expiresAt = $l.expiresAt; reason = $l.reason }
    } | Format-Table -AutoSize | Out-String -Width 220
  }
  'grant' {
    if (-not $Path -or -not $Workstream) { throw 'ABORT: grant requires -Path and -Workstream' }
    Assert-Workstream $Workstream
    if ($Hours -lt 1 -or $Hours -gt 72) { throw 'ABORT: -Hours must be 1..72' }
    $lf = Get-LeaseFile $Path
    $existing = Read-JsonFile $lf.file
    if ($null -ne $existing) {
      if (-not (Test-Expired $existing)) { "REFUSED: $($lf.norm) is leased to $($existing.workstream) until $($existing.expiresAt)"; exit 3 }
      if (-not $ReplaceExpired) { "REFUSED: $($lf.norm) has an EXPIRED lease held by $($existing.workstream); re-run with -ReplaceExpired after confirming it is abandoned"; exit 3 }
      Move-ToReleased $lf.file 'expired; replaced by controller'
    }
    $lease = [ordered]@{ path = $lf.norm; workstream = $Workstream; grantedAt = (Get-UtcStamp); expiresAt = (Get-Date).ToUniversalTime().AddHours($Hours).ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); reason = $Reason; grantedBy = 'controller' }
    if (-not (New-ExclusiveFile $lf.file (ConvertTo-LaunchJson $lease))) { "REFUSED: concurrent grant on $($lf.norm)"; exit 3 }
    "GRANTED: $($lf.norm) -> $Workstream until $($lease.expiresAt)"
  }
  'check' {
    if (-not $Path -or -not $Workstream) { throw 'ABORT: check requires -Path and -Workstream' }
    $lf = Get-LeaseFile $Path
    $l = Read-JsonFile $lf.file
    if ($null -eq $l) { "NO_LEASE: $($lf.norm) - request one through the queue before editing"; exit 3 }
    if ($l.workstream -ne $Workstream) { "NOT_HOLDER: $($lf.norm) is leased to $($l.workstream)"; exit 3 }
    if (Test-Expired $l) { "EXPIRED: $($lf.norm) lease ended $($l.expiresAt); request renewal"; exit 3 }
    "HELD: $($lf.norm) by $Workstream until $($l.expiresAt)"; exit 0
  }
  'release' {
    if (-not $Path -or -not $Workstream) { throw 'ABORT: release requires -Path and -Workstream' }
    $lf = Get-LeaseFile $Path
    $l = Read-JsonFile $lf.file
    if ($null -eq $l) { "NO_LEASE: $($lf.norm)"; exit 0 }
    if ($l.workstream -ne $Workstream -and $Workstream -ne 'controller') { "REFUSED: $($lf.norm) is leased to $($l.workstream)"; exit 3 }
    Move-ToReleased $lf.file "released by $Workstream"
    "RELEASED: $($lf.norm)"
  }
}
