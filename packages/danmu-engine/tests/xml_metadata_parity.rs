use bililive_danmu_engine::parse_xml_metadata;
use serde_json::Value;
use std::io::Cursor;

const FIXTURE: &str = include_str!("../../shared/test/fixtures/danmu-xml-metadata.json");

#[test]
fn parses_shared_bililive_recorder_metadata_fixture() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let xml = fixture["xml"].as_str().unwrap();
    let actual = parse_xml_metadata(Cursor::new(xml.as_bytes())).unwrap().to_json();
    assert_eq!(actual, fixture["expected"]);
}
