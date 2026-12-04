<#
  Launch control (C0) - the single workstation HEAVY-JOB lock. See docs/LAUNCH_CONTROL.md.

  A heavy job is: a full E2E regression, a production build (`next build`, image build),
  or a resource-intensive focused suite. Exactly ONE heavy job runs on the workstation at
  a time, across all workstreams. Light work (unit tests, typecheck, lint, a handful of
  focused E2E files) does not take the lock but must not start while `status` shows a
  full E2E running with less than the light-work memory floor available.

  Actions
    run      Acquire the lock atomically, run -Command as a CHILD process tree, heartbeat,
             watch memory, release. Exit code = the child's exit code, or:
               75 BUSY (another live holder) / STALE (dead holder; use recover)
               76 REFUSED_MEMORY (estimate not available before start)
               77 STOPPED_MEMORY (own child tree stopped under memory pressure)
               78 LOCK_LOST (lock no longer ours; own child tree stopped)
    status   Show the holder, liveness, heartbeat age and free memory.
               0 free / 75 held by a live holder / 74 stale
    recover  Verified stale-lock recovery: only when the recorded holder PID is dead or its
             start time no longer matches (PID recycled) AND the recorded child tree is not
             alive. The stale record is moved (not deleted) to locks\history as evidence.

  Lock record (locks\heavy.json, created with FileMode CreateNew = atomic): workstream,
  label, kind, holder PID + exact process start time, child PID + start time, token,
  acquiredAt, heartbeatAt, estimateMB, freeMB. Only the token owner releases it.

  Safety: memory pressure stops ONLY this wrapper's own child tree (taskkill /T on the
  child PID it started). It never terminates any other process, container or project.

  Examples (repository root):
    powershell -File scripts/launch/heavy-job.ps1 -Action status
    powershell -File scripts/launch/heavy-job.ps1 -Action run -Workstream ws-a -Kind full-e2e `
      -Label "ws-a full E2E" -EstimateMB 2500 -Command "powershell -File scripts/test/e2e-local.ps1 -Profile ws-a"
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('run', 'status', 'recover')][string]$Action,
  [string]$Workstream = '',
  [ValidateSet('full-e2e', 'build', 'focused-heavy', 'other')][string]$Kind = 'other',
  [string]$Label = '',
  [string]$Command = '',
  [int]$EstimateMB = 0,
  [int]$MinFreeMB = 600,
  [int]$HeartbeatSec = 30,
  [int]$TailLines = 80
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launch-common.ps1')

$home_ = Get-LaunchHome
$lockPath = Join-Path $home_ 'locks\heavy.json'
$historyDir = Join-Path $home_ 'locks\history'
# Initial minimum for a full regression (Step 4: 2.5 GB available is a floor, not a target).
$FullE2eFloorMB = 2500

function Move-LockToHistory([string]$suffix, $extra) {
  $rec = Read-JsonFile $lockPath
  if ($null -eq $rec) { return }
  $name = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ') + '-' + $rec.workstream + '-' + $suffix + '.json'
  $dest = Join-Path $historyDir $name
  [System.IO.File]::Move($lockPath, $dest)
  if ($extra) {
    $h = Read-JsonFile $dest
    foreach ($k in $extra.Keys) { $h | Add-Member -NotePropertyName $k -NotePropertyValue $extra[$k] -Force }
    Write-FileAtomic $dest (ConvertTo-LaunchJson $h)
  }
  return $dest
}

function Show-Status {
  # Writes the status line to the host and returns ONLY the exit code.
  $free = Get-FreeMemoryMB
  $rec = Read-JsonFile $lockPath
  if ($null -eq $rec) { Write-Host "HEAVY_LOCK: FREE  freeMB=$free"; return 0 }
  $alive = Test-HolderAlive $rec
  $age = [int]((Get-Date).ToUniversalTime() - [datetime]::Parse([string]$rec.heartbeatAt).ToUniversalTime()).TotalSeconds
  $state = 'HELD'; $code = 75
  if (-not $alive) { $state = 'STALE'; $code = 74 }
  Write-Host "HEAVY_LOCK: $state  workstream=$($rec.workstream) kind=$($rec.kind) label=`"$($rec.label)`" holderPid=$($rec.pid) childPid=$($rec.childPid) acquiredAt=$($rec.acquiredAt) heartbeatAge=${age}s freeMB=$free"
  return $code
}

switch ($Action) {
  'status' { exit (Show-Status) }

  'recover' {
    if (-not $Workstream) { throw 'ABORT: -Workstream is required (who performs the recovery)' }
    Assert-Workstream $Workstream
    $rec = Read-JsonFile $lockPath
    if ($null -eq $rec) { 'HEAVY_LOCK: FREE (nothing to recover)'; exit 0 }
    if (Test-HolderAlive $rec) { "REFUSED: holder pid $($rec.pid) is alive (start time matches); the lock is not stale"; exit 75 }
    if ($rec.childPid) {
      $cs = Get-ProcessStartUtc ([int]$rec.childPid)
      if ($null -ne $cs -and $cs -eq $rec.childStart) {
        "REFUSED: the holder is gone but its child pid $($rec.childPid) is still running; it is never terminated by recovery. Wait for it or ask the owner."
        exit 75
      }
    }
    $dest = Move-LockToHistory 'stale-recovered' @{ recoveredBy = $Workstream; recoveredAt = (Get-UtcStamp); recoveryReason = 'holder pid dead or recycled; child tree not alive' }
    "RECOVERED: stale lock of workstream $($rec.workstream) moved to $dest"
    exit 0
  }

  'run' {
    if (-not $Workstream -or -not $Label -or -not $Command -or $EstimateMB -le 0) {
      throw 'ABORT: run requires -Workstream, -Label, -Command and -EstimateMB'
    }
    Assert-Workstream $Workstream
    if ($Kind -eq 'full-e2e' -and $EstimateMB -lt $FullE2eFloorMB) { throw "ABORT: a full E2E needs -EstimateMB >= $FullE2eFloorMB" }
    if ($MinFreeMB -lt 300) { throw 'ABORT: -MinFreeMB below 300 MB is not allowed' }

    $free = Get-FreeMemoryMB
    if ($free -lt $EstimateMB) { "REFUSED_MEMORY: freeMB=$free < estimateMB=$EstimateMB; nothing started"; exit 76 }

    $token = [guid]::NewGuid().ToString()
    $now = Get-UtcStamp
    $rec = [ordered]@{
      workstream = $Workstream; kind = $Kind; label = $Label; token = $token
      pid = $PID; processStart = (Get-ProcessStartUtc $PID); host = $env:COMPUTERNAME
      childPid = $null; childStart = $null
      acquiredAt = $now; heartbeatAt = $now; estimateMB = $EstimateMB; minFreeMB = $MinFreeMB; freeMB = $free
    }
    if (-not (New-ExclusiveFile $lockPath (ConvertTo-LaunchJson $rec))) {
      $code = Show-Status
      if ($code -eq 74) { 'STALE: the recorded holder is gone. Verify, then: scripts/launch/heavy-job.ps1 -Action recover -Workstream <you>' }
      else { 'BUSY: another heavy job holds the lock; nothing started' }
      exit 75
    }

    $logDir = Join-Path $home_ ('evidence\heavy\' + $Workstream)
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
    $out = Join-Path $logDir "$stamp-stdout.log"; $err = Join-Path $logDir "$stamp-stderr.log"
    $result = 'UNKNOWN'; $exitCode = 1; $child = $null
    try {
      # Re-check after acquisition (another process may have consumed memory meanwhile).
      $free = Get-FreeMemoryMB
      if ($free -lt $EstimateMB) {
        $result = 'REFUSED_MEMORY'; $exitCode = 76
        "REFUSED_MEMORY: freeMB=$free < estimateMB=$EstimateMB after acquisition; nothing started"
      } else {
        $enc = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($Command))
        $child = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc) `
          -WorkingDirectory (Get-Location).Path -PassThru -NoNewWindow -RedirectStandardOutput $out -RedirectStandardError $err
        $null = $child.Handle  # keep the handle so ExitCode stays readable
        $rec.childPid = $child.Id; $rec.childStart = (Get-ProcessStartUtc $child.Id)
        Write-FileAtomic $lockPath (ConvertTo-LaunchJson $rec)
        "STARTED: $Label (workstream=$Workstream kind=$Kind childPid=$($child.Id) freeMB=$free) log=$out"

        $low = 0; $lastBeat = Get-Date
        while (-not $child.HasExited) {
          Start-Sleep -Seconds 5
          if ($child.HasExited) { break }
          $free = Get-FreeMemoryMB
          if ($free -lt $MinFreeMB) { $low++ } else { $low = 0 }
          if ($low -ge 2) {
            & taskkill.exe /PID $child.Id /T /F | Out-Null
            $result = 'STOPPED_MEMORY'; $exitCode = 77
            "STOPPED_MEMORY: freeMB=$free < minFreeMB=$MinFreeMB on two consecutive samples; stopped own child tree $($child.Id) only"
            break
          }
          if (((Get-Date) - $lastBeat).TotalSeconds -ge $HeartbeatSec) {
            $cur = Read-JsonFile $lockPath
            if ($null -eq $cur -or $cur.token -ne $token) {
              & taskkill.exe /PID $child.Id /T /F | Out-Null
              $result = 'LOCK_LOST'; $exitCode = 78
              'LOCK_LOST: the lock record is no longer ours; stopped own child tree only'
              break
            }
            $rec.heartbeatAt = Get-UtcStamp; $rec.freeMB = $free
            Write-FileAtomic $lockPath (ConvertTo-LaunchJson $rec)
            $lastBeat = Get-Date
          }
        }
        $child.WaitForExit()
        if ($result -eq 'UNKNOWN') { $exitCode = $child.ExitCode; $result = 'EXITED' }
      }
    } catch {
      $result = 'WRAPPER_ERROR'; $exitCode = 1
      "WRAPPER_ERROR: $($_.Exception.Message)"
      if ($null -ne $child -and -not $child.HasExited) { & taskkill.exe /PID $child.Id /T /F | Out-Null; 'stopped own child tree after wrapper error' }
    } finally {
      $cur = Read-JsonFile $lockPath
      if ($null -ne $cur -and $cur.token -eq $token) {
        $dest = Move-LockToHistory 'released' @{ releasedAt = (Get-UtcStamp); result = $result; exitCode = $exitCode; stdout = $out }
        "RELEASED: lock moved to $dest"
      } elseif ($null -ne $cur) {
        'WARNING: lock token changed during the run; the current record was left untouched'
      }
    }
    if (Test-Path $out) { "---- last $TailLines stdout lines ----"; Get-Content $out -Tail $TailLines }
    if ((Test-Path $err) -and (Get-Item $err).Length -gt 0) { '---- stderr (tail) ----'; Get-Content $err -Tail 30 }
    "RESULT: $result exit=$exitCode"
    exit $exitCode
  }
}
