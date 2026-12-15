@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ============================================
echo   KEMO-FLOW-HEAVY 一键启动
echo ============================================

where cargo >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 cargo，请安装 Rust 1.85+ 并加入 PATH。
  pause
  exit /b 1
)
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 node，请安装 Node.js 20+。
  pause
  exit /b 1
)
where pnpm >nul 2>nul
if errorlevel 1 (
  echo [错误] 未找到 pnpm，请执行 npm install -g pnpm。
  pause
  exit /b 1
)

if not exist "apps\studio\node_modules" (
  echo [1/3] 安装前端依赖 ...
  call pnpm install || goto :fail
) else (
  echo [1/3] 复用已有前端依赖
)

if not exist "apps\studio\dist\index.html" (
  echo [2/3] 构建 Studio 前端 ...
  call pnpm --filter @kemo/studio build || goto :fail
) else (
  echo [2/3] 复用已有 apps\studio\dist
)

echo [3/3] 构建并启动宿主： http://127.0.0.1:8790
start "" cmd /c "timeout /t 2 >nul & start http://127.0.0.1:8790"
cargo run -p kemo-cli -- serve --repo-root . --data-dir data-kemo --port 8790
goto :eof

:fail
echo.
echo [失败] 启动中止，请检查上方错误信息。
pause
exit /b 1
