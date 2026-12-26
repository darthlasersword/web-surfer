@echo off
setlocal
title Web Surfer - Troubleshoot
pushd "%~dp0app" || goto failed
set "PWDEBUG="
set "DEBUG="
set "NODE_OPTIONS="
set "NODE_PATH="
set "PLAYWRIGHT_BROWSERS_PATH=0"
echo Checking the portable browser, host, controls, video and audio...
"runtime\node.exe" --test test\portable.test.mjs test\host.test.mjs test\transfer.test.mjs test\sync.test.mjs test\touch.test.mjs test\threats.test.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\browser.mjs --block
if errorlevel 1 goto failed
"runtime\node.exe" test\render.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\share.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\folder.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\features.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\viewer.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\phone.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\touch.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\items.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\blocker.mjs
if errorlevel 1 goto failed
"runtime\node.exe" test\security.mjs
if errorlevel 1 goto failed
echo.
echo Local checks passed.
choice /M "Also load Google and try playing a public video on YouTube"
if errorlevel 2 goto done
"runtime\node.exe" test\browser.mjs --online
if errorlevel 1 goto onlinefail
echo Online checks passed.
goto done
:onlinefail
echo The live test did not complete. See the message above and the troubleshooting guide.
goto done
:failed
echo A local check failed. See the message above and the troubleshooting guide.
:done
popd
pause
