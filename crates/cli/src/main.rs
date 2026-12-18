//! `kemo` 命令行：启动宿主、查看扩展、校验工作流、无头运行。

use std::path::PathBuf;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};
use serde_json::json;

use kemo_contracts::events::Envelope;
use kemo_runtime::cas::ContentStore;
use kemo_runtime::config::Overrides;
use kemo_runtime::engine::{Engine, RunOptions};
use kemo_runtime::executor::ExecutorManager;
use kemo_runtime::persistence::Store;
use kemo_runtime::registry::Registry;
use kemo_runtime::workflow::{resolve, WorkflowNode};
use kemo_runtime::{AppConfig, RuntimePaths, FRAMEWORK_VERSION};
use kemo_server::packages;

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
    /// 从本地文件夹安装或卸载注册包。
    Package(PackageArgs),
    /// 将旧协议（本地模型直连）工作流迁移到 KEMO Gateway 独占策略。
    Migrate {
        #[command(subcommand)]
        command: MigrateCommand,
    },
    /// 查看最终配置或检查启动条件（不启动宿主）。
    Config {
        #[command(subcommand)]
        command: ConfigCommand,
    },
    /// 官方网关注册包工具。
    Gateway {
        #[command(subcommand)]
        command: GatewayCommand,
    },
    /// 打印版本与契约协议。
    Version,
}

#[derive(Debug, Subcommand)]
enum ConfigCommand {
    /// 输出脱敏配置和字段来源。
    Show(ServeArgs),
    /// 校验配置和独占模式凭据。
    Validate(ServeArgs),
}

#[derive(Debug, Subcommand)]
enum GatewayCommand {
    /// 计算内置官方包摘要；不要求已配置网关。
    Digest {
        #[arg(long)]
        repo_root: Option<PathBuf>,
    },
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
    /// 显式指定 TOML 文件，相对路径基于仓库根。
    #[arg(long)]
    config: Option<PathBuf>,
    /// 应用数据目录；默认 data-kemo。
    #[arg(long)]
    data_dir: Option<PathBuf>,
}

#[derive(Debug, Args)]
struct ServeArgs {
    #[command(flatten)]
    paths: PathsArgs,
    #[arg(long)]
    host: Option<String>,
    #[arg(long)]
    port: Option<u16>,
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
struct PackageArgs {
    #[command(subcommand)]
    command: PackageCommand,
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
enum PackageCommand {
    /// 预览本地包，可在同一命令中提供依赖包文件夹。
    Install {
        #[arg(required = true, num_args = 1..)]
        folders: Vec<PathBuf>,
        #[arg(long)]
        dry_run: bool,
        /// 确认信任本次提供的所有包并安装；否则只预览。
        #[arg(long, conflicts_with = "dry_run")]
        confirm: bool,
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

fn main() {
    if let Err(error) = run() {
        eprintln!("错误：{error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    match cli.command {
        Command::Serve(args) => run_serve(args),
        Command::Extensions(args) => run_extensions(args),
        Command::Validate(args) => run_validate(args),
        Command::Run(args) => run_workflow(args),
        Command::Package(args) => run_package(args),
        Command::Migrate { command } => match command {
            MigrateCommand::GatewayPolicy(args) => run_migrate(args),
        },
        Command::Config { command } => {
            match command {
                ConfigCommand::Show(args) => {
                    println!("{}", serde_json::to_string_pretty(&args.load()?)?)
                }
                ConfigCommand::Validate(args) => {
                    let cfg = args.load()?;
                    cfg.validate_web()?;
                    let policy = cfg.validate_host()?;
                    if policy.is_enforced() {
                        let paths = RuntimePaths::from_config(&cfg.repo_root, &cfg);
                        Registry::from_config(&paths, &cfg)?;
                    }
                    println!("配置有效：{}", cfg.config_file.display());
                }
            }
            Ok(())
        }
        Command::Gateway {
            command: GatewayCommand::Digest { repo_root },
        } => {
            let package = root_dir(repo_root)?.join("extensions/builtin/kemo-gateway");
            println!(
                "{}",
                kemo_runtime::gateway_policy::compute_package_digest(&package)?
            );
            Ok(())
        }
        Command::Version => {
            println!("KEMO-FLOW-HEAVY {}", FRAMEWORK_VERSION);
            println!("contracts: manifest/v1 data/v1 executor/v1 events/v1 ui-bridge/v1");
            Ok(())
        }
    }
}

fn root_dir(root: Option<PathBuf>) -> std::io::Result<PathBuf> {
    root.or_else(|| std::env::var_os("KEMO_REPO_ROOT").map(PathBuf::from))
        .map_or_else(std::env::current_dir, Ok)
}

impl PathsArgs {
    fn load(
        &self,
        host: Option<String>,
        port: Option<u16>,
    ) -> Result<AppConfig, Box<dyn std::error::Error>> {
        Ok(AppConfig::load(
            &root_dir(self.repo_root.clone())?,
            self.config.as_deref(),
            Overrides {
                host,
                port,
                data_dir: self.data_dir.clone(),
            },
        )?)
    }
    fn runtime(&self) -> Result<(AppConfig, RuntimePaths), Box<dyn std::error::Error>> {
        let cfg = self.load(None, None)?;
        let paths = RuntimePaths::from_config(&cfg.repo_root, &cfg);
        Ok((cfg, paths))
    }
}

impl ServeArgs {
    fn load(self) -> Result<AppConfig, Box<dyn std::error::Error>> {
        self.paths.load(self.host, self.port)
    }
}

fn run_serve(args: ServeArgs) -> Result<(), Box<dyn std::error::Error>> {
    let config = args.load()?;
    config.validate_web()?;
    config.validate_host()?;
    let paths = RuntimePaths::from_config(&config.repo_root, &config);
    let addr = config.server.address();
    let runtime = tokio::runtime::Runtime::new()?;
    runtime.block_on(async move {
        tracing_subscriber::fmt()
            .with_env_filter(
                tracing_subscriber::EnvFilter::try_from_default_env()
                    .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
            )
            .init();
        let listener = tokio::net::TcpListener::bind(addr).await?;
        let state = Arc::new(kemo_server::AppState::with_config(paths, &config)?);
        eprintln!("{}", config.startup_summary());
        kemo_server::http::serve_listener(state, listener).await?;
        Ok::<(), Box<dyn std::error::Error>>(())
    })
}

fn run_extensions(args: PathsArgs) -> Result<(), Box<dyn std::error::Error>> {
    let (config, paths) = args.runtime()?;
    let registry = Registry::from_config(&paths, &config)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&registry.snapshot_json())?
    );
    Ok(())
}

fn run_package(args: PackageArgs) -> Result<(), Box<dyn std::error::Error>> {
    match args.command {
        PackageCommand::Install {
            folders,
            paths: args,
            dry_run,
            confirm,
        } => {
            let (config, paths) = args.runtime()?;
            let _lease = packages::lease(&paths, true).map_err(|e| e.message)?;
            let current = Registry::from_config(&paths, &config)?;
            let upload = packages::read_folders(&folders).map_err(|e| e.message)?;
            let plan = packages::plan(&paths, &current, upload).map_err(|e| e.message)?;
            if dry_run || !confirm {
                println!("{}", serde_json::to_string_pretty(&plan)?);
                if !dry_run {
                    eprintln!("仅预览，未安装。确认信任来源和权限后请添加 --confirm。");
                }
            } else {
                let confirmation = plan.confirmation();
                let (info, ()) =
                    packages::install(&paths, &current, plan, Some(&confirmation), |_| Ok(()))
                        .map_err(|e| e.message)?;
                println!("{}", serde_json::to_string_pretty(&info)?);
            }
        }
        PackageCommand::Uninstall {
            package_id,
            paths: args,
        } => {
            let (config, paths) = args.runtime()?;
            let _lease = packages::lease(&paths, true).map_err(|e| e.message)?;
            let current = Registry::from_config(&paths, &config)?;
            let (info, ()) = packages::uninstall(&paths, &current, &package_id, |_| Ok(()))
                .map_err(|e| e.message)?;
            println!("{}", serde_json::to_string_pretty(&info)?);
        }
    }
    Ok(())
}

/// 迁移旧协议工作流：扫描节点/共享配置中的网关地址、密钥、本地模型与远程
/// 执行器模块，自动剥离可收敛字段并标记需人工处理的项；`--dry-run` 只报告。
fn run_migrate(args: MigrateArgs) -> Result<(), Box<dyn std::error::Error>> {
    let (config, paths) = args.paths.runtime()?;
    let store = Store::open(&paths.database_path())?;
    let expected_origin = config.gateway.base_url;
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

fn base_url_is_official(raw: &str, expected_origin: &str) -> bool {
    kemo_runtime::gateway_policy::canonicalize_base_url(raw)
        .map(|(origin, _)| origin == expected_origin)
        .unwrap_or(false)
}

fn run_validate(args: WorkflowArgs) -> Result<(), Box<dyn std::error::Error>> {
    let (config, paths) = args.paths.runtime()?;
    let registry = Registry::from_config(&paths, &config)?;
    let store = Store::open(&paths.database_path())?;
    let document = store
        .workflow(&args.workflow_id)?
        .ok_or_else(|| format!("未找到工作流：{}", args.workflow_id))?;
    kemo_server::http::gateway_policy_scan_document(&registry.policy, &document)?;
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
    let (config, paths) = args.paths.runtime()?;
    let policy = config.validate_host()?;
    let _lease = packages::lease(&paths, false).map_err(|e| e.message)?;
    let registry = Registry::from_config(&paths, &config)?;
    let store = Store::open(&paths.database_path())?;
    let document = store
        .workflow(&args.workflow_id)?
        .ok_or_else(|| format!("未找到工作流：{}", args.workflow_id))?;
    let models = kemo_server::http::gateway_policy_scan_document(&policy, &document)?;
    let resolved = resolve(document, &registry).map_err(|error| error.to_string())?;

    let runtime = tokio::runtime::Runtime::new()?;
    if !models.is_empty() {
        let catalog = kemo_runtime::gateway_catalog::GatewayCatalogService::new(
            Arc::new(policy.clone()),
            config.gateway_key().map(str::to_owned),
        );
        runtime.block_on(kemo_server::http::enforce_gateway_models(&catalog, &models))?;
    }
    let report = runtime.block_on(async move {
        let governor = Arc::new(kemo_runtime::scheduler::ModuleGovernor::from_registry(
            &registry,
        ));
        let engine = Engine::new(
            Arc::new(registry),
            Arc::new(ContentStore::new(paths.cas_dir())),
            ExecutorManager::from_config(&config),
        )
        .with_governor(Some(governor));
        let options = RunOptions::for_host(
            paths.workspaces_dir(),
            config.runtime.max_parallel,
            engine.executors.default_timeout,
            &policy,
            config.gateway_key(),
        );
        let sink = |envelope: &Envelope| {
            println!(
                "event {}",
                serde_json::to_string(envelope).unwrap_or_else(|_| "{}".into())
            );
        };
        let run_id = format!("run-cli-{}", uuid_like())
            .parse()
            .expect("run id 必须合法");
        kemo_server::http::run_persisted(
            &engine,
            Arc::new(std::sync::Mutex::new(store)),
            run_id,
            &resolved,
            options,
            sink,
        )
        .await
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
