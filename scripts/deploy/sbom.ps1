<#
.SYNOPSIS
  Generate CycloneDX SBOMs for the Telvyn source tree and (optionally) built images.

.DESCRIPTION
  WS-F / ADR-0031 (Proposed). Provider-neutral, offline-capable, read-only:
  - never uploads anything (Trivy only downloads its own databases when asked to scan
    vulnerabilities, which this script does not do);
  - never reads or prints a secret (.env*, .secrets/ and .git/ are skipped);
  - writes only to -OutDir.

  Outputs (CycloneDX 1.6 JSON):
    source-runtime.cdx.json   pnpm lockfile, production dependencies only
    source-all.cdx.json       pnpm lockfile INCLUDING devDependencies — this is what the API
                              image actually ships today (runtime transpilation keeps the full
                              dependency tree; IMG-PRUNE-001)
    image-<name>.cdx.json     one per -Image (OS packages + node_modules inside the image)
    SHA256SUMS.txt            sha256 of every SBOM written

  Reproducibility: the component set (purl list) is deterministic for a given commit and image
  digest; the CycloneDX `serialNumber` and `metadata.timestamp` differ per run by design. Compare
  SBOMs by their sorted purl lists, not by file hash.

.EXAMPLE
  powershell -File scripts/deploy/sbom.ps1 -OutDir "D:\Claude Dev\portal.telvyn-launch\evidence\ws-f\20261204-sbom"

.EXAMPLE
  powershell -File scripts/deploy/sbom.ps1 -OutDir .\sbom-out -Image telvyn-api:abc123,telvyn-web:abc123-staging
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$OutDir,
  [string[]]$Image = @(),
  [string]$TrivyPath = $(if ($env:TELVYN_TRIVY) { $env:TELVYN_TRIVY } else { 'C:\Users\user\ClaudeGlobalSkills\tools\trivy\0.76.2\trivy.exe' })
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'pnpm-lock.yaml'))) {
  throw "SBOM_REPO_NOT_FOUND: pnpm-lock.yaml not found under $repoRoot"
}
$trivyCmd = Get-Command -Name $TrivyPath -ErrorAction SilentlyContinue
if (-not $trivyCmd) { throw "SBOM_TRIVY_NOT_FOUND: '$TrivyPath' (set -TrivyPath or TELVYN_TRIVY)" }
$trivy = $trivyCmd.Source

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path

$common = @('--format', 'cyclonedx', '--quiet', '--skip-dirs', '.git', '--skip-dirs', '.secrets',
            '--skip-files', '.env', '--skip-dirs', 'node_modules')
$written = New-Object System.Collections.Generic.List[string]

function Invoke-Trivy([string[]]$TrivyArgs, [string]$Out) {
  & $trivy @TrivyArgs --output $Out
  if ($LASTEXITCODE -ne 0) { throw "SBOM_TRIVY_FAILED: exit $LASTEXITCODE for $Out" }
  $doc = Get-Content -LiteralPath $Out -Raw | ConvertFrom-Json
  $n = 0
  if ($doc.PSObject.Properties.Name -contains 'components' -and $doc.components) { $n = @($doc.components).Count }
  Write-Host ("{0}  components={1}" -f (Split-Path $Out -Leaf), $n)
  $script:written.Add($Out)
}

Push-Location $repoRoot
try {
  # Lockfile-based scans (no node_modules needed).
  Invoke-Trivy (@('fs') + $common + @('.')) (Join-Path $OutDir 'source-runtime.cdx.json')
  Invoke-Trivy (@('fs') + $common + @('--include-dev-deps', '.')) (Join-Path $OutDir 'source-all.cdx.json')

  # `powershell -File` passes a comma list as ONE string: split it here.
  $imageRefs = @($Image | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  foreach ($img in $imageRefs) {
    if ($img -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$') {
      throw "SBOM_BAD_IMAGE_REF: $img"
    }
    $safe = ($img -replace '[^A-Za-z0-9._-]', '_')
    # Local image only: never pull from a registry implicitly.
    Invoke-Trivy @('image', '--format', 'cyclonedx', '--quiet', '--image-src', 'docker', $img) (Join-Path $OutDir "image-$safe.cdx.json")
  }

  $sums = foreach ($f in $written) {
    '{0}  {1}' -f (Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash.ToLowerInvariant(), (Split-Path $f -Leaf)
  }
  Set-Content -LiteralPath (Join-Path $OutDir 'SHA256SUMS.txt') -Value $sums -Encoding ascii
  Write-Host "SBOM_OK $($written.Count) file(s) in $OutDir"
}
finally {
  Pop-Location
}
