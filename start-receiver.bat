@echo off
title Resale HQ receiver
echo Resale HQ receiver. Keep this window open while you work.
echo Closing it disconnects the phone and stops the AI.
echo.
if not exist "%~dp0server\node_modules\sharp" (
  echo First run on this computer: running setup...
  call "%~dp0setup.bat" nopause
)
rem Open the dashboard a moment after the receiver starts.
start "" /min cmd /c "timeout /t 2 >nul & start http://localhost:8790"
node "%~dp0server\server.js"
pause
