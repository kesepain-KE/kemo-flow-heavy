# KEMO-FLOW-HEAVY 桌面版与安装器

> 适用版本：KEMO-FLOW-HEAVY 0.1.0（Tauri 2 + WebView2）
> 本文覆盖：安装包构建、安装/卸载、便携版、数据目录、故障排查与发布注意事项。

## 1. 形态说明

桌面版不是另一套前端，而是 **同一份 Studio 构建产物 + 内嵌 Rust 宿主** 的原生外壳：

```
┌──────────────────────────────────────────────┐
│ KEMO-FLOW-HEAVY.exe（Tauri 2 外壳）           │
│  ├─ 后台线程：kemo-server（axum，127.0.0.1:17890）
│  │    ├─ /api/**       REST API（与 kemo serve 完全一致）
│  │    └─ 静态托管      apps/studio/dist
│  └─ WebView2 窗口      http://127.0.0.1:17890
└──────────────────────────────────────────────┘
```

- 浏览器版：`kemo serve` 监听 8790，直接打开 `http://127.0.0.1:8790`。
- 桌面版：进程内启动同一套 `kemo-server`，独占 **17890**，窗口即工作台。
- 前端代码零分支：两者都通过相对路径 `/api/...` 访问宿主。
- 不使用 Tauri IPC / shell 插件，页面不执行任意命令；权限面为 0。

## 2. 构建前置条件

| 依赖 | 说明 |
| --- | --- |
| Node.js 20+ / pnpm | 构建 Studio 前端（`pnpm --filter @kemo/studio build`） |
| Rust stable（MSVC 工具链） | `rustup default stable-x86_64-pc-windows-msvc` |
| WebView2 Runtime | Windows 11 自带；Windows 10 一般已随 Edge 安装，缺失时安装器会引导安装 |
| 网络 | `pnpm dlx @tauri-apps/cli@2` 需要访问 npm 源；首次打包 Tauri CLI 会下载 NSIS 工具链（GitHub） |

## 3. 构建安装器

一键脚本（推荐）：

```powershell
pwsh -File tools/build-desktop.ps1
```

等价手工命令：

```powershell
# 1) 构建 Studio 产物（apps/studio/dist）
pnpm --filter @kemo/studio build

# 2) 构建桌面端 + NSIS 安装包（在 apps/desktop 下）
Set-Location apps/desktop
pnpm dlx @tauri-apps/cli@2 build --bundles nsis
```

产物：

```
apps/desktop/target/release/kemo-desktop.exe          # 便携版可执行文件
apps/desktop/target/release/bundle/nsis/
  └─ KEMO-FLOW-HEAVY_0.1.0_x64-setup.exe              # Windows 安装程序
```

界面资源（`apps/studio/dist`、`extensions/`、`market/`、`schemas/`）由 `tauri.conf.json`
的 `bundle.resources` 一并打包：安装后位于安装目录（默认 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY`），
便携版则要求这些目录位于 `kemo-desktop.exe` 同级的资源根。

## 4. 安装 / 卸载

- 双击 `KEMO-FLOW-HEAVY_0.1.0_x64-setup.exe`，按向导安装。
- 默认 **当前用户安装**（无需管理员），安装目录为 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY`；交互式向导不提供目录选择，创建开始菜单快捷方式。
- 安装语言：简体中文 / English（默认跟随系统）。
- 卸载：Windows「设置 → 应用」或安装目录 `uninstall.exe`。
- 静默安装（CI/冒烟用）：`KEMO-FLOW-HEAVY_0.1.0_x64-setup.exe /S /D=D:\KemoFlowHeavy`（未指定 `/D` 时落到默认目录；NSIS 会记住上次安装目录，覆盖安装默认沿用，干净系统为 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY`）

> 安装包未做代码签名，首次运行可能触发 SmartScreen 提示；正式分发应签名（见 §7）。

## 5. 数据目录与运行时

| 内容 | 位置 |
| --- | --- |
| 数据（SQLite / CAS / 运行记录） | `%LOCALAPPDATA%\KEMO-FLOW-HEAVY\data`（`KEMO_DESKTOP_DATA_DIR` 可覆盖）；安装目录默认与之同根，卸载时 `data/` 保留 |
| 界面与内置注册包 | 安装目录（随安装包分发） |
| 宿主服务 | 仅监听 `127.0.0.1:17890`，不对外网开放 |
| 端口冲突 | 17890 被占用时启动失败；开发调试请勿同时运行两个桌面实例 |

环境变量（排障与部署用）：

- `KEMO_DESKTOP_DATA_DIR`：覆盖数据目录。
- `KEMO_REPO_ROOT`：强制指定资源根（开发构建回退到仓库根；打包后回退到安装目录）。
- `KEMO_GATEWAY_ONLY` / `KEMO_GATEWAY_BASE_URL` / `KEMO_GATEWAY_API_KEY` / `KEMO_GATEWAY_PACKAGE_SHA256`：桌面宿主与 CLI 共用同一套 KEMO Gateway 独占策略环境变量。**安装版缺省按生产独占模式启动**：未提供网关地址/密钥/官方包摘要时宿主拒绝启动（窗口提示启动失败）。本地开发或安装冒烟请显式 `KEMO_GATEWAY_ONLY=false`；生产分发建议由安装脚本或企业环境变量注入，密钥不要写入安装目录。

## 6. 故障排查

| 现象 | 排查 |
| --- | --- |
| 启动即退出 | 用控制台运行 `kemo-desktop.exe` 查看 `[kemo-desktop] 启动失败：...`；若提示缺少 `KEMO_GATEWAY_API_KEY`/`KEMO_GATEWAY_PACKAGE_SHA256`，按 §5 注入网关环境或设 `KEMO_GATEWAY_ONLY=false` |
| 窗口白屏 | 确认安装目录下 `apps/studio/dist/index.html` 存在；重装或使用便携版复核 |
| 提示端口被占用 | `Get-NetTCPConnection -LocalPort 17890`，结束残留 `kemo-desktop.exe` 后重试 |
| 缺少 WebView2 | 安装器会引导；离线环境改用「WebView2 Runtime 离线安装包」 |
| 工作流运行失败且报执行器缺失 | 检查安装目录 `extensions/builtin/` 是否完整（防病毒误删） |

## 7. 发布与安全注意事项

- **代码签名**：当前安装包未签名。对外分发前应使用代码签名证书（EV/OV）并在 Tauri
  `bundle.windows` 配置签名，避免 SmartScreen 拦截。
- **权限面**：外壳不开放 Tauri IPC/shell；所有业务能力通过注册包（`extensions/`）与宿主
  HTTP API 提供，与 Web 版一致。
- **数据位置**：卸载不删除 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY\data`，需要彻底清理时手动删除。
- **升级**：0.1.0 尚未启用 Tauri 自动更新；升级 = 覆盖安装新版本安装包（数据目录保留）。
- **WebView2 分发模式**：默认 `downloadBootstrapper`（安装时联网补齐运行时）；离线部署可改为
  `embedBootstrapper` 或 `offlineInstaller`（体积显著增大）。

## 8. 验收清单（本仓库）

- [x] `pnpm --filter @kemo/studio build` 通过
- [x] `pwsh -File tools/build-desktop.ps1`（或等价命令）产出安装包与便携版 exe
- [x] 静默安装到自定义目录后 `kemo-desktop.exe` 启动，`/api/health` 返回 `{"ok":true}`
- [x] 安装目录含 `apps/studio/dist`、`extensions/`、`market/`、`schemas/`
- [x] 安装版注册包聚合正常（6 包 / 28 模块 / 2 模型 / 2 适配器 / 6 执行器 / 3 Agent 运行器，0 错误 0 警告）
- [x] 安装版可创建并运行工作流（`/api/runs/{id}` 轮询到 `succeeded`）
- [x] 默认安装目录为 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY`，静默卸载后安装目录仅保留 `data/`
- [x] 卸载程序存在并可用（`uninstall.exe /S` 退出码 0）
- [x] 可重复冒烟脚本 `tools/e2e/desktop-install-smoke.ps1` 通过（隔离数据目录、安装/启动/扩展/运行/卸载）
