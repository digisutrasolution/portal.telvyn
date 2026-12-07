<#
  Launch control (C0) - shared helpers, dot-sourced by the scripts in scripts/launch/.
  Windows PowerShell 5.1 compatible. See docs/LAUNCH_CONTROL.md.

  The coordination folder lives OUTSIDE every Git worktree so that all workstreams see
  one copy: D:\Claude Dev\portal.telvyn-launch (override only with TELVYN_LAUNCH_HOME,
  e.g. for the tooling self-test). Every shared record is either created exclusively
  (FileMode CreateNew - atomic on NTFS, so two writers can never both succeed) or
  replaced atomically (write temp file, then rename over the target).
#>
Set-StrictMode -Version 2.0

function Get-LaunchHome {
  $h = $env:TELVYN_LAUNCH_HOME
  if (-not $h) { $h = 'D:\Claude Dev\portal.telvyn-launch' }
  foreach ($d in 'QUEUE', 'QUEUE-STATUS', 'LEASES', 'LEASES\released', 'MIGRATIONS', 'locks', 'locks\history', 'evidence', 'checkpoints') {
    $p = Join-Path $h $d
    if (-not (Test-Path $p)) { New-Item -ItemType Directory -Force -Path $p | Out-Null }
  }
  return $h
}

function ConvertTo-LaunchJson($obj) { return ($obj | ConvertTo-Json -Depth 6) }

# Create $path exclusively with $text. Returns $true on success, $false if it already exists.
function New-ExclusiveFile([string]$path, [string]$text) {
  $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($text)
  try {
    $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  } catch [System.IO.IOException] {
    if (Test-Path $path) { return $false }
    throw
  }
  try { $fs.Write($bytes, 0, $bytes.Length); $fs.Flush($true) } finally { $fs.Dispose() }
  return $true
}

# Replace $path atomically (temp file in the same directory, then File.Replace / Move).
function Write-FileAtomic([string]$path, [string]$text) {
  $dir = Split-Path -Parent $path
  $tmp = Join-Path $dir ('.' + [System.IO.Path]::GetFileName($path) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')
  [System.IO.File]::WriteAllText($tmp, $text, (New-Object System.Text.UTF8Encoding($false)))
  try {
    # [NullString]::Value: Windows PowerShell would otherwise pass "" (an illegal path) as the backup name.
    if (Test-Path $path) { [System.IO.File]::Replace($tmp, $path, [NullString]::Value) } else { [System.IO.File]::Move($tmp, $path) }
  } catch {
    if (Test-Path $tmp) { Remove-Item -Force $tmp }
    throw
  }
}

function Read-JsonFile([string]$path) {
  if (-not (Test-Path $path)) { return $null }
  return (Get-Content -Raw -Path $path | ConvertFrom-Json)
}

function Get-FreeMemoryMB {
  $os = Get-CimInstance Win32_OperatingSystem
  return [int][math]::Floor($os.FreePhysicalMemory / 1024)
}

function Get-UtcStamp { return (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }

# Process identity = PID + exact start time, so a recycled PID is never mistaken for the holder.
function Get-ProcessStartUtc([int]$processId) {
  $p = Get-Process -Id $processId -ErrorAction SilentlyContinue
  if (-not $p) { return $null }
  try { return $p.StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') } catch { return 'unreadable' }
}

function Test-HolderAlive($lock) {
  $start = Get-ProcessStartUtc ([int]$lock.pid)
  return ($null -ne $start -and $start -eq $lock.processStart)
}

$script:LaunchWorkstreams = @('controller', 'ws-a', 'ws-b', 'ws-c', 'ws-d', 'ws-e', 'ws-f')
function Assert-Workstream([string]$ws) {
  if ($script:LaunchWorkstreams -notcontains $ws) { throw "ABORT: unknown workstream '$ws' (allowed: $($script:LaunchWorkstreams -join ', '))" }
}
