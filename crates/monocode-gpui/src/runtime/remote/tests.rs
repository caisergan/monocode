use super::*;
use monocode_core::remote::{Connections, Machine};
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    sync::atomic::AtomicUsize,
    thread,
    time::Instant,
};

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "monocode-remote-runtime-{}",
            monocode_core::mono::new_id()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn store(&self) -> Database {
        Arc::new(Mutex::new(Store::open(&self.0.join("native.db")).unwrap()))
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
struct Host {
    client: Arc<Connections>,
    machine: Machine,
    stopped: Arc<AtomicBool>,
    server: Option<thread::JoinHandle<()>>,
    _directory: Directory,
}
impl Host {
    fn new(handler: impl FnMut(Value) -> Option<Value> + Send + 'static) -> Self {
        Self::described(
            json!({"protocolVersion":1,"environmentId":"env","name":"Fixture","providers":["codex"]}),
            handler,
        )
    }
    /// A host whose environment.describe answers with `describe`.
    fn described(
        describe: Value,
        mut handler: impl FnMut(Value) -> Option<Value> + Send + 'static,
    ) -> Self {
        let directory = Directory::new();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let stopped = Arc::new(AtomicBool::new(false));
        let done = stopped.clone();
        let server = thread::spawn(move || {
            while !done.load(Ordering::Relaxed) {
                let (mut stream, _) = match listener.accept() {
                    Ok(value) => value,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                        continue;
                    }
                    Err(error) => panic!("{error}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut size = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':')
                        && key.eq_ignore_ascii_case("content-length")
                    {
                        size = value.trim().parse().unwrap();
                    }
                }
                assert!(size <= 4 * 1024 * 1024);
                let mut bytes = vec![0; size];
                reader.read_exact(&mut bytes).unwrap();
                let payload: Value = serde_json::from_slice(&bytes).unwrap();
                let result = if payload["method"] == "environment.describe" {
                    assert!(
                        payload["params"]["supportedProviders"]
                            .as_array()
                            .unwrap()
                            .contains(&json!("devin"))
                    );
                    Some(describe.clone())
                } else {
                    assert_eq!(payload["environmentId"], "env");
                    handler(payload)
                };
                // Dropping a socket after handling a command models a lost HTTP
                // response, so the next attempt must retain its original ID.
                if let Some(result) = result {
                    let body = if result.get("error").is_some() {
                        result
                    } else {
                        json!({"result":result})
                    }
                    .to_string();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                }
            }
        });
        let client = Arc::new(Connections::new(&directory.0));
        let machine = client.connect("".into(), url, "a".repeat(43)).unwrap();
        Self {
            client,
            machine,
            stopped,
            server: Some(server),
            _directory: directory,
        }
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Relaxed);
        self.server.take().unwrap().join().unwrap();
    }
}
fn binding(store: &Database) -> RemoteSession {
    let store = locked(store).unwrap();
    let project = store
        .remember_remote_project("env", &json!({"id":"project","cwd":"/host/repo"}))
        .unwrap();
    let summary = store.create("codex", &project.key).unwrap();
    store.remote_session(summary.id).unwrap().unwrap()
}
fn receipt(command: &Value) -> Value {
    json!({"commandId":command["commandId"],"sessionId":"host-session","revision":1})
}
fn snapshot(status: &str, revision: u64) -> Value {
    json!({"session":{"id":"host-session","harness":"codex","title":"Fixture","model":"codex:fixture","modelSettings":{},"runtimeMode":"supervised","blocks":[{"id":"u","role":"user","text":"Original message"}]},"projectId":"project","revision":revision,"status":status,"runId":"host-run","updatedAt":20})
}
fn receive(rx: &async_channel::Receiver<Update>) -> Update {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match rx.try_recv() {
            Ok(value) => return value,
            Err(async_channel::TryRecvError::Closed) => {
                panic!("Remote worker closed without an update")
            }
            Err(_) => {}
        }
        assert!(
            Instant::now() < deadline,
            "Remote worker did not publish an update"
        );
        thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn lost_create_receipt_retries_original_ids_from_durable_outbox() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.outbox = vec![
        json!({"type":"create","commandId":"create-original"}),
        json!({"type":"send","commandId":"send-original","text":"hello"}),
    ];
    journal(&store, &binding).unwrap();
    let saved = store.clone();
    let desktop_id = binding.summary.id;
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let mut creates = 0;
    let host = Host::new(move |request| {
        let command = &request["params"];
        let pending = locked(&saved)
            .unwrap()
            .remote_session(desktop_id)
            .unwrap()
            .unwrap();
        assert_eq!(
            pending.outbox[0]["commandId"], command["commandId"],
            "journal must precede network I/O"
        );
        recorded.lock().unwrap().push(command.clone());
        if command["type"] == "create" {
            creates += 1;
            if creates == 1 {
                return None;
            }
        } else {
            assert_eq!(command["sessionId"], "host-session");
        }
        Some(receipt(command))
    });
    assert!(dispatch_outbox(&host.client, &host.machine.id, &store, &mut binding).is_err());
    assert_eq!(binding.session_id, None);
    let mut restored = locked(&store)
        .unwrap()
        .remote_session(binding.summary.id)
        .unwrap()
        .unwrap();
    dispatch_outbox(&host.client, &host.machine.id, &store, &mut restored).unwrap();
    assert!(restored.outbox.is_empty());
    assert_eq!(restored.session_id.as_deref(), Some("host-session"));
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0], requests[1]);
    assert_eq!(requests[2]["commandId"], "send-original");
}

#[test]
fn mismatched_receipt_never_commits_a_session_or_discards_pending_command() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding
        .outbox
        .push(json!({"type":"create","commandId":"original"}));
    journal(&store, &binding).unwrap();
    let host =
        Host::new(|_| Some(json!({"commandId":"wrong","sessionId":"unrelated","revision":1})));
    assert!(dispatch_outbox(&host.client, &host.machine.id, &store, &mut binding).is_err());
    assert!(binding.session_id.is_none());
    let durable = locked(&store)
        .unwrap()
        .remote_session(binding.summary.id)
        .unwrap()
        .unwrap();
    assert!(durable.session_id.is_none());
    assert_eq!(durable.outbox[0]["commandId"], "original");
}

#[test]
fn attachment_upload_is_bounded_journaled_and_retries_the_same_uuid() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    let file = dir.0.join("image.png");
    std::fs::write(&file, vec![b'x'; ATTACHMENT_CHUNK_BYTES + 13]).unwrap();
    let (references, uploads) = prepare_attachments(std::slice::from_ref(&file), "send").unwrap();
    let id = references[0]["id"].as_str().unwrap().to_owned();
    assert_eq!(id.len(), 36);
    assert_eq!(&id[14..15], "4");
    binding
        .outbox
        .push(json!({"type":"send","commandId":"send","attachments":references}));
    binding.uploads = uploads;
    journal(&store, &binding).unwrap();
    let bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
    let received = bytes.clone();
    let saved = store.clone();
    let desktop_id = binding.summary.id;
    let mut lost = true;
    let host = Host::new(move |request| {
        assert_eq!(request["method"], "attachments.upload");
        let params = &request["params"];
        let durable = locked(&saved)
            .unwrap()
            .remote_session(desktop_id)
            .unwrap()
            .unwrap();
        assert_eq!(params["id"], durable.uploads[0].id);
        let data = STANDARD.decode(params["data"].as_str().unwrap()).unwrap();
        assert!(data.len() <= ATTACHMENT_CHUNK_BYTES);
        let offset = params["offset"].as_u64().unwrap() as usize;
        let mut bytes = received.lock().unwrap();
        if offset == bytes.len() {
            bytes.extend_from_slice(&data);
        } else {
            assert_eq!(&bytes[offset..offset + data.len()], data);
        }
        if lost {
            lost = false;
            return None;
        }
        Some(json!({"offset":offset+data.len()}))
    });
    assert!(upload_pending(&host.client, &host.machine.id, &store, &mut binding).is_err());
    assert_eq!(binding.uploads[0].id, id);
    let mut restored = locked(&store)
        .unwrap()
        .remote_session(binding.summary.id)
        .unwrap()
        .unwrap();
    upload_pending(&host.client, &host.machine.id, &store, &mut restored).unwrap();
    assert!(restored.uploads.is_empty());
    assert_eq!(bytes.lock().unwrap().len(), ATTACHMENT_CHUNK_BYTES + 13);
    let huge = dir.0.join("huge.bin");
    std::fs::File::create(&huge)
        .unwrap()
        .set_len(MAX_ATTACHMENT_BYTES + 1)
        .unwrap();
    assert!(prepare_attachments(&[huge], "too-big").is_err());
    assert!(prepare_attachments(&vec![file; 21], "too-many").is_err());
}

#[test]
fn question_labels_map_to_host_ids_and_resolved_approvals_disappear() {
    let value = json!({"session":{"pendingQuestion":{"requestId":7,"questions":[
        {"id":"q","prompt":"Choose","multiSelect":true,"allowCustom":true,"options":[{"id":"stable-id","label":"Visible label"}]}]},
        "blocks":[{"id":"live","text":"Write file","tool":{"title":"Edit","preview":{"title":"/repo/file"}},"approval":{"requestId":2}},
        {"approval":{"requestId":3,"decided":"allow"}},{"approval":{"requestId":4,"decided":"deny"}},{"approval":{"requestId":5,"decided":"cancelled"}}]}});
    let question = question(&value).unwrap();
    assert_eq!(question.id, "7");
    assert!(question.items[0].multiple);
    let answer = reply(
        &question,
        vec![vec!["Visible label".into(), "custom text".into()]],
    );
    assert_eq!(answer["answers"]["q"], json!(["stable-id"]));
    assert_eq!(answer["custom"]["q"], "custom text");
    let approvals = approvals(&value);
    assert_eq!(approvals.len(), 1);
    assert_eq!(approvals[0].id, "2");
    assert_eq!(approvals[0].detail, "/repo/file");
    assert!(!approvals[0].can_remember);
    let remembered = json!({"session":{"blocks":[{"text":"npm test","approval":{
        "requestId":6,"canRemember":true,"remembers":["Bash(npm test:*)"]}}]}});
    let remembered = super::approvals(&remembered);
    assert!(remembered[0].can_remember);
    assert_eq!(remembered[0].remembers, vec!["Bash(npm test:*)".to_owned()]);
}

#[test]
fn model_ids_and_codex_controls_match_host_wire_schema() {
    assert_eq!(
        host_model("codex", Some("gpt-6.1-sol")).unwrap(),
        "codex:gpt-6.1-sol"
    );
    assert_eq!(
        host_model("opencode", Some("opencode:openai/gpt")).unwrap(),
        "opencode:openai/gpt"
    );
    assert!(host_model("codex", None).is_err());
    let settings = Settings {
        effort: Some("xhigh".into()),
        fast: true,
        service_tier: Some("priority".into()),
        ..Default::default()
    };
    let values = model_settings("codex", &settings);
    assert_eq!(values["reasoningEffort"], "xhigh");
    assert_eq!(values["serviceTier"], "priority");
    assert!(!values.contains_key("effort"));
    assert!(!values.contains_key("fast"));
    let values = model_settings("claude", &settings);
    assert_eq!(values["effort"], "xhigh");
    assert_eq!(values["fast"], "true");
}

#[test]
fn attaching_never_replays_pending_sends_or_stops_a_run_when_receiver_closes() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    binding.outbox.push(json!({"type":"send","commandId":"pending-original","sessionId":"host-session","text":"not yet confirmed"}));
    journal(&store, &binding).unwrap();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let host = Host::new(move |request| {
        recorded.lock().unwrap().push(request["method"].clone());
        Some(json!({"kind":"snapshot","value":snapshot("running",1)}))
    });
    let (tx, rx) = async_channel::unbounded();
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let settings = Settings {
        remote_action: Some(json!({"type":"attach"})),
        ..Default::default()
    };
    let client = host.client.clone();
    let summary = binding.summary.clone();
    let worker_store = store.clone();
    let worker = thread::spawn(move || {
        run_with_client(
            client,
            summary,
            String::new(),
            settings,
            controls,
            worker_store,
            Arc::new(AtomicBool::new(false)),
            tx,
        )
    });
    let next = receive(&rx);
    assert!(!next.finished);
    assert_eq!(next.rows[0].text, "Original message");
    drop(rx);
    worker.join().unwrap();
    assert!(
        requests
            .lock()
            .unwrap()
            .iter()
            .all(|method| method == "sessions.sync")
    );
    assert_eq!(
        locked(&store)
            .unwrap()
            .remote_session(binding.summary.id)
            .unwrap()
            .unwrap()
            .outbox[0]["commandId"],
        "pending-original"
    );
}

#[test]
fn explicit_stop_is_journaled_once_for_the_observed_run() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let stops = Arc::new(AtomicUsize::new(0));
    let sent = stops.clone();
    let mut polls = 0;
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            let command = &request["params"];
            assert_eq!(command["type"], "cancel");
            assert_eq!(command["runId"], "host-run");
            sent.fetch_add(1, Ordering::Relaxed);
            Some(receipt(command))
        } else {
            polls += 1;
            Some(
                json!({"kind":"snapshot","value":snapshot(if polls<4 {"running"}else{"idle"},polls)}),
            )
        }
    });
    let (tx, rx) = async_channel::unbounded();
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let settings = Settings {
        remote_action: Some(json!({"type":"attach"})),
        ..Default::default()
    };
    let client = host.client.clone();
    let summary = binding.summary.clone();
    let worker = thread::spawn(move || {
        run_with_client(
            client,
            summary,
            String::new(),
            settings,
            controls,
            store,
            Arc::new(AtomicBool::new(true)),
            tx,
        )
    });
    loop {
        if receive(&rx).finished {
            break;
        }
    }
    worker.join().unwrap();
    assert_eq!(stops.load(Ordering::Relaxed), 1);
}

/// This crosses the production Rust client, Node HTTP server, SQLite engine,
/// attachment parser and provider adapter. The fixture provider performs no
/// model requests; only its local JSON-lines protocol is exercised.
#[cfg(unix)]
#[test]
#[ignore = "requires npm run host:build and loopback networking"]
fn built_node_host_round_trip_preserves_native_wire_commands() {
    use std::{
        os::unix::fs::PermissionsExt,
        process::{Command, Stdio},
    };
    let directory = Directory::new();
    let cli = std::env::var_os("MONOCODE_TEST_HOST_BINARY")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../build/host/monocode-host.mjs")
        });
    assert!(cli.is_file(), "Run npm run host:build first");
    let node = std::env::var("MONOCODE_TEST_NODE").unwrap_or_else(|_| "node".into());
    let bin = directory.0.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let provider = bin.join("codex");
    std::fs::write(&provider,r#"#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
if (process.argv.includes('--version')) { console.log('codex fixture'); process.exit(0); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.id == null) return;
  if (request.method === 'initialize') send({id:request.id,result:{}});
  else if (request.method === 'account/read') send({id:request.id,result:{account:{type:'fixture'},requiresOpenaiAuth:false}});
  else if (request.method === 'model/list') send({id:request.id,result:{data:[{model:'fixture-model',displayName:'Fixture',supportedReasoningEfforts:[{reasoningEffort:'high'}]}],nextCursor:null}});
  else if (request.method === 'thread/start' || request.method === 'thread/resume') send({id:request.id,result:{thread:{id:'fixture-thread'}}});
  else if (request.method === 'turn/start') {
    fs.appendFileSync(path.join(__dirname,'calls.log'),JSON.stringify(request.params)+'\n');
    send({id:request.id,result:{turn:{id:'fixture-turn'}}});
    setTimeout(() => {
      send({method:'item/agentMessage/delta',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'message',delta:'Native fixture completed'}});
      send({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed'}}});
    },30);
  } else send({id:request.id,result:{}});
});
"#).unwrap();
    std::fs::set_permissions(&provider, std::fs::Permissions::from_mode(0o700)).unwrap();
    let data = directory.0.join("host");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let log_path = directory.0.join("host.log");
    let log = std::fs::File::create(&log_path).unwrap();
    let fake_path = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let child = Command::new(&node)
        .arg(&cli)
        .args(["serve", "--data-dir"])
        .arg(&data)
        .args(["--port", &port.to_string()])
        .env("PATH", fake_path)
        .env("NODE_OPTIONS", "--no-experimental-webstorage")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log))
        .spawn()
        .unwrap();
    struct RunningHost {
        child: std::process::Child,
        node: String,
        cli: PathBuf,
        data: PathBuf,
    }
    impl Drop for RunningHost {
        fn drop(&mut self) {
            let _ = Command::new(&self.node)
                .arg(&self.cli)
                .args(["stop", "--data-dir"])
                .arg(&self.data)
                .env("NODE_OPTIONS", "--no-experimental-webstorage")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if self.child.try_wait().ok().flatten().is_some() {
                    return;
                }
                thread::sleep(Duration::from_millis(20));
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
    let mut host = RunningHost {
        child,
        node: node.clone(),
        cli: cli.clone(),
        data: data.clone(),
    };
    let deadline = Instant::now() + Duration::from_secs(12);
    while !data.join("running.json").is_file() {
        assert!(
            host.child.try_wait().unwrap().is_none(),
            "{}",
            std::fs::read_to_string(&log_path).unwrap_or_default()
        );
        assert!(
            Instant::now() < deadline,
            "Host startup timed out: {}",
            std::fs::read_to_string(&log_path).unwrap_or_default()
        );
        thread::sleep(Duration::from_millis(50));
    }
    let pair = Command::new(&node)
        .arg(&cli)
        .args(["pair", "--name", "Native fixture", "--json", "--data-dir"])
        .arg(&data)
        .env("NODE_OPTIONS", "--no-experimental-webstorage")
        .output()
        .unwrap();
    assert!(
        pair.status.success(),
        "{}",
        String::from_utf8_lossy(&pair.stderr)
    );
    let pair: Value = serde_json::from_slice(&pair.stdout).unwrap();
    let client = Arc::new(Connections::new(directory.0.join("connections")));
    let machine = client
        .connect(
            "Fixture".into(),
            format!("http://127.0.0.1:{port}"),
            pair["token"].as_str().unwrap().into(),
        )
        .unwrap();
    let repo = directory.0.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let opened = client
        .request(&machine.id, "projects.open", json!({"cwd":repo}))
        .unwrap();
    let store = directory.store();
    let project = locked(&store)
        .unwrap()
        .remember_remote_project(&machine.environment_id, &opened)
        .unwrap();
    let summary = locked(&store)
        .unwrap()
        .create("codex", &project.key)
        .unwrap();
    let attachment = directory.0.join("empty.txt");
    std::fs::write(&attachment, []).unwrap();
    let settings = Settings {
        model: Some("codex:fixture-model".into()),
        effort: Some("high".into()),
        attachments: vec![attachment],
        ..Default::default()
    };
    let run_action = |settings: Settings, text: &str| {
        let (tx, rx) = async_channel::unbounded();
        let (_controls_tx, controls) = std::sync::mpsc::channel();
        let worker_client = client.clone();
        let worker_store = store.clone();
        let worker_summary = summary.clone();
        let text = text.to_owned();
        let worker = thread::spawn(move || {
            run_with_client(
                worker_client,
                worker_summary,
                text,
                settings,
                controls,
                worker_store,
                Arc::new(AtomicBool::new(false)),
                tx,
            )
        });
        let mut rows = Vec::new();
        loop {
            let update = receive(&rx);
            if !update.rows.is_empty() {
                rows = update.rows;
            }
            if update.finished {
                assert_eq!(update.status, "Ready");
                break;
            }
        }
        worker.join().unwrap();
        rows
    };
    let rows = run_action(settings, "Hello fixture");
    assert!(
        rows.iter()
            .any(|row| row.role == "assistant" && row.text.contains("Native fixture completed"))
    );
    let binding = locked(&store)
        .unwrap()
        .remote_session(summary.id)
        .unwrap()
        .unwrap();
    assert!(binding.outbox.is_empty() && binding.uploads.is_empty());
    let session_id = binding.session_id.as_deref().unwrap();
    let snapshot = client.load_session(&machine.id, session_id, None).unwrap();
    assert_eq!(
        snapshot["session"]["modelSettings"]["reasoningEffort"],
        "high"
    );
    assert_eq!(
        snapshot["session"]["blocks"][0]["attachments"][0]["size"],
        0
    );
    let calls = std::fs::read_to_string(bin.join("calls.log")).unwrap();
    assert!(
        calls
            .lines()
            .any(|line| serde_json::from_str::<Value>(line).unwrap()["effort"] == "high")
    );
    let draft = Settings {
        model: Some("codex:fixture-model".into()),
        remote_action: Some(json!({"type":"draft"})),
        ..Default::default()
    };
    run_action(draft, "Keep this draft");
    let snapshot = client.load_session(&machine.id, session_id, None).unwrap();
    let draft = snapshot["session"]["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|block| block["draft"] == true)
        .unwrap();
    let remove = Settings {
        model: Some("codex:fixture-model".into()),
        remote_action: Some(json!({"type":"removeDraft","draftBlockId":draft["id"]})),
        ..Default::default()
    };
    run_action(remove, "");
    let snapshot = client.load_session(&machine.id, session_id, None).unwrap();
    assert!(
        !snapshot["session"]["blocks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|block| block["draft"] == true)
    );
}

#[test]
fn definite_rejection_clears_dependent_commands_but_keeps_original_prompt_for_recovery() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.outbox = vec![
        json!({"type":"configure","commandId":"configuration","sessionId":"host-session"}),
        json!({"type":"send","commandId":"send-original","text":"recover this prompt"}),
    ];
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let host = Host::new(|_| Some(json!({"error":"Invalid model"})));
    assert!(
        dispatch_outbox(&host.client, &host.machine.id, &store, &mut binding)
            .unwrap_err()
            .starts_with("Host rejected request:")
    );
    assert!(binding.outbox.is_empty() && binding.uploads.is_empty());
    let durable = locked(&store)
        .unwrap()
        .remote_session(binding.summary.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        durable.rejected.unwrap()["commands"][1]["text"],
        "recover this prompt"
    );
}

#[test]
fn ambiguous_legacy_requests_block_direct_send_and_retry_before_transport() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.rejected = Some(json!({"legacyRecovery":true,"error":"Recover the original request"}));
    binding.outbox = vec![json!({"type":"create","commandId":"original-create"})];
    journal(&store, &binding).unwrap();
    let client = Arc::new(monocode_core::remote::Connections::new(&dir.0));
    for action in ["send", "retry"] {
        let (tx, rx) = async_channel::unbounded();
        let (_controls_tx, controls) = std::sync::mpsc::channel();
        run_with_client(
            client.clone(),
            binding.summary.clone(),
            "new message".into(),
            Settings {
                remote_action: Some(json!({"type":action})),
                ..Default::default()
            },
            controls,
            store.clone(),
            Arc::new(AtomicBool::new(false)),
            tx,
        );
        let result = receive(&rx);
        assert!(result.finished);
        assert_eq!(result.status, "Recover the original request");
        assert_eq!(
            locked(&store)
                .unwrap()
                .remote_session(binding.summary.id)
                .unwrap()
                .unwrap()
                .outbox,
            binding.outbox
        );
    }
}

#[test]
fn host_context_and_latest_turn_metrics_use_actual_session_fields() {
    let value = json!({"session":{"context":{"used":1200,"window":128000},"blocks":[
        {"role":"user","turnMetrics":{"inputTokens":1}},
        {"role":"user","turnMetrics":{"inputTokens":100,"outputTokens":25,"cacheReadTokens":80,"cacheWriteTokens":10,"cacheHitPercent":80.0}},
        {"role":"assistant","turnMetrics":{"inputTokens":999}},
        {"role":"user","draft":true,"turnMetrics":{"inputTokens":999}}
    ]}});
    let (context, metrics) = accounting(&value);
    assert_eq!(
        context,
        Some(monocode_core::context::Usage {
            used: 1200,
            window: Some(128000)
        })
    );
    let metrics = metrics.unwrap();
    assert_eq!(metrics.input_tokens, 100);
    assert_eq!(metrics.output_tokens, 25);
    assert_eq!(metrics.cache_read_tokens, 80);
    assert_eq!(metrics.cache_hit_percent, Some(80.0));
    let value = json!({"session":{"context":{"used":0},"blocks":[{"role":"user"}]}});
    let (context, metrics) = accounting(&value);
    assert_eq!(context.unwrap().window, None);
    assert!(metrics.is_none());
}

#[test]
fn a_continued_chat_refuses_to_drop_its_recap_on_an_older_host() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let dispatched = Arc::new(AtomicUsize::new(0));
    let sent = dispatched.clone();
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            sent.fetch_add(1, Ordering::Relaxed);
        }
        Some(json!({"kind":"snapshot","value":snapshot("idle", 1)}))
    });
    let (tx, rx) = async_channel::unbounded();
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let settings = Settings {
        model: Some("fixture".into()),
        handoff: Some(monocode_core::agent::Handoff {
            from: "codex".into(),
            brief: "## First request\nFix it".into(),
            continued: Some(monocode_core::agent::ContinuedChat {
                session: 7,
                title: "Crash fix".into(),
                fork: None,
            }),
        }),
        ..Default::default()
    };
    let client = host.client.clone();
    let summary = binding.summary.clone();
    let worker = thread::spawn(move || {
        run_with_client(
            client,
            summary,
            "Carry on".into(),
            settings,
            controls,
            store,
            Arc::new(AtomicBool::new(false)),
            tx,
        )
    });
    let update = receive(&rx);
    worker.join().unwrap();
    assert!(update.finished);
    assert!(
        update.status.contains("Update MonoCode Host"),
        "{}",
        update.status
    );
    assert_eq!(dispatched.load(Ordering::Relaxed), 0);
}

#[test]
fn a_steer_reaches_the_running_host_turn_and_is_reported_delivered() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let steers = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = steers.clone();
    let mut polls = 0;
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            let command = request["params"].clone();
            seen.lock().unwrap().push(command.clone());
            Some(receipt(&command))
        } else {
            polls += 1;
            Some(
                json!({"kind":"snapshot","value":snapshot(if polls<6 {"running"}else{"idle"},polls)}),
            )
        }
    });
    let (tx, rx) = async_channel::unbounded();
    let (controls_tx, controls) = std::sync::mpsc::channel();
    let settings = Settings {
        remote_action: Some(json!({"type":"attach"})),
        ..Default::default()
    };
    let client = host.client.clone();
    let summary = binding.summary.clone();
    let worker = thread::spawn(move || {
        run_with_client(
            client,
            summary,
            String::new(),
            settings,
            controls,
            store,
            Arc::new(AtomicBool::new(false)),
            tx,
        )
    });
    assert!(receive(&rx).turn_ready);
    let message = monocode_core::follow_up::Message {
        id: "follow-up".into(),
        text: "Change course".into(),
        ..Default::default()
    };
    controls_tx
        .send(Control {
            id: message.id.clone(),
            decision: Decision::Steer(message),
        })
        .unwrap();
    let mut delivered = Vec::new();
    loop {
        let update = receive(&rx);
        delivered.extend(update.follow_up_delivered);
        assert!(
            update.follow_up_errors.is_empty(),
            "{:?} {}",
            update.follow_up_errors,
            update.status
        );
        if update.finished {
            break;
        }
    }
    worker.join().unwrap();
    assert_eq!(delivered, vec!["follow-up".to_owned()]);
    let steers = steers.lock().unwrap();
    assert_eq!(steers.len(), 1);
    assert_eq!(steers[0]["type"], "steer");
    assert_eq!(steers[0]["runId"], "host-run");
    assert_eq!(steers[0]["text"], "Change course");
}

#[test]
fn observer_reports_a_host_title_change_once_and_never_writes_it_back() {
    let dir = Directory::new();
    let store = dir.store();
    let mut bound = binding(&store);
    bound.session_id = Some("host-session".into());
    bound.summary.title = "Fixture".into();
    journal(&store, &bound).unwrap();
    let methods = Arc::new(Mutex::new(Vec::new()));
    let recorded = methods.clone();
    let mut polls = 0;
    let host = Host::new(move |request| {
        recorded.lock().unwrap().push(request["method"].clone());
        polls += 1;
        let mut value = snapshot(if polls < 4 { "running" } else { "idle" }, polls);
        if polls > 1 {
            value["session"]["title"] = json!("Named by the host");
        }
        Some(json!({"kind":"snapshot","value":value}))
    });
    let (tx, rx) = async_channel::unbounded();
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let settings = Settings {
        remote_action: Some(json!({"type":"attach"})),
        ..Default::default()
    };
    let client = host.client.clone();
    let summary = bound.summary.clone();
    let saved = store.clone();
    let worker = thread::spawn(move || {
        run_with_client(
            client,
            summary,
            String::new(),
            settings,
            controls,
            saved,
            Arc::new(AtomicBool::new(false)),
            tx,
        )
    });
    let mut titles = Vec::new();
    loop {
        let next = receive(&rx);
        titles.push(next.title.clone());
        if next.finished {
            break;
        }
    }
    worker.join().unwrap();
    assert_eq!(
        titles,
        [None, Some("Named by the host".to_owned()), None, None],
        "only the tick where the host title changed carries it"
    );
    assert!(
        methods
            .lock()
            .unwrap()
            .iter()
            .all(|method| method == "sessions.sync")
    );
    assert_eq!(
        locked(&store)
            .unwrap()
            .remote_session(bound.summary.id)
            .unwrap()
            .unwrap()
            .summary
            .title,
        "Named by the host"
    );
}

fn app_host_descriptor() -> Value {
    json!({"protocolVersion":1,"environmentId":"env","name":"Fixture","providers":["codex"],
        "capabilities":["sessions",monocode_core::remote::protocol::HOST_APP_ACCESS_CAPABILITY],
        "appCli":"\"C:/node.exe\" \"C:/host/monocode-host.mjs\""})
}
fn app_settings() -> Settings {
    Settings {
        model: Some("codex:fixture".into()),
        environment: [(
            monocode_core::mono::bridge::SESSION_ENV.to_owned(),
            "-7".to_owned(),
        )]
        .into(),
        ..Default::default()
    }
}

#[test]
fn app_instructions_name_the_hosts_cli_for_threads_that_may_use_it() {
    let host = app_host_descriptor();
    let old_host = json!({"capabilities":["sessions"]});
    let thread = app_settings();
    let hint = app_context(&thread, "Start two agents", &host)
        .unwrap()
        .unwrap();
    assert!(
        hint.contains(
            "`\"C:/node.exe\" \"C:/host/monocode-host.mjs\" app agents.start --json JSON`"
        )
    );
    assert!(hint.starts_with("<monocode_agents>"));
    // Hosts without the relay, native commands and agents get none.
    assert_eq!(app_context(&thread, "Start", &old_host).unwrap(), None);
    assert_eq!(app_context(&thread, "/usage", &host).unwrap(), None);
    let agent = Settings {
        environment: Default::default(),
        ..app_settings()
    };
    assert_eq!(app_context(&agent, "Work", &host).unwrap(), None);
    let reading = Settings {
        access: monocode_core::agent::AccessMode::ReadOnly,
        ..app_settings()
    };
    assert_eq!(app_context(&reading, "Look", &host).unwrap(), None);
    // A lead gets its instructions, in full on the turn Orchestrator is sent.
    let lead = Settings {
        orchestrator: true,
        orchestrator_enabled: true,
        ..app_settings()
    };
    let full = app_context(&lead, "Plan it", &host).unwrap().unwrap();
    assert!(full.contains("How to run the work"));
    let later = Settings {
        orchestrator: false,
        ..lead.clone()
    };
    let reminder = app_context(&later, "Next", &host).unwrap().unwrap();
    assert!(
        reminder.starts_with("<monocode_orchestration>")
            && !reminder.contains("How to run the work")
    );
    // Selecting Orchestrator on an older host is refused, not silently local.
    assert!(
        app_context(&lead, "Plan it", &old_host)
            .unwrap_err()
            .contains("Update MonoCode Host")
    );
}

#[test]
fn a_remote_turns_app_calls_reach_the_app_and_their_answers_the_host() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let desktop = binding.summary.id;
    let (bridge, calls) = monocode_core::mono::bridge::Server::start().unwrap();
    monocode_core::mono::bridge::set_remote_relay(&bridge);
    let app = thread::spawn(move || {
        let call = calls.recv_blocking().unwrap();
        assert_eq!(call.session, desktop, "the desktop session is the caller");
        assert_eq!(
            (call.action.as_str(), call.request_id.as_str()),
            ("agents.list", "req-1")
        );
        call.reply.send(Ok(json!({"agents":[]}))).unwrap();
    });
    let sent = Arc::new(Mutex::new(None::<Value>));
    let replies = Arc::new(Mutex::new(Vec::<Value>::new()));
    let (seen_send, seen_replies) = (sent.clone(), replies.clone());
    let mut handed_out = false;
    let mut polls = 0;
    let host = Host::described(app_host_descriptor(), move |request| {
        let params = request["params"].clone();
        match request["method"].as_str().unwrap() {
            "commands.dispatch" => {
                if params["type"] == "send" {
                    *seen_send.lock().unwrap() = Some(params.clone());
                }
                Some(receipt(&params))
            }
            "app.pending" => {
                assert_eq!(params["sessionId"], "host-session");
                let requests = if handed_out {
                    json!([])
                } else {
                    handed_out = true;
                    json!([{"id":"call-1","requestId":"req-1","action":"agents.list","input":{}}])
                };
                Some(json!({"requests":requests}))
            }
            "app.reply" => {
                seen_replies.lock().unwrap().push(params);
                Some(json!({"accepted":true}))
            }
            _ => {
                polls += 1;
                // Keep the turn running until the answer reached the host.
                let done = !seen_replies.lock().unwrap().is_empty() && polls > 2;
                Some(
                    json!({"kind":"snapshot","value":snapshot(if done {"idle"} else {"running"},polls)}),
                )
            }
        }
    });
    let (tx, rx) = async_channel::unbounded();
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let client = host.client.clone();
    let summary = binding.summary.clone();
    let mut settings = app_settings();
    settings.app_bridge_id = Some(bridge.id());
    let worker = thread::spawn(move || {
        run_with_client(
            client,
            summary,
            "Hand this to two agents".into(),
            settings,
            controls,
            store,
            Arc::new(AtomicBool::new(false)),
            tx,
        )
    });
    loop {
        let update = receive(&rx);
        if update.finished {
            assert_eq!(update.status, "Ready");
            break;
        }
    }
    worker.join().unwrap();
    app.join().unwrap();
    let send = sent.lock().unwrap().clone().unwrap();
    assert_eq!(send["text"], "Hand this to two agents");
    assert_eq!(send["appAccess"], true);
    assert!(
        send["context"]
            .as_str()
            .unwrap()
            .contains("monocode-host.mjs\" app agents.start")
    );
    let replies = replies.lock().unwrap();
    assert_eq!(replies.len(), 1);
    assert_eq!(
        replies[0],
        json!({"sessionId":"host-session","id":"call-1","ok":true,"result":{"agents":[]}})
    );
}

#[test]
fn remote_orchestration_guards_pending_hint_and_unsupported_error_detection() {
    // F-13: text_only background jobs never get remote app access.
    let mut text_only = app_settings();
    text_only.text_only = true;
    assert!(!remote_app_access(&text_only));
    assert!(remote_app_access(&app_settings()));

    // Part 2: autonomous sessions.orchestration hosts skip desktop-built app context.
    let autonomous_host = json!({
        "protocolVersion": 1,
        "environmentId": "env",
        "capabilities": [
            "sessions",
            monocode_core::remote::protocol::HOST_APP_ACCESS_CAPABILITY,
            monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY,
        ],
        "appCli": "node host.mjs",
    });
    let lead = Settings {
        orchestrator: true,
        orchestrator_enabled: true,
        ..app_settings()
    };
    assert_eq!(app_context(&lead, "Lead this", &autonomous_host).unwrap(), None);

    // F-14: pendingAppRequests hint skips app.pending when explicitly 0, polls when >0 or absent.
    assert!(!should_poll_app_pending(&json!({"pendingAppRequests": 0})));
    assert!(should_poll_app_pending(&json!({"pendingAppRequests": 2})));
    assert!(should_poll_app_pending(&json!({"status": "running"})));

    // F-05: only explicit unsupported-method errors disable polling; transient network errors do not.
    assert!(is_unsupported_method_error("Unsupported host method: app.pending"));
    assert!(is_unsupported_method_error("Method not found"));
    assert!(!is_unsupported_method_error("Connection reset by peer"));
    assert!(!is_unsupported_method_error("SSH tunnel timed out"));

    // F-08: placeholder titles are detected so host keeps explicit agent titles.
    assert!(is_placeholder_title(""));
    assert!(is_placeholder_title("New chat"));
    assert!(is_placeholder_title("codex · New chat"));
    assert!(!is_placeholder_title("api: Fix login"));
}

/// Runs an attached observer for `binding` against `host`, returning its
/// updates up to and including the finished one.
fn observe(
    host: &Host,
    store: &Database,
    binding: &RemoteSession,
    controls: std::sync::mpsc::Receiver<Control>,
    prompt: &str,
    settings: Settings,
    mut during: impl FnMut(&Update),
) -> Vec<Update> {
    let (tx, rx) = async_channel::unbounded();
    let client = host.client.clone();
    let summary = binding.summary.clone();
    let worker_store = store.clone();
    let prompt = prompt.to_owned();
    let worker = thread::spawn(move || {
        run_with_client(
            client,
            summary,
            prompt,
            settings,
            controls,
            worker_store,
            Arc::new(AtomicBool::new(false)),
            tx,
        )
    });
    let mut updates = Vec::new();
    loop {
        let update = receive(&rx);
        during(&update);
        let finished = update.finished;
        updates.push(update);
        if finished {
            break;
        }
    }
    worker.join().unwrap();
    updates
}

fn attached() -> Settings {
    Settings {
        remote_action: Some(json!({"type":"attach"})),
        ..Default::default()
    }
}

fn steer_control(id: &str, text: &str) -> Control {
    let message = monocode_core::follow_up::Message {
        id: id.into(),
        text: text.into(),
        ..Default::default()
    };
    Control {
        id: message.id.clone(),
        decision: Decision::Steer(message),
    }
}

#[test]
fn a_steer_the_host_refuses_as_finished_goes_as_the_next_turn() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let mut polls = 0;
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            return Some(json!({"error": "This turn has finished. Send the message as a new turn."}));
        }
        polls += 1;
        Some(json!({"kind":"snapshot","value":snapshot(if polls < 4 {"running"} else {"idle"}, polls)}))
    });
    let (controls_tx, controls) = std::sync::mpsc::channel();
    let mut sent = false;
    let updates = observe(&host, &store, &binding, controls, "", attached(), |update| {
        if update.turn_ready && !sent {
            sent = true;
            controls_tx.send(steer_control("late", "One more thing")).unwrap();
        }
    });
    let deferred: Vec<_> = updates
        .iter()
        .flat_map(|update| update.follow_up_deferred.clone())
        .collect();
    assert_eq!(deferred, vec!["late".to_owned()]);
    assert!(updates.iter().all(|update| update.follow_up_errors.is_empty()));
    assert!(updates.iter().all(|update| update.error_row.is_none()));
    let stored = locked(&store)
        .unwrap()
        .remote_session(binding.summary.id)
        .unwrap()
        .unwrap();
    assert!(stored.outbox.is_empty() && stored.rejected.is_none());
}

#[test]
fn a_steer_handed_over_as_the_turn_ends_is_returned_for_the_next_turn() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let dispatched = Arc::new(AtomicUsize::new(0));
    let count = dispatched.clone();
    let mut polls = 0;
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            count.fetch_add(1, Ordering::Relaxed);
            return Some(receipt(&request["params"]));
        }
        polls += 1;
        Some(json!({"kind":"snapshot","value":snapshot(if polls < 2 {"running"} else {"idle"}, polls)}))
    });
    let (controls_tx, controls) = std::sync::mpsc::channel();
    let mut sent = false;
    // The message arrives while the observer waits for its next sync, which
    // finds the turn over.
    let updates = observe(&host, &store, &binding, controls, "", attached(), |update| {
        if update.turn_ready && !sent {
            sent = true;
            controls_tx.send(steer_control("as-it-ends", "Also this")).unwrap();
        }
    });
    let last = updates.last().unwrap();
    assert!(last.finished);
    assert_eq!(last.follow_up_deferred, vec!["as-it-ends".to_owned()]);
    assert!(last.follow_up_errors.is_empty());
    assert_eq!(dispatched.load(Ordering::Relaxed), 0);
}

#[test]
fn a_decision_without_an_answer_is_retried_with_its_id_and_the_turn_stays_observed() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let decisions = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = decisions.clone();
    let mut polls = 0;
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            let command = request["params"].clone();
            let mut seen = seen.lock().unwrap();
            seen.push(command.clone());
            // The first answer is lost on the way back.
            return (seen.len() > 1).then(|| receipt(&command));
        }
        polls += 1;
        Some(json!({"kind":"snapshot","value":snapshot(if polls < 6 {"running"} else {"idle"}, polls)}))
    });
    let (controls_tx, controls) = std::sync::mpsc::channel();
    let mut sent = false;
    let mut pending_seen = false;
    let updates = observe(&host, &store, &binding, controls, "", attached(), |update| {
        if update.outbox_pending == Some(true) {
            pending_seen = true;
        }
        if update.turn_ready && !sent {
            sent = true;
            controls_tx
                .send(Control {
                    id: "7".into(),
                    decision: Decision::Allow,
                })
                .unwrap();
        }
    });
    assert!(pending_seen, "the composer is told a command waits");
    assert!(updates.iter().all(|update| update.error_row.is_none()));
    // Once its receipt arrives the composer hears nothing waits any more.
    assert_eq!(
        updates.iter().rev().find_map(|update| update.outbox_pending),
        Some(false)
    );
    let decisions = decisions.lock().unwrap();
    assert_eq!(decisions.len(), 2);
    assert_eq!(decisions[0]["commandId"], decisions[1]["commandId"]);
    assert_eq!(decisions[0]["type"], "approve");
    assert_eq!(decisions[0]["requestId"], 7);
}

#[test]
fn a_send_that_finds_the_host_running_joins_the_queue_and_observes_that_turn() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let mut polls = 0;
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            return Some(json!({"error": "Wait for the current turn before changing settings"}));
        }
        polls += 1;
        Some(json!({"kind":"snapshot","value":snapshot(if polls < 3 {"running"} else {"idle"}, polls)}))
    });
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let settings = Settings {
        model: Some("fixture".into()),
        ..Default::default()
    };
    let updates = observe(&host, &store, &binding, controls, "Also check the logs", settings, |_| {});
    let requeued: Vec<_> = updates.iter().filter_map(|update| update.requeue.clone()).collect();
    assert_eq!(
        requeued,
        vec![("Also check the logs".to_owned(), Vec::new(), false)]
    );
    assert!(updates[0].turn_ready);
    assert!(updates.iter().all(|update| update.error_row.is_none()));
    let stored = locked(&store)
        .unwrap()
        .remote_session(binding.summary.id)
        .unwrap()
        .unwrap();
    assert!(stored.rejected.is_none(), "{:?}", stored.rejected);
    assert!(stored.outbox.is_empty());
}

#[test]
fn the_observer_keeps_a_pin_made_while_it_runs() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let mut polls = 0;
    let host = Host::new(move |_| {
        polls += 1;
        Some(json!({"kind":"snapshot","value":snapshot(if polls < 3 {"running"} else {"idle"}, polls)}))
    });
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let pin_store = store.clone();
    let id = binding.summary.id;
    let mut pinned = false;
    observe(&host, &store, &binding, controls, "", attached(), |_| {
        if !pinned {
            pinned = true;
            let store = locked(&pin_store).unwrap();
            let mut stored = store.remote_session(id).unwrap().unwrap();
            stored.summary.pinned = true;
            store.save_remote_session(&stored).unwrap();
        }
    });
    let stored = locked(&store).unwrap().remote_session(id).unwrap().unwrap();
    assert!(stored.summary.pinned);
    assert!(!stored.running);
}

#[test]
fn a_turn_observed_after_a_refresh_asks_only_for_what_changed() {
    let dir = Directory::new();
    let store = dir.store();
    let mut binding = binding(&store);
    binding.session_id = Some("host-session".into());
    journal(&store, &binding).unwrap();
    let revisions = Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = revisions.clone();
    let host = Host::new(move |request| {
        seen.lock().unwrap().push(request["params"]["revision"].clone());
        Some(json!({"kind":"snapshot","value":snapshot("idle", 5)}))
    });
    // The conversation's last sync, handed over as a run starts.
    host.client
        .remember_snapshot(&host.machine.id, "host-session", Arc::new(snapshot("running", 4)));
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    observe(&host, &store, &binding, controls, "", attached(), |_| {});
    assert_eq!(revisions.lock().unwrap()[0], 4);
    // The finished turn's transcript is kept for the next refresh.
    let kept = host
        .client
        .recent_snapshot(&host.machine.id, "host-session", Duration::from_secs(60))
        .unwrap();
    assert_eq!(kept["revision"], 5);
}

#[test]
fn pending_app_calls_on_finished_snapshot_are_drained_before_observer_exits() {
    let dir = Directory::new();
    let store = dir.store();
    let mut bound = binding(&store);
    bound.session_id = Some("host-session".into());
    journal(&store, &bound).unwrap();
    let desktop = bound.summary.id;
    let (bridge, calls) = monocode_core::mono::bridge::Server::start().unwrap();
    monocode_core::mono::bridge::set_remote_relay(&bridge);
    let (replied_tx, replied_rx) = std::sync::mpsc::channel();
    let app = thread::spawn(move || {
        let call = calls.recv_blocking().unwrap();
        assert_eq!(call.session, desktop);
        assert_eq!(call.action, "agents.open");
        assert_eq!(call.input["name"], "docs");
        assert_eq!(call.input["sessionId"], "host-docs");
        call.reply
            .send(Ok(
                json!({"name": "docs", "sessionId": "host-docs", "opened": true}),
            ))
            .unwrap();
    });
    let pending_polled = Arc::new(AtomicUsize::new(0));
    let polled_counter = pending_polled.clone();
    let replied_signal = Arc::new(Mutex::new(Some(replied_tx)));
    let mut handed_out = false;
    let host = Host::described(app_host_descriptor(), move |request| {
        match request["method"].as_str().unwrap() {
            "app.pending" => {
                polled_counter.fetch_add(1, Ordering::Relaxed);
                let requests = if handed_out {
                    json!([])
                } else {
                    handed_out = true;
                    json!([{
                        "id": "reveal-call-1",
                        "requestId": "req-reveal-1",
                        "action": "agents.open",
                        "input": { "name": "docs", "sessionId": "host-docs" }
                    }])
                };
                Some(json!({ "requests": requests }))
            }
            "app.reply" => {
                if let Some(tx) = replied_signal.lock().unwrap().take() {
                    let _ = tx.send(request["params"].clone());
                }
                Some(json!({ "accepted": true }))
            }
            // The very first sync already reports the turn finished (`status: "idle"`),
            // with `pendingAppRequests: 1` (e.g., `agents.start { reveal: true }` right
            // before the turn ended).
            "sessions.sync" => Some(json!({
                "kind": "snapshot",
                "pendingAppRequests": 1,
                "value": snapshot("idle", 2)
            })),
            _ => Some(json!({})),
        }
    });
    let mut settings = app_settings();
    settings.remote_action = Some(json!({"type": "attach"}));
    settings.app_bridge_id = Some(bridge.id());
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let updates = observe(&host, &store, &bound, controls, "", settings, |_| {});
    assert_eq!(updates.len(), 1);
    assert!(updates[0].finished);
    assert_eq!(
        pending_polled.load(Ordering::Relaxed),
        1,
        "app.pending must be drained before breaking on !running"
    );
    app.join().unwrap();
    let reply = replied_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    assert_eq!(reply["id"], "reveal-call-1");
    assert_eq!(reply["ok"], true);
}

#[test]
fn control_delivered_mid_wait_wakes_observer_immediately_without_750ms_sleep() {
    let dir = Directory::new();
    let store = dir.store();
    let mut bound = binding(&store);
    bound.session_id = Some("host-session".into());
    journal(&store, &bound).unwrap();
    let dispatch_at = Arc::new(Mutex::new(None::<Instant>));
    let recorded_dispatch = dispatch_at.clone();
    let approved = Arc::new(AtomicBool::new(false));
    let approved_flag = approved.clone();
    let mut polls = 0u64;
    let host = Host::new(move |request| {
        if request["method"] == "commands.dispatch" {
            let cmd = &request["params"];
            assert_eq!(cmd["type"], "approve");
            assert_eq!(cmd["requestId"], 9);
            *recorded_dispatch.lock().unwrap() = Some(Instant::now());
            approved_flag.store(true, Ordering::Relaxed);
            return Some(receipt(cmd));
        }
        polls += 1;
        let status = if approved_flag.load(Ordering::Relaxed) {
            "idle"
        } else {
            "running"
        };
        Some(json!({"kind": "snapshot", "value": snapshot(status, polls)}))
    });
    let (controls_tx, controls) = std::sync::mpsc::channel();
    let sent_at = Arc::new(Mutex::new(None::<Instant>));
    let sent_at_cb = sent_at.clone();
    let mut sent = false;
    observe(&host, &store, &bound, controls, "", attached(), |update| {
        if update.turn_ready && !sent {
            sent = true;
            // Send the approval mid-wait (30 ms after poll 1).
            let tx = controls_tx.clone();
            let sent_slot = sent_at_cb.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(30));
                *sent_slot.lock().unwrap() = Some(Instant::now());
                tx.send(Control {
                    id: "9".into(),
                    decision: Decision::Allow,
                })
                .unwrap();
            });
        }
    });
    let sent = sent_at.lock().unwrap().expect("control was sent");
    let dispatched = dispatch_at
        .lock()
        .unwrap()
        .expect("approval command was dispatched");
    let latency = dispatched.saturating_duration_since(sent);
    assert!(
        latency < Duration::from_millis(150),
        "control wakeup latency was {latency:?}, expected <150ms instead of sleeping 750ms"
    );
}

#[test]
fn sse_wake_notification_unblocks_observer_wait_immediately() {
    let dir = Directory::new();
    let store = dir.store();
    let mut bound = binding(&store);
    bound.session_id = Some("host-session".into());
    journal(&store, &bound).unwrap();
    let second_poll_at = Arc::new(Mutex::new(None::<Instant>));
    let recorded_poll = second_poll_at.clone();
    let mut polls = 0u64;
    let host = Host::new(move |_| {
        polls += 1;
        if polls == 2 {
            *recorded_poll.lock().unwrap() = Some(Instant::now());
        }
        let status = if polls < 2 { "running" } else { "idle" };
        Some(json!({"kind": "snapshot", "value": snapshot(status, polls)}))
    });
    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let woke_at = Arc::new(Mutex::new(None::<Instant>));
    let woke_slot = woke_at.clone();
    let wake_client = host.client.clone();
    let wake_machine = host.machine.id.clone();
    let mut scheduled = false;
    observe(&host, &store, &bound, controls, "", attached(), |update| {
        if update.turn_ready && !scheduled {
            scheduled = true;
            let client = wake_client.clone();
            let machine = wake_machine.clone();
            let slot = woke_slot.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(30));
                *slot.lock().unwrap() = Some(Instant::now());
                client.notify_session_wake(&machine, "host-session");
            });
        }
    });
    let woke = woke_at.lock().unwrap().expect("wake was triggered");
    let polled = second_poll_at
        .lock()
        .unwrap()
        .expect("second poll ran after wake");
    let latency = polled.saturating_duration_since(woke);
    assert!(
        latency < Duration::from_millis(150),
        "SSE wake latency was {latency:?}, expected <150ms instead of sleeping 750ms"
    );
}

#[test]
fn retrying_queued_plan_send_preserves_plan_mode_on_orchestrator_enabled_host() {
    let dir = Directory::new();
    let store = dir.store();
    let mut bound = binding(&store);
    bound.session_id = Some("host-session".into());
    // Queued while host was unreachable so `mode` was not yet populated, while
    // `intent: "plan"` was recorded when the user ran `/plan`.
    bound.outbox = vec![
        json!({
            "type": "send",
            "commandId": "plan-send-1",
            "sessionId": "host-session",
            "text": "Draft a migration plan",
            "intent": "plan"
        }),
        json!({
            "type": "send",
            "commandId": "orch-send-2",
            "sessionId": "host-session",
            "text": "Follow up in orchestrator mode"
        }),
    ];
    journal(&store, &bound).unwrap();

    let dispatched = Arc::new(Mutex::new(Vec::<Value>::new()));
    let recorded = dispatched.clone();
    let descriptor = json!({
        "protocolVersion": 1,
        "environmentId": "env",
        "name": "Fixture",
        "providers": ["codex"],
        "capabilities": [
            "sessions",
            monocode_core::remote::protocol::HOST_APP_ACCESS_CAPABILITY,
            monocode_core::remote::protocol::HOST_ORCHESTRATION_CAPABILITY,
        ],
    });
    let host = Host::described(descriptor, move |request| {
        match request["method"].as_str() {
            Some("commands.dispatch") => {
                let cmd = request["params"].clone();
                recorded.lock().unwrap().push(cmd.clone());
                Some(receipt(&cmd))
            }
            Some("sessions.sync") => {
                Some(json!({"kind": "snapshot", "value": snapshot("idle", 2)}))
            }
            _ => Some(json!({})),
        }
    });

    let (_controls_tx, controls) = std::sync::mpsc::channel();
    let settings = Settings {
        model: Some("codex:fixture".into()),
        orchestrator_enabled: true,
        plan: false,
        remote_action: Some(json!({"type": "retry"})),
        ..Default::default()
    };
    let updates = observe(&host, &store, &bound, controls, "", settings, |_| {});
    assert!(updates.last().is_some_and(|u| u.finished));

    let sent = dispatched.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0]["commandId"], "plan-send-1");
    assert_eq!(sent[0]["intent"], "plan");
    assert_eq!(
        sent[0]["mode"], "plan",
        "/plan send must preserve mode=\"plan\" on retry even when orchestrator_enabled is true"
    );
    assert_eq!(sent[1]["commandId"], "orch-send-2");
    assert_eq!(
        sent[1]["mode"], "orchestrator",
        "non-plan send without mode gets mode=\"orchestrator\" on retry"
    );
}
