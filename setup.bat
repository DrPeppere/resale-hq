@echo off
rem One-time setup for a new computer. Safe to run again any time.
setlocal
cd /d "%~dp0"
echo ==== Resale HQ setup ====
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [X] Node.js is not installed. Install the LTS version from https://nodejs.org then run this again.
  goto end
)
for /f "delims=" %%v in ('node -v') do echo [ok] Node.js %%v

set "CLAUDE_EXE=%USERPROFILE%\.local\bin\claude.exe"
if exist "%CLAUDE_EXE%" (
  echo [ok] Claude Code found at %CLAUDE_EXE%
) else (
  where claude >nul 2>nul
  if errorlevel 1 (
    echo [X] Claude Code not found. Install it from https://claude.com/claude-code then run "claude" once and sign in.
  ) else (
    echo [!] Claude Code is installed but not at %CLAUDE_EXE%.
    echo     Set CLAUDE_BIN to its full path, for example:  setx CLAUDE_BIN "C:\path\to\claude.exe"
  )
)

echo.
echo Installing the receiver's parts (image tools)...
pushd server
call npm install --no-audit --no-fund
if errorlevel 1 (echo [X] npm install failed. Check your internet connection and run setup again.& popd & goto end)
popd
echo [ok] Receiver installed.

if not exist inbox mkdir inbox
echo [ok] Inbox folder: %~dp0inbox

echo.
echo Still to do by hand (once per computer):
echo   1. Run "claude" in a terminal and sign in, if you have not already.
echo   2. In Chrome: install the Claude in Chrome extension and sign in to Depop.
echo   3. Allow Node.js through Windows Firewall on Private networks when Windows asks (lets the phone connect).
echo   4. Open "Resale HQ.exe" in this folder. It shows the address for the phone app (Help tab).
echo.
echo Full instructions: README.md, or the Help tab in the dashboard.

:end
echo.
if /i not "%~1"=="nopause" pause
endlocal
