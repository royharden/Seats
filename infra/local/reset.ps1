$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$seats = (Resolve-Path (Join-Path $here '..\..')).Path
if ($args.Count -ne 0) {
  throw 'D1 reset accepts no alternate project'
}
& pnpm --dir $seats exec tsx infra/local/src/reset-check.ts seats-d01
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$envFile = Join-Path $here 'environments\seats-d01.env'
& docker compose --env-file $envFile -f (Join-Path $here 'compose.yaml') -p seats-d01 down -v --remove-orphans
exit $LASTEXITCODE
