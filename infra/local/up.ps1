$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$seats = (Resolve-Path (Join-Path $here '..\..')).Path
if ($args.Count -ne 0) {
  throw 'D1 startup accepts no alternate project or env file'
}
$envFile = Join-Path $here 'environments\seats-d01.env'
& pnpm --dir $seats exec tsx infra/local/src/check-lead.ts $envFile
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& docker compose --env-file $envFile -f (Join-Path $here 'compose.yaml') -p seats-d01 up -d --build
exit $LASTEXITCODE
