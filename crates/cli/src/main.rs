//! `kemo` 命令行：启动宿主、查看扩展、校验工作流、无头运行。

use std::path::PathBuf;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};
use serde_json::json;

use kemo_contracts::events::Envelope;
use kemo_runtime::cas::ContentStore;
use kemo_runtime::engine::{Engine, RunOptions};
use kemo_runtime::executor::ExecutorManager;
use kemo_runtime::persistence::Store;
use kemo_runtime::registry::Registry;
use kemo_runtime::workflow::{resolve, WorkflowNode};
use kemo_runtime::{RuntimePaths, FRAMEWORK_VERSION};
use kemo_server::market;

#[derive(Debug, Parser)]
#[command(name = "kemo", version, about = "KEMO-FLOW-HEAVY 命令行")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// 启动本地宿主（HTTP API + 静态前端）。
    Serve(ServeArgs),
    /// 列出已发现的注册包与贡献。
    #[command(name = "extensions")]
    Extensions(PathsArgs),
    /// 静态校验一个工作流。
    Validate(WorkflowArgs),
    /// 无头执行一个工作流并输出事件（NDJSON）。
    Run(WorkflowArgs),
    /// 扩展市场：列出 / 安装 / 卸载注册包。
    Market(MarketArgs),
    /// 将旧协议（本地模型直连）工作流迁移到 KEMO Gateway 独占策略。
    Migrate {
        #[command(subcommand)]
        command: MigrateCommand,
    },
    /// 打印版本与契约协议。
    Version,
}

#[derive(Debug, Subcommand)]
enum MigrateCommand {
    /// 迁移旧工作流中的网关地址/密钥/适配器字段（支持 --dry-run）。
    GatewayPolicy(MigrateArgs),
}

#[derive(Debug, Args)]
struct PathsArgs {
    /// 仓库根（内置扩展与 schema 所在处）。
    #[arg(long)]
    repo_root: Option<PathBuf>,
    /// 应用数据目录；默认 `<repo-root>/data`。
    #[arg(long)]
    data_dir: Option<PathBuf>,
}

#[derive(Debug, Args)]
struct ServeArgs {
    #[command(flatten)]
    paths: PathsArgs,
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    #[arg(long, default_value_t = 8790)]
    port: u16,
}

#[derive(Debug, Args)]
struct WorkflowArgs {
    workflow_id: String,
    #[command(flatten)]
    paths: PathsArgs,
    /// 事件输出为紧凑 NDJSON（默认人类可读）。
    #[arg(long, default_value_t = true)]
    ndjson: bool,
}

#[derive(Debug, Args)]
struct MarketArgs {
    #[command(subcommand)]
    command: MarketCommand,
}

#[derive(Debug, Args)]
struct MigrateArgs {
    /// 只扫描并输出迁移报告，不写回数据库。
    #[arg(long, default_value_t = false)]
    dry_run: bool,
    #[command(flatten)]
    paths: PathsArgs,
}

#[derive(Debug, Subcommand)]
enum MarketCommand {
    /// 列出市场条目与安装状态。
    List(PathsArgs),
    /// 从市场目录安装注册包并重载注册中心。
    Install {
        entry_id: String,
        #[arg(long)]
        dry_run: bool,
        #[arg(long)]
        with_dependencies: bool,
        #[command(flatten)]
        paths: PathsArgs,
    },
    /// 卸载用户安装目录下的注册包。
    Uninstall {
        package_id: String,
        #[command(flatten)]
        paths: PathsArgs,
    },
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    match cli.command {
        Command::Serve(args) => run_serve(args),
        Command::Extensions(args) => run_extensions(args),
        Command::Validate(args) => run_validate(args),
        Command::Run(args) => run_workflow(args),
        Command::Market(args) => run_market(args),
        Command::Migrate { command } => match command {
            MigrateCommand::GatewayPolicy(args) => run_migrate(args),
        },
        Command::Version => {
            println!("KEMO-FLOW-HEAVY {}", FRAMEWORK_VERSION);
            println!("contracts: manifest/v1 data/v1 executor/v1 events/v1 ui-bridge/v1");
            Ok(())
        }
    }
}

fn runtime_paths(args: &PathsArgs) -> RuntimePaths {
    let repo_root = args
        .repo_root
        .clone()
        .unwrap_or_else(|| std::env::current_dir().expect("无法读取当前目录"));
    let data_dir = args
        .data_dir
        .clone()
        .unwrap_or_else(|| repo_root.join("data"));
    RuntimePaths::new(repo_root, data_dir)
}

fn run_serve(args: ServeArgs) -> Result<(), Box<dyn std::error::Error>> {
    let paths = runtime_paths(&args.paths);
    let addr = format!("{}:{}", args.host, args.port).parse()?;
    let runtime = tokio::runtime::Runtime::new()?;
    runtime.block_on(async move {
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
            .init();
        let state = Arc::new(kemo_server::AppState::new(paths)?);
        kemo_server::serve(state, addr).await?;
        Ok::<(), Box<dyn std::error::Error>>(())
    })
}

fn run_extensions(args: PathsArgs) -> Result<(), Box<dyn std::error::Error>> {
    let paths = runtime_paths(&args);
    let registry = Registry::from_env(&paths)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&registry.snapshot_json())?
    );
    Ok(())
}

fn run_market(args: MarketArgs) -> Result<(), Box<dyn std::error::Error>> {
    match args.command {
        MarketCommand::List(path_args) => {
            let paths = runtime_paths(&path_args);
            let registry = Registry::from_env(&paths)?;
            let payload = kemo_server::market::market_json(&paths, &registry)
                .map_err(|error| error.message)?;
            println!("{}", serde_json::to_string_pretty(&payload)?);
        }
        MarketCommand::Install {
            entry_id,
            paths: args,
            dry_run,
            with_dependencies,
        } => {
            let paths = runtime_paths(&args);
            let _lease = market::lease(&paths, true).map_err(|e| e.message)?;
            let current = Registry::from_env(&paths)?;
            let plan = market::plan(&paths, &current, &entry_id).map_err(|e| e.message)?;
            if dry_run {
                println!("{}", serde_json::to_string_pretty(&plan)?);
            } else {
                let confirmation = with_dependencies.then(|| plan.confirmation());
                let (info, ()) =
                    market::install(&paths, &current, plan, confirmation.as_ref(), |_| Ok(()))
                        .map_err(|e| e.message)?;
                println!("{}", serde_json::to_string_pretty(&info)?);
            }
        }
        MarketCommand::Uninstall {
            package_id,
            paths: args,
        } => {
            let paths = runtime_paths(&args);
            let _lease = market::lease(&paths, true).map_err(|e| e.message)?;
            let current = Registry::from_env(&paths)?;
            let (info, ()) = market::uninstall(&paths, &current, &package_id, |_| Ok(()))
                .map_err(|e| e.message)?;
            println!("{}", serde_json::to_string_pretty(&info)?);
        }
    }
    Ok(())
}

/// 迁移旧协议工作流：扫描节点/共享配置中的网关地址、密钥、本地模型与远程
/// 执行器模块，自动剥离可收敛字段并标记需人工处理的项；`--dry-run` 只报告。
fn run_migrate(args: MigrateArgs) -> Result<(), Box<dyn std::error::Error>> {
    let paths = runtime_paths(&args.paths);
    let store = Store::open(&paths.database_path())?;
    let expected_origin = official_gateway_origin();
    let mut reports: Vec<serde_json::Value> = Vec::new();
    let (mut scanned, mut changed, mut problems_total, mut keys_removed) =
        (0u64, 0u64, 0usize, 0u64);
    for summary in store.list_workflows()? {
        scanned += 1;
        let Some(mut document) = store.workflow(&summary.id)? else {
            continue;
        };
        let revision = document.revision;
        let mut problems: Vec<serde_json::Value> = Vec::new();
        let mut workflow_removed = 0usize;
        for node in &mut document.nodes {
            if let Some(reference) = node.module.as_ref().map(|reference| reference.to_string()) {
                if reference.starts_with("kemo.builtin.local-model/") {
                    problems.push(problem(
                        "local_module",
                        &node.id,
                        "module",
                        &reference,
                        "迁移到 kemo.builtin.kemo-gateway/gateway_chat；模型语义不同，需人工重新配置",
                        false,
                        "high",
                    ));
                }
                if reference.starts_with("kemo.builtin.remote-compute/") {
                    problems.push(problem(
                        "http_executor",
                        &node.id,
                        "module",
                        &reference,
                        "独占模式禁用远程执行器；改回官方执行器或删除节点",
                        false,
                        "high",
                    ));
                }
            }
            collect_legacy_problems(node, &mut problems, &expected_origin);
            workflow_removed += strip_node_legacy_fields(&mut node.config, &expected_origin);
        }
        for value in document.shared_config.values_mut() {
            if let Some(object) = value.as_object() {
                if object.contains_key("api_key") {
                    problems.push(problem(
                        "api_key",
                        "shared_config",
                        "api_key",
                        "存在 api_key（值已省略）",
                        "删除，改用宿主 KEMO_GATEWAY_API_KEY 注入",
                        true,
                        "high",
                    ));
                }
                if let Some(url) = object.get("base_url").and_then(|value| value.as_str()) {
                    let auto = base_url_is_official(url, &expected_origin);
                    problems.push(problem(
                        "forbidden_base_url",
                        "shared_config",
                        "base_url",
                        url,
                        if auto {
                            "由宿主固定 origin 注入"
                        } else {
                            "删除或改为官方网关地址（独占模式禁止第三方端点）"
                        },
                        auto,
                        if auto { "medium" } else { "high" },
                    ));
                }
                if object.contains_key("provider_config") {
                    problems.push(problem(
                        "api_key",
                        "shared_config",
                        "provider_config",
                        "存在 provider_config 凭据块（值已省略）",
                        "删除凭据块，密钥改由宿主注入",
                        true,
                        "high",
                    ));
                }
            }
            workflow_removed += strip_node_legacy_fields(value, &expected_origin);
        }
        if workflow_removed == 0 && problems.is_empty() {
            continue;
        }
        if workflow_removed > 0 {
            changed += 1;
            keys_removed += workflow_removed as u64;
            if !args.dry_run {
                document.metadata.insert(
                    "gateway_migrated_at".into(),
                    json!(kemo_runtime::persistence::now_rfc3339()),
                );
                document
                    .metadata
                    .insert("gateway_migration".into(), json!("legacy-api-config/v1"));
                store.save_workflow(&mut document)?;
            }
        }
        problems_total += problems.len();
        reports.push(json!({
            "workflow_id": document.id,
            "id": document.id,
            "name": document.name,
            "revision": revision,
            "problems": problems,
            "keys_removed": workflow_removed,
            "auto_migratable": workflow_removed > 0,
        }));
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "dry_run": args.dry_run,
            "data_dir": paths.data_dir.display().to_string(),
            "workflows": reports,
            "summary": {
                "workflows_scanned": scanned,
                "workflows_changed": changed,
                "problems": problems_total,
                "keys_removed": keys_removed,
            }
        }))?
    );
    Ok(())
}

/// 收集节点上需要人工/自动处理的旧协议字段（值摘要不输出密钥本身）。
fn collect_legacy_problems(
    node: &WorkflowNode,
    problems: &mut Vec<serde_json::Value>,
    expected_origin: &str,
) {
    let Some(object) = node.config.as_object() else {
        return;
    };
    if object.contains_key("api_key") {
        problems.push(problem(
            "api_key",
            &node.id,
            "config.api_key",
            "存在 api_key（值已省略）",
            "删除，改用宿主 KEMO_GATEWAY_API_KEY 注入",
            true,
            "high",
        ));
    }
    if let Some(url) = object.get("base_url").and_then(|value| value.as_str()) {
        let auto = base_url_is_official(url, expected_origin);
        problems.push(problem(
            "forbidden_base_url",
            &node.id,
            "config.base_url",
            url,
            if auto {
                "由宿主固定 origin 注入"
            } else {
                "删除或改为官方网关地址（独占模式禁止第三方端点）"
            },
            auto,
            if auto { "medium" } else { "high" },
        ));
    }
    if object.contains_key("provider_config") {
        problems.push(problem(
            "api_key",
            &node.id,
            "config.provider_config",
            "存在 provider_config 凭据块（值已省略）",
            "删除凭据块，密钥改由宿主注入",
            true,
            "high",
        ));
    }
    if let Some(model) = object.get("model").and_then(|value| value.as_str()) {
        problems.push(problem(
            "model",
            &node.id,
            "config.model",
            model,
            "保留；运行期由宿主网关目录校验，不在目录将被拒绝",
            true,
            "low",
        ));
    }
}

fn problem(
    kind: &str,
    node_id: &str,
    field: &str,
    value: &str,
    suggested_action: &str,
    auto_migratable: bool,
    risk: &str,
) -> serde_json::Value {
    json!({
        "type": kind,
        "node_id": node_id,
        "field": field,
        "old_value": value,
        "suggested_action": suggested_action,
        "auto_migratable": auto_migratable,
        "risk": risk,
    })
}

fn strip_node_legacy_fields(config: &mut serde_json::Value, expected_origin: &str) -> usize {
    let Some(object) = config.as_object_mut() else {
        return 0;
    };
    let mut removed = 0;
    if object.remove("api_key").is_some() {
        removed += 1;
    }
    let base_url_official = object
        .get("base_url")
        .and_then(|value| value.as_str())
        .map(|url| base_url_is_official(url, expected_origin))
        .unwrap_or(false);
    if base_url_official && object.remove("base_url").is_some() {
        removed += 1;
    }
    if let Some(serde_json::Value::Object(mut provider)) = object.remove("provider_config") {
        let mut dropped = 0;
        for key in ["api_key", "base_url"] {
            if provider.remove(key).is_some() {
                dropped += 1;
            }
        }
        removed += dropped;
        if !provider.is_empty() {
            object.insert(
                "provider_config".into(),
                serde_json::Value::Object(provider),
            );
        }
    }
    removed
}

fn official_gateway_origin() -> String {
    std::env::var("KEMO_GATEWAY_BASE_URL")
        .ok()
        .and_then(|raw| {
            kemo_runtime::gateway_policy::canonicalize_base_url(&raw)
                .ok()
                .map(|(origin, _)| origin)
        })
        .unwrap_or_else(|| {
            kemo_runtime::gateway_policy::DEFAULT_BASE_URL
                .trim_end_matches('/')
                .to_string()
        })
}

fn base_url_is_official(raw: &str, expected_origin: &str) -> bool {
    kemo_runtime::gateway_policy::canonicalize_base_url(raw)
        .map(|(origin, _)| origin == expected_origin)
        .unwrap_or(false)
}

fn run_validate(args: WorkflowArgs) -> Result<(), Box<dyn std::error::Error>> {
    let paths = runtime_paths(&args.paths);
    let store = Store::open(&paths.database_path())?;
    let registry = Registry::from_env(&paths)?;
    let document = store
        .workflow(&args.workflow_id)?
        .ok_or_else(|| format!("未找到工作流：{}", args.workflow_id))?;
    let edge_count = document.edges.len();
    match resolve(document, &registry) {
        Ok(resolved) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "valid": true,
                    "node_count": resolved.nodes.len(),
                    "edge_count": edge_count,
                }))?
            );
            Ok(())
        }
        Err(error) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "valid": false,
                    "error": error.to_string(),
                }))?
            );
            std::process::exit(1);
        }
    }
}

fn run_workflow(args: WorkflowArgs) -> Result<(), Box<dyn std::error::Error>> {
    let paths = runtime_paths(&args.paths);
    let _lease = market::lease(&paths, false).map_err(|e| e.message)?;
    let store = Store::open(&paths.database_path())?;
    let document = store
        .workflow(&args.workflow_id)?
        .ok_or_else(|| format!("未找到工作流：{}", args.workflow_id))?;
    let registry = Registry::from_env(&paths)?;
    let resolved = resolve(document, &registry).map_err(|error| error.to_string())?;

    let runtime = tokio::runtime::Runtime::new()?;
    let report = runtime.block_on(async move {
        let governor = Arc::new(kemo_runtime::scheduler::ModuleGovernor::from_registry(
            &registry,
        ));
        let engine = Engine::new(
            Arc::new(registry),
            Arc::new(ContentStore::new(paths.cas_dir())),
            ExecutorManager::default(),
        )
        .with_governor(Some(governor));
        let mut options = RunOptions::new(paths.workspaces_dir());
        options.start_seq = 0;
        let mut sink = |envelope: Envelope| {
            println!(
                "event {}",
                serde_json::to_string(&envelope).unwrap_or_else(|_| "{}".into())
            );
        };
        let run_id = format!("run-cli-{}", uuid_like())
            .parse()
            .expect("run id 必须合法");
        engine.run(run_id, &resolved, options, &mut sink).await
    })?;

    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "state": report.state,
            "duration_ms": report.duration_ms,
            "nodes": report.node_reports.len(),
            "outputs": report.outputs.len(),
            "error": report.error,
        }))?
    );
    if report.state != "succeeded" {
        std::process::exit(1);
    }
    Ok(())
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    format!("{nanos:x}")
}
