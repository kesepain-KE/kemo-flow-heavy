# kemo-flow-heavy

<p align="center">
  <img src="kemo-flow-heavy.png" alt="kemo-flow-heavy logo" width="200">
</p>

<p align="center">
  <strong>面向 Kemo 生态的注册式、可视化、可编程超级工作流框架。</strong>
</p>

<p align="center">
  以能力注册包为中心，把 Agent、脚本、模型、多模态资产与人工决策<br>
  编排成可观察、可恢复、可复用的本地工作流。
</p>

<p align="center">
  <strong>version 0.1.0</strong> · <strong>Kemo Protocol 2.0</strong> · <strong>MIT</strong>
</p>

<p align="center">
  <a href="https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.1.0"><strong>下载 v0.1.0</strong></a> ·
  <a href="https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.1.0/kemo-flow-heavy-0.1.0-windows-x64-setup.exe">Windows 安装版</a> ·
  <a href="https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.1.0/kemo-flow-heavy-0.1.0-windows-x64-portable.zip">Windows 免安装版</a> ·
  <a href="docs/KEMO-DISTRIBUTION.md">安装与首次设置</a> ·
  <a href="docs/KEMO-DISTRIBUTION.md#服务器独立解压即可运行">服务器部署</a> ·
  <a href="#从源码启动">源码运行</a>
</p>

> **v0.1.0 已正式发布。** 可从 [GitHub Releases](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.1.0) 下载 Windows 安装版、Windows 免安装版、Windows/Linux 服务器版和 `SHA256SUMS.txt`。安装程序当前未签名，Windows 可能显示未知发布者提示。

---

## 它不是另一个聊天窗口

很多智能体会回答，但未必能把一件事情稳定地做完。

一份资料需要先提取、再整理、再交给模型分析，关键结果要由人确认，最后生成文件——这些步骤单看都不复杂，连在一起却会遇到状态丢失、无法暂停、重复执行和产物散落的问题。

KEMO-FLOW-HEAVY 负责这一段：把分散的能力组织成一张明确的工作流，让每一步输入输出可校验、执行过程可观察、人工决策可接入，运行结果可复用。

它不是另一个 Agent，也不是模型网关，而是 Kemo 生态中的**工作流执行层**。

| 你需要 | KEMO-FLOW-HEAVY 提供 |
|---|---|
| 组合多种能力 | 用可视化画布连接 Agent、脚本、模型、配置与输出节点 |
| 扩展新能力 | 通过注册包贡献执行器、模块、运行器、配置面板与自定义 UI |
| 处理复杂流程 | 条件路由、并行分支、有界回环、子工作流与资源调度 |
| 保留人的控制权 | 运行中挂起交互，批准或驳回后继续执行 |
| 可靠地重复运行 | 节点缓存、失败重试、检查点恢复与完整事件流 |
| 处理多模态内容 | 内容寻址资产库，统一传递图片、音频、视频和文件引用 |
| 接入既有系统 | HTTP API、CLI、同步调用与 Kemo Gateway 模型通道 |
| 本地交付 | 浏览器与 Windows 桌面端共用同一套宿主和 Studio |

---

## Word 研读示例

[工作流定义](docs/examples/word-research.json)使用六个执行节点，不需要共用模型节点。运行宿主的机器需能在 PATH 找到 Pandoc（已测 3.8）。在「选择 Word」上传未加密的 `.docx`，在「工作台设置 → KEMO 网关」检测连接，分别检查「提炼结论」「核查并写新方案」的模型，点击运行。文件上限 16 MiB，转换后正文最多 4 万字符，不做图片 OCR。

转换在本地执行，正文会发给所选模型；文件、模型输出和运行历史保存在本机数据目录。首次分析后请确认或改写公开关键词，只有确认的词会提交给 OpenAlex，等待上限 10 分钟。第二次模型调用依据返回的文献摘要核查原判断，不代表核对全文。无可用摘要时终止。从「资产文档」或「运行事件」可下载 `原文.md` 和带检索记录的 `新方案.md`。

## 它在 Kemo 生态中的位置

```text
                    ┌─────────────────────┐
                    │     kemo-agent      │
                    │ 理解目标 · 持续交互   │
                    └──────────┬──────────┘
                               │ HTTP / CLI
                               ▼
┌─────────────────┐   ┌─────────────────────┐   ┌──────────────────┐
│ kemo-adapter-api│◄──│ KEMO-FLOW-HEAVY    │──►│ 本地资产与工作区  │
│   模型网关       │   │ 调度 · 状态 · 注册   │   │ SQLite · CAS     │
└─────────────────┘   └─────────────────────┘   └──────────────────┘
                               ▲
                               │ 注册能力
                    ┌──────────┴──────────┐
                    │ 扩展包 / 执行器 / UI │
                    └─────────────────────┘
```

几个项目各守一段边界：

| 项目 | 职责 | 与 FLOW-HEAVY 的关系 |
|---|---|---|
| **KEMO-FLOW-HEAVY** | 工作流定义、调度、状态、资产与扩展治理 | 执行层本身 |
| [kemo-agent](https://github.com/kesepain-KE/kemo-agent) | 本地多用户 Agent Runtime | 可把工作流包装为工具，通过 HTTP/CLI 调用 |
| [kemo-adapter-api](https://github.com/kesepain-KE/kemo-adapter-api) | Kemo 统一模型网关 | 通过官方 `kemo-gateway` 注册包提供模型能力 |
| [kemo-plugin-market](https://github.com/kesepain-KE/kemo-plugin-market) | Agent 能力包发布与分发 | 包格式不同；跨生态使用需要包装或适配 |
| [kemo-graph](https://github.com/kesepain-KE/kemo-graph) | 知识图谱与检索基础设施 | 可通过 HTTP 或注册包模块接入 |

它们可以独立使用，也可以在同一套本地智能基础设施中各司其职。FLOW-HEAVY 不替代 Agent 的记忆与对话，也不替代网关的提供商、密钥与模型路由管理。

---

## 小内核，重契约，大生态

KEMO-FLOW-HEAVY 的核心设计不是把功能做得更多，而是让新能力不必反复修改内核。

Rust 内核负责通用基础设施：契约校验、注册发现、调度、状态迁移、持久化、资产管理、进程与权限治理。具体业务能力由注册包提供。

一个注册包可以同时贡献：

- **执行器**：通过进程或 HTTP 传输执行代码；
- **模块**：声明输入输出端口、配置 Schema 与实现绑定；
- **Agent Runtime**：接入不同智能体运行环境；
- **模型与适配器**：按声明接入模型服务；
- **配置与 UI**：提供专属配置表单、检查器面板或运行视图；
- **子工作流**：把完整工作流封装为可复用模块。

新增一种业务能力，理想情况下只需要加入一个注册包并重载，不需要修改 Rust 核心。内置包与第三方包也遵循同一套契约，不建立两套扩展体系。

当前实现以 `process` 执行器和官方 Kemo Gateway 通道为主；远程 HTTP 执行器仅用于显式开发模式。

---

## 核心能力

| 能力 | 说明 |
|---|---|
| 可视化编排 | React Flow 画布，支持节点配置、数据/配置/控制连线、运行与产物查看 |
| 五套基础契约 | Manifest、Data & Port、Executor、Runtime Events、UI Registry & Bridge |
| 脚本与 Agent 节点 | 由注册包提供具体实现，宿主不绑定特定 Agent 或业务场景 |
| 配置总线 | 注册默认值、工作流共享配置、节点覆写三层解析 |
| 条件路由与回环 | 控制边门控、分支跳过、有界循环与预算事件 |
| 人工交互 | 执行过程中挂起，提交决策后恢复并写入下游产物 |
| 检查点恢复 | 从运行快照创建新运行，已完成节点不重复执行 |
| 缓存与重试 | 内容指纹缓存、可重试错误指数退避与尝试序号 |
| 资源调度 | 模块级并发上限、工作流并行上限与宿主运行队列 |
| 多模态资产 | 不可变 CAS、`AssetRef` 传递、配额、引用保护与回收 |
| 子工作流 | 包内工作流注册、版本锁定、输入输出绑定与规模预算 |
| 本地组件包 | 文件夹导入、权限预览、依赖校验与可恢复卸载 |
| UI Bridge | sandbox iframe 扩展面板、宿主动作白名单与运行事件订阅 |
| 程序化调用 | REST API、CLI、`invoke` 同步调用与 NDJSON/SSE 事件 |

### 确定性属于引擎，决策留给人

工作流引擎负责确定的调度与状态迁移；Agent 负责非确定性的推理；人负责需要介入的关键决策。

一条典型流程可以是这样：

```text
输入资料 → 脚本提取 → Agent 分析 → 人工审批 → 渲染报告 → 输出文件
                         │              │
                         └── 失败重试 ───┘
```

执行到审批节点时，运行进入 `waiting_interaction`。用户提交决定后，流程从原状态继续，不必从头重跑。

---

## 快速开始

### 直接安装

普通用户不需要编译。从 [v0.1.0 Release](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.1.0) 下载 Windows x64 安装版或免安装版：安装版双击 `*-setup.exe`，免安装版解压完整的 `*-portable.zip` 后运行 `kemo-desktop.exe`。首次启动按提示连接网关、选择数据目录。服务器请下载对应平台的 `*-server-*` 包。[选择版本、校验、首次启动和可选组件](docs/KEMO-DISTRIBUTION.md)。

### 源码开发环境

- Rust **1.85+**（MSVC 工具链）
- Node.js **24 x64**（制作发行包使用官方发行版）
- pnpm **11**
- Windows 桌面端另需 WebView2 Runtime

### 从源码启动

```powershell
cd E:\code\kemo-flow-heavy

pnpm install
pnpm --filter @kemo/studio build

# 首次使用才复制，避免覆盖已有私有配置。
if (!(Test-Path config/kemo.toml)) { Copy-Item config/kemo.example.toml config/kemo.toml }
# 本地开发：在 [gateway] 下明确改为 only = false，保存文件。
notepad config/kemo.toml

cargo run -p kemo-cli -- config validate
.\start.bat
```

在 macOS / Linux 上使用 `bash start.sh`，也可直接运行 `cargo run -p kemo-cli -- serve`。访问终端打印的地址，默认 <http://127.0.0.1:8790>。首次启动会在 `data-kemo/` 创建 SQLite 数据库与 CAS 资产库，请勿让两个宿主共用一个数据目录。

配置在启动时按字段合并：**命令行 > 私有 TOML > 环境变量 > 默认值**。修改后重启。用 `cargo run -p kemo-cli -- config show` 查看脱敏结果和字段来源；用 `--config <路径>` 切换配置。程序不会自动加载模板或 `.env`。

本机回环默认免登录。局域网监听至少启用一种[工作台认证](docs/KEMO-CONFIGURATION.md#工作台访问认证)：`[auth]` 下 `token_enabled` 与 `user_enabled` 可独立设置，同时启用时先验证 Token，再验证用户名和密码。工作台凭据与模型网关密钥分离；跨设备访问请使用 HTTPS 或受控隧道。

默认开启网关独占模式。生产环境请对可信官方包运行 `cargo run -p kemo-cli -- gateway digest`，核对摘要后填入 `gateway.package_sha256`，并通过 `gateway.api_key_env` 指定的环境变量提供密钥。不要把密钥写入 TOML、工作流或前端。详见[统一配置与升级说明](docs/KEMO-CONFIGURATION.md)。

### Studio 工作台

- 从左侧活动栏切换「资源管理器」「模块库」「资产文档」，再次点击可收起。`Ctrl+P` 搜索工作流，回车打开第一个匹配项；`Ctrl+B` 切换侧边栏。
- 三个侧栏均支持右键菜单、`Ctrl` 单击增减选择、`Shift` 连选、`Ctrl+A` 全选可见项、`Esc` 取消选择。↑ / ↓ 移动，← / → 收起或展开，`Shift+F10` 打开选中项菜单。右击已选项保留多选，右击空白处显示该栏的操作。
- 模块库单击或拖动可添加节点。按住 `Ctrl` 或 `Shift` 只选中、不添加；多选后可拖到画布、按 Enter 或从右键菜单一次添加，撤销一次即可全部撤回。
- 模块库可新建、重命名或删除个人分类。右键模块选择「移动到」或「复制到」，同一模块可属于多个分类，加入画布时按模块 ID 去重。移除最后一个归属后自动回到默认分组。分类与移除偏好只保存在当前浏览器，不修改注册包、工作流或其他设备的视图。
- 非内置模块可「从模块库移除」，同时从画布新增菜单隐藏，右键模块库可恢复。要从宿主卸载用户安装的包，请选「卸载整个组件包」，核对包名与全部模块后确认；宿主会检查反向依赖。内置包不能卸载。
- 单击资产、输出文档或运行事件里的文件名，在画布区打开只读标签。可以多选资产后右键批量打开、打包下载 ZIP（原文件合计不超过 100 MiB）。预览标签里的 `Ctrl+S` 下载原件，不会保存后台工作流。
- 预览在浏览器本地完成：支持 Markdown 排版 / 源码、纯文本（上限 5 MiB）、Word 和 PowerPoint、PDF（文档上限 64 MiB），以及浏览器可解码的图片、音视频。Markdown 不加载外链图片，超过 1 MiB 时默认显示源码。Office 排版与原软件可能有差异，PDF 依赖浏览器内置查看器；不支持的文件仍可下载。
- `Ctrl+F` 查找节点或连线，输入名称、ID、模块引用或端口，按 ↑ / ↓ 或 Shift+Enter / Enter 循环定位，Esc 退出。右键连线或标签可删除，节点右键菜单可断开指定或全部连线。
- 关页或刷新不会停止宿主任务。宿主重启后，会修复上次未结束的运行，符合条件的任务从检查点创建后续运行；其余任务在顶部「待确认」中核对。已确认停止的运行不会自动重启。常驻和远程访问见[服务器部署与重启恢复](docs/KEMO-SERVER.md)。
- 左上角显示本次运行状态，点击 ID 复制。节点蓝色光圈顺时针旋转表示执行中，绿色为成功，红色为失败，等待与中断用琥珀色标记。系统开启减少动态效果时不旋转。
- 「资产文档」按工作流分组，包含各次运行的文件，可直接下载。输出节点右侧按节点列出文档。Windows 本机回环服务支持填写已有的绝对目录，点对应文件的保存图标后在系统窗口确认；不会覆盖同名文件。目录不写入工作流，远程部署请使用下载。
- 每个工作流在独立标签页打开。切换时保留草稿、选择、画布视角和运行事件。标签关闭按钮处的黑点表示有未保存修改，`Ctrl+S` 保存当前工作流。**关闭标签不删除工作流**；草稿仅在本次页面会话内保留。
- 在空白处左键拖动框选，右键拖动平移，滚轮缩放。**右键单击空白处**按名称、包或类型搜索节点，方向键选择，Enter 在点击位置添加，Esc 关闭。右键单击节点可以编辑、复制或删除；多选后复制会保留选中节点之间的连线。
- 画布左下角提供撤销（`Ctrl+Z`）与重做（`Ctrl+Y` 或 `Ctrl+Shift+Z`）。每个标签页独立保留最近 100 步，关闭后不保留；拖动、批量复制和删除关联连线均按一次操作记录。文本框使用原生撤销。视口、选区、运行记录和文件管理操作不入栈。
- 「运行事件」和「历史」共用底栏；点击历史中的运行查看其事件。「跟随最新输出」默认开启，向上翻阅会暂停跟随，再次开启立即滚到末尾。清空事件只清当前视图，不删历史记录。`Ctrl+J` 切换底栏，拖动上边缘调高，双击还原。折叠不停止接收事件。活动栏左下角「工作台设置」可调整字号（12–18 px，默认 13）、网格和吸附；画布右下角「?」打开快捷键。偏好只存于当前浏览器。
- 运行时或打开历史运行后，选中「智能体」节点，切换到底栏「智能体执行终端」。授权原生工具后，Pi、Claude Code 和 Codex 显示本次 CLI 自己绘制的彩色终端；DSH 和关闭工具的旧节点显示命令行标准输出。滚轮或右侧滚动条可连续浏览已采集的输出；上翻会暂停跟随，滚回底部自动恢复。横向时间条可单独回看某个时刻，打开「跟随最新输出」返回当前画面。CLI 自行折叠或采样间隔内未捕获的内容不会凭空补出。「执行记录」保留轮次、工具回填和最终回复。网页只读，键盘不传给 CLI；停止工作流使用右上角「停止运行」。终端画面可能包含路径、命令和文件片段，会随运行历史保存，请保护数据目录和工作台访问凭据。
- **网页只观察运行**：宿主接受任务后，刷新、关闭网页或浏览器暂时断网都不会请求取消。刷新优先接回当前运行；新开页面优先显示最新活动任务，其他运行可从对应工作流的「历史」查看。接回不重跑节点，也不自动审批或延长等待时间。要主动停止，请点右上角的「停止运行」。宿主退出、节点失败和超时仍会影响运行。
- 选中节点后，右侧直接编辑名称和参数。模块与端口、共享配置默认收起。当前工作流有独立页面或全局面板时，在「工作台设置 → 模块工具」打开。
- **KEMO Gateway → 智能体**：源码版首次使用先在项目根目录运行 `pnpm agents:install`（Node.js 22.19+，建议 24，需 npm）。此命令按锁文件安装项目私有的 Pi、Claude Code、DeepSeek Harness 和 Codex，不改全局配置。选择智能体、支持工具调用的模型和思考程度，连接任务文本。可接入参考文件或文件组。新节点默认自动收集交付目录内的成果，也可指定单个文件（如“工具调研”或“工具调研.md”），或仅返回文本。交付的文件进入资产库，可传给下游。运行时授权后 CLI 可能读写文件、执行命令或联网。独立工作目录不是系统沙箱，只授权可信任务。详见[运行器说明](docs/KEMO-EXTENSION-GUIDE.md#智能体选择与本地运行器)。
- 模块库与画布右键共用可添加目录，内置 18 个常用模块。标记为 `display.tags: ["runtime-only"]` 的兼容或演示节点只供旧图解析、运行和测试，不出现在搜索或新增入口。工作流 JSON 和资源包从资源管理器导入；组件包从模块库右上角「导入注册包」选择本地文件夹（根目录含 `kemo.manifest.json`）。可继续添加依赖包，预览权限并确认安装后自动刷新。文件只发送给当前宿主，不需要目录登记或在线分发服务。

#### 触发、控制与画布分区

- **时间触发**：在「触发与控制」中添加节点，选择每天（宿主时区）、固定间隔（分钟）或仅一次（浏览器本地日期时间），打开「启用定时」并保存。**计划针对整张图**；可以将橙色「触发」接到节点底部的控制入口，或使用「触发时间」文本。手动运行立即执行，不等待下次计划。每张图最多启用一个计划；再次保存同一个计划不会重置倒计时。关页不影响触发，宿主必须在运行。停止当前运行不取消下一次计划；要停用请关闭开关并保存。
- 上次运行仍在执行、排队或等待审批时跳过，不积压任务。迟到达一分钟的时刻不补跑。复制、导入、移入回收站都会停用副本或被移入回收站的计划，恢复后需重新开启。定时运行不使用浏览器临时密钥，AI 工作流请配置宿主独占网关；人工审批仍需本人确认。
- **循环分流**：先将要重复执行的节点的文本输出接到「本轮输入」。将 A 接回这个节点或其数据上游的橙色控制入口，B 接到下一步的控制入口。默认第 1、2 轮回环，第 3 轮从 B 离开。若 B 也接回上游，则第 3–5 轮走 B，第 6 轮从 C 离开。可调 B 的起止轮次，C 不可回环。回环会重新执行路径上的节点，不会把上一轮结果自动作为下一轮输入；有外部副作用的节点请谨慎重跑。
- **条件汇合**：同一次运行的 A、B、C 三路文本全部到达后再判断。条件留空要求非空，填值要求去除首尾空白后相等。全部通过时 D 依次换行拼接三路文本，并发出「已满足」；否则不输出 D，可用「未满足」控制另一条路径。不是跨运行的消息队列。
- **分区**：左键框选节点，右键「创建分区」并命名。拖动左上角标签移动整组，双击重命名，× 解散但保留节点；单个成员也可右键移出。分区保存在工作流元数据中，不产生执行节点或改变依赖。
- **报告与原文件**：文本报告名称优先使用手填名称，其次是「文档名」输入或直接上游的单份交付物主名，最后回退到「文本报告」，加生成时间与毫秒后保存为 Markdown。智能体的原件和媒体保留真实文件名，可直接在智能体的「输出文档」中下载。Windows 本机保存遇到重名时先选用 (1)、(2) 等可用名称，再请用户确认，不覆盖旧文件。

#### 工作流资源管理器

- 右键**空白处**或点标题栏的「…」管理根目录：新建工作流、文件夹，导入、粘贴、展开/折叠或排序。右键**文件夹**可在其下新建、粘贴、查找、导入或导出。内联编辑时按 Enter 确认，Esc 取消。
- 右键**工作流**操作的是鼠标指向的项目，不必先切换标签。支持打开、运行、校验、查看历史、复制 ID/相对路径、导出和属性。运行与校验沿用编辑器的保存流程。
- 在资源列表中，Ctrl/Shift 单击多选或连续选择，Ctrl+A 全选可见项目，Ctrl+X/C/V 剪切、复制、粘贴，Ctrl+D 创建副本，F2 重命名。拖到文件夹或根目录移动，按 Ctrl 拖动复制。复制、导出以已保存版本为准。
- Del 先列出影响范围，确认后移入回收站。未保存、保存中或仍有运行的工作流受保护。回收站支持恢复到原位置、指定位置或确认后永久删除。点击回收站标题旁的「清空」或右键空白处选择「清空回收站」，核对清单后一次删除全部项目（包括搜索未显示的项目）。原父目录不可用时恢复到根目录。永久删除只删除定义，不清除运行历史和资产。
- 单工作流导出为 JSON；文件夹、多选导出为 `kemo.resources/v1` JSON 包，保留目录层级，导入生成独立 ID。导出包含节点配置，不含资产文件、扩展本体和运行历史，分享前请检查敏感信息。
- 文件夹是数据库中的逻辑目录，并非磁盘路径。升级后原工作流出现在根目录，重名、ID、版本及历史保留。排序和展开状态保存在当前浏览器。旧宿主缺少资源接口时仍可右键打开、校验和运行；请重启新版宿主以启用目录管理。

### 连接 Kemo Gateway

进入「工作台设置 → KEMO 网关」检测连接，在对话、向量化、重排节点分别选模型。模型目录按任务过滤；探活已内置在设置页。

- **独占模式**：地址与凭据由宿主管理；从宿主目录选择模型，检测连接时不会上传地址或密钥。
- **开发模式**：填写可信网关根地址（如 `http://127.0.0.1:8531`）和临时密钥，点击「检测连接」。地址保存在浏览器中；工作台密钥仅在本页内存中跨标签使用，更改地址或刷新会清空。仅用于检测、手动运行和手动恢复，不进入工作流、撤销栈、运行快照或模块发起的运行。
- **旧工作流**：原有配置连线仍可运行。选择只含地址、模型、思考程度的旧配置节点，地址与设置一致且连接兼容时可点「改用工作台网关」，将模型参数合并到各节点。支持撤销；保存或运行才会写回。旧版节点专用临时密钥不会迁移到工作台。请手动移除旧工作流内的明文凭据。
- **思考程度**：默认不发送思考参数，可选关、低、中、高。对话节点可跟随配置或单独覆盖，按实际模型能力选择，网关不支持时会返回错误。
- 官方通道包内容变动后，独占模式需重新核验 `gateway digest` 并更新可信摘要，不能沿用旧值。

生产独占模式只允许官方 `kemo-gateway` 适配器与 Kemo Protocol 2.0，工作流和前端不能覆盖网关地址或密钥。详细规则见[生态互联说明](docs/KEMO-INTEROP.md)。

### Windows 桌面端

桌面端在进程内启动同一套 Rust 宿主，默认监听 `127.0.0.1:17890`。调试版读取仓库配置；安装版和 Release 构建读取 `%LOCALAPPDATA%\KEMO-FLOW-HEAVY-App\config\kemo.toml`。旧版用户请先按[桌面迁移说明](docs/KEMO-DESKTOP.md#从旧版迁移)备份并复制配置和数据。

```powershell
pnpm --filter @kemo/studio build
cd apps/desktop
cargo run  # 调试版使用上面创建的仓库配置
```

制作 Windows 安装器和便携包使用 `pnpm build:desktop`，在目标系统制作服务器包使用 `pnpm build:server`。产物位于 `target/deliveries/`，不提交到 Git。安装器构建、资源目录、数据位置与排障见[桌面版说明](docs/KEMO-DESKTOP.md)。

### 无头使用

```powershell
cargo run -p kemo-cli -- extensions
cargo run -p kemo-cli -- validate <workflow-id>
cargo run -p kemo-cli -- run <workflow-id>
```

CLI 与 `serve` 共用配置。若要对同一数据目录执行无头运行或变更本地组件包，请先停止占用它的宿主。

---

## 一个能力包长什么样

最小注册包由清单、执行器入口与模块实现组成：

```text
my-extension/
├── kemo.manifest.json
├── runner.js
└── modules/
    └── transform.js
```

清单声明执行器与模块贡献：

```json
{
  "schema_version": 1,
  "id": "kemo.demo.my-extension",
  "version": "0.1.0",
  "display": {
    "name": "我的示例扩展"
  },
  "permissions": ["process.spawn"],
  "contributions": [
    {
      "kind": "executor",
      "id": "node-executor",
      "languages": ["javascript"],
      "transport": "process",
      "protocol": "kemo.contracts/executor/v1",
      "entry": "runner.js"
    },
    {
      "kind": "module",
      "id": "transform",
      "module_type": "script",
      "contract": {
        "ports": {
          "inputs": [
            { "id": "text_in", "data_type": "string", "dimension": "single", "required": true }
          ],
          "outputs": [
            { "id": "out", "data_type": "string", "dimension": "single" }
          ]
        }
      },
      "implementation": {
        "type": "executor",
        "executor": "kemo.demo.my-extension/node-executor",
        "entry": "modules/transform.js"
      }
    }
  ]
}
```

把包放入扩展扫描目录后调用 `POST /api/extensions/reload`，或在宿主启动时加载。完整字段、权限与示例见[扩展开发指南](docs/KEMO-EXTENSION-GUIDE.md)。

---

## 项目结构

```text
kemo-flow-heavy/
├── apps/
│   ├── studio/              React + Vite 工作台
│   └── desktop/             Tauri 2 桌面外壳
├── crates/
│   ├── contracts/           五套 P0 契约的 Rust 类型
│   ├── runtime/             注册中心、调度、持久化、CAS、执行器
│   ├── server/              Axum HTTP API 与静态托管
│   └── cli/                 kemo 命令行入口
├── extensions/
│   ├── builtin/
│   │   ├── text-tools/      文本、脚本与 Agent 示例
│   │   ├── media-tools/     多模态资产处理
│   │   ├── json-tools/      配置面板与人工审批验收包
│   │   └── kemo-gateway/    官方模型通道
│   └── ...                 用户扩展扫描目录
├── schemas/v1/              跨语言 JSON Schema 契约
├── packages/client/         @kemo/client API 客户端
├── tools/e2e/               端到端验证
└── docs/                    架构、扩展、API、互联与桌面文档
```

---

## 文档入口

| 文档 | 内容 |
|---|---|
| [服务器部署与重启恢复](docs/KEMO-SERVER.md) | 后台常驻、自动接续、人工确认、备份与故障验收 |
| [统一配置](docs/KEMO-CONFIGURATION.md) | 配置模板、字段来源、密钥、桌面位置与升级排障 |
| [总体架构规范](docs/KEMO-FLOW-HEAVY-SPEC-V1.md) | 项目定位、模块模型、调度、安全与演进方向 |
| [契约说明](docs/KEMO-CONTRACTS.md) | 五套 P0 契约与版本策略 |
| [扩展开发指南](docs/KEMO-EXTENSION-GUIDE.md) | 注册包、执行器、模块、UI Bridge 与本地导入 |
| [HTTP API](docs/KEMO-HTTP-API.md) | 工作流、运行、事件、交互、资产与组件包端点 |
| [生态互联](docs/KEMO-INTEROP.md) | Kemo Gateway 协议、工具调用、图片与检索 |
| [桌面版说明](docs/KEMO-DESKTOP.md) | 构建、安装、数据目录与排障 |
| [远程执行器](docs/KEMO-REMOTE-EXECUTOR.md) | 开发模式 HTTP 执行器协议 |

设计规范描述目标架构；具体能力是否已实现，以契约说明、扩展指南和当前代码为准。

---

## 开发与验证

```powershell
# 格式、Clippy、Rust 测试与前端类型检查
pnpm check

# 构建 Studio
pnpm --filter @kemo/studio build

# 同时启动 Rust 宿主和 Studio 热更新；等价于 .\dev.bat 或 bash dev.sh
pnpm dev
# 如需指定配置，改用 pnpm dev --config config/kemo.toml
```

本地与 CI 共用[测试入口与隔离规则](docs/KEMO-TESTING.md)。不需要先启动日常工作台，也不要直接对业务宿主执行 E2E 脚本。

```bash
pnpm test                         # 工程检查、Rust、Studio 和离线协议/交付
pnpm test:e2e                     # 自动构建并启动独立宿主，不依赖智能体 CLI
pnpm test:ui --filter=studio      # 按文件名筛选
pnpm agents:install               # 一次性安装锁定的本地智能体运行器
pnpm test:full                    # 工程检查和常规全量回归（另需 Pandoc）
```

自动测试使用临时库和回环模拟网关。真实网关联调、异常退出故障复现和桌面安装验收各有独立入口；常规全量通过不代表这三项已经通过。最近一次套件汇总见 `tools/e2e/out/run-all-summary.json`。


---

## 当前状态与边界

当前版本 **0.1.0**。核心契约、注册中心、执行器协议、调度引擎、HTTP API、Studio 与端到端闭环已经打通；人工交互、条件路由、有界回环、检查点恢复、缓存重试、多模态资产、资源调度、子工作流、本地组件包和 Windows 桌面端均已实现基础能力。

它仍是一个持续演进的早期项目，以下边界需要明确：

- **应用配置仅在启动时加载**：CLI、Web 和桌面共用 Runtime 配置。修改 TOML 或密钥后需重启宿主，注册中心重载不会刷新配置。
- **生产独占模式需要发布配置**：官方包摘要与调用密钥由部署方注入；当前没有签名发布流水线。
- **扩展隔离不等于完整沙箱**：进程隔离与 UI sandbox 不能替代操作系统级权限隔离；生产环境仍需最小权限与可信来源。
- **部分能力是基础实现**：节点缓存没有 TTL 和管理端点；重试没有熔断；资产 GC 不是后台定时任务；远程执行器仅支持开发模式。
- **官方网关通道有明确范围**：当前注册包支持单轮文本、单张图片、流式输出、内置工具与 embedding/rerank，不覆盖网关的全部媒体端点。
- **桌面自动更新尚未接入**：升级依赖重新构建或覆盖安装。
- **跨生态包不能直接通用**：`kemo-plugin-market` 的能力包与 FLOW-HEAVY 注册包格式不同，需要一次显式包装或适配。

更完整的阶段说明与已知限制保留在[总体架构规范](docs/KEMO-FLOW-HEAVY-SPEC-V1.md)和各专题文档中。

---

## Kemo 生态

KEMO-FLOW-HEAVY 不是一座孤岛。它与几个独立维护的项目协作，各自守住清晰的边界：

- [kemo-agent](https://github.com/kesepain-KE/kemo-agent)

  面向个人智能基础设施的本地多用户 Agent Runtime。它可以调用 FLOW-HEAVY 工作流，把复杂流程作为工具使用。

- [kemo-adapter-api](https://github.com/kesepain-KE/kemo-adapter-api)

  Kemo 统一模型网关。FLOW-HEAVY 通过官方注册包消费其模型目录与 Kemo Protocol 2.0 能力。

- [kemo-plugin-market](https://github.com/kesepain-KE/kemo-plugin-market)

  Kemo 能力包发布与分发基础设施。它与 FLOW-HEAVY 注册包是两种不同合同。

- [kemo-graph](https://github.com/kesepain-KE/kemo-graph)

  面向 Kemo 生态的本地图谱与检索基础设施，可作为工作流外部知识来源接入。

- [kemo-agent-doc](https://github.com/kesepain-KE/kemo-agent-doc)

  Kemo Agent 的在线文档站，涵盖安装、配置、使用与扩展开发。

它们可以分别独立使用，也可以组合成一套本地优先的个人智能工作基础设施。

---

## 参与贡献

欢迎提交问题、使用反馈、文档改进与功能建议。提交 Pull Request 前请说明变更目的、影响范围与验证方式。

推荐流程：

1. Fork 本仓库；
2. 创建自己的功能分支；
3. 完成修改并执行必要验证；
4. 提交 Pull Request，说明改变了什么以及为什么。

---

## 开源协议

本项目基于 [MIT License](Cargo.toml) 开源。
