@echo off
setlocal
"%~dp0runtime\node.exe" "%~dp0tools\install-agents.mjs"
if errorlevel 1 (
  pause
  exit /b 1
)
pause
