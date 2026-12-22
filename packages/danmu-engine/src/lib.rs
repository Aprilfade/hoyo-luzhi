use serde_json::{Map, Value};
use std::collections::HashSet;

const SUPPORTED_CONFIG_KEYS: &[&str] = &[
    "resolution", "scrolltime", "fixtime", "density", "customDensity", "fontname",
    "fontsize", "opacity100", "outline", "outline-blur", "outline-opacity-percentage",
    "shadow", "displayarea", "scrollarea", "bold", "showusernames", "saveblocked",
    "showmsgbox", "msgboxsize", "msgboxpos", "msgboxfontsize", "msgboxduration",
    "giftminprice", "blockmode", "statmode", "resolutionResponsive", "blacklist",
    "filterFunction", "blacklist-regex", "line-spacing", "top-margin", "bottom-margin",
    "timeshift", "fontSizeResponsiveParams", "fontSizeResponsive",
];

fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => {
            if let Some(integer) = value.as_i64() {
                integer.to_string()
            } else if let Some(integer) = value.as_u64() {
                integer.to_string()
            } else if let Some(number) = value.as_f64() {
                if number == 0.0 {
                    "0".to_owned()
                } else if number.fract() == 0.0 && number.abs() < 1e21 {
                    format!("{number:.0}")
                } else {
                    value.to_string()
                }
            } else {
                value.to_string()
            }
        },
        Value::String(value) => value.clone(),
        Value::Array(values) => values.iter().map(|item| {
            if item.is_null() { String::new() } else { js_string(item) }
        }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

fn number_at(value: Option<&Value>) -> Option<f64> {
    value.and_then(|v| match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse::<f64>().ok(),
        _ => None,
    })
}

fn set_number(object: &mut Map<String, Value>, key: &str, value: f64) {
    object.insert(key.to_owned(), Value::from(value as i64));
}

/// Match the existing TypeScript getFontSize behavior, including its 0.03
/// extrapolation slope and ceil rounding. The input is not mutated.
pub fn get_font_size(height_map: &[[f64; 2]], current_height: f64) -> Result<i64, String> {
    if height_map.is_empty() {
        return Err("heightMap is empty".to_owned());
    }
    let mut points = height_map.to_vec();
    points.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let slope = 0.03;

    let size = if current_height <= points[0][0] {
        points[0][1] + (current_height - points[0][0]) * slope
    } else if let Some(pair) = points.windows(2).find(|pair| {
        current_height >= pair[0][0] && current_height <= pair[1][0]
    }) {
        let [h1, s1] = pair[0];
        let [h2, s2] = pair[1];
        s1 + (s2 - s1) * ((current_height - h1) / (h2 - h1))
    } else {
        let [height, size] = points[points.len() - 1];
        size + (current_height - height) * slope
    };
    Ok(size.ceil() as i64)
}

fn array_join(value: &Value, separator: &str) -> Option<String> {
    value.as_array().map(|items| items.iter().map(|item| {
        if item.is_null() { String::new() } else { js_string(item) }
    }).collect::<Vec<_>>().join(separator))
}


fn parse_float_prefix(input: &str) -> Option<f64> {
    let trimmed = input.trim_start();
    let bytes = trimmed.as_bytes();
    let mut end = 0usize;
    if bytes.first().is_some_and(|b| *b == b'+' || *b == b'-') { end += 1; }
    let mut digits = 0usize;
    while bytes.get(end).is_some_and(u8::is_ascii_digit) { end += 1; digits += 1; }
    if bytes.get(end) == Some(&b'.') {
        end += 1;
        while bytes.get(end).is_some_and(u8::is_ascii_digit) { end += 1; digits += 1; }
    }
    if digits == 0 { return None; }
    let exponent_start = end;
    if bytes.get(end).is_some_and(|b| *b == b'e' || *b == b'E') {
        end += 1;
        if bytes.get(end).is_some_and(|b| *b == b'+' || *b == b'-') { end += 1; }
        let exponent_digits = end;
        while bytes.get(end).is_some_and(u8::is_ascii_digit) { end += 1; }
        if end == exponent_digits { end = exponent_start; }
    }
    trimmed[..end].parse::<f64>().ok()
}

/// Filter events after the source video duration and shift their timestamps.
/// Mirrors the existing TypeScript processDanmuOffset helper.
pub fn process_danmu_offset(
    items: &[Value],
    video_duration: f64,
    start_offset: f64,
    is_p: bool,
) -> Result<Vec<Value>, String> {
    let mut result = Vec::with_capacity(items.len());
    for item in items {
        let object = item.as_object().ok_or_else(|| "danmu item must be an object".to_owned())?;
        let key = if is_p { "@_p" } else { "@_ts" };
        let raw_value = object.get(key);
        // Match the legacy TypeScript helper: a missing @_ts parses as NaN
        // and is filtered out; a missing/non-string @_p throws at .split().
        let Some(raw_value) = raw_value else {
            if is_p {
                return Err(format!("danmu item missing string field {key}"));
            }
            continue;
        };
        let raw = match raw_value {
            Value::String(value) => value.clone(),
            Value::Number(value) if !is_p => value.to_string(),
            _ => {
                if is_p {
                    return Err(format!("danmu item missing string field {key}"));
                }
                continue;
            }
        };
        let time = if is_p {
            raw.split(',').next().and_then(parse_float_prefix)
        } else {
            parse_float_prefix(&raw)
        };
        let Some(time) = time.filter(|time| *time <= video_duration) else { continue; };

        let mut updated = object.clone();
        if is_p {
            let mut parts: Vec<&str> = raw.split(',').collect();
            parts[0] = "";
            let shifted = format!("{:.3}", time + start_offset);
            let mut value = shifted;
            for part in parts.iter().skip(1) {
                value.push(',');
                value.push_str(part);
            }
            updated.insert(key.to_owned(), Value::String(value));
        } else {
            updated.insert(key.to_owned(), Value::String(format!("{:.3}", time + start_offset)));
        }
        result.push(Value::Object(updated));
    }
    Ok(result)
}

/// Generate the legacy DanmakuFactory CLI arguments from a DanmuConfig JSON
/// object. Unknown keys and filterFunction remain intentionally ignored.
pub fn gen_danmu_args(config: &mut Value) -> Vec<String> {
    if !config.is_object() {
        return Vec::new();
    }

    if config.get("fontSizeResponsive").and_then(Value::as_bool) == Some(true) {
        let height = config.get("resolution").and_then(Value::as_array)
            .and_then(|resolution| resolution.get(1)).and_then(Value::as_f64);
        if let (Some(height), Some(params)) = (
            height,
            config.get_mut("fontSizeResponsiveParams").and_then(Value::as_array_mut),
        ) {
            // The TypeScript implementation sorts fontSizeResponsiveParams in
            // place before calculating. Preserve that observable mutation.
            params.sort_by(|left, right| {
                let left_height = left.as_array()
                    .and_then(|pair| pair.first())
                    .and_then(Value::as_f64)
                    .unwrap_or(f64::NAN);
                let right_height = right.as_array()
                    .and_then(|pair| pair.first())
                    .and_then(Value::as_f64)
                    .unwrap_or(f64::NAN);
                left_height.total_cmp(&right_height)
            });
            let points: Vec<[f64; 2]> = params.iter().filter_map(|point| {
                let pair = point.as_array()?;
                Some([pair.first()?.as_f64()?, pair.get(1)?.as_f64()?])
            }).collect();
            if let Ok(font_size) = get_font_size(&points, height) {
                if let Some(object) = config.as_object_mut() {
                    set_number(object, "fontsize", font_size as f64);
                }
            }
        }
    }

    let supported: HashSet<&str> = SUPPORTED_CONFIG_KEYS.iter().copied().collect();
    let entries: Vec<(String, Value)> = config.as_object().unwrap().iter()
        .map(|(key, value)| (key.clone(), value.clone())).collect();
    let mut args = Vec::new();

    for (key, value) in entries {
        if !supported.contains(key.as_str()) || key == "filterFunction" {
            continue;
        }
        let arg = match key.as_str() {
            "resolution" | "msgboxsize" | "msgboxpos" => array_join(&value, "x")
                .map(|v| format!("--{key} {v}")),
            "blockmode" => array_join(&value, "-").map(|v| {
                if v.is_empty() { format!("--{key} null") } else { format!("--{key} {v}") }
            }),
            "statmode" => array_join(&value, "-").and_then(|v| {
                if v.is_empty() { None } else { Some(format!("--{key} {v}")) }
            }),
            "fontname" => Some(format!("--{key} \"{}\"", js_string(&value))),
            "resolutionResponsive" | "customDensity" | "opacity" | "giftmergetolerance"
            | "fontSizeResponsive" | "fontSizeResponsiveParams" => None,
            "blacklist" => {
                if value.is_null() || js_string(&value).is_empty() { None }
                else { Some(format!("--{key} {}", js_string(&value))) }
            }
            "density" => {
                if value.as_i64() == Some(-2) {
                    Some(format!("--density {}", config.get("customDensity").map(js_string).unwrap_or_default()))
                } else { Some(format!("--{key} {}", js_string(&value))) }
            }
            "opacity100" => number_at(Some(&value)).map(|v| format!("--opacity {:.0}", (v / 100.0 * 255.0).round())),
            "outline-opacity-percentage" => number_at(Some(&value)).map(|v| {
                format!("--outline-opacity {:.0}", (v / 100.0 * 255.0).round())
            }),
            _ => Some(format!("--{key} {}", js_string(&value))),
        };
        if let Some(arg) = arg { args.push(arg); }
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;


    #[test]
    fn shifts_and_filters_normal_danmaku_without_mutating_input() {
        let items: Vec<Value> = serde_json::from_str(r#"[
            {"@_p":"10.5,1,25,16777215,1745081775235,0,123456,123456,0","@_user":"u1"},
            {"@_p":"35.2,1,25,16777215,0,0,123456,0","@_user":"u2"}
        ]"#).unwrap();
        let result = process_danmu_offset(&items, 30.0, 60.0, true).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["@_p"], "70.500,1,25,16777215,1745081775235,0,123456,123456,0");
        assert_eq!(items[0]["@_p"], "10.5,1,25,16777215,1745081775235,0,123456,123456,0");
    }

    #[test]
    fn shifts_other_event_types_and_keeps_duration_boundary() {
        let items: Vec<Value> = serde_json::from_str(r#"[
            {"@_ts":"5.2","@_user":"u1"},
            {"@_ts":"20.0","@_user":"u2"},
            {"@_ts":"20.1","@_user":"u3"}
        ]"#).unwrap();
        let result = process_danmu_offset(&items, 20.0, 10.0, false).unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0]["@_ts"], "15.200");
        assert_eq!(result[1]["@_ts"], "30.000");
    }

    #[test]
    fn empty_input_returns_empty_output() {
        assert!(process_danmu_offset(&[], 30.0, 10.0, true).unwrap().is_empty());
        assert!(process_danmu_offset(&[], 30.0, 10.0, false).unwrap().is_empty());
    }

    #[test]
    fn invalid_timestamps_are_dropped_like_parse_float_nan_comparison() {
        let items: Vec<Value> = serde_json::from_str(r#"[
            {"@_ts":"not-a-time","@_user":"u1"},
            {"@_ts":"12.5seconds","@_user":"u2"}
        ]"#).unwrap();
        let result = process_danmu_offset(&items, 20.0, 1.0, false).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0]["@_ts"], "13.500");
    }

    #[test]
    fn missing_other_event_timestamp_is_filtered_like_typescript_nan() {
        let items: Vec<Value> = serde_json::from_str(r#"[{"@_user":"u1"}]"#).unwrap();
        assert!(process_danmu_offset(&items, 20.0, 1.0, false).unwrap().is_empty());
    }

    #[test]
    fn missing_regular_danmaku_timestamp_returns_error_like_split_on_undefined() {
        let items: Vec<Value> = serde_json::from_str(r#"[{"@_user":"u1"}]"#).unwrap();
        assert_eq!(
            process_danmu_offset(&items, 20.0, 1.0, true).unwrap_err(),
            "danmu item missing string field @_p"
        );
    }

    #[test]
    fn font_size_matches_typescript_interpolation_and_extrapolation() {
        assert_eq!(get_font_size(&[[1080.0, 40.0], [1660.0, 50.0]], 1440.0).unwrap(), 47);
        assert_eq!(get_font_size(&[[100.0, 10.0], [200.0, 20.0], [300.0, 30.0]], 50.0).unwrap(), 9);
        assert_eq!(get_font_size(&[[1080.0, 40.0], [1660.0, 50.0], [1920.0, 60.0]], 2440.0).unwrap(), 76);
        assert_eq!(get_font_size(&[[100.0, 10.0]], 150.0).unwrap(), 12);
    }

    #[test]
    fn empty_font_size_map_returns_legacy_error() {
        assert_eq!(get_font_size(&[], 100.0).unwrap_err(), "heightMap is empty");
    }

    #[test]
    fn generates_legacy_arguments_in_input_order() {
        let mut config: Value = serde_json::from_str(r#"{
            "resolution":[1920,1080],"msgboxsize":[400,200],"msgboxpos":[100,100],
            "blockmode":["R2L","L2R"],"statmode":["TABLE","HISTOGRAM"],
            "fontname":"Arial","blacklist":"","showusernames":true,"saveblocked":true
        }"#).unwrap();
        assert_eq!(gen_danmu_args(&mut config), vec![
            "--resolution 1920x1080", "--msgboxsize 400x200", "--msgboxpos 100x100",
            "--blockmode R2L-L2R", "--statmode TABLE-HISTOGRAM", "--fontname \"Arial\"",
            "--showusernames true", "--saveblocked true"
        ]);
    }

    #[test]
    fn converts_opacity_and_custom_density() {
        let mut config: Value = serde_json::from_str(r#"{
            "density":-2,"customDensity":50,"opacity100":100,"outline-opacity-percentage":60
        }"#).unwrap();
        assert_eq!(gen_danmu_args(&mut config), vec![
            "--density 50", "--opacity 255", "--outline-opacity 153"
        ]);
    }

    #[test]
    fn responsive_font_size_updates_effective_fontsize() {
        let mut config: Value = serde_json::from_str(r#"{
            "resolution":[1920,1440],"fontSizeResponsive":true,
            "fontSizeResponsiveParams":[[1080,40],[1660,50]],"fontsize":40
        }"#).unwrap();
        let args = gen_danmu_args(&mut config);
        assert_eq!(config["fontsize"].as_f64(), Some(47.0));
        assert!(args.contains(&"--fontsize 47".to_owned()));
    }

    #[test]
    fn ignores_unknown_and_custom_function_fields() {
        let mut config: Value = serde_json::from_str(r#"{
            "resolution":[1920,1080],"unknownField":"ignored","filterFunction":"return true"
        }"#).unwrap();
        assert_eq!(gen_danmu_args(&mut config), vec!["--resolution 1920x1080"]);
    }
}


pub mod xml_stream;
pub use xml_stream::{visit_xml_events, XmlEventCounts};

pub mod xml_metadata;
pub use xml_metadata::{parse_xml_metadata, XmlMetadata};
