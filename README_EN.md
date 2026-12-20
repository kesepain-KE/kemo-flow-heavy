# kemo-flow-heavy

<p align="center">
  <img src="kemo-flow-heavy.png" alt="kemo-flow-heavy logo" width="200">
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <strong>A local-first visual workflow framework for the Kemo ecosystem.</strong>
</p>

<p align="center">
  Bring files, scripts, models, agents, and human decisions together on one canvas.<br>
  Once you find a way of working that suits you, save it for next time.
</p>

<p align="center">
  <a href="version.json"><img src="https://img.shields.io/badge/version-0.2.1-blue" alt="Source version 0.2.1"></a>
  <a href="docs/KEMO-INTEROP.md"><img src="https://img.shields.io/badge/Kemo%20Protocol-2.0-7c5cff" alt="Kemo Protocol 2.0"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT"></a>
  <a href="docs/KEMO-STUDIO.md"><img src="https://img.shields.io/badge/guide-Studio-0ea5e9" alt="Studio guide in Chinese"></a>
</p>

> Want to get started? [Quick start](#quick-start) · [Download a release](https://github.com/kesepain-KE/kemo-flow-heavy/releases) · [Run from source](#run-from-source)

---

## When the next document arrives, do you have to start over?

You probably have a routine for reviewing a proposal.

Convert the Word file to a format you can annotate. Ask a model to pick out the claim most worth checking. Choose a few search terms you can share publicly and look for evidence that might contradict the claim. Then put the original argument, the sources, and your revised plan side by side.

The next proposal will be different. The steps you trust a tool to handle, and the points where you want it to stop and ask you, may be exactly the same.

**With kemo-flow-heavy, you can draw that routine once.** Give it a new document the next time around. To try another model, add a review step, or hand a task to an agent, change just that part of the canvas.

---

## From a Word document to a revised proposal

The repository includes a workflow you can import: [Review a Word document and draft a new proposal](docs/examples/word-research.json).

<p align="center">
  <img src="docs/screenshots/studio-word-research.png" alt="Studio showing the module library, the six steps of the Word review workflow, and the workflow outline" width="960">
</p>

1. **Read the original.** Pandoc converts the Word file to Markdown on the host. The model you choose receives the text, identifies a claim, and suggests search terms.
2. **Choose what to share.** The workflow waits while you review or edit the terms. Only the terms you confirm go to OpenAlex.
3. **Revisit the claim.** A model compares the initial assessment with the abstracts it finds and drafts a new proposal. If no usable abstracts are available, the workflow stops.
4. **Keep each run distinct.** Find `原文.md` (original text) and `新方案.md` (revised proposal) under the workflow and run ID in the asset browser. Each run keeps its own results and references.

This example checks abstracts, not full papers. Install Pandoc on the host, connect Kemo Gateway, and choose an available model for each of the two model nodes. The sample prompts and [detailed walkthrough](docs/KEMO-STUDIO.md#word-研读示例) are in Chinese.

---

## What can you use it for?

| Scenario | How to set it up |
|---|---|
| Prepare documents | Let a script handle formatting, send the text to a model, and keep the original file for later steps |
| Divide up the work | Choose Pi, Claude Code, DeepSeek Harness (DSH), or Codex per agent node and pass in instructions and reference files |
| Wait for inputs | Run branches in parallel and combine three text inputs only when all three arrive and meet their conditions |
| Repeat a check | Set a limit on iterations and choose which rounds loop back or take another branch |
| Review before delivery | Place report generation after an authorization step so you can check the input and destination before the file is created |
| Schedule a run | Run once, daily, or at a fixed interval without leaving a browser open while the host is running |
| Reuse a process | Package a group of steps as a subworkflow or import your own modules from a local folder |
| Trace a result | Revisit the nodes, events, and agent terminal for a particular run, then preview or download its files |

---

## One canvas, different rhythms

Some steps take a moment. Others wait for a model to respond or for several inputs to arrive. Some should wait for you.

In **Studio**, the left sidebar holds your workflows, available modules, and files from each run. Open canvases and documents in tabs, then select a node to edit its settings on the right. To see what an agent just did, select its node and scroll back through the read-only terminal below.

**Closing the browser does not cancel a run.** As long as the host is running, you can refresh the page or close the tab, then reconnect to the active run or look up the result in History. To cancel, use the stop button in the upper right.

Stopping the host is different. After a restart, only eligible runs with verified checkpoints can resume. If the outcome of an external call is unknown, check the gateway records and delivered files before starting another run.

[Studio and shortcuts](docs/KEMO-STUDIO.md) · [Running a server and recovering after a restart](docs/KEMO-SERVER.md) · [Reliability and rollback](docs/KEMO-RELIABILITY.md) (guides in Chinese)

---

## Choose what to delegate

Whether a step should run automatically often depends on what happens next.

If you just want feedback, use the approval node in opinion mode. If a rejection must prevent a report from being written, use the default **authorization mode** and connect the report node downstream of it. A rejection cannot undo work that has already started on a separate branch.

**Kemo Gateway** provides model access. Choose a model and reasoning effort per node without putting credentials in the workflow. Agent runners require a [separate installation](docs/KEMO-DISTRIBUTION.md#按需安装附加功能). Once authorized to use native tools, they may read and write files, run commands, or access the network. A separate working directory is not a sandbox.

Workflows, run history, and files live on the host machine. **Local-first does not mean offline.** Check which data a model, search service, or module will receive before giving it access.

---

## Quick start

### Install a release

**v0.2.0 is now available.** Download the files from [GitHub Releases v0.2.0](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.2.0) and verify them against its `SHA256SUMS.txt`. No compilation is required. The Windows installer is currently unsigned, so Windows may display an unknown publisher warning.

- [Windows x64 installer](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-windows-x64-setup.exe)
- [Windows x64 portable](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-windows-x64-portable.zip)
- [Windows x64 server](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-server-windows-x64.zip)
- [Linux x64 server](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/kemo-flow-heavy-0.2.0-server-linux-x64.tar.gz)
- [SHA256 checksums](https://github.com/kesepain-KE/kemo-flow-heavy/releases/download/v0.2.0/SHA256SUMS.txt)

| Platform | How to start |
|---|---|
| Windows x64 desktop | Run `*-setup.exe`, or extract the entire `*-portable.zip` archive and open `kemo-desktop.exe` |
| Windows / Linux x64 server | Extract the server archive for your platform, set `KEMO_GATEWAY_API_KEY`, and run `serve.cmd` or `./serve.sh` |

On the first desktop launch, connect your gateway and choose a data directory. To try a trusted local workflow without a gateway, explicitly select local development mode (「使用本机开发模式」). The server listens on loopback by default. For remote access, configure authentication and use HTTPS or a secure tunnel.

[Installation and first launch](docs/KEMO-DISTRIBUTION.md) · [Windows desktop](docs/KEMO-DESKTOP.md) · [Server setup](docs/KEMO-SERVER.md) · [Authentication](docs/KEMO-CONFIGURATION.md#工作台访问认证) (in Chinese)

### Development prerequisites

Put Rust 1.85+ (MSVC on Windows), Node.js 24 x64, and pnpm 11 on your `PATH`. Windows desktop development also requires the WebView2 Runtime.

### Run from source

From the repository root:

1. If `config/kemo.toml` does not exist, copy the [configuration template](config/kemo.example.toml) to that path. Keep any existing private configuration.
2. Gateway-only mode is the default. On a trusted checkout, verify the official package digest with `cargo run -p kemo-cli -- gateway digest`, set `gateway.package_sha256`, and supply `KEMO_GATEWAY_API_KEY` through the environment. **For trusted local development only**, you can instead set `only = false` under `[gateway]`. See the [configuration guide](docs/KEMO-CONFIGURATION.md#生产独占模式).
3. Validate the configuration and launch Studio:

```powershell
cargo run -p kemo-cli -- config validate
python start.py
```

[start.py](start.py) requires Python 3.8+ and no third-party Python packages. You can also double-click it. It installs missing frontend dependencies, builds Studio if needed, starts the host, and opens your browser. Keep the terminal open and press `Ctrl+C` to exit. Use `python start.py --no-browser` to start just the host or `python start.py --help` for more options.

Without Python, run `.\start.bat` or `bash start.sh` and open the address printed in the terminal, normally <http://127.0.0.1:8790>. The host reads configuration at startup. Use only one host per data directory.

### Run your first workflow

You don't need a model or an agent runner. Create a workflow, right-click the canvas, and add a text constant (「文本常量」) and a text report (「文本报告」). Enter a sentence, connect their text ports (「文本」), save, and run.

Open the Markdown file under Assets (「资产文档」). Then [insert an approval step](docs/KEMO-STUDIO.md#第一次运行) between the nodes and compare what happens when you approve and when you reject.

---

## Turn a familiar tool into a module

If a script already does the job, you don't have to recreate it on the canvas.

Describe its inputs, outputs, and executor in `kemo.manifest.json`, then import the local folder from the module library. Review permissions and dependencies before installing. Built-in modules and your own modules follow the same registration contract. Start with this [complete minimal example](tools/e2e/fixtures/hello-kemo).

The Rust host validates workflows, schedules nodes, and manages execution. SQLite records each run, and a content-addressed store (CAS) holds the files. Studio, the desktop app, the CLI, and the HTTP API share this core.

[Architecture](docs/KEMO-FLOW-HEAVY-SPEC-V1.md) · [Contracts](docs/KEMO-CONTRACTS.md) · [Module development](docs/KEMO-EXTENSION-GUIDE.md) · [HTTP API](docs/KEMO-HTTP-API.md) · [Remote executors (development only)](docs/KEMO-REMOTE-EXECUTOR.md) (in Chinese)

---

## Current status

The source tree is at [0.2.1](version.json) and includes the portable taskbar launch fix. Published installers and checksums are available from the [v0.2.0 release](https://github.com/kesepain-KE/kemo-flow-heavy/releases/tag/v0.2.0).

This version is intended for evaluation by one user on one host. Authentication controls access to a shared workspace; it does not isolate tenants. Extended runs and recovery on a different machine still need validation before unattended production use. Finish active runs and back up your configuration, data, and external modules before upgrading.

---

## The Kemo ecosystem

- [kemo-agent](https://github.com/kesepain-KE/kemo-agent) — Manages conversations, memory, and tasks. It can invoke saved workflows over HTTP or through the CLI.
- [kemo-adapter-api](https://github.com/kesepain-KE/kemo-adapter-api) — Kemo Gateway provides the model catalog and Kemo Protocol 2.0 endpoints used by workflows.
- [kemo-graph](https://github.com/kesepain-KE/kemo-graph) — Maintains knowledge graphs and search indexes. Using it as an external knowledge source requires a separate integration.
- [kemo-plugin-market](https://github.com/kesepain-KE/kemo-plugin-market) — Distributes agent capability packages. Its package format is not interchangeable with local workflow modules.
- [kemo-agent-doc](https://github.com/kesepain-KE/kemo-agent-doc) — Installation, configuration, usage, and development guides for kemo-agent.

---

## Maintainer

[@kesepain](https://github.com/kesepain-KE)

---

## Contributing

We'd love to hear about a process you want to reuse, especially the step that still keeps you at your desk.

For bug reports, include your version, steps to reproduce, and redacted run records. Before submitting code, run `pnpm check` on your branch and choose [isolated tests](docs/KEMO-TESTING.md) appropriate to the change. Describe what changed, why, and how you verified it in your pull request. For development, `pnpm dev` starts the host and Studio with hot reload.

---

## License

This project is licensed under the [MIT License](Cargo.toml).
