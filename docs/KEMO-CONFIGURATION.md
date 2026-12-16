# KEMO-FLOW-HEAVY 统一配置

CLI、Web 宿主和桌面版都使用 Runtime 的启动配置。配置只在启动时加载一次；修改 TOML、密钥或其他环境变量后，重启宿主。注册中心重载不会更换运行配置。

## 首次使用

从仓库根运行。下文的 `kemo` 等价于 `cargo run -p kemo-cli --`。

1. 如果还没有 `config/kemo.toml`，把 [完整模板](../config/kemo.example.toml) 复制成该文件。它受 Git 忽略规则保护，CI 也会拒绝跟踪它。程序不会自动加载模板或 `.env`。
2. **仅本地开发**可使用以下最小文件，无需任何密钥。默认模式是独占模式；不提供配置、只复制模板或留空摘要都不会自动降级。
3. 执行 `kemo config validate`，再用 `kemo serve`、`.\start.bat` 或 `bash start.sh`。开发时用 `pnpm dev`（等价于 `.\dev.bat` 或 `bash dev.sh`）同时启动 Rust 宿主和 Vite。

```toml
[gateway]
only = false
```

开发时可用 `pnpm dev --config config/kemo.toml` 指定配置。Vite 的 `/api` 代理跟随宿主的实际配置地址，覆盖资产内容（`/api/assets/{id}/content`）与扩展 UI（`/api/packages/{id}/ui/...`）。宿主没有独立的 `/cas` 路由，`/assets` 留给 Studio 静态资源。

### 工作台访问认证

在私有 `config/kemo.toml` 中按需修改已有的 `[auth]` 节。两个开关独立，**只控制进入工作台，不是模型网关的 API Key**。工作台是单一共享实例，不区分不同用户的工作流、文件和执行权限。

| token_enabled | user_enabled | 打开网页时 |
|---|---|---|
| false | false | 仅回环地址允许，直接进入工作台 |
| true | false | 验证访问令牌后进入 |
| false | true | 验证用户名、密码后进入 |
| true | true | 先验证令牌，再验证用户名、密码；第一步不授予业务访问权限 |

双认证示例：

```toml
[auth]
token_enabled = true
user_enabled = true
username = "operator"
session_minutes = 120
cookie_secure = true  # 浏览器通过 HTTPS 访问时启用；普通 HTTP 开发环境设为 false
```

- Token 从宿主环境变量 `KEMO_WEB_ACCESS_TOKEN` 读取，16–1024 字符，无首尾空白；密码从 `KEMO_WEB_PASSWORD` 读取，8–1024 字符，区分首尾空格。使用独立的随机强凭据，不能相同、全为空白或包含控制字符。不要把它们填入 TOML、工作流、浏览器地址或命令行参数。
- 只需为启用的步骤提供凭据。未配置或不合规时 `config validate` 和宿主启动会报错，不会绕过验证。两项都关时，非回环地址（含 `0.0.0.0` 和 `::`）不能启动。旧的局域网部署升级前请先配置认证。
- `config show` 显示开关、用户名、时限与来源，不输出 Token、密码。宿主剥离执行器子进程环境中的两个凭据变量，并禁止将它们用作网关密钥变量或远程执行端点。
- 成功后可在「工作台设置 → 外观与画布 → 退出登录」结束当前会话。到期或宿主重启需重新验证；退出、刷新及认证过期不会停止后台运行。登录状态与工作流检查点分开保存，临时登录票据不进数据库。
- 认证只限制谁能进入，不加密 HTTP 传输。部署到局域网或反向代理后，按[服务器部署说明](KEMO-SERVER.md)配置网络、HTTPS 和系统服务的环境变量。

### 生产独占模式

在可信构建或已核验的发布包上执行 `kemo gateway digest`。此命令不读取本机 TOML，不开数据库，按官方摘要算法计算 `extensions/builtin/kemo-gateway` 的摘要。不要把对未知文件现场计算的结果直接当成信任依据。升级后应重新核对发布摘要。

```toml
[gateway]
only = true
base_url = "http://127.0.0.1:8531"
package_sha256 = "" # 必须替换为核验过的 64 位十六进制摘要
api_key_env = "KEMO_GATEWAY_API_KEY"
```

CLI、服务器和手写桌面配置由操作系统或部署工具为宿主进程提供密钥，配置中只写**环境变量名**。修改变量名后不再回退到旧变量。请使用专用名称，不复用其他配置、PATH 或前端公开变量；`VITE_` 前缀会被拒绝。不支持 `gateway.api_key` 和 `--api-key`。宿主不会把网关密钥序列化到配置输出；本地执行器子进程的环境会剔除默认和自定义密钥变量。独占模式只向官方执行器的运行上下文注入凭据。

## 发现、优先级与升级

- CLI 仓库根：`--repo-root` > `KEMO_REPO_ROOT` > 当前目录。默认文件为仓库根下的 `config/kemo.toml`；`--config` 指定单个替代文件，不与默认文件叠加。自动发现的文件不存在时使用环境和默认值；显式文件不存在则报错，避免路径拼错后误用其他数据。
- 每个字段独立选择：**命令行 > TOML > 环境变量 > 默认值**。先选择后转换，因此已覆盖的错误类型或越界值不会阻止启动。文件本身必须是合法 UTF-8 TOML，未知节和字段总是报错。空字符串、空数组也是显式值，不等于省略字段。
- 相对路径（包括 `--config`、扩展路径和解释器路径）以仓库根为基准，不以 TOML 所在目录为基准；裸命令名走 PATH。Windows 路径推荐 TOML 单引号，如 `data_dir = 'D:\Kemo Data'`。
- **从旧版本升级**：以前直接执行 CLI 默认使用 `data/`，现在与启动脚本统一为 `data-kemo/`。若旧库在 `data/`，请设置 `server.data_dir = "data"` 或传 `--data-dir data`，无需迁移或覆盖数据库。文件比环境变量优先；希望继续使用环境变量时，删除或注释模板对应行。
- Windows 安装版和免安装版还支持[首次设置向导](KEMO-DESKTOP.md#配置位置与首次启动)。向导生成的 `KEMO_DESKTOP_KEY_*` 是本机凭据标识，由桌面端使用 Windows DPAPI 和网关地址读取密文后注入启动快照。配置与密文一起备份，不要把该标识用于手写配置或跨机器复制。安装版的默认 Node 为包内私有程序；显式配置仍可覆盖。
- 桌面调试版默认读仓库文件，安装版和 Release 版默认读 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App\config\kemo.toml`。`KEMO_DESKTOP_CONFIG_DIR` 可指定目录，不是文件名。桌面只允许回环地址；数据目录单独设置。旧版配置和数据不会自动迁移，升级前请按[桌面迁移说明](KEMO-DESKTOP.md#从旧版迁移)操作。

## 字段和环境变量映射

| TOML 字段 | 环境变量 | 默认值 / 约束 |
|---|---|---|
| `server.host` | `KEMO_HOST` | `127.0.0.1`；IP 或 localhost，可用 `--host` |
| `server.port` | `KEMO_PORT` | Web 8790，桌面 17890；1–65535，可用 `--port` |
| `server.data_dir` | `KEMO_DATA_DIR` | `data-kemo`；Web 与 CLI，可用 `--data-dir` |
| `server.static_dir` | `KEMO_STATIC_DIR` | `apps/studio/dist`；Web 缺少入口时只提供 API，桌面要求存在 index.html |
| `auth.token_enabled` | `KEMO_WEB_TOKEN_ENABLED` | false；开启时需要独立的 `KEMO_WEB_ACCESS_TOKEN` |
| `auth.user_enabled` | `KEMO_WEB_USER_ENABLED` | false；开启时需要用户名与独立的 `KEMO_WEB_PASSWORD` |
| `auth.username` | `KEMO_WEB_USERNAME` | 默认空；开启用户认证时 1–128 字符 |
| `auth.session_minutes` | `KEMO_WEB_SESSION_MINUTES` | 120；1–1440 分钟，固定有效期，非滑动续期 |
| `auth.cookie_secure` | `KEMO_WEB_COOKIE_SECURE` | false；开启时会话 Cookie 带 Secure |
| `gateway.only` | `KEMO_GATEWAY_ONLY` | true；显式 false 才为开发模式 |
| `gateway.base_url` | `KEMO_GATEWAY_BASE_URL` | `http://127.0.0.1:8531`；仅根地址，不带用户信息、子路径、查询或片段 |
| `gateway.package_sha256` | `KEMO_GATEWAY_PACKAGE_SHA256` | 默认空；独占模式必填 |
| `gateway.api_key_env` | `KEMO_GATEWAY_API_KEY_ENV` | `KEMO_GATEWAY_API_KEY`，这里配置的是变量名 |
| `gateway.allow_insecure_http` | `KEMO_GATEWAY_ALLOW_INSECURE_HTTP` | false；独占模式非回环地址默认要求 HTTPS |
| `gateway.catalog_ttl_seconds` | `KEMO_GATEWAY_CATALOG_TTL_SECS` | 30 秒；1–300 |
| `gateway.request_timeout_seconds` | `KEMO_GATEWAY_TIMEOUT_SECS` | 10 秒；1–60 |
| `gateway.exec_timeout_seconds` | `KEMO_GATEWAY_EXEC_TIMEOUT_SECS` | 120 秒；1–600，独占官方执行器超时上限 |
| `runtime.auto_resume` | `KEMO_AUTO_RESUME` | true；宿主启动时仅自动接续可安全恢复的检查点。false 仍修复中断状态，转为网页人工确认。见[恢复边界](KEMO-SERVER.md) |
| `runtime.extension_paths` | `KEMO_EXTENSION_PATHS` | 空数组；环境变量按平台路径列表分隔（Windows 用分号，Unix 用冒号） |
| `runtime.node_bin` | `KEMO_NODE_BIN` | `node` |
| `runtime.python_bin` | `KEMO_PYTHON_BIN` | `python` |
| `runtime.max_parallel` | `KEMO_MAX_PARALLEL` | 4；1–16。工作流自身的 `metadata.limits.max_parallel` 优先 |
| `runtime.max_concurrent_runs` | `KEMO_MAX_CONCURRENT_RUNS` | 4；1–1024，宿主全局运行数，超出排队 |
| `runtime.asset_quota_bytes` | `KEMO_ASSET_QUOTA_BYTES` | 536870912 字节；非负，0 不是不限额 |
| `runtime.resident_idle_seconds` | `KEMO_RESIDENT_IDLE_SECS` | 60 秒；1–4294967295 |
| `runtime.executor_timeout_seconds` | `KEMO_EXECUTOR_TIMEOUT_SECS` | 300 秒；1–4294967295，模块可另行声明超时 |
| `runtime.executor_max_line_bytes` | `KEMO_EXECUTOR_MAX_LINE_BYTES` | 4194304 字节；1–4294967295 |
| `desktop.data_dir` | `KEMO_DESKTOP_DATA_DIR` | 空时为 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App\data`，不复用 Web 的数据目录 |

环境布尔值支持 true/false、1/0、yes/no、on/off；TOML 使用原生布尔值和整数。解释器、配额和超时都来自启动快照。

其他用途的变量不属于应用启动字段：`KEMO_MODEL_API_KEY` 是执行器协议中的凭据名；`KEMO_REMOTE_EXECUTOR_HOST`、`KEMO_REMOTE_EXECUTOR_PORT`、`KEMO_REMOTE_EXECUTOR_URL`、`KEMO_REMOTE_EXECUTOR_TOKEN` 属于独立远程服务、扩展端点或执行上下文。测试地址由调度器分配，不再读取旧版 E2E 宿主地址或端口变量。筛选、真实联调等参数只用于[测试入口](KEMO-TESTING.md)，不写入应用 TOML。

## 诊断与排障

```powershell
cargo run -p kemo-cli -- config show --config config/kemo.toml --port 9010
cargo run -p kemo-cli -- config validate --config config/kemo.toml
cargo run -p kemo-cli -- gateway digest
.\start.bat --config config/kemo.toml --port 9010
```

- `config show` 输出 JSON，包含 `config_file`、最终值和 `sources`（`default` / `environment` / `file` / `command_line`）。它可在缺少生产摘要或密钥时排障，**不代表满足启动条件**。
- `config validate` 校验字段、网页认证和监听限制、独占凭据是否存在、实际注册的官方包摘要及身份；不启动服务、不写库、不访问网关，也不验证远端鉴权。错误会返回非零退出码。`gateway digest` 计算的是内置包；摘要不一致时还要检查开发路径和用户扩展中是否有同 ID 包。
- `serve`、`extensions`、`validate <id>`、`run <id>`、`package install/uninstall`、`migrate gateway-policy` 都支持在对应子命令后传入 `--config`。静态检查不需要联网或密钥；迁移可在补齐生产凭据前执行，建议先 `--dry-run`。
- 若修改后未生效，检查启动日志中的 `gateway.only` 来源及 `config show` 中的路径、端口和来源。检查时带上与目标命令一致的参数。端口或数据目录被占用时，应先确认现有实例，不能同时写同一个库。
