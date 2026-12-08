<#
.SYNOPSIS
  Build ONE Telvyn production image locally (WS-F). Intended to run as the -Command of the launch
  heavy-job wrapper, one image at a time; it never pushes, never pulls a mutable tag.

.EXAMPLE
  powershell -File "D:\Claude Dev\portal.telvyn-launch-control\scripts\launch\heavy-job.ps1" -Action run -Workstream ws-f -Kind build -Label "ws-f api image" -EstimateMB 1500 -Command "powershell -NoProfile -File scripts/deploy/build-image.ps1 -Service api"
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('api', 'authn', 'finance', 'web')][string]$Service,
  # Default: ws-f-<short HEAD>. The source commit is also written into the OCI revision label.
  [ValidatePattern('^[A-Za-z0-9._-]*$')][string]$Tag = '',
  # Web only: the browser-visible API origin is inlined at build time (WEB-ENV-001). The default is a
  # reserved .invalid origin for local verification images, never for a deployable image.
  [ValidatePattern('^https://[A-Za-z0-9.-]+(:[0-9]+)?$')][string]$WebApiUrl = 'https://api.ws-f-smoke.invalid'
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $repoRoot
$sha = (& git rev-parse --short HEAD).Trim()
if (-not $Tag) { $Tag = "ws-f-$sha" }
$env:DOCKER_BUILDKIT = '1'

if ($Service -eq 'web') {
  $a = @('build', '--progress', 'plain', '-f', 'apps/web/Dockerfile', '--build-arg', "NEXT_PUBLIC_API_URL=$WebApiUrl",
         '--build-arg', "GIT_SHA=$sha", '-t', "telvyn-web:$Tag", '.')
} else {
  $a = @('build', '--progress', 'plain', '-f', 'apps/api/Dockerfile', '--target', $Service,
         '--build-arg', "GIT_SHA=$sha", '-t', "telvyn-$($Service):$Tag", '.')
}
Write-Host ("BUILD_IMAGE service={0} tag={1} source={2} start={3}Z" -f $Service, $Tag, $sha, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss'))
$ErrorActionPreference = 'Continue'
& docker @a
$code = $LASTEXITCODE
Write-Host ("BUILD_IMAGE_EXIT service={0} code={1} end={2}Z" -f $Service, $code, (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss'))
exit $code
