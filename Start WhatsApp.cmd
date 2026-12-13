@echo off
setlocal
pushd "%~dp0" || exit /b 1
where node.exe >nul 2>&1
if errorlevel 1 goto needNode
node.exe -e "process.exit(process.versions.node.split('.')[0] === '24' ? 0 : 1)"
if errorlevel 1 goto needNode
where npm.cmd >nul 2>&1
if errorlevel 1 goto needNode
title WhatsApp Dots Agent
node.exe src\launch.mjs %*
set "WA_EXIT=%ERRORLEVEL%"
if not "%WA_EXIT%"=="0" if /i not "%~1"=="--no-browser" pause
popd
exit /b %WA_EXIT%

:needNode
echo Install Node.js 24 LTS with the official Windows Installer, then reopen this launcher.
echo https://nodejs.org/en/download
if /i "%~1"=="--no-browser" goto missingExit
choice /c YN /m "Open the official Node.js download page"
if errorlevel 2 goto missingExit
start "" "https://nodejs.org/en/download"
:missingExit
popd
exit /b 1
