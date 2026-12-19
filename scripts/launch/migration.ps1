<#
  Launch control (C0) - central migration-timestamp allocation and validation.
  See docs/LAUNCH_CONTROL.md.

  Each database-owning workstream draws migration timestamps only from its own block,
  through this allocator; a timestamp is reserved by creating MIGRATIONS\<timestamp>.json
  exclusively, so two workstreams can never receive the same one. Blocks (yyyyMMddHHmmss,
  one-minute steps, all later than every migration on main at C0):
    ws-a  20261210000000 .. 20261210095900
    ws-e  20261211000000 .. 20261211095900
    ws-c  20261220000000 .. 20261220095900
    ws-b  20261221000000 .. 20261221095900
  Step 13 (2026-12-15): ws-a's C0 block is now behind main's latest migration
  (20261214090000), so ws-a allocates from a new block that supersedes it for allocation
  (existing allocations and the C0 blocks above are unchanged):
    ws-a  20261216000000 .. 20261216095900
  Workstreams without a block (ws-d, ws-f) need a controller decision before any migration.
  If main has advanced past an allocation by the time it integrates, the controller renames
  it at queue time (a new allocation) - never an applied migration.

  Actions
    allocate  -Workstream ws-x -Name <snake_case_name>   prints the directory name to create
    list
    validate  -Workstream ws-x [-Worktree <path>]        fail-closed checks of the worktree vs origin/main:
              no existing migration (or migration_lock.toml) modified or removed; every new
              migration allocated to this workstream under the same name; strictly later than
              main's latest; unique and ordered. Prints sha256 of each new migration.sql.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('allocate', 'list', 'validate')][string]$Action,
  [string]$Workstream = '',
  [string]$Name = '',
  [string]$Worktree = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'launch-common.ps1')
$home_ = Get-LaunchHome
$mDir = Join-Path $home_ 'MIGRATIONS'
$blocks = @{ 'ws-a' = '20261210'; 'ws-e' = '20261211'; 'ws-c' = '20261220'; 'ws-b' = '20261221' }
# Step 13: a later block that supersedes a workstream's C0 block for NEW allocations only.
$step13Blocks = @{ 'ws-a' = '20261216' }
$migRel = 'apps/api/prisma/migrations'

function Get-Allocations {
  Get-ChildItem -Path $mDir -Filter '*.json' | Sort-Object Name | ForEach-Object { Read-JsonFile $_.FullName }
}

switch ($Action) {
  'list' { Get-Allocations | Format-Table -AutoSize timestamp, workstream, name, allocatedAt | Out-String -Width 200 }

  'allocate' {
    if (-not $Workstream -or -not $Name) { throw 'ABORT: allocate requires -Workstream and -Name' }
    Assert-Workstream $Workstream
    if (-not $blocks.ContainsKey($Workstream)) { "REFUSED: $Workstream has no migration block; queue a decision-request for the controller"; exit 3 }
    if ($Name -notmatch '^[a-z][a-z0-9_]{2,80}$') { throw 'ABORT: -Name must be snake_case (a-z, 0-9, _)' }
    $blockDay = $blocks[$Workstream]
    if ($step13Blocks.ContainsKey($Workstream)) { $blockDay = $step13Blocks[$Workstream] }
    $day = [datetime]::ParseExact($blockDay, 'yyyyMMdd', $null)
    $limit = $day.AddHours(10)
    $t = $day
    while ($t -lt $limit) {
      $ts = $t.ToString('yyyyMMddHHmmss')
      $rec = [ordered]@{ timestamp = $ts; workstream = $Workstream; name = $Name; directory = "${ts}_$Name"; allocatedAt = (Get-UtcStamp) }
      if (New-ExclusiveFile (Join-Path $mDir "$ts.json") (ConvertTo-LaunchJson $rec)) {
        "ALLOCATED: $migRel/${ts}_$Name (workstream $Workstream)"; exit 0
      }
      $t = $t.AddMinutes(1)
    }
    "REFUSED: block for $Workstream is exhausted; queue a decision-request"; exit 3
  }

  'validate' {
    if (-not $Workstream) { throw 'ABORT: validate requires -Workstream' }
    Assert-Workstream $Workstream
    if (-not $Worktree) { $Worktree = (Get-Location).Path }
    $fail = @()
    $mainDirs = @(git -C $Worktree ls-tree --name-only origin/main "$migRel/" | ForEach-Object { ($_ -split '/')[-1] } | Where-Object { $_ -match '^\d{14}_' })
    if ($LASTEXITCODE -ne 0 -or $mainDirs.Count -eq 0) { throw 'ABORT: cannot read origin/main migrations (fetch first)' }
    $mainLatest = ($mainDirs | Sort-Object | Select-Object -Last 1).Substring(0, 14)
    # 1. Existing migrations and the lock file are immutable (Prisma checksums).
    $changed = @(git -C $Worktree diff --name-status origin/main -- $migRel)
    foreach ($c in $changed) {
      $parts = $c -split "`t"; $st = $parts[0]; $file = $parts[-1]
      $dir = ($file -replace "^$migRel/", '') -split '/' | Select-Object -First 1
      if ($mainDirs -contains $dir -or $file -like '*migration_lock.toml') { $fail += "MODIFIED_EXISTING: $st $file" }
    }
    # 2. New migrations: allocated to this workstream, later than main, unique and ordered.
    $wtDirs = @(Get-ChildItem -Directory -Path (Join-Path $Worktree $migRel) | Where-Object { $_.Name -match '^\d{14}_' } | ForEach-Object { $_.Name })
    $new = @($wtDirs | Where-Object { $mainDirs -notcontains $_ } | Sort-Object)
    $seen = @{}
    foreach ($d in $new) {
      $ts = $d.Substring(0, 14)
      if ($seen.ContainsKey($ts)) { $fail += "DUPLICATE_TIMESTAMP: $d" }; $seen[$ts] = $true
      if ($ts -le $mainLatest) { $fail += "NOT_AFTER_MAIN: $d (main latest $mainLatest)" }
      $alloc = Read-JsonFile (Join-Path $mDir "$ts.json")
      if ($null -eq $alloc) { $fail += "UNALLOCATED: $d" }
      elseif ($alloc.workstream -ne $Workstream -or $alloc.directory -ne $d) { $fail += "ALLOCATION_MISMATCH: $d (allocated to $($alloc.workstream) as $($alloc.directory))" }
      $sql = Join-Path $Worktree "$migRel/$d/migration.sql"
      if (-not (Test-Path $sql)) { $fail += "MISSING_SQL: $d" } else { "NEW: $d sha256=$((Get-FileHash -Algorithm SHA256 $sql).Hash.ToLower())" }
    }
    "main: $($mainDirs.Count) migrations, latest $mainLatest; worktree new: $($new.Count)"
    if ($fail.Count -gt 0) { $fail | ForEach-Object { "FAIL $_" }; 'MIGRATION_VALIDATION: FAILED'; exit 1 }
    'MIGRATION_VALIDATION: OK'; exit 0
  }
}
