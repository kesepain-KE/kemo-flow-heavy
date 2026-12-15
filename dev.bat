@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo [dev] 启动宿主（8790，自动重编译）与 Studio 热更新（5173）...

start "kemo-host" cmd /c "cargo run -p kemo-cli -- serve --repo-root . --data-dir data-kemo --port 8790"
start "kemo-studio" cmd /c "pnpm --filter @kemo/studio dev"

timeout /t 4 >nul
start "" http://localhost:5173
echo Studio: http://localhost:5173   宿主 API: http://127.0.0.1:8790
echo 关闭这两个窗口即可停止服务。
