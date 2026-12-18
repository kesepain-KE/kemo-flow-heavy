use super::*;

fn fixture() -> ExecutionSpec {
    let empty = serde_json::json!({"workspace_path":"","output_dir":"","temp_dir":""});
    ExecutionSpec {
        run_id: "run_timeout".parse().unwrap(),
        node_id: "n".parse().unwrap(),
        execution_id: "ex".parse().unwrap(),
        attempt: 1,
        executor: "kemo.builtin.text-tools/node-executor".parse().unwrap(),
        expected_languages: vec![],
        program: "node".into(),
        args: vec!["-e".into(), "setInterval(()=>{},1000)".into()],
        binding_entry: "test".into(),
        working_dir: std::env::temp_dir(),
        inputs: Default::default(),
        outputs_contract: vec![],
        config: Value::Null,
        config_inputs: Default::default(),
        context: serde_json::from_value(empty).unwrap(),
        timeout: Some(Duration::from_millis(250)),
        cancel: CancelFlag::new(),
        resident: false,
        transport: "process".into(),
        endpoint: None,
        interactions: Default::default(),
    }
}

#[tokio::test]
async fn handshake_cannot_outlive_node_budget() {
    let manager = ExecutorManager::new();
    let spec = fixture();
    let result = tokio::time::timeout(Duration::from_secs(3), manager.execute(spec, &mut |_| {}))
        .await
        .expect("握手不能无界等待");
    assert!(matches!(result,Err(e) if e.code==ExecutorErrorCode::Timeout));
}

#[tokio::test]
async fn handshake_oversize_without_newline() {
    for pipe in ["stdout", "stderr"] {
        let mut manager = ExecutorManager::new();
        manager.max_line_bytes = 256;
        let mut spec = fixture();
        spec.timeout = Some(Duration::from_secs(2));
        spec.args[1] = format!("process.{pipe}.write('x'.repeat(512));setInterval(()=>{{}},1000)");
        let failure = manager.execute(spec, &mut |_| {}).await.unwrap_err();
        assert_eq!(failure.code, ExecutorErrorCode::ProtocolError, "{pipe}");
        assert!(failure.message.contains("256"));
    }
}

#[tokio::test]
async fn fragmented_result_interleaved_with_stderr() {
    let mut spec = fixture();
    spec.timeout = Some(Duration::from_secs(6));
    spec.args[1]=r#"
      const send = msg => console.log(JSON.stringify(msg))
      send({type:'hello',protocol:'kemo.contracts/executor/v1',executor:{id:'kemo.builtin.text-tools/node-executor',version:'0.1.0'},
        languages:['javascript'],capabilities:{streaming:true,cancel:true,interaction:true,artifacts:true,resume:false,resident:true}})
      require('node:readline').createInterface({input:process.stdin}).on('line', async line=>{
        const cmd=JSON.parse(line)
        if(cmd.type==='shutdown'){send({type:'shutdown_ack'}); process.exit(0)}
        if(cmd.type!=='execute')return
        const msg=JSON.stringify({type:'result', request_id:cmd.request_id, outputs:{},metrics:{duration_ms:0}})
        process.stdout.write(msg.slice(0,15))
        process.stderr.write('\nfirst\nsec')
        setTimeout(()=>process.stdout.write(msg.slice(15,25)),145)
        setTimeout(()=>process.stderr.write('ond\n'),220)
        setTimeout(()=>console.log(msg.slice(25)),350)
      })
    "#.into();
    let mut logs = vec![];
    ExecutorManager::new()
        .execute(spec, &mut |e| {
            if let ExecutorEvent::Log { message, .. } = e {
                if message.starts_with("[stderr]") {
                    logs.push(message)
                }
            }
        })
        .await
        .unwrap();
    assert_eq!(logs, ["[stderr] first", "[stderr] second"]);
}
