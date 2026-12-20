@echo off
cd /d "%~dp0"
set HEADLESS=false
set CONCURRENCY=1
npm run monitor
pause
