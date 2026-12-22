use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn executable_returns_arguments_and_effective_config_as_json() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_danmu-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start danmu-engine");

    child.stdin.as_mut().unwrap()
        .write_all(br#"{"resolution":[1920,1080],"fontsize":40}"#)
        .unwrap();

    let output = child.wait_with_output().expect("wait for danmu-engine");
    assert!(output.status.success());
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["args"], serde_json::json!(["--resolution 1920x1080", "--fontsize 40"]));
    assert_eq!(value["effectiveConfig"]["fontsize"], 40);
}

#[test]
fn executable_processes_timestamp_offsets_as_json() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_danmu-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start danmu-engine");

    child.stdin.as_mut().unwrap()
        .write_all(br#"{"operation":"processDanmuOffset","items":[{"@_p":"10.5,1,25,0","@_user":"u1"},{"@_p":"40,1,25,0","@_user":"u2"}],"videoDuration":30,"startOffset":60,"isP":true}"#)
        .unwrap();

    let output = child.wait_with_output().expect("wait for danmu-engine");
    assert!(output.status.success());
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["items"].as_array().unwrap().len(), 1);
    assert_eq!(value["items"][0]["@_p"], "70.500,1,25,0");
}


#[test]
fn executable_streams_xml_file_and_returns_event_counts() {
    let path = std::env::temp_dir().join(format!(
        "bililive-danmu-stream-{}.xml",
        std::process::id()
    ));
    std::fs::write(
        &path,
        br#"<i><d p="1,1" user="a">hello &amp; welcome</d><sc ts="2" user="b">paid</sc><gift ts="3" user="c"/><guard ts="4" user="d"/></i>"#,
    )
    .expect("write XML fixture");

    let request = serde_json::json!({
        "operation": "parseXmlStream",
        "inputPath": path,
        "parseRaw": false
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_danmu-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start danmu-engine");

    child.stdin.as_mut().unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();

    let output = child.wait_with_output().expect("wait for danmu-engine");
    let _ = std::fs::remove_file(&path);
    assert!(output.status.success(), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["counts"], serde_json::json!({
        "danmu": 1, "sc": 1, "gift": 1, "guard": 1
    }));
}

#[test]
fn executable_streams_xml_events_as_ndjson_and_finishes_with_summary() {
    let path = std::env::temp_dir().join(format!(
        "bililive-danmu-ndjson-{}.xml",
        std::process::id()
    ));
    std::fs::write(
        &path,
        br#"<i><d p="1,1">one</d><sc ts="2">two</sc><gift ts="3"/><guard ts="4"/></i>"#,
    )
    .expect("write XML fixture");

    let request = serde_json::json!({
        "operation": "streamXmlEvents",
        "inputPath": path,
        "parseRaw": false
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_danmu-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start danmu-engine");

    child.stdin.as_mut().unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();

    let output = child.wait_with_output().expect("wait for danmu-engine");
    let _ = std::fs::remove_file(&path);
    assert!(output.status.success(), "stderr: {}", String::from_utf8_lossy(&output.stderr));

    let lines: Vec<serde_json::Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 5);
    assert_eq!(
        lines.iter().take(4).map(|line| line["type"].as_str().unwrap()).collect::<Vec<_>>(),
        vec!["d", "sc", "gift", "guard"]
    );
    assert_eq!(lines[0]["item"]["#text"], "one");
    assert_eq!(lines[4]["type"], "summary");
    assert_eq!(lines[4]["counts"], serde_json::json!({
        "danmu": 1, "sc": 1, "gift": 1, "guard": 1
    }));

    #[cfg(windows)]
    {
        assert!(lines[4]["processMemory"]["workingSetBytes"].as_u64().unwrap() > 0);
        assert!(lines[4]["processMemory"]["peakWorkingSetBytes"].as_u64().unwrap() > 0);
        assert!(lines[4]["processMemory"]["privateBytes"].as_u64().unwrap() > 0);
        assert!(lines[4]["processMemory"]["peakPagefileBytes"].as_u64().unwrap() > 0);
    }
}


#[test]
fn executable_extracts_recorder_metadata_from_xml_file() {
    let path = std::env::temp_dir().join(format!(
        "bililive-danmu-metadata-{}.xml",
        std::process::id()
    ));
    std::fs::write(
        &path,
        r#"<i><BililiveRecorderRecordInfo start_time="2024-08-20T09:48:07.7164935+08:00" roomid="123" title="Live &amp; fun" name="主播"/><BililiveRecorder version="2.1.0"/></i>"#.as_bytes(),
    )
    .expect("write metadata fixture");

    let request = serde_json::json!({
        "operation": "parseXmlMetadata",
        "inputPath": path
    });
    let mut child = Command::new(env!("CARGO_BIN_EXE_danmu-engine"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start danmu-engine");

    child.stdin.as_mut().unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();

    let output = child.wait_with_output().expect("wait for danmu-engine");
    let _ = std::fs::remove_file(&path);
    assert!(output.status.success(), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    let value: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["startTimestamp"], 1724118487);
    assert_eq!(value["roomId"], "123");
    // Match the legacy TypeScript regex contract, which preserves XML entity references.
    assert_eq!(value["title"], "Live &amp; fun");
    assert_eq!(value["username"], "主播");
    assert_eq!(value["platform"], "Bilibili");
    assert_eq!(value["BililiveRecorderVersion"], "2.1.0");
}


#[test]
fn persistent_server_handles_multiple_requests_errors_and_streams_without_restarting() {
    use std::io::{BufRead, BufReader};

    let path = std::env::temp_dir().join(format!(
        "bililive-danmu-server-{}.xml",
        std::process::id()
    ));
    std::fs::write(
        &path,
        br#"<i><d p="1,1" user="a">hello</d><sc ts="2">paid</sc><gift ts="3"/><guard ts="4"/></i>"#,
    )
    .expect("write server XML fixture");

    let mut child = Command::new(env!("CARGO_BIN_EXE_danmu-engine"))
        .arg("--server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start persistent danmu-engine server");

    let input = child.stdin.as_mut().unwrap();
    writeln!(input, r#"{{"requestId":"bad","operation":"parseXmlMetadata","inputPath":"missing-server-fixture.xml"}}"#).unwrap();
    writeln!(input, r#"{{"requestId":"config","operation":"genDanmuArgs","resolution":[1920,1080],"fontsize":40}}"#).unwrap();
    writeln!(input, "{}", serde_json::json!({
        "requestId": "stream",
        "operation": "streamXmlEvents",
        "inputPath": path,
        "parseRaw": false
    })).unwrap();
    writeln!(input, r#"{{"requestId":"stop","operation":"shutdown"}}"#).unwrap();
    drop(child.stdin.take());

    let output = child.wait_with_output().expect("wait for persistent server");
    let _ = std::fs::remove_file(&path);
    assert!(output.status.success(), "stderr: {}", String::from_utf8_lossy(&output.stderr));

    let records: Vec<serde_json::Value> = BufReader::new(output.stdout.as_slice())
        .lines()
        .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
        .collect();

    assert_eq!(records[0]["requestId"], "bad");
    assert_eq!(records[0]["type"], "error");
    assert_eq!(records[1]["requestId"], "config");
    assert_eq!(records[1]["type"], "result");
    assert_eq!(records[1]["result"]["args"], serde_json::json!([
        "--resolution 1920x1080", "--fontsize 40"
    ]));
    assert_eq!(records[1]["result"]["effectiveConfig"]["resolution"], serde_json::json!([1920, 1080]));
    assert!(records[1]["result"]["effectiveConfig"].get("operation").is_none());
    assert!(records[1]["result"]["effectiveConfig"].get("requestId").is_none());

    let stream_records: Vec<_> = records.iter()
        .filter(|record| record["requestId"] == "stream")
        .collect();
    assert_eq!(stream_records.len(), 5);
    assert_eq!(
        stream_records.iter().take(4)
            .map(|record| record["eventType"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["d", "sc", "gift", "guard"]
    );
    assert_eq!(stream_records[4]["type"], "summary");
    assert_eq!(stream_records[4]["counts"], serde_json::json!({
        "danmu": 1, "sc": 1, "gift": 1, "guard": 1
    }));
    assert_eq!(records.last().unwrap()["requestId"], "stop");
    assert_eq!(records.last().unwrap()["result"]["stopped"], true);
}


#[test]
fn persistent_server_drains_oversized_request_and_keeps_serving() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_danmu-engine"))
        .arg("--server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start persistent danmu-engine server");

    let input = child.stdin.as_mut().unwrap();
    let oversized = format!(r#"{{"requestId":"large","operation":"genDanmuArgs","payload":"{}"}}"#, "x".repeat(8 * 1024 * 1024));
    writeln!(input, "{oversized}").unwrap();
    writeln!(input, r#"{{"requestId":"after-large","operation":"genDanmuArgs","fontsize":41}}"#).unwrap();
    writeln!(input, r#"{{"requestId":"stop","operation":"shutdown"}}"#).unwrap();
    drop(child.stdin.take());

    let output = child.wait_with_output().expect("wait for persistent server");
    assert!(output.status.success(), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    let records: Vec<serde_json::Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();

    assert_eq!(records[0]["type"], "error");
    assert_eq!(records[0]["error"], "request exceeds 8 MiB limit");
    assert_eq!(records[1]["requestId"], "after-large");
    assert_eq!(records[1]["result"]["args"], serde_json::json!(["--fontsize 41"]));
    assert_eq!(records[2]["requestId"], "stop");
}
