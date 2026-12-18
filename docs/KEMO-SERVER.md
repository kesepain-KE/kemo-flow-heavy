# KEMO-FLOW-HEAVY · 单机服务部署与重启恢复

[可靠性验收、离线备份与回退](KEMO-RELIABILITY.md) · [运行接口](KEMO-HTTP-API.md)

**网页不负责运行。** 系统负责开机或异常退出后拉起宿主；宿主独占数据目录，修复数据库、判断哪些任务能安全继续。关页、断网、刷新不会发出取消请求。即使没人开网页，安全的任务也能接续。需要审批时，须在节点和交互期限内回到网页处理。

> 使用打好的 Windows 或 Linux x64 服务器包时，先看[下载、校验与解压启动](KEMO-DISTRIBUTION.md)。包内自带私有 Node 和网关包摘要；下文的源码构建步骤只适用于自行编译。

## 重启时会发生什么

| 现场 | 宿主和网页的处理 |
|---|---|
| 仅浏览器断开 | 原运行继续，重连时按原 ID 读取状态与事件。 |
| 已确认停止或已完成 | 不自动重跑。已登记的取消请求修复为 `cancelled`；如果终态已写入但还没写结束事件，只补齐事件。 |
| 宿主在节点执行中退出 | 原运行和未完成的节点封存为 `interrupted`，历史可查。校验通过后创建后续运行，使用原快照和新 ID。网页沿父子关系接回。 |
| 正在等待普通审批 | 重启后旧审批无效。可安全接续时生成新审批，已完成的上游不重跑。 |
| 无法确定工具是否已经执行、请求是否计费、文件是否已写入 | 不自动重放。在顶部「待确认」选择任务，查看中断原因和历史，先核对外部结果。已登记为 outcome_unknown 的运行禁止直接恢复。 |
| 快照损坏、文件丢失或模型校验失败 | 不创建错误的后续任务。核对配置、原文件和资产备份；检查点无法修复时需重新运行。 |

### 检查点的保证和限制

- 对无回环的工作流，每个顶层节点成功时立即保存输出，不等整批并行节点结束。恢复按节点边界进行，不恢复进程内存、智能体终端会话或某条工具指令的执行位置。未完成的节点可能从头执行。
- 自动接续要求新版标记、保留的工作流定义、可解析快照、内置模块、完整的事件与可用输出。已启动但没有结果的节点只自动重放内置 `constant`、`slow`、`approve`。外部调用即便已经完成，也可能还没来得及提交结果，不能承诺外部副作用恰好一次。
- 旧版运行、暂停、开发网关任务、临时凭据、外部扩展、回环与控制流、已有失败或不明副作用均不盲目重放。开发网关密钥不进快照，手动接续前按需重新连接。回环中断不提供逐迭代断点。
- 每个终态检查点只允许一个直接子运行。创建子运行、复制继承节点和记录父子关系在同一事务中完成。连续自动接续最多三次，之后转人工。已经转人工的记录不会因为又一次重启而自动执行。
- 在私有配置已有的 `[runtime]` 下设置 `auto_resume = false` 可关闭自动接续，仍会修复历史状态。默认 true；环境变量 `KEMO_AUTO_RESUME` 优先级低于 TOML。详见[配置](KEMO-CONFIGURATION.md)与[运行接口](KEMO-HTTP-API.md)。
- 使用本地持久盘，单机单宿主，不把同一目录挂给多台机器。数据库、CAS、工作区和用户扩展应作为一组备份。独占锁不是跨服务器故障转移协议；磁盘损坏需要从备份恢复。

## 只通过网页访问

部署模板默认监听 `127.0.0.1:8790`。本机可免登录。跨设备访问先配置[工作台认证](KEMO-CONFIGURATION.md#工作台访问认证)：Token、账号密码或先 Token 后账号密码。未开启任何认证时，宿主拒绝非回环监听和带常见代理转发头的业务请求。不要把无认证回环服务直接代理到外部。

- **局域网直连**：在启动参数中把 `--host` 改为服务器的局域网 IP，并用防火墙限制可信来源。命令行优先于 TOML，提供的 systemd 和 Windows 模板显式绑定回环。普通 HTTP 不能保护凭据和会话，建议让宿主留在回环地址，通过 HTTPS 代理或受控隧道访问。
- **同机反向代理**：启用宿主认证，页面和 `/api` 走同一站点，保留外部 Host（含非默认端口）和原始 Origin，不开放通配 CORS；HTTPS 下设置 `auth.cookie_secure = true`。宿主使用实际连接 IP 限流，代理后会共享计数，按客户地址的限流应在代理层补充。使用独立的受信主机名，不与不受信服务共享同一个域名。
- **凭据**：Linux 将启用步骤需要的 `KEMO_WEB_ACCESS_TOKEN`、`KEMO_WEB_PASSWORD` 分别写入受保护的 `/etc/kemo-flow/host.env`；Windows 为任务运行账户提供相应环境变量，重启宿主后生效。不要使用网关密钥作为工作台凭据。
- 这是共享工作台的访问控制，不提供多租户隔离，也不是两个独立因素的 MFA。**不要直接向公网开放 8790。** 只向可信操作者授权，远程取回文件请使用下载。

## Linux：systemd

下面以首次安装、空的目标目录为例，不在已有部署上直接覆盖配置。先在目标平台准备 Rust、Node.js 22.19+ 和项目声明版本的 pnpm，在可信源码根目录构建：

```bash
pnpm install --frozen-lockfile
pnpm build
cargo build --locked --release -p kemo-cli
```

检查服务机能以受限账号找到 Node；按工作流准备 Python、Pandoc 等工具。若需四个智能体，在目标平台执行 `pnpm agents:install`，并按原相对路径发布 `tools/agent-runtimes` 及其依赖，不能复制其他操作系统的二进制。Windows x64 的测试结果不能代替 Linux 上的工具与授权验收。

```bash
sudo useradd --system --user-group --home-dir /var/lib/kemo-flow --shell /usr/sbin/nologin kemo-flow
sudo install -Dm755 target/release/kemo /opt/kemo-flow/bin/kemo
sudo install -d /opt/kemo-flow/apps/studio
sudo cp -r apps/studio/dist /opt/kemo-flow/apps/studio/
sudo cp -r extensions schemas /opt/kemo-flow/
sudo install -d -m750 -o root -g kemo-flow /etc/kemo-flow
sudo install -m640 -o root -g kemo-flow config/kemo.example.toml /etc/kemo-flow/kemo.toml
sudo install -m600 -o root -g root /dev/null /etc/kemo-flow/host.env
sudoedit /etc/kemo-flow/kemo.toml
sudoedit /etc/kemo-flow/host.env
```

保持生产网关独占模式，配置真实根地址和**已核验**的官方包摘要。将密钥作为 `KEMO_GATEWAY_API_KEY=实际值` 单独写入 `host.env`（不带 `export`）；如果换了环境变量名，与配置保持一致。不要写入 unit、命令行、前端或仓库。应用目录只读，服务账号不可修改内置包。模板使用 `StateDirectory` 创建可写的 `/var/lib/kemo-flow`，同时用作 HOME；访问用户主目录和数据目录外的写入受到限制。部署后需在该账号和权限下核对每个所需执行器。

```bash
sudo install -m644 deploy/kemo-flow.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/kemo-flow.service
sudo systemctl daemon-reload
sudo systemctl enable --now kemo-flow
systemctl status kemo-flow
curl -fsS http://127.0.0.1:8790/api/health
sudo journalctl -u kemo-flow -n 80 --no-pager
```

[服务单元](../deploy/kemo-flow.service)在异常退出后等待 10 秒重启，300 秒内最多启动 5 次；超限时先查日志和配置，修复后执行 `sudo systemctl reset-failed kemo-flow` 和 `sudo systemctl start kemo-flow`。手动 `systemctl stop` 是停服务，不是用户点击停止工作流；下次启动仍将核对未完成任务。

## Windows：开机计划任务

[PowerShell 脚本](../deploy/windows-host.ps1)使用任务计划程序，并非 SCM 原生服务。准备好已构建的程序、前端与内置包，单独建立私有配置及持久化数据目录。预先配置受限服务账户读取程序和配置、写数据目录、作为批处理任务登录的权限，以及该账户在非交互环境下可用的网关变量和工具路径。不要依赖当前开发终端的环境。

```powershell
$deployment = @{
  RepoRoot = 'D:\Kemo\app'
  Binary   = 'D:\Kemo\app\bin\kemo.exe'
  Config   = 'D:\Kemo\private\kemo.toml'
  DataDir  = 'D:\Kemo\data'
  Port     = 8790
}
# 默认只预览，不写入系统：
.\deploy\windows-host.ps1 @deployment
# 确认部署时才在管理员 PowerShell 中执行，按提示输入专用非管理员账户凭据：
.\deploy\windows-host.ps1 @deployment -Install
Get-ScheduledTaskInfo -TaskName KemoFlowHeavy
```

任务在开机时触发，无需桌面登录；禁止重复实例，不设运行时间上限，失败每分钟重试、最多五次。脚本拒绝覆盖同名任务或使用已占用端口。若注册后健康检查失败，任务可能仍存在，先查看任务计划程序日志和配置，不要反复安装。维护时使用 `Stop-ScheduledTask` / `Start-ScheduledTask` 并指定 `-TaskName KemoFlowHeavy`。

## 部署验收与升级

1. 用独立测试目录启动。检查首页、健康接口、`/api/runs/active` 和网关模型目录。启用认证后，登录页面应可打开，未认证的业务请求、事件和下载应返回 401。
2. 运行「常量 → 审批 → 报告」。关页再打开，确认运行 ID 不变。只在隔离环境中异常终止宿主，确认服务管理器拉起新进程、原 ID 标为中断、新 ID 只等待一次新审批，批准后只交付一次。
3. 在维护窗口重启测试机，不登录桌面，从另一台电脑验证服务可访问、原数据和恢复链可查。另测用户停止不复活、风险节点转人工。仓库的 `pnpm test:crash` 只模拟进程退出，不能代替这项验收。
4. 正式升级前先停止新提交，确认没有排队、执行或等待审批的任务。停止服务后备份整个数据目录、私有配置与原程序，再切换程序和资源。运行中备份数据库应使用 SQLite 在线备份，不能只复制主库而漏掉 WAL。需要回滚时，先停服务并保留新现场，再恢复匹配的程序和数据副本。
