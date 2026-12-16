# KEMO-FLOW-HEAVY · 测试与持续集成

本地和 GitHub Actions 共用同一份[套件选择规则](../tools/e2e/support/plan.mjs)和[调度器](../tools/e2e/run-all.mjs)。测试的目标是捕获真实回归，不靠用户已有的工作流、账号或网关状态。

## 本地使用

从仓库根目录运行。准备 Rust（含 rustfmt、Clippy）、Node.js 22.19+、项目声明的 pnpm，第一次执行 `pnpm install --frozen-lockfile`。浏览器套件在 Windows 上自动寻找 Edge 或 Chrome，其他安装位置可以用环境变量 `CHROME_PATH` 指定可执行文件。四智能体运行器当前按 Windows x64 验证。

| 命令 | 覆盖范围 |
|---|---|
| `pnpm test` | 日常检查：`pnpm check` + 离线协议、交付、文档测试，不启动日常工作台 |
| `pnpm check` | 格式、Clippy、Workspace Rust 测试、Studio 类型检查及前端和调度器单测 |
| `pnpm test:unit` | Rust、Studio、调度器及离线测试，不做格式与静态检查 |
| `pnpm test:studio` | Node 内置测试器；用 Studio 自己的 Vite 配置加载编辑器逻辑，另测套件划分和环境隔离 |
| `pnpm test:contract` | Rust 契约与注册中心、独立 UI 注册、本地组件包导入、Bridge、智能体协议 |
| `pnpm test:integration` | 不依赖浏览器或智能体 CLI 的宿主/API 场景，含开发模式、独占模式与持久化 |
| `pnpm test:ui` | 常规浏览器套件，含资源树、画布、Bridge、设置、资产及运行中刷新、关页、断线和审批接回（`--filter=refresh-ui`） |
| `pnpm test:recovery` | 检查点、宿主重开、旧输出、重试、进程复用、调度队列 |
| `pnpm test:e2e` | 常规套件集合，包含三个离线脚本，不要求四个智能体 CLI |
| `pnpm test:agent` | 真实 Pi、Claude Code、DSH、Codex 对接模拟上游，以及 Word 黄金工作流 |
| `pnpm test:full` | `pnpm check` + 上述 e2e 与 agent 两组的并集；禁止跳过或筛选 |
| `pnpm test:crash` | 两组故障回归：关闭自动接续的强制中断，以及浏览器同端口重启与自动接续 |
| `pnpm test:live` | 只在本地显式启用，真实网关目录、探活和模型调用，可能产生费用 |

`test:agent` 与 `test:full` 之前先运行一次 `pnpm agents:install`，并确保 `pandoc --version` 可用。安装依赖和工具可能需要联网；常规测试不需要付费推理、云端模型令牌或线上文献接口。桌面安装包验收另见[桌面端文档](KEMO-DESKTOP.md)。

按脚本文件名的子串筛选。例如：

```powershell
pnpm test:ui --filter=workbench-ui
pnpm test:integration --filter=gateway-exclusive-demo
pnpm test:agent --filter=agents-ui
pnpm test:agent --filter=document-golden
pnpm test:recovery --filter=recovery.mjs
```

筛选无匹配、未知参数或套件、进程超时、启动失败均返回非零。仅本地非完整验收允许通过 `KEMO_E2E_SKIP` 显式排除当前选中的文件名（逗号分隔），排除项在报告中单列，不计入通过。CI 禁止排除。

## 隔离和报告

- 需要宿主的测试先构建 `kemo-cli`，默认使用 `target/test-host`，也可由 `CARGO_TARGET_DIR` 指定。不要将其设为正在运行的开发程序所在的构建目录。浏览器套件会先构建 Studio。
- 每个套件分配独立的临时目录、配置、数据库、CAS、工作区和本地回环端口。只在子进程确认绑定该地址且健康检查成功后才把地址交给脚本。应用配置和模型密钥不随父进程环境透传。调度器不使用旧的 `KEMO_E2E_BASE`、`KEMO_E2E_ENFORCED_BASE` 或 `KEMO_E2E_SECONDARY_PORT`，不需要手动启动 8790/8791。
- 独占模式离线用例通过 CLI 计算**当前测试包**摘要，校验真实宿主的独占策略和注册过滤。这不是生产签名或信任来源，不能替代发布时核对的摘要。
- 调度器按顺序执行套件，结束后回收本次创建的宿主和临时目录。汇总在 `tools/e2e/out/run-all-summary.json`，包含选择范围、通过、失败、跳过、未执行项和耗时；具体失败见 `tools/e2e/out/run-all/*.log`，部分浏览器套件另存截图。该目录被 Git 忽略。常规入口共享最近一次汇总和同名日志，同一工作树不要同时跑多个入口。
- 新套件放在 `tools/e2e/` 顶层，共用工具放在 `support/`，不要将辅助脚本放在顶层。按所需运行器、宿主和浏览器更新选择规则及测试，禁止硬编码开发端口。每个断言都应能回答“哪个用户可见的回归会使它失败”。

## 可回放的高风险场景

**编排与时间触发**：`pnpm test:e2e --filter=flow-controls` 覆盖无网页触发、计划停用、A/B/C 回环与退出、三路汇合、真实拖线、分区移动与保存、模块库文件夹和产物间距。SQLite 单测另覆盖重开库、过期票据、审批中跳过、复制与恢复不重新启用。

**网页认证**：`pnpm test:ui --filter=auth-ui` 在隔离宿主覆盖四种认证组合、禁止跳步、票据轮换、跨站拒绝、注销、刷新、宿主重启、限流及等待审批时重新认证。截图 `tools/e2e/out/auth-token.png` 和 `auth-user.png` 仅截取空表单，使用临时端口和随机测试凭据。

**文档黄金工作流**：由 Pandoc 生成含随机批次号的 DOCX，通过资产 API 上传；真实转换节点提取 Markdown，Pi 写出分析，Claude Code 用原生 Read 读取参考副本，Pi 生成方案。模拟网关逐轮核对输入、工具结果和批次号，只有匹配时才继续。测试核对三次授权、六次推理请求、三个原始 Markdown 文档及其内容，以及继承方案主名的带日期文本报告，重启宿主后重新下载并从终态恢复，断言没有重复执行、交付或推理。这里验证的是数据交接，不衡量模型研究质量。

**持久化和旧检查点**：取消正在等待人工审批的运行，关闭并重开库；验证旧审批失效、已完成节点不重跑、只交付一次。在停机的临时库中构造两种历史记录：缺少文件端口、文件组为空。两者必须返回 409 `checkpoint_missing_file`，检查运行列表没有新增子运行，再验证正常记录仍可恢复。

**异常退出与接续**：常规套件的 `restart-ui.mjs` 强制结束隔离宿主，同端口、同库重启，验证独占锁、网页自动跟随、上游不重跑、旧审批失效、手动恢复、取消不复活、未确认的智能体不自动重放、并发恢复去重、连续三次上限和损坏事件转人工。`pnpm test:crash` 同时执行它和 `recovery.mjs` 的强制中断分支（后者在第二次启动时关闭自动恢复）。报告为 `crash-summary.json`、`run-all/crash-recovery.log` 和 `run-all/crash-restart-ui.log`，不覆盖常规报告。此处模拟的是宿主进程退出，不等于真实机器断电。

## 真实联调和 CI

真实联调仅通过 `pnpm test:live` 启用，须同时设置 `KEMO_TEST_LIVE=1`、`KEMO_GATEWAY_BASE_URL`、`KEMO_GATEWAY_API_KEY`、`KEMO_GATEWAY_PACKAGE_SHA256`、`KEMO_E2E_GATEWAY_MODEL`。通过受控环境注入密钥，不写入项目或命令行参数。该入口仍然使用临时业务库；不会复用日常工作台。CI 拒绝 live 模式。

- [ci.yml](../.github/workflows/ci.yml)：Windows 工程检查、常规套件和智能体套件分别执行。智能体任务安装锁定的 CLI 依赖并检查 Pandoc；失败也上传日志、汇总及截图。手动触发可勾选 `crash_probe` 追加故障套件。Ubuntu 任务另行构建 Linux 宿主，安装 [systemd 单元](../deploy/kemo-flow.service)，在隔离运行器上检查健康、强制结束主进程并确认新 PID 和健康响应；不验证整机重启、浏览器和智能体可用性。
- [tauri.yml](../.github/workflows/tauri.yml)：Studio 构建、桌面 Clippy、NSIS 打包、安装启动与卸载隔离测试。不要用旧安装包的结果替代本次打包验证。
- 这两份工作流都支持 main 分支推送、面向 main 的 PR、v 开头的标签和手动触发。需要将工作流、源码、未跟踪的新套件和依赖清单一起纳入 Git，推送到开启 Actions 的仓库后，才有实际云端结果。
