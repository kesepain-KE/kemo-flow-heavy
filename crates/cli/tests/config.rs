use kemo_runtime::persistence::Store;
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    process::{Child, Command, Output},
    time::Duration,
};

fn cli() -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_kemo"));
    cmd.current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."));
    for (k, _) in std::env::vars_os() {
        if k.to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("KEMO_")
        {
            cmd.env_remove(k);
        }
    }
    cmd.env("TEST_GATEWAY_TOKEN", "private-sentinel")
        .env("KEMO_GATEWAY_API_KEY", "legacy-sentinel")
        .env("KEMO_WEB_ACCESS_TOKEN", "web-token-sentinel")
        .env("KEMO_WEB_PASSWORD", "web-password-sentinel");
    cmd
}

fn checked(output: Output, success: bool) -> String {
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(!stdout.contains("sentinel") && !stderr.contains("sentinel"));
    assert_eq!(output.status.success(), success, "{stdout}\n{stderr}");
    if success {
        stdout
    } else {
        stderr
    }
}

#[test]
fn diagnostics_use_actual_digest_and_do_not_touch_storage() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("test config.toml");
    let digest = checked(
        cli()
            .args(["gateway", "digest"])
            .env("KEMO_GATEWAY_ONLY", "invalid")
            .output()
            .unwrap(),
        true,
    );
    assert_eq!(digest.trim().len(), 64);
    let data = dir.path().join("unused");
    fs::write(&file,format!("[server]\nport=9999\ndata_dir={}\n[gateway]\napi_key_env='TEST_GATEWAY_TOKEN'\npackage_sha256='{}'",json!(data),digest.trim())).unwrap();
    checked(
        cli()
            .args(["config", "validate", "--config"])
            .arg(&file)
            .output()
            .unwrap(),
        true,
    );
    let output = checked(
        cli()
            .args(["config", "show", "--port", "8790", "--config"])
            .arg(&file)
            .env("KEMO_PORT", "invalid")
            .output()
            .unwrap(),
        true,
    );
    let cfg: Value = serde_json::from_str(&output).unwrap();
    assert_eq!(cfg["server"]["port"], 8790);
    assert_eq!(cfg["sources"]["server.port"], "command_line");
    assert_eq!(cfg["sources"]["gateway.api_key_env"], "file");
    assert_eq!(cfg["gateway"]["api_key_env"], "TEST_GATEWAY_TOKEN");
    assert!(cfg.get("api_key").is_none());
    let err = checked(
        cli()
            .args(["config", "validate", "--config"])
            .arg(&file)
            .env_remove("TEST_GATEWAY_TOKEN")
            .output()
            .unwrap(),
        false,
    );
    assert!(err.contains("gateway.api_key_env") && err.contains("test config.toml"));
    assert!(!data.exists());
}

#[test]
fn all_entry_points_reject_the_same_invalid_field() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("broken.toml");
    fs::write(&file, "[gateway]\napi_key='private-sentinel'").unwrap();
    for args in [
        "config show",
        "config validate",
        "serve",
        "extensions",
        "validate sample",
        "run sample",
        "package install sample",
        "package uninstall sample",
        "migrate gateway-policy --dry-run",
    ] {
        let err = checked(
            cli()
                .args(args.split_whitespace())
                .arg("--config")
                .arg(&file)
                .arg("--data-dir")
                .arg(dir.path())
                .output()
                .unwrap(),
            false,
        );
        assert!(
            err.contains("broken.toml") && err.contains("gateway.api_key"),
            "{args}: {err}"
        );
    }
}

struct Host(Child);
impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn serve_and_run_share_config_and_do_not_pass_keys_to_node() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("isolated");
    let file = dir.path().join("dev.toml");
    let address = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    fs::write(&file,format!("[server]\nport={}\ndata_dir={}\n[gateway]\nonly=false\napi_key_env='TEST_GATEWAY_TOKEN'\n[runtime]\nnode_bin='node'",address.port(),json!(data))).unwrap();
    let mut doc=serde_json::from_value(json!({"id":"wf-config","name":"isolated","nodes":[{"id":"a","module":"kemo.builtin.text-tools/constant","config":{"value":"ok"}}]})).unwrap();
    Store::open(&data.join("kemo.db"))
        .unwrap()
        .save_workflow(&mut doc)
        .unwrap();
    let mut host = Host(
        cli()
            .args(["serve", "--config"])
            .arg(&file)
            .env("KEMO_GATEWAY_ONLY", "true")
            .spawn()
            .unwrap(),
    );
    let mut found = false;
    for _ in 0..120 {
        assert!(host.0.try_wait().unwrap().is_none());
        if let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(100)) {
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            stream
                .write_all(
                    b"GET /api/workflows HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
                )
                .unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            found = response.starts_with("HTTP/1.1 200")
                && response.contains("wf-config")
                && !response.contains("sentinel");
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(found);
    drop(host);
    let guard = dir.path().join("check.cjs");
    fs::write(
        &guard,
        "if (process.env.TEST_GATEWAY_TOKEN || process.env.KEMO_GATEWAY_API_KEY || process.env.KEMO_WEB_ACCESS_TOKEN || process.env.KEMO_WEB_PASSWORD) process.exit(91);",
    )
    .unwrap();
    let result = checked(
        cli()
            .args(["run", "wf-config", "--config"])
            .arg(&file)
            .env("KEMO_NODE_BIN", "nonexistent")
            .env(
                "NODE_OPTIONS",
                format!(
                    "--require=\"{}\"",
                    guard.to_string_lossy().replace('\\', "/")
                ),
            )
            .output()
            .unwrap(),
        true,
    );
    assert!(result.contains("node.succeeded"));
}
