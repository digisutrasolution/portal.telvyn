<#
  Launch control (C0) - central integration queue. See docs/LAUNCH_CONTROL.md.

  No shared file is ever appended to by more than one writer. Each submission is its own
  file QUEUE\<utc-stamp>-<workstream>-<id>.json, created exclusively (FileMode CreateNew),
  so concurrent submissions can never overwrite or lose each other. Only the controller
  records decisions (QUEUE-STATUS\<id>.json, atomic replace) and regenerates the
  read-only view QUEUE-INDEX.md (atomic replace) with -Action consolidate.

  Actions
    submit       -Workstream ws-x -Kind <kind> -Title "..." [-Ref <branch|PR|path>] [-Detail "..."]
    list         print every submission with its current status
    set-status   (controller) -Id <id> -Status <status> [-Note "..."]
    consolidate  (controller) regenerate QUEUE-INDEX.md from the submission + status files

  Kinds:    pr-ready, migration, lease-request, finding, decision-request, heavy-slot, handoff
  Statuses: submitted, accepted, in-integration, merged, rejected, needs-owner, closed
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('submit', 'list', 'set-status', 'consolidate')][string]$Action,
  [string]$Workstream = '',
  [ValidateSet('', 'pr-ready', 'migration', 'lease-request', 'finding', 'decision-request', 'heavy-slot', 'handoff')][string]$Kind = '',
  [string]$Title = '',
  [string]$Ref = '',
  [string]$Detail = '',
  [string]$Id = '',
  [ValidateSet('', 'submitted', 'accepted', 'in-integration', 'merged', 'rejected', 'needs-owner', 'closed')][string]$Status = '',
  [string]$Note = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launch-common.ps1')
$home_ = Get-LaunchHome
$qDir = Join-Path $home_ 'QUEUE'; $sDir = Join-Path $home_ 'QUEUE-STATUS'

function Get-Entries {
  $rows = @()
  foreach ($f in (Get-ChildItem -Path $qDir -Filter '*.json' | Sort-Object Name)) {
    $e = Read-JsonFile $f.FullName
    $st = Read-JsonFile (Join-Path $sDir ($e.id + '.json'))
    $status = 'submitted'; $note = ''
    if ($null -ne $st) { $status = $st.status; $note = $st.note }
    $rows += [pscustomobject]@{ id = $e.id; at = $e.submittedAt; ws = $e.workstream; kind = $e.kind; title = $e.title; ref = $e.ref; status = $status; note = $note }
  }
  return $rows
}

switch ($Action) {
  'submit' {
    if (-not $Workstream -or -not $Kind -or -not $Title) { throw 'ABORT: submit requires -Workstream, -Kind and -Title' }
    Assert-Workstream $Workstream
    $id = [guid]::NewGuid().ToString('N').Substring(0, 10)
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ')
    $entry = [ordered]@{ id = $id; submittedAt = (Get-UtcStamp); workstream = $Workstream; kind = $Kind; title = $Title; ref = $Ref; detail = $Detail; submitterPid = $PID }
    $path = Join-Path $qDir "$stamp-$Workstream-$id.json"
    if (-not (New-ExclusiveFile $path (ConvertTo-LaunchJson $entry))) { throw "ABORT: submission file collision ($path); retry" }
    "QUEUED: id=$id kind=$Kind workstream=$Workstream file=$path"
  }
  'list' { Get-Entries | Format-Table -AutoSize id, at, ws, kind, status, title, ref | Out-String -Width 220 }
  'set-status' {
    if (-not $Id -or -not $Status) { throw 'ABORT: set-status requires -Id and -Status' }
    $match = @(Get-ChildItem -Path $qDir -Filter "*-$Id.json")
    if ($match.Count -ne 1) { throw "ABORT: no unique submission with id $Id" }
    $rec = [ordered]@{ id = $Id; status = $Status; note = $Note; decidedAt = (Get-UtcStamp); decidedBy = 'controller' }
    Write-FileAtomic (Join-Path $sDir "$Id.json") (ConvertTo-LaunchJson $rec)
    "STATUS: $Id -> $Status"
  }
  'consolidate' {
    $rows = Get-Entries
    $lines = @('# Telvyn launch - integration queue (generated)', '',
      "Generated $(Get-UtcStamp) by scripts/launch/queue.ps1 -Action consolidate. Do not edit:",
      'submissions live in QUEUE\*.json, controller decisions in QUEUE-STATUS\*.json.', '',
      '| # | Submitted (UTC) | WS | Kind | Status | Title | Ref | Note |', '|---|---|---|---|---|---|---|---|')
    $n = 0
    foreach ($r in $rows) { $n++; $lines += "| $n | $($r.at) | $($r.ws) | $($r.kind) | $($r.status) | $($r.title -replace '\|','/') | $($r.ref -replace '\|','/') | $($r.note -replace '\|','/') |" }
    Write-FileAtomic (Join-Path $home_ 'QUEUE-INDEX.md') (($lines -join "`n") + "`n")
    "CONSOLIDATED: $n entries -> $(Join-Path $home_ 'QUEUE-INDEX.md')"
  }
}
