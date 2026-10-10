# Reset one lead stack owned by this checkout: .\reset.ps1 seats-d01
# Refuses the integrator, any other checkout's project and any volume labelled for another project.
param([Parameter(Mandatory = $true)][string]$Name)
$ErrorActionPreference = 'Stop'
$seats = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
& pnpm --dir $seats exec tsx infra/local/src/stack.ts reset $Name --confirm $Name
exit $LASTEXITCODE
