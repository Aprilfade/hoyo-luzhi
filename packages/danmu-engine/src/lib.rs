use serde_json::{Map, Number, Value};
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
        Value::Number(value) => value.to_string(),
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
    if let Some(number) = Number::from_i64(value as i64) {
        object.insert(key.to_owned(), Value::Number(number));
    }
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

/// Generate the legacy DanmakuFactory CLI arguments from a DanmuConfig JSON
/// object. Unknown keys and filterFunction remain intentionally ignored.
pub fn gen_danmu_args(config: &mut Value) -> Vec<String> {
    if !config.is_object() {
        return Vec::new();
    }

    if config.get("fontSizeResponsive").and_then(Value::as_bool) == Some(true) {
        let params = config.get("fontSizeResponsiveParams").and_then(Value::as_array);
        let height = config.get("resolution").and_then(Value::as_array)
            .and_then(|resolution| resolution.get(1)).and_then(Value::as_f64);
        if let (Some(params), Some(height)) = (params, height) {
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
