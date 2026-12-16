@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 exit /b 1
"bin\kemo.exe" serve --repo-root "." --config "config\kemo.toml" %*
exit /b %errorlevel%
