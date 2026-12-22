use bililive_danmu_engine::gen_danmu_args;
use serde_json::{json, Value};
use std::io::{self, Read};

fn main() {
    let mut input = String::new();
    if let Err(error) = io::stdin().read_to_string(&mut input) {
        eprintln!("failed to read input: {error}");
        std::process::exit(2);
    }

    let mut config: Value = match serde_json::from_str(&input) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("invalid DanmuConfig JSON: {error}");
            std::process::exit(2);
        }
    };

    let args = gen_danmu_args(&mut config);
    let output = json!({
        "args": args,
        "effectiveConfig": config,
    });
    println!("{output}");
}
