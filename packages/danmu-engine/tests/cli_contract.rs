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
