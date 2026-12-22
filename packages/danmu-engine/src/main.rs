mod server;

use bililive_danmu_engine::{gen_danmu_args, parse_xml_metadata, process_danmu_offset, visit_xml_events};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};


#[cfg(windows)]
#[repr(C)]
struct ProcessMemoryCountersEx {
    cb: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool_usage: usize,
    quota_paged_pool_usage: usize,
    quota_peak_non_paged_pool_usage: usize,
    quota_non_paged_pool_usage: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
    private_usage: usize,
}

#[cfg(windows)]
#[link(name = "Psapi")]
extern "system" {
    fn GetProcessMemoryInfo(
        process: *mut std::ffi::c_void,
        counters: *mut ProcessMemoryCountersEx,
        size: u32,
    ) -> i32;
}

#[cfg(windows)]
#[link(name = "Kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut std::ffi::c_void;
}

#[cfg(windows)]
fn current_process_memory() -> Option<Value> {
    let mut counters = ProcessMemoryCountersEx {
        cb: std::mem::size_of::<ProcessMemoryCountersEx>() as u32,
        page_fault_count: 0,
        peak_working_set_size: 0,
        working_set_size: 0,
        quota_peak_paged_pool_usage: 0,
        quota_paged_pool_usage: 0,
        quota_peak_non_paged_pool_usage: 0,
        quota_non_paged_pool_usage: 0,
        pagefile_usage: 0,
        peak_pagefile_usage: 0,
        private_usage: 0,
    };

    let counters_size = counters.cb;
    let success = unsafe {
        GetProcessMemoryInfo(
            GetCurrentProcess(),
            &mut counters,
            counters_size,
        )
    };

    if success == 0 {
        return None;
    }

    Some(json!({
        "workingSetBytes": counters.working_set_size,
        "peakWorkingSetBytes": counters.peak_working_set_size,
        "privateBytes": counters.private_usage,
        "peakPagefileBytes": counters.peak_pagefile_usage
    }))
}

#[cfg(not(windows))]
fn current_process_memory() -> Option<Value> {
    None
}

fn open_xml_input(request: &Value) -> File {
    let input_path = request.get("inputPath").and_then(Value::as_str);
    match input_path {
        Some(path) => match File::open(path) {
            Ok(file) => file,
            Err(error) => {
                eprintln!("failed to open XML input: {error}");
                std::process::exit(2);
            }
        },
        None => {
            eprintln!("XML streaming operation requires inputPath");
            std::process::exit(2);
        }
    }
}

fn main() {
    if std::env::args().any(|arg| arg == "--server") {
        if let Err(error) = server::run_server() {
            eprintln!("sidecar server failed: {error}");
            std::process::exit(2);
        }
        return;
    }

    let mut input = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut input) {
        eprintln!("failed to read input: {error}");
        std::process::exit(2);
    }

    let mut request: Value = match serde_json::from_str(&input) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("invalid JSON input: {error}");
            std::process::exit(2);
        }
    };

    let operation = request.get("operation").and_then(Value::as_str).unwrap_or("genDanmuArgs");
    let output = match operation {
        "genDanmuArgs" => {
            let args = gen_danmu_args(&mut request);
            Some(json!({ "args": args, "effectiveConfig": request }))
        }
        "parseXmlMetadata" => {
            let file = open_xml_input(&request);
            match parse_xml_metadata(BufReader::new(file)) {
                Ok(metadata) => Some(metadata.to_json()),
                Err(error) => {
                    eprintln!("{error}");
                    std::process::exit(2);
                }
            }
        }
        "parseXmlStream" => {
            let file = open_xml_input(&request);
            let parse_raw = request.get("parseRaw").and_then(Value::as_bool).unwrap_or(false);
            match visit_xml_events(BufReader::new(file), parse_raw, |_, _| Ok(())) {
                Ok(counts) => Some(json!({
                    "counts": {
                        "danmu": counts.danmu,
                        "sc": counts.sc,
                        "gift": counts.gift,
                        "guard": counts.guard
                    }
                })),
                Err(error) => {
                    eprintln!("{error}");
                    std::process::exit(2);
                }
            }
        }
        "streamXmlEvents" => {
            let file = open_xml_input(&request);
            let parse_raw = request.get("parseRaw").and_then(Value::as_bool).unwrap_or(false);
            let stdout = io::stdout();
            let mut writer = BufWriter::new(stdout.lock());
            let counts = match visit_xml_events(BufReader::new(file), parse_raw, |tag, item| {
                serde_json::to_writer(&mut writer, &json!({ "type": tag, "item": item }))
                    .map_err(|error| format!("failed to serialize XML event: {error}"))?;
                writer.write_all(b"\n")
                    .map_err(|error| format!("failed to write XML event: {error}"))?;
                Ok(())
            }) {
                Ok(counts) => counts,
                Err(error) => {
                    eprintln!("{error}");
                    std::process::exit(2);
                }
            };
            let summary = json!({
                "type": "summary",
                "counts": {
                    "danmu": counts.danmu,
                    "sc": counts.sc,
                    "gift": counts.gift,
                    "guard": counts.guard
                },
                "processMemory": current_process_memory()
            });
            if let Err(error) = serde_json::to_writer(&mut writer, &summary) {
                eprintln!("failed to serialize XML stream summary: {error}");
                std::process::exit(2);
            }
            if let Err(error) = writer.write_all(b"\n").and_then(|_| writer.flush()) {
                eprintln!("failed to finish XML event stream: {error}");
                std::process::exit(2);
            }
            None
        }
        "processDanmuOffset" => {
            let items = request.get("items").and_then(Value::as_array);
            let duration = request.get("videoDuration").and_then(Value::as_f64);
            let offset = request.get("startOffset").and_then(Value::as_f64);
            let is_p = request.get("isP").and_then(Value::as_bool).unwrap_or(false);
            match (items, duration, offset) {
                (Some(items), Some(duration), Some(offset)) => {
                    match process_danmu_offset(items, duration, offset, is_p) {
                        Ok(result) => Some(json!({ "items": result })),
                        Err(error) => {
                            eprintln!("{error}");
                            std::process::exit(2);
                        }
                    }
                }
                _ => {
                    eprintln!("processDanmuOffset requires items, videoDuration and startOffset");
                    std::process::exit(2);
                }
            }
        }
        _ => {
            eprintln!("unsupported operation: {operation}");
            std::process::exit(2);
        }
    };

    if let Some(output) = output {
        println!("{output}");
    }
}
