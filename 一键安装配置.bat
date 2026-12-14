@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 (
  echo [ERROR] Failed to switch to script directory.
  pause
  exit /b 1
)
chcp 65001 >nul

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Please install Node.js LTS ^(>=20^): https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo [1/2] Installing npm dependencies...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

echo [2/2] Building latest TypeScript sources...
call npm run build
if errorlevel 1 (
  echo [ERROR] Build failed.
  pause
  exit /b 1
)

echo.
call node "dist\index.js" quickstart %*
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%~1"=="--no-pause" pause
exit /b %EXIT_CODE%
