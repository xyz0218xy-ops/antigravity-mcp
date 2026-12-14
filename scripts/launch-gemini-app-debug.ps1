param(
  [int]$Port = 9229
)

$ErrorActionPreference = "Stop"
$ShortcutCandidates = @(
  "$env:USERPROFILE\Desktop\Gemini.lnk",
  "$env:PUBLIC\Desktop\Gemini.lnk",
  "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Gemini.lnk",
  "$env:ProgramData\Microsoft\Windows\Start Menu\Programs\Gemini.lnk"
)

$ExePath = $null
foreach ($ShortcutPath in $ShortcutCandidates) {
  if ($ShortcutPath -and (Test-Path $ShortcutPath)) {
    $sh = New-Object -ComObject WScript.Shell
    $sc = $sh.CreateShortcut($ShortcutPath)
    if ($sc.TargetPath -and (Test-Path $sc.TargetPath)) {
      $ExePath = $sc.TargetPath
      break
    }
  }
}

if (-not $ExePath) {
  $Fallback = Join-Path $env:LOCALAPPDATA "Google\Gemini\Gemini.exe"
  if (Test-Path $Fallback) {
    $ExePath = $Fallback
  }
}

if (-not $ExePath) {
  Write-Error "Gemini desktop executable not found on this Windows machine."
  exit 1
}

Write-Host "Launching $ExePath --remote-debugging-port=$Port"
Start-Process -FilePath $ExePath -ArgumentList "--remote-debugging-port=$Port"
