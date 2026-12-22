use bililive_danmu_engine::visit_xml_events;
use serde_json::{json, Value};
use std::io::Cursor;

const XML_FIXTURE: &str = include_str!("../../shared/test/fixtures/danmu-xml-stream.json");

fn parse_fixture(parse_raw: bool) -> (Value, bililive_danmu_engine::XmlEventCounts) {
    let fixture: Value = serde_json::from_str(XML_FIXTURE).expect("parse shared XML fixture");
    let xml = fixture["xml"].as_str().expect("fixture XML string");
    let mut events = json!({
        "danmu": [],
        "sc": [],
        "gift": [],
        "guard": []
    });

    let counts = visit_xml_events(Cursor::new(xml.as_bytes()), parse_raw, |tag, item| {
        let key = match tag {
            "d" => "danmu",
            "sc" => "sc",
            "gift" => "gift",
            "guard" => "guard",
            other => return Err(format!("unexpected event type: {other}")),
        };
        events[key]
            .as_array_mut()
            .expect("event collection")
            .push(item);
        Ok(())
    })
    .expect("parse shared XML fixture");

    (events, counts)
}

#[test]
fn rust_visitor_matches_shared_typescript_golden_fixture_without_raw() {
    let fixture: Value = serde_json::from_str(XML_FIXTURE).unwrap();
    let (actual, counts) = parse_fixture(false);

    assert_eq!(actual, fixture["expected"]);
    assert_eq!(counts.danmu, 1);
    assert_eq!(counts.sc, 1);
    assert_eq!(counts.gift, 1);
    assert_eq!(counts.guard, 1);
}

#[test]
fn rust_visitor_matches_shared_typescript_golden_fixture_with_raw() {
    let fixture: Value = serde_json::from_str(XML_FIXTURE).unwrap();
    let (actual, counts) = parse_fixture(true);

    assert_eq!(actual, fixture["expectedWithRaw"]);
    assert_eq!(counts.danmu, 1);
    assert_eq!(counts.sc, 1);
    assert_eq!(counts.gift, 1);
    assert_eq!(counts.guard, 1);
}
