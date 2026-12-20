@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul

set HEADLESS=true
set CONCURRENCY=3

echo Building...
call npx tsc
if errorlevel 1 (
    echo Build failed.
    pause
    exit /b 1
)

:ask
echo.
set "TICKER="
set /p TICKER="Ticker(s) (e.g. NKE or NKE,SAP; empty = exit): "
if "%TICKER%"=="" exit /b 0

node --use-system-ca dist\cli.js monitor --tickers "%TICKER%"
goto ask
