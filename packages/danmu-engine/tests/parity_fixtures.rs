use bililive_danmu_engine::{gen_danmu_args, get_font_size, process_danmu_offset};
use serde_json::Value;

const FIXTURES: &str = include_str!("../../shared/test/fixtures/danmu-engine-parity.json");

#[test]
fn font_size_matches_shared_typescript_golden_fixtures() {
    let fixtures: Value = serde_json::from_str(FIXTURES).unwrap();
    for case in fixtures["fontSize"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let points: Vec<[f64; 2]> = serde_json::from_value(case["heightMap"].clone()).unwrap();
        let actual = get_font_size(&points, case["currentHeight"].as_f64().unwrap()).unwrap();
        assert_eq!(actual, case["expected"].as_i64().unwrap(), "fixture: {name}");
    }
}

#[test]
fn danmaku_arguments_match_shared_typescript_golden_fixtures() {
    let fixtures: Value = serde_json::from_str(FIXTURES).unwrap();
    for case in fixtures["args"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let mut config = case["config"].clone();
        let actual = gen_danmu_args(&mut config);
        let expected: Vec<String> = serde_json::from_value(case["expected"].clone()).unwrap();
        assert_eq!(actual, expected, "fixture: {name}");
        if let Some(expected_fontsize) = case.get("effectiveFontsize").and_then(Value::as_i64) {
            assert_eq!(config["fontsize"].as_i64(), Some(expected_fontsize), "fixture: {name}");
        }
        if let Some(expected_params) = case.get("effectiveFontSizeResponsiveParams") {
            assert_eq!(&config["fontSizeResponsiveParams"], expected_params, "fixture: {name}");
        }
    }
}

#[test]
fn timestamp_offset_matches_shared_typescript_golden_fixtures() {
    let fixtures: Value = serde_json::from_str(FIXTURES).unwrap();
    for case in fixtures["offset"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let items = case["items"].as_array().unwrap();
        let actual = process_danmu_offset(
            items,
            case["videoDuration"].as_f64().unwrap(),
            case["startOffset"].as_f64().unwrap(),
            case["isP"].as_bool().unwrap(),
        ).unwrap();
        let expected = case["expected"].as_array().unwrap();
        assert_eq!(&actual, expected, "fixture: {name}");
    }
}
