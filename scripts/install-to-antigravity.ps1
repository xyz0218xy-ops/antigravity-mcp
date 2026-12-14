param(
  [string]$AntigravityMcpConfig = "",
  [switch]$InstallGlobalRule,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$EntryScript = Join-Path $ProjectRoot "dist\index.js"

if (-not (Test-Path $EntryScript)) {
  Write-Error "Build output not found at $EntryScript. Run 'npm run build' first."
  exit 1
}

$CliArgs = @($EntryScript, "setup", "--client", "antigravity")
if ($AntigravityMcpConfig) {
  $CliArgs += @("--config-path", $AntigravityMcpConfig)
}
if ($InstallGlobalRule) {
  $CliArgs += "--global-rule"
}
if ($DryRun) {
  $CliArgs += "--dry-run"
}

& node @CliArgs
exit $LASTEXITCODE
