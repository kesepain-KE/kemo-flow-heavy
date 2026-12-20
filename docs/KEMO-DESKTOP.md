# KEMO-FLOW-HEAVY 桌面版与安装器

> 适用版本：KEMO-FLOW-HEAVY 0.2.1（Tauri 2 + WebView2）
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
- 桌面版：进程内启动同一套 `kemo-server`，默认监听 **17890**，窗口即工作台。
- 前端代码零分支：两者都通过相对路径 `/api/...` 访问宿主。
- 仅首次配置窗口使用受限的 Tauri 命令读取默认值、测试网关和保存配置。普通工作台不能调用这两个命令，没有 shell 插件。

## 2. 构建前置条件

| 依赖 | 说明 |
| --- | --- |
| 官方 Node.js 24 x64 / pnpm 11 | 构建 Studio 前端（`pnpm --filter @kemo/studio build`） |
| Rust stable（MSVC 工具链） | `rustup default stable-x86_64-pc-windows-msvc` |
| WebView2 Runtime | Windows 11 自带；Windows 10 一般已随 Edge 安装，缺失时安装器会引导安装 |
| 网络 | `pnpm dlx @tauri-apps/cli@2` 需要访问 npm 源；首次打包 Tauri CLI 会下载 NSIS 工具链（GitHub） |

## 3. 构建安装器

一键脚本（推荐）：

```powershell
pwsh -File tools/build-desktop.ps1
```

也可从仓库根执行 `pnpm build:desktop`。先用 `pnpm install --frozen-lockfile` 安装开发依赖。请使用统一构建入口，不能用裸 Tauri 命令代替：脚本构建 Studio 和 CLI、核对网关摘要，并生成只包含运行资源的 Tauri 资源映射。

```text
target/deliveries/
  kemo-flow-heavy-0.2.1-windows-x64-setup.exe
  kemo-flow-heavy-0.2.1-windows-x64-portable.zip
```

安装包和完整便携包包含 Studio、内置注册包、契约、私有 Node 和许可证、可选智能体安装入口，以及构建工具链需要时的 WebView2Loader.dll。不要单独分发未打包的 `kemo-desktop.exe`。详见[发行版使用说明](KEMO-DISTRIBUTION.md)。

## 4. 安装 / 卸载

- 双击 `kemo-flow-heavy-0.2.1-windows-x64-setup.exe`，按向导安装。
- 默认 **当前用户安装**（无需管理员），安装目录为 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY`；交互式向导不提供目录选择，创建开始菜单快捷方式。
- 安装语言：简体中文 / English（默认跟随系统）。
- 卸载：Windows「设置 → 应用」或安装目录 `uninstall.exe`。
- 静默安装（CI/冒烟用）：`kemo-flow-heavy-0.2.1-windows-x64-setup.exe /S /D=D:\KemoFlowHeavy`（未指定 `/D` 时落到默认目录；NSIS 会记住上次安装目录，覆盖安装默认沿用，干净系统为 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY`）

> 安装包未做代码签名，首次运行可能触发 SmartScreen 提示；正式分发应签名（见 §7）。

## 5. 数据目录与运行时

| 内容 | 位置 |
| --- | --- |
| 数据（SQLite / CAS / 运行记录） | `%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App\data`（可通过 `desktop.data_dir` 或 `KEMO_DESKTOP_DATA_DIR` 指定其他位置） |
| 界面与内置注册包 | 安装目录（随安装包分发） |
| 宿主服务 | 默认 `127.0.0.1:17890`，仅接受回环地址。显式 `server.port` 同时影响窗口、探活和内嵌宿主 |
| 端口冲突 | 启动前先绑定端口，绑定失败会报错，不会连接其他实例 |

### 配置位置与首次启动

- 调试版读取资源根下的 `config/kemo.toml`；安装版或未绑定的 Release 版读取 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App\config\kemo.toml`。不会从安装资源中查找备用私有配置。`KEMO_DESKTOP_CONFIG_DIR` 可指定包含 `kemo.toml` 的目录。
- `KEMO_REPO_ROOT` 指向资源根；`desktop.data_dir` 指定桌面数据目录，留空使用上表的用户目录，不继承 `server.data_dir`。相对路径按资源根解析；安装版建议用绝对路径。
- 配置文件优先于环境变量。调试版与 Web 共用文件时，若模板保留了 `port = 8790`，两者会使用相同端口；注释该行即可分别使用默认端口。
- 无现有配置且启动凭据尚未齐全时，安装版会先打开本地向导。向导在保存时重新测试网关，用随程序编译的信任锚验证官方包。密钥采用 Windows DPAPI 保护，绑定 Windows 账户和网关地址；配置中的 `KEMO_DESKTOP_KEY_*` 指向同目录的密文凭据，不是需要用户设置的变量。不要单独复制 TOML。已有配置和旧版迁移保护优先。
- 手写配置默认使用独占模式：填写可信的 `gateway.package_sha256`，通过 `gateway.api_key_env` 指定的环境变量提供密钥。仅在本机开发时，可在上述用户文件中写入以下配置：

```toml
[gateway]
only = false
```

修改后完全退出并重新启动。完整字段与诊断见[统一配置](KEMO-CONFIGURATION.md)。

### 绑定已有便携部署

从 0.2.1 起，**仅在接续已有独立部署时**使用此入口。首次使用、普通免安装版和 NSIS 安装版仍按上面的引导配置。不要在默认用户目录存在旧库时用绑定脚本代替迁移。

1. 退出旧程序，备份配置、数据和快捷方式。将便携 ZIP 完整解压到部署根下的**新子目录**（如 `app-0.2.1`），保留旧程序。其父目录须已有 `config/kemo.toml` 和 `data/kemo.db`，且 TOML 的 `[desktop].data_dir` 指向该 `data` 绝对路径。使用原 Windows 账户和同目录的加密凭据。
2. 在新子目录中执行 `.\bind-existing.ps1`，或在首次绑定命令末尾加 `-InstallShortcuts` 同时复制到当前用户桌面和开始菜单。如有同名快捷方式，先备份并移走，脚本不会覆盖。不要把该脚本当作日常启动器。
3. 命令调用 `kemo-desktop.exe --bind-existing`，校验部署路径、配置、SQLite 文件头及启动条件，不运行工作流。成功后程序目录包含 `kemo.desktop-root` 和 `Kemo Flow Heavy.lnk`。快捷方式和固定窗口都直接启动 EXE，使用同一个应用 ID，不依赖工作目录或批处理变量。升级时先取消旧固定项，再从新窗口固定。
4. 绑定后资源从 EXE 旁读取，配置和数据库从绑定根读取。标记不匹配、配置或数据库缺失会停止启动，不回退到其他实例。不要单独移动程序或复制旧标记。需要回退时退出新版，恢复备份的快捷方式并打开旧程序；不要覆盖数据。

### 从旧版迁移

旧版默认把用户文件放在安装目录 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY` 下。新版将私有目录改为同级的 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App`。使用默认路径时，如果新位置缺少 `config\kemo.toml` 或 `data\kemo.db`，但旧位置存在对应文件，桌面端会提示迁移并停止启动，不会自动搬动旧文件或创建空库替代旧库。

1. 升级或卸载旧版前，完全退出所有使用该目录的实例，另行备份旧目录里的 `config` 和 `data`（如存在）。
2. 把旧 `config` 和 `data` **整个目录**复制到新私有目录下，保持原有层级。包括 `kemo.db`、可能存在的 `kemo.db-wal` 和 `kemo.db-shm`、CAS、工作区及用户扩展。若目标已有内容，先分别备份并核对，**不要覆盖或直接合并**。
3. 若设置过 `KEMO_DESKTOP_CONFIG_DIR`、`desktop.data_dir` 或 `KEMO_DESKTOP_DATA_DIR`，核对实际路径，避免仍指向安装目录。启动新版，确认工作流、运行历史和资产可访问，保留旧副本以便回退。

## 6. 故障排查

| 现象 | 排查 |
| --- | --- |
| 启动失败 | 查看启动对话框的配置路径和字段。核对 TOML 语法、官方包摘要与启动进程可见的密钥环境变量 |
| 窗口白屏 | 确认安装目录下 `apps/studio/dist/index.html` 存在；重装或使用便携版复核 |
| 提示端口被占用 | `Get-NetTCPConnection -LocalPort 17890`，结束残留 `kemo-desktop.exe` 后重试 |
| 缺少 WebView2 | 安装器会引导；离线环境改用「WebView2 Runtime 离线安装包」 |
| 工作流运行失败且报执行器缺失 | 检查安装目录 `extensions/builtin/` 是否完整（防病毒误删） |

## 7. 发布与安全注意事项

普通推送到 `main`、向 `main` 提交 PR 或手动运行 Distribution 时只构建、验收和上传 Actions 产物。推送已有的版本标签（如 `v0.2.1`）会重新测试和打包，并在校验通过后请求创建 **Release 草稿**，不会自动公开。以 [version.json](../version.json) 为发行版本基准；标签、工作区各 package.json、Rust workspace、桌面 Cargo 和 Tauri 配置必须对应同一版本。内置注册包与协议独立编号。发布前先同步锁文件，确认仓库允许 Actions 创建草稿。

在仓库根运行 `pnpm version:check` 检查版本一致性。`v0.2.0` 已完成云端测试、Windows/Linux 打包、隔离验收和校验和生成，并已正式公开。用户下载入口为 [GitHub Releases v0.2.0](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.2.0)。

1. [发行工作流](../.github/workflows/tauri.yml)在 Windows 和 Linux x64 上制作发行物，运行隔离冒烟，再生成 `SHA256SUMS.txt`。每次应得到安装版、便携版、两个服务器包和一个校验文件。
2. 标签构建还必须等[完整测试工作流](../.github/workflows/ci.yml)成功。只有最后一个草稿任务拥有内容写权限；它核对文件哈希，要求标签已存在，不自动创建或更改标签。
3. 在 GitHub Releases 检查草稿的版本、附件、签名状态和说明，确认后由维护者手动发布。若草稿已存在，请先检查现有内容，不让自动任务覆盖或重复发布。


- **代码签名**：当前安装包未签名。对外分发前应使用代码签名证书（EV/OV）并在 Tauri
  `bundle.windows` 配置签名，避免 SmartScreen 拦截。
- **权限面**：首次设置仅接受本地引导窗口的初始化命令，不提供通用 shell；其他业务能力通过注册包（`extensions/`）与宿主
  HTTP API 提供，与 Web 版一致。
- **数据位置**：默认配置和数据保存在安装目录之外，卸载后保留。不要把自定义配置或数据目录设在安装目录内。
- **升级**：0.2.1 尚未启用 Tauri 自动更新。先检查是否需要[迁移旧目录](#从旧版迁移)，再运行新版安装包。
- **WebView2 分发模式**：默认 `downloadBootstrapper`（安装时联网补齐运行时）；离线部署可改为
  `embedBootstrapper` 或 `offlineInstaller`（体积显著增大）。

## 8. 安装与卸载冒烟测试

在已构建 NSIS 安装包、装有 WebView2 的干净 Windows 账户中，使用 PowerShell 7.4 或更高版本，从仓库根运行：

```powershell
pwsh -NoProfile -File tools/e2e/desktop-install-smoke.ps1
```

可用 `-Installer` 指定安装包路径。Windows CI 在构建安装包后也会执行此脚本。静默安装仍会写入当前用户的注册表；检测到已有安装、桌面进程或自启动项时，脚本会拒绝运行。

脚本在临时目录中安装，先在没有私有配置、系统 PATH 中没有 Node 的独立用户根下，用 Windows UI Automation 操作实际首次引导，验证错误密钥、正确密钥、密文保护、执行和重新启动。然后使用另一份隔离配置，给桌面进程单独设置 `LOCALAPPDATA`，不指定配置或数据目录覆盖。它验证默认路径发现、动态端口、注册包聚合与工作流执行，再卸载本次安装，检查安装目录已清理且私有配置和数据库的哈希未变。测试用的私有目录保留在日志打印的临时位置。
