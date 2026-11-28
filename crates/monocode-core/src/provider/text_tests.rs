use super::*;
use std::os::unix::fs::PermissionsExt;

fn fixture(mode: &str) -> (tempfile::TempDir, Request) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("provider");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, sys, time
mode = {mode:?}
def send(value):
    print(json.dumps(value), flush=True)
for line in sys.stdin:
    value = json.loads(line)
    if value.get('id') == 1:
        send({{'id':1,'result':{{}}}})
    elif value.get('id') == 2:
        assert value['method'] == 'thread/start'
        assert value['params']['ephemeral'] is True
        assert value['params']['sandbox'] == 'read-only'
        assert value['params']['approvalPolicy'] == 'never'
        assert 'Do not call tools' in value['params']['developerInstructions']
        assert os.getenv('MONOCODE_TEST_CAPABILITY') is None
        send({{'id':2,'result':{{'thread':{{'id':'fresh-text-thread'}}}}}})
    elif value.get('id') == 3:
        assert value['params']['threadId'] == 'fresh-text-thread'
        assert len(value['params']['input']) == 1
        if mode == 'cancel':
            time.sleep(10)
        elif mode == 'tool':
            send({{'method':'item/started','params':{{'item':{{'type':'commandExecution','id':'tool','command':'never execute'}}}}}})
        else:
            send({{'method':'item/agentMessage/delta','params':{{'itemId':'answer','delta':'{{"title":"Improve session filters","workItem":null}}'}}}})
            send({{'method':'turn/completed','params':{{'turn':{{'status':'completed'}}}}}})
"#
    );
    let mut file = std::fs::File::create(&path).unwrap();
    std::io::Write::write_all(&mut file, script.as_bytes()).unwrap();
    let _ = file.sync_all();
    drop(file);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    let request = Request {
        kind: Kind::Codex,
        binary: path,
        cwd: dir.path().into(),
        prompt: "Generate a session title".into(),
        provider_id: Some("user-thread-must-not-be-used".into()),
        model: None,
        settings: Settings {
            access: AccessMode::FullAccess,
            environment: [("MONOCODE_TEST_CAPABILITY".into(), "private".into())].into(),
            attachments: vec![dir.path().join("private-file")],
            ..Default::default()
        },
    };
    (dir, request)
}

#[test]
fn background_title_uses_an_isolated_read_only_thread_and_strips_capabilities() {
    let (_dir, request) = fixture("title");
    let output = run_text(request, Arc::new(AtomicBool::new(false))).unwrap();
    assert_eq!(
        crate::session_title::parse(&output, "").unwrap().title,
        "Improve session filters"
    );
}

#[test]
fn background_titles_reject_tools_and_reap_on_cancellation() {
    let (_dir, request) = fixture("tool");
    assert!(run_text(request, Arc::new(AtomicBool::new(false)))
        .unwrap_err()
        .contains("attempted to use tools"));
    let (_dir, request) = fixture("cancel");
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = cancel.clone();
    let task = thread::spawn(move || run_text(request, flag));
    thread::sleep(Duration::from_millis(150));
    cancel.store(true, Ordering::Relaxed);
    assert!(task.join().unwrap().unwrap_err().contains("Stopped"));
}

fn antigravity_fixture(mode: &str) -> (tempfile::TempDir, Request, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("agy");
    let cleaned = dir.path().join("cleaned");
    let session_id = "11111111-2222-3333-4444-555555555555";
    let script = format!(
        r#"#!/usr/bin/env python3
import json, pathlib, sys
mode = {mode:?}
cleaned = pathlib.Path({cleaned:?})
session_id = {session_id:?}
if sys.argv[1:] == ['conversations', 'clean', '--yes', session_id]:
    cleaned.write_text(session_id)
    sys.exit(0)
assert sys.argv[1:] == ['acp'], sys.argv
def send(value):
    print(json.dumps(value), flush=True)
model_set = False
effort_set = False
mode_set = False
for line in sys.stdin:
    value = json.loads(line)
    method = value.get('method')
    req_id = value.get('id')
    if method == 'initialize':
        send({{'jsonrpc':'2.0','id':req_id,'result':{{}}}})
    elif method == 'session/new':
        assert value['params']['mcpServers'] == []
        send({{'jsonrpc':'2.0','id':req_id,'result':{{
            'sessionId': session_id,
            'modes': {{'currentModeId': 'default', 'availableModes': [{{'id':'default'}},{{'id':'auto'}},{{'id':'plan'}}]}},
            'configOptions': [
                {{'id':'model','category':'model','type':'select','currentValue':'gemini-4-neon',
                    'options':[{{'value':'gemini-4-neon'}},{{'value':'gemini-4-carbon'}},{{'value':'gemini-pro-orchestrator-neon'}},{{'value':'gemini-3.8-flash'}}]}},
                {{'id':'thought_level','category':'thought_level','type':'select','currentValue':'xhigh',
                    'options':[{{'value':'low'}},{{'value':'medium'}},{{'value':'high'}},{{'value':'xhigh'}}]}}
            ]
        }}}})
    elif method == 'session/set_config_option':
        cid = value['params']['configId']
        val = value['params']['value']
        if cid == 'model':
            assert val == 'gemini-3.8-flash', val
            model_set = True
            send({{'jsonrpc':'2.0','id':req_id,'result':{{
                'configOptions': [
                    {{'id':'model','category':'model','type':'select','currentValue':'gemini-3.8-flash',
                        'options':[{{'value':'gemini-4-neon'}},{{'value':'gemini-3.8-flash'}}]}},
                    {{'id':'thought_level','category':'thought_level','type':'select','currentValue':'high',
                        'options':[{{'value':'low'}},{{'value':'medium'}},{{'value':'high'}}]}}
                ]
            }}}})
        elif cid == 'thought_level':
            assert model_set
            assert val == 'low', val
            effort_set = True
            send({{'jsonrpc':'2.0','id':req_id,'result':{{}}}})
        else:
            raise AssertionError(f'unexpected configId: {{cid}}')
    elif method == 'session/set_mode':
        assert value['params']['modeId'] == 'plan'
        mode_set = True
        send({{'jsonrpc':'2.0','id':req_id,'result':{{}}}})
    elif method == 'session/prompt':
        assert model_set and effort_set and mode_set
        prompt_text = value['params']['prompt'][0]['text']
        assert 'in English' in prompt_text
        if mode == 'tool':
            send({{'jsonrpc':'2.0','method':'session/update','params':{{'sessionId':session_id,
                'update':{{'sessionUpdate':'tool_call','toolCallId':'t1','title':'Read','kind':'read'}}}}}})
        else:
            send({{'jsonrpc':'2.0','method':'session/update','params':{{'sessionId':session_id,
                'update':{{'sessionUpdate':'agent_message_chunk','content':{{'type':'text','text':'{{"title":"Investigate 20s agy delay","workItem":null}}'}}}}}}}})
            send({{'jsonrpc':'2.0','id':req_id,'result':{{'stopReason':'end_turn'}}}})
"#,
        cleaned = cleaned.to_string_lossy().as_ref(),
    );
    let mut file = std::fs::File::create(&path).unwrap();
    std::io::Write::write_all(&mut file, script.as_bytes()).unwrap();
    let _ = file.sync_all();
    drop(file);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    let request = Request {
        kind: Kind::Antigravity,
        binary: path,
        cwd: dir.path().into(),
        prompt: crate::session_title::prompt("Agy çalışırken bazen 20 saniye bekliyor"),
        provider_id: Some("user-session-must-not-be-used".into()),
        model: None,
        settings: Settings {
            access: AccessMode::FullAccess,
            ..Default::default()
        },
    };
    (dir, request, cleaned)
}

#[test]
fn antigravity_background_title_uses_fast_model_low_effort_plan_mode_and_cleans_up() {
    let (_dir, request, cleaned) = antigravity_fixture("title");
    let output = run_text(request, Arc::new(AtomicBool::new(false))).unwrap();
    assert_eq!(
        crate::session_title::parse(&output, "Agy çalışırken bazen 20 saniye bekliyor")
            .unwrap()
            .title,
        "Investigate 20s agy delay"
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !cleaned.exists() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
    }
    assert_eq!(
        std::fs::read_to_string(&cleaned).unwrap(),
        "11111111-2222-3333-4444-555555555555"
    );

    let (_dir, request, _) = antigravity_fixture("tool");
    assert!(run_text(request, Arc::new(AtomicBool::new(false)))
        .unwrap_err()
        .contains("attempted to use tools"));
}
