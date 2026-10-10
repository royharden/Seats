# Start one lead stack from this checkout: .\up.ps1 seats-d01
param([Parameter(Mandatory = $true)][string]$Name)
$ErrorActionPreference = 'Stop'
$seats = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
& pnpm --dir $seats exec tsx infra/local/src/stack.ts up $Name
exit $LASTEXITCODE
