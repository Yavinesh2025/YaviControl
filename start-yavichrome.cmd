@echo off
setlocal
cd /d "%~dp0"
node tools\launch-chrome.js %*
exit /b %errorlevel%
