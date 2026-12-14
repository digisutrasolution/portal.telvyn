<#
.SYNOPSIS
  CI wrapper around build-image.ps1: build one image and append tag, image id, size, exit code and
  duration to $env:EVIDENCE/SUMMARY.txt (used by .github/workflows/image-build-scan.yml).
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('api', 'authn', 'finance', 'web')][string]$Service,
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9._-]+$')][string]$Tag
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$summary = Join-Path $env:EVIDENCE 'SUMMARY.txt'
$t0 = Get-Date
& pwsh -NoProfile -File (Join-Path $PSScriptRoot 'build-image.ps1') -Service $Service -Tag $Tag
$code = $LASTEXITCODE
$dur = [math]::Round(((Get-Date) - $t0).TotalSeconds)
$img = "telvyn-$($Service):$Tag"
$id = ''; $size = ''
if ($code -eq 0) {
  $meta = (& docker image inspect --format '{{.Id}} {{.Size}}' $img) -split ' '
  $id = $meta[0]; $size = '{0} MB' -f [math]::Round([double]$meta[1] / 1MB)
}
$line = "BUILD $img exit=$code duration=${dur}s id=$id size=$size"
Add-Content -LiteralPath $summary -Value $line
Write-Host $line
exit $code
