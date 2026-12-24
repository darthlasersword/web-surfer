@echo off
setlocal
title Web Surfer Ultra
pushd "%~dp0app" || goto missing
if not exist "runtime\node.exe" goto missing
set "PWDEBUG="
set "DEBUG="
set "NODE_OPTIONS="
set "NODE_PATH="
set "PLAYWRIGHT_BROWSERS_PATH=0"
set "PORT=8787"
tailscale serve status 2>nul | findstr /C:"127.0.0.1:%PORT%" >nul && (echo Tailscale access is already on. & goto serve)
echo Serve Web Surfer Ultra privately on your Tailscale network?
echo   Y = Yes, turn it on    N = No    A = It's already enabled
choice /C YNA /N /M "Choose Y, N or A: "
if errorlevel 2 goto serve
where tailscale >nul 2>nul || (echo Tailscale isn't installed. Get it from https://tailscale.com/download & goto serve)
tailscale serve --bg %PORT% || echo Tailscale couldn't turn it on. See "Use it from a phone, tablet or another PC" in READ ME FIRST.txt.
:serve
echo.
"runtime\node.exe" server.mjs
if errorlevel 1 pause
popd
exit /b
:missing
echo Extract the entire Web Surfer Ultra folder before running this launcher.
pause
exit /b 1
