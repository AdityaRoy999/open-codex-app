@echo off
setlocal
title Codex Remote Control
echo Starting Codex Remote Control...
cd /d "%~dp0"
if not defined CODEX_REMOTE_PORT set "CODEX_REMOTE_PORT=8787"
powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort $env:CODEX_REMOTE_PORT -State Listen -ErrorAction SilentlyContinue) { exit 0 }; exit 1" >nul 2>&1
if not errorlevel 1 (
  echo A server is already running on port %CODEX_REMOTE_PORT%. Opening it.
  start "" "http://127.0.0.1:%CODEX_REMOTE_PORT%"
  exit /b 0
)
if exist ".venv\Scripts\python.exe" (
  set "REMOTE_PYTHON=%~dp0.venv\Scripts\python.exe"
) else (
  set "REMOTE_PYTHON=python"
)
"%REMOTE_PYTHON%" -c "import fastapi, uvicorn, qrcode, PIL" >nul 2>&1
if errorlevel 1 (
  echo Install host dependencies first: python -m pip install -r requirements.txt
  pause
  exit /b 1
)
start "" "http://127.0.0.1:%CODEX_REMOTE_PORT%"
"%REMOTE_PYTHON%" -u "%~dp0server.py" %*
pause
