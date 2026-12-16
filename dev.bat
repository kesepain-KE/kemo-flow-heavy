@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
node apps\studio\dev.mjs %*
exit /b %errorlevel%
