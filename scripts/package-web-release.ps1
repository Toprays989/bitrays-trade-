param([Parameter(Mandatory)][ValidatePattern('^[a-z0-9][a-z0-9.-]{0,50}$')][string]$Release)
$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '..')
$previousVersion = $env:VITE_ORDER_PAGE_VERSION
try {
    $env:VITE_ORDER_PAGE_VERSION = $Release
    npm.cmd test
    if ($LASTEXITCODE) { throw "Release tests failed" }
    $directory = Join-Path (Get-Location) '.deploy'
    New-Item -ItemType Directory -Force $directory | Out-Null
    $archive = Join-Path $directory "$Release.tgz"
    tar -czf $archive -C dist client server
    if ($LASTEXITCODE) { throw "Packaging failed" }
    Get-FileHash -Algorithm SHA256 $archive
} finally {
    $env:VITE_ORDER_PAGE_VERSION = $previousVersion
    Pop-Location
}
