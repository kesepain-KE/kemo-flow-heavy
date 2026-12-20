# kemo-flow-heavy

<p align="center">
  <img src="kemo-flow-heavy.png" alt="kemo-flow-heavy logo" width="200">
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="README_EN.md">English</a>
</p>

<p align="center">
  <strong>面向 Kemo 生态的本地优先可视化工作流框架。</strong>
</p>

<p align="center">
  在一张画布上连接文件、脚本、模型、智能体与人的判断，<br>
  把一次做顺手的事，留成下次还能用的工作流。
</p>

<p align="center">
  <a href="version.json"><img src="https://img.shields.io/badge/version-0.2.1-blue" alt="源码版本 0.2.1"></a>
  <a href="docs/KEMO-INTEROP.md"><img src="https://img.shields.io/badge/Kemo%20Protocol-2.0-7c5cff" alt="Kemo Protocol 2.0"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT"></a>
  <a href="docs/KEMO-STUDIO.md"><img src="https://img.shields.io/badge/guide-Studio-0ea5e9" alt="工作台指南"></a>
</p>

> 只想先跑起来？[跳到快速开始](#快速开始) · [下载已发布版本](https://github.com/kesepain-KE/kemo-flow-heavy/releases) · [从源码启动](#从源码启动)

---

## 下一份文档来了，还要从头再做一遍吗？

读完一份方案，你可能已经有了一套自己的做法。

先把 Word 转成方便批注的文本，让模型提炼出最值得核查的结论。挑几个适合公开检索的关键词，查一查有没有相反的证据。最后，把原来的判断、查到的资料和修改后的方案放在一起。

等下一份文档送来，变的是内容。哪些步骤可以交给工具，哪些地方要停下来问你，往往还是一样的。

**kemo-flow-heavy 让你把这套做法画下来。** 下次换一份输入就能再走一遍。想换个模型、加一道审批，或把某一步交给智能体，也可以只改画布上对应的部分。

---

## 从一份 Word 到一份新方案

仓库里有一张可以直接导入的工作流：[Word 研读 · 核查与新方案](docs/examples/word-research.json)。

<p align="center">
  <img src="docs/screenshots/studio-word-research.png" alt="Studio 工作台：左侧是模块库，中间是 Word 研读的六个节点，右侧是工作流大纲" width="960">
</p>

1. **读原文。** 宿主用 Pandoc 在本地将 Word 转为 Markdown，再把正文交给你选定的模型，提炼结论并拟出检索词。
2. **决定公开什么。** 工作流在检索前等你确认。你可以删改关键词，只有确认后的词会发给 OpenAlex。
3. **带着证据再想一次。** 模型对照检索到的文献摘要重新审视原判断，写出新方案。没有可用摘要时，流程会停下来。
4. **留下这次的结果。** 在「资产文档」里按工作流和运行 ID 找到 `原文.md` 与 `新方案.md`。再跑一次，也能分清两版各自用了哪些资料。

这个示例核对的是摘要，不是论文全文。试用前请在宿主安装 Pandoc，连接 Kemo Gateway，并为两个模型节点选择可用的模型。[查看示例操作与文件限制](docs/KEMO-STUDIO.md#word-研读示例)

---

## 它可以帮你做什么

| 场景 | 你可以怎样安排 |
|---|---|
| 整理资料 | 让脚本处理格式，把正文交给模型，把原文件留给后续步骤 |
| 分工协作 | 在不同节点选用 Pi、Claude Code、DeepSeek Harness（DSH）或 Codex，传递任务和参考文件 |
| 等齐输入 | 让几个分支并行工作，等三路文本都到达、条件都满足后再汇总 |
| 反复检查 | 设定回环次数，决定哪几轮继续处理，何时转到另一条分支 |
| 人工把关 | 把报告生成接在授权节点后，亲自核对输入和目标，批准后才生成文件 |
| 定时运行 | 安排一次、每天或固定间隔执行，宿主运行时不必一直开着网页 |
| 复用流程 | 把常用步骤封装成子工作流，或从本地导入自己的组件包 |
| 追溯交付 | 从历史记录回看节点、事件和智能体终端，预览或下载那一次生成的文件 |

---

## 一张画布，几种不同的节奏

有些步骤很快，比如转换文本、生成报告。有些需要等模型回答，或等几路资料到齐。还有些，应该等你看过之后再继续。

在 **Studio** 里，左侧的资源管理器、模块库和资产文档分别放着流程、可用的工具和每次运行的成果。中间可以同时打开几张画布和几份文件，选中节点后在右侧调整参数。想知道智能体刚才做了什么，点开节点，在下方的只读终端里往回翻。

**关掉网页，不等于停止工作流。** 只要宿主还在运行，刷新或关页都不会发出取消请求。再打开网页，可以接回当前进度，也可以从「历史」查看结果。要主动结束任务，点击右上角的「停止运行」。

如果宿主也停了，情况就不同了。重启后，只有通过检查点校验的任务才可能接续。遇到结果未知的外部调用，请先核对网关记录和交付文件，别急着再点一次运行。

[工作台操作与快捷键](docs/KEMO-STUDIO.md) · [服务器常驻与重启恢复](docs/KEMO-SERVER.md) · [可靠性与回退](docs/KEMO-RELIABILITY.md)

---

## 把工具接进来，把决定留给自己

判断一个环节能不能自动执行，往往要看它接下来会做什么。

如果你只想听取意见，可以让审批节点记录反馈。如果你希望驳回后就不生成报告，请使用默认的**授权模式**，把报告节点接在它后面。已经独立开始的并行任务不会因此撤销。

模型由 **Kemo Gateway** 统一接入。你可以在每个节点选择模型和思考程度，无需把密钥写进工作流。智能体运行器需要[另行安装](docs/KEMO-DISTRIBUTION.md#按需安装附加功能)。授权使用原生工具后，它们可能读写文件、执行命令或联网，独立工作目录并不是系统沙箱。

工作流、历史和文件保存在运行宿主的机器上。**本地优先不意味着所有内容都留在本机。** 选择模型、检索服务和组件包时，请先确认哪些资料可以交给它们。

---

## 快速开始

### 直接安装

**v0.2.0 已正式发布。** 从 [GitHub Releases v0.2.0](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.2.0) 下载所需文件，并对照同版 `SHA256SUMS.txt` 校验。无需自行编译。Windows 安装器目前未签名，系统可能提示未知发布者。

- [Windows x64 安装版](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-windows-x64-setup.exe)
- [Windows x64 免安装版](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-windows-x64-portable.zip)
- [Windows x64 服务器版](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-server-windows-x64.zip)
- [Linux x64 服务器版](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-server-linux-x64.tar.gz)
- [SHA256 校验文件](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/SHA256SUMS.txt)

| 使用方式 | 启动入口 |
|---|---|
| Windows x64 桌面版 | 运行 `*-setup.exe`，或完整解压 `*-portable.zip` 后打开 `kemo-desktop.exe` |
| Windows / Linux x64 服务器版 | 解压对应的服务器包，设置 `KEMO_GATEWAY_API_KEY`，运行 `serve.cmd` 或 `./serve.sh` |

桌面端首次打开时，按提示连接网关并选择数据目录。暂时没有网关，只想试用可信的本地流程，可以显式选择「使用本机开发模式」。服务器默认只监听本机；远程访问请先配置认证，并使用 HTTPS 或安全隧道。

[安装与首次设置](docs/KEMO-DISTRIBUTION.md) · [Windows 桌面版](docs/KEMO-DESKTOP.md) · [服务器部署](docs/KEMO-SERVER.md) · [工作台认证](docs/KEMO-CONFIGURATION.md#工作台访问认证)

### 源码开发环境

准备 Rust 1.85+（Windows 使用 MSVC 工具链）、Node.js 24 x64 和 pnpm 11，将它们加入 `PATH`。开发 Windows 桌面端还需要 WebView2 Runtime。

### 从源码启动

在仓库根目录操作：

1. 如果还没有 `config/kemo.toml`，复制[配置模板](config/kemo.example.toml)到该路径。不要覆盖已有配置。
2. 默认使用网关独占模式，按[配置说明](docs/KEMO-CONFIGURATION.md#生产独占模式)在可信源码上运行 `cargo run -p kemo-cli -- gateway digest`，核对摘要后填入 `gateway.package_sha256`，并通过环境变量 `KEMO_GATEWAY_API_KEY` 提供密钥。**仅在可信本机开发时**，可将 `[gateway]` 下的 `only` 改为 `false`。
3. 校验配置，再启动工作台：

```powershell
cargo run -p kemo-cli -- config validate
python start.py
```

[start.py](start.py) 需要 Python 3.8+，无需额外的 Python 依赖。也可以双击启动。它会补齐缺少的前端依赖和构建产物，启动宿主并打开浏览器。保留终端窗口，按 `Ctrl+C` 退出；只启动服务可用 `python start.py --no-browser`，其他参数见 `python start.py --help`。

不用 Python 也可以运行 `.\start.bat` 或 `bash start.sh`，然后访问终端打印的地址，默认是 <http://127.0.0.1:8790>。配置在启动时读取，同一数据目录只交给一个宿主使用。

### 跑通第一张图

不需要模型，也不需要安装智能体。新建工作流，右键画布添加「文本常量」和「文本报告」，写一句话，把两个节点的「文本」端口连起来，保存并运行。

在「资产文档」中打开刚生成的 Markdown 文件。接着试试[在中间加一道人工审批](docs/KEMO-STUDIO.md#第一次运行)，看看批准和驳回分别会发生什么。

---

## 让常用的步骤成为自己的模块

如果一段脚本已经很好用，不必每次都把它重写成工作流。

用 `kemo.manifest.json` 声明它接受什么、返回什么、由谁执行，再从模块库导入本地文件夹。安装前可以检查权限和依赖。内置模块和自己写的模块遵循同一套注册契约。可以从[一个完整的最小示例](tools/e2e/fixtures/hello-kemo)开始。

Rust 宿主负责校验、调度和执行，用 SQLite 记录运行，用内容寻址存储（CAS）管理文件。Studio、桌面端、命令行与 HTTP API 共用这套核心。

[总体架构](docs/KEMO-FLOW-HEAVY-SPEC-V1.md) · [契约](docs/KEMO-CONTRACTS.md) · [组件开发](docs/KEMO-EXTENSION-GUIDE.md) · [HTTP API](docs/KEMO-HTTP-API.md) · [远程执行器（仅开发模式）](docs/KEMO-REMOTE-EXECUTOR.md)

---

## 当前状态

当前源码版本为 [0.2.1](version.json)，包含[便携版任务栏启动修复](docs/KEMO-DESKTOP.md#绑定已有便携部署)。已发布的安装包与校验文件见 [v0.2.0 Release](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.2.0)。

目前面向单用户、单宿主试用。工作台认证控制谁能进入，不提供多租户隔离。长时间运行与异机恢复仍待验收，尚未放行无人值守生产部署。升级前请先结束运行，备份配置、数据和外部组件。

---

## Kemo 生态

- [kemo-agent](https://github.com/kesepain-KE/kemo-agent) — 负责长期对话、记忆与任务，可以通过 CLI 或 HTTP 调用已经编排好的工作流。
- [kemo-adapter-api](https://github.com/kesepain-KE/kemo-adapter-api) — Kemo Gateway，向工作流提供模型目录与 Kemo Protocol 2.0 调用接口。
- [kemo-graph](https://github.com/kesepain-KE/kemo-graph) — 管理知识图谱与检索索引。作为外部知识源使用时，需要自行接入。
- [kemo-plugin-market](https://github.com/kesepain-KE/kemo-plugin-market) — 分发智能体能力包。其包格式与本项目的本地注册包不同，不能直接互装。
- [kemo-agent-doc](https://github.com/kesepain-KE/kemo-agent-doc) — kemo-agent 的安装、配置、使用与开发文档。

---

## 主要维护者

[@kesepain](https://github.com/kesepain-KE)

---

## 参与贡献

欢迎分享你希望反复使用的流程，也欢迎告诉我们，哪一步仍让你不得不守在电脑前。

报告问题时，请附上版本、复现步骤和脱敏后的运行记录。提交代码前，在自己的分支上运行 `pnpm check`，按改动范围补充[隔离测试](docs/KEMO-TESTING.md)，并在 Pull Request 中说明改动原因和验证结果。开发时可用 `pnpm dev` 同时启动宿主与 Studio 热更新。

---

## 开源协议

本项目采用 [MIT 许可](Cargo.toml)。
