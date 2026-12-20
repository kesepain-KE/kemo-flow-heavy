# kemo-flow-heavy · 安装和服务器部署

## 选择发行物

当前正式版本为 [v0.2.0](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.2.0)，发行物文件名前缀为 `kemo-flow-heavy-0.2.0-`。从该 Release 按用途下载一份文件，不要下载自动生成的 Source code 归档来安装。每个版本提供 Windows 安装版、Windows 免安装版、Windows/Linux 服务器版和 `SHA256SUMS.txt`。

| 文件名末尾 | 用途 | 入口 |
| --- | --- | --- |
| `windows-x64-setup.exe` | Windows 个人电脑 | 双击安装，从开始菜单打开 |
| `windows-x64-portable.zip` | Windows 免安装 | 完整解压，运行 `kemo-desktop.exe`，不能单独拷贝 EXE |
| `server-windows-x64.zip` | Windows 浏览器宿主 | 解压后运行 `serve.cmd` |
| `server-linux-x64.tar.gz` | Ubuntu 24.04 x64 浏览器宿主 | `tar -xzf 文件名 -C 空目录`，进入解压目录后运行 `./serve.sh` |

下载同版本的 `SHA256SUMS.txt`，用 PowerShell 的 `Get-FileHash -Algorithm SHA256 文件名` 或 Linux 的 `sha256sum 文件名` 对照对应行。校验和只能核对文件完整性，不代替来源验证和代码签名。解压到**新的空目录**，不要覆盖自己的配置和运行数据。

## 桌面端第一次打开

安装版和免安装版都需要 WebView2 Runtime，默认访问本机 17890 端口，不需要安装 Rust、Node.js、pnpm 或 Python。安装器可联网补齐 WebView2。便携版也将私有数据保存在用户目录，不与安装版同时运行。

1. 填写 Kemo 网关的根地址（不加 `/v1`）和 API 密钥。非回环网关使用 HTTPS。
2. 点击「测试连接」，确认可读到模型目录。测试只请求指定网关，不保存配置。
3. 确认数据保存位置是安装目录以外的可写绝对路径，点击「进入工作台」。应用使用随版本内置的可信摘要核验网关包。密钥由 Windows 当前账户加密保护，与网关地址绑定，不会明文写进 TOML。
4. 仅体验可信本机工作流且暂时没有网关时，可显式选中「使用本机开发模式」。它将关闭网关独占校验，不适合服务器或不可信组件；不会在连接失败时自动启用。

默认私有目录为 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App`，其中 `config\kemo.toml` 与同目录的 `KEMO_DESKTOP_KEY_*` 密文文件必须一起保护。不要上传这些文件。数据默认在 `data`。卸载不会清理私有目录。若已有配置，启动时直接读取它，不会强制重新设置。更换 Windows 账户、机器或网关地址时，先退出所有实例，备份配置目录和数据，把原配置目录移到安全位置，再启动并重新输入密钥、选择原数据目录。手写配置继续使用环境变量和可信包摘要。

源码 0.2.1 起，Windows 便携包额外提供 `bind-existing.ps1`，仅用于绑定已有便携部署；0.2.0 下载包不含该脚本。普通首次启动不需要绑定。

## 服务器：独立解压即可运行

以下命令均从解压目录运行。包内已有宿主、Studio、内置模块、契约、私有 Node.js 和按该包生成的 `config/kemo.toml`，无需编译。请以非管理员账户运行，先设置 `KEMO_GATEWAY_API_KEY`，按需要设置 `KEMO_GATEWAY_BASE_URL`（默认本机 8531）。不要把密钥写进脚本、命令历史或配置文件。以下为前台运行示例：

**Windows / PowerShell 7**

```powershell
$env:KEMO_GATEWAY_API_KEY = Read-Host -MaskInput 'Kemo Gateway API Key'
try { .\serve.cmd --data-dir "D:\Kemo\FlowHeavy\data" }
finally { Remove-Item Env:KEMO_GATEWAY_API_KEY -ErrorAction SilentlyContinue }
```

**Linux / Bash**

```bash
read -rsp 'Kemo Gateway API Key: ' KEMO_GATEWAY_API_KEY; echo
export KEMO_GATEWAY_API_KEY
./serve.sh --data-dir "$HOME/.local/share/kemo-flow-heavy"
unset KEMO_GATEWAY_API_KEY
```

浏览器打开 `http://127.0.0.1:8790`。在另一台机器上访问时优先使用 SSH 隧道或受认证的 HTTPS 反向代理。默认配置是回环监听，不开放局域网端口。

- 只检查不启动：运行 `./bin/kemo config validate --repo-root . --config config/kemo.toml`（Windows 使用 `.\bin\kemo.exe`）。
- 直接开放局域网前，必须在 `config/kemo.toml` 添加 `[auth]`，启用 `token_enabled = true` 并在宿主环境设置至少 16 字符的 `KEMO_WEB_ACCESS_TOKEN`；可再启用 `user_enabled = true`、配置 `username` 和独立的 `KEMO_WEB_PASSWORD`。优先使用 HTTPS，不要把明文密钥放入配置。然后指定 `--host` 和 `--port`。避免公网直连。
- 常驻服务：Linux 包附 `kemo-flow.service`，程序放在 `/opt/kemo-flow`，专用用户和组为 `kemo-flow`；把**包内生成的配置**复制到 `/etc/kemo-flow/kemo.toml`，密钥放在仅管理员可读的 `/etc/kemo-flow/host.env`，运行数据位于 `/var/lib/kemo-flow`。检查权限后再手动安装和启用服务。Windows 包附 `windows-host.ps1`，使用专用账户和显式的程序、配置、数据路径，默认不注册计划任务。
- 更新时先停止服务并备份数据、配置。将旧版的端口、认证等自定义项合并到**新版生成的配置**，保留新版 `package_sha256` 和 `node_bin`。不要使用旧摘要，也不要从已被篡改的文件重新计算信任锚。

## 按需安装附加功能

- **智能体**：在可写的解压或安装目录运行 `install-agents.cmd`（Windows）或 `./install-agents.sh`（Linux）。先退出工作台。脚本使用包内 Node，需系统 tar 和访问 npm 官方仓库，校验下载的 npm 并按锁文件安装 Pi、Claude Code、DSH、Codex 和终端依赖；不全局安装，不运行依赖的安装脚本。第三方程序由用户按需取得，须遵守相应条款。安装后重新启动。运行器不是沙箱，只授权可信任务。按需下载的目录不属于安装器，升级或卸载时可能保留。
- **Word 转 Markdown**：在宿主机器安装 [Pandoc](https://pandoc.org/installing.html)，确保运行账户能执行 `pandoc --version`，重启宿主。未安装不影响普通文本、文件和网关工作流。
- Python 或其他自定义执行器仅在对应组件要求时另行准备。
