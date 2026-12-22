use bililive_danmu_engine::{gen_danmu_args, parse_xml_metadata, process_danmu_offset, visit_xml_events};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Write};


const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;

/// Read one NDJSON line without ever buffering more than the protocol limit.
/// Oversized lines are drained through their newline so the next request can
/// still be handled safely.
fn read_request_line<R: BufRead>(
    reader: &mut R,
    line: &mut Vec<u8>,
) -> io::Result<Option<bool>> {
    let mut oversized = false;

    loop {
        let (consumed, found_newline, chunk) = {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                if line.is_empty() && !oversized {
                    return Ok(None);
                }
                return Ok(Some(oversized));
            }

            let newline = available.iter().position(|byte| *byte == b'\\n');
            let consumed = newline.map_or(available.len(), |index| index + 1);
            let chunk = if !oversized && line.len() + consumed <= MAX_REQUEST_BYTES {
                Some(available[..consumed].to_vec())
            } else {
                oversized = true;
                None
            };
            (consumed, newline.is_some(), chunk)
        };

        if let Some(chunk) = chunk {
            line.extend_from_slice(&chunk);
        }
        reader.consume(consumed);

        if found_newline {
            return Ok(Some(oversized));
        }
    }
}

fn write_record(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, value)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn request_id(request: &Value) -> Value {
    request.get("requestId").cloned().unwrap_or(Value::Null)
}

fn open_xml_input(request: &Value) -> Result<File, String> {
    let path = request.get("inputPath").and_then(Value::as_str)
        .ok_or_else(|| "XML operation requires inputPath".to_owned())?;
    File::open(path).map_err(|error| format!("failed to open XML input: {error}"))
}

fn counts_json(counts: bililive_danmu_engine::XmlEventCounts) -> Value {
    json!({
        "danmu": counts.danmu,
        "sc": counts.sc,
        "gift": counts.gift,
        "guard": counts.guard
    })
}

fn handle_request(
    request: &mut Value,
    id: &Value,
    writer: &mut impl Write,
) -> Result<bool, String> {
    let operation = request.get("operation").and_then(Value::as_str)
        .unwrap_or("genDanmuArgs");

    match operation {
        "shutdown" => {
            write_record(writer, &json!({
                "requestId": id,
                "type": "result",
                "result": { "stopped": true }
            })).map_err(|error| format!("failed to write shutdown response: {error}"))?;
            Ok(true)
        }
        "genDanmuArgs" => {
            let mut config = request.clone();
            if let Some(object) = config.as_object_mut() {
                object.remove("operation");
                object.remove("requestId");
            }
            let args = gen_danmu_args(&mut config);
            write_record(writer, &json!({
                "requestId": id,
                "type": "result",
                "result": { "args": args, "effectiveConfig": config }
            })).map_err(|error| format!("failed to write response: {error}"))?;
            Ok(false)
        }
        "processDanmuOffset" => {
            let items = request.get("items").and_then(Value::as_array)
                .ok_or_else(|| "processDanmuOffset requires items".to_owned())?;
            let duration = request.get("videoDuration").and_then(Value::as_f64)
                .ok_or_else(|| "processDanmuOffset requires videoDuration".to_owned())?;
            let offset = request.get("startOffset").and_then(Value::as_f64)
                .ok_or_else(|| "processDanmuOffset requires startOffset".to_owned())?;
            let is_p = request.get("isP").and_then(Value::as_bool).unwrap_or(false);
            let result = process_danmu_offset(items, duration, offset, is_p)?;
            write_record(writer, &json!({
                "requestId": id,
                "type": "result",
                "result": { "items": result }
            })).map_err(|error| format!("failed to write response: {error}"))?;
            Ok(false)
        }
        "parseXmlMetadata" => {
            let file = open_xml_input(request)?;
            let metadata = parse_xml_metadata(BufReader::new(file))?;
            write_record(writer, &json!({
                "requestId": id,
                "type": "result",
                "result": metadata.to_json()
            })).map_err(|error| format!("failed to write response: {error}"))?;
            Ok(false)
        }
        "parseXmlStream" => {
            let file = open_xml_input(request)?;
            let parse_raw = request.get("parseRaw").and_then(Value::as_bool).unwrap_or(false);
            let counts = visit_xml_events(BufReader::new(file), parse_raw, |_, _| Ok(()))?;
            write_record(writer, &json!({
                "requestId": id,
                "type": "result",
                "result": { "counts": counts_json(counts) }
            })).map_err(|error| format!("failed to write response: {error}"))?;
            Ok(false)
        }
        "streamXmlEvents" => {
            let file = open_xml_input(request)?;
            let parse_raw = request.get("parseRaw").and_then(Value::as_bool).unwrap_or(false);
            let counts = visit_xml_events(BufReader::new(file), parse_raw, |tag, item| {
                write_record(writer, &json!({
                    "requestId": id,
                    "type": "event",
                    "eventType": tag,
                    "item": item
                })).map_err(|error| format!("failed to write XML event: {error}"))?;
                Ok(())
            })?;
            write_record(writer, &json!({
                "requestId": id,
                "type": "summary",
                "counts": counts_json(counts)
            })).map_err(|error| format!("failed to write XML summary: {error}"))?;
            Ok(false)
        }
        _ => Err(format!("unsupported operation: {operation}")),
    }
}

/// Run a persistent newline-delimited JSON server. Requests are processed
/// sequentially; each output record carries the originating requestId.
pub fn run_server() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut input = stdin.lock();
    let mut output = BufWriter::new(stdout.lock());
    let mut line = Vec::with_capacity(8 * 1024);

    loop {
        line.clear();
        let Some(oversized) = read_request_line(&mut input, &mut line)? else {
            break;
        };
        if oversized {
            write_record(&mut output, &json!({
                "requestId": null,
                "type": "error",
                "error": "request exceeds 8 MiB limit"
            }))?;
            continue;
        }

        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }

        let mut request: Value = match serde_json::from_slice(&line) {
            Ok(value) => value,
            Err(error) => {
                write_record(&mut output, &json!({
                    "requestId": null,
                    "type": "error",
                    "error": format!("invalid JSON request: {error}")
                }))?;
                continue;
            }
        };
        let id = request_id(&request);
        match handle_request(&mut request, &id, &mut output) {
            Ok(true) => break,
            Ok(false) => {}
            Err(error) => {
                write_record(&mut output, &json!({
                    "requestId": id,
                    "type": "error",
                    "error": error
                }))?;
            }
        }
    }

    Ok(())
}
