use bililive_danmu_engine::{gen_danmu_args, process_danmu_offset};
use serde_json::{json, Value};
use std::io::{self, Read};

fn main() {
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
            json!({ "args": args, "effectiveConfig": request })
        }
        "processDanmuOffset" => {
            let items = request.get("items").and_then(Value::as_array);
            let duration = request.get("videoDuration").and_then(Value::as_f64);
            let offset = request.get("startOffset").and_then(Value::as_f64);
            let is_p = request.get("isP").and_then(Value::as_bool).unwrap_or(false);
            match (items, duration, offset) {
                (Some(items), Some(duration), Some(offset)) => {
                    match process_danmu_offset(items, duration, offset, is_p) {
                        Ok(result) => json!({ "items": result }),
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
    println!("{output}");
}
