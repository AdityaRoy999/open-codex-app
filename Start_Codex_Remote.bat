@echo off
title Codex Remote Control
echo Starting Codex Remote Control...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 8787 -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }" >nul 2>&1
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:8787"
C:\Python313\python.exe -u "C:\Users\adiro\.gemini\antigravity\scratch\codex-remote\server.py" %*
pause
