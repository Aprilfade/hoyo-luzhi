use bililive_danmu_engine::visit_xml_events;
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Cursor;

const FIXTURE: &str = include_str!("../../shared/test/fixtures/danmu-xml-stream.json");

fn parse_fixture(parse_raw: bool) -> BTreeMap<String, Vec<Value>> {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let xml = fixture["xml"].as_str().unwrap();
    let mut events = BTreeMap::<String, Vec<Value>>::new();
    visit_xml_events(Cursor::new(xml.as_bytes()), parse_raw, |tag, item| {
        let key = if tag == "d" { "danmu" } else { tag };\n        events.entry(key.to_owned()).or_default().push(item);
        Ok(())
    }).unwrap();
    events
}

fn expected_events(key: &str) -> BTreeMap<String, Vec<Value>> {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let expected = fixture.get(key).unwrap().as_object().unwrap();
    expected.iter().map(|(tag, items)| {
        (tag.clone(), items.as_array().unwrap().clone())
    }).collect()
}

#[test]
fn streaming_parser_matches_shared_typescript_fixture_without_raw() {
    assert_eq!(parse_fixture(false), expected_events("expected"));
}

#[test]
fn streaming_parser_matches_shared_typescript_fixture_with_raw() {
    assert_eq!(parse_fixture(true), expected_events("expectedWithRaw"));
}
