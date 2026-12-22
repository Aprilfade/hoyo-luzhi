use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::{json, Value};
use std::io::BufRead;

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct XmlMetadata {
    pub start_timestamp: Option<i64>,
    pub room_id: Option<String>,
    pub title: Option<String>,
    pub username: Option<String>,
    pub platform: Option<String>,
    pub bililive_recorder_version: Option<String>,
}

impl XmlMetadata {
    pub fn to_json(&self) -> Value {
        json!({
            "startTimestamp": self.start_timestamp,
            "roomId": self.room_id,
            "title": self.title,
            "username": self.username,
            "platform": self.platform,
            "BililiveRecorderVersion": self.bililive_recorder_version
        })
    }
}

fn parse_timestamp(value: &str) -> Option<i64> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return value
            .parse::<i64>()
            .ok()
            .map(|milliseconds| milliseconds / 1000)
            .filter(|seconds| *seconds != 0);
    }
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|timestamp| timestamp.timestamp())
        .filter(|seconds| *seconds != 0)
}

fn append_legacy_text(buffer: &mut String, value: &str) {
    const LEGACY_MARKERS: [&str; 7] = [
        "录制时间: ", "start_time: ", "直播标题: ", "title: ",
        "主播名: ", "user_name: ", "channel: ",
    ];
    if LEGACY_MARKERS.iter().any(|marker| value.contains(marker)) || !buffer.is_empty() {
        let remaining = (16 * 1024usize).saturating_sub(buffer.len());
        if remaining > 0 {
            let end = value
                .char_indices()
                .map(|(index, character)| index + character.len_utf8())
                .take_while(|end| *end <= remaining)
                .last()
                .unwrap_or(0);
            buffer.push_str(&value[..end]);
            buffer.push('\n');
        }
    }
}

fn set_first(target: &mut Option<String>, value: String) {
    if target.is_none() && !value.is_empty() {
        *target = Some(value);
    }
}

fn set_prioritized<T>(
    target: &mut Option<T>,
    current_priority: &mut usize,
    value: Option<T>,
    priority: usize,
) {
    if priority < *current_priority {
        if let Some(value) = value {
            *target = Some(value);
            *current_priority = priority;
        }
    }
}

fn set_prioritized_string(
    target: &mut Option<String>,
    current_priority: &mut usize,
    value: String,
    priority: usize,
) {
    if !value.is_empty() && priority < *current_priority {
        *target = Some(value);
        *current_priority = priority;
    }
}

fn set_prioritized_timestamp(
    target: &mut Option<i64>,
    current_priority: &mut usize,
    value: String,
    priority: usize,
) {
    set_prioritized(target, current_priority, parse_timestamp(&value), priority);
}

fn decode_attributes(
    element: &quick_xml::events::BytesStart<'_>,
) -> Result<Vec<(String, String)>, String> {
    element.attributes().map(|attribute| {
        let attribute = attribute.map_err(|error| format!("invalid XML attribute: {error}"))?;
        let key = String::from_utf8_lossy(attribute.key.as_ref()).into_owned();
        // The legacy TypeScript metadata matchers operate on the raw XML text.
        // Keep entity references encoded here rather than silently changing values.
        let value = String::from_utf8_lossy(attribute.value.as_ref()).into_owned();
        Ok((key, value))
    }).collect()
}

/// Extract recorder metadata without materializing the XML document.
///
/// Field aliases and timestamp precedence mirror the existing TypeScript
/// matchers: start_time / record_start_time / video_start_time, roomid /
/// room_id / channel, title / room_title, and name / user_name.
pub fn parse_xml_metadata<R: BufRead>(input: R) -> Result<XmlMetadata, String> {
    let mut reader = Reader::from_reader(input);
    reader.config_mut().trim_text(false);
    reader.config_mut().check_end_names = true;
    let mut text_content = String::new();
    let mut buffer = Vec::with_capacity(8 * 1024);
    let mut result = XmlMetadata::default();
    let mut content_seen = false;
    let mut timestamp_priority = usize::MAX;
    let mut room_id_priority = usize::MAX;
    let mut title_priority = usize::MAX;
    let mut username_priority = usize::MAX;
    let mut active_text: Option<(String, String)> = None;

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element)) => {
                content_seen = true;
                let tag = String::from_utf8_lossy(element.name().as_ref()).into_owned();
                if tag == "BililiveRecorderRecordInfo" {
                    result.platform = Some("Bilibili".to_owned());
                }
                for (key, value) in decode_attributes(&element)? {
                    match key.as_str() {
                        "start_time" => set_prioritized_timestamp(&mut result.start_timestamp, &mut timestamp_priority, value, 0),
                        "roomid" => set_prioritized_string(&mut result.room_id, &mut room_id_priority, value, 0),
                        "title" => set_prioritized_string(&mut result.title, &mut title_priority, value, 0),
                        "name" => set_prioritized_string(&mut result.username, &mut username_priority, value, 1),
                        "version" if tag == "BililiveRecorder" => {
                            set_first(&mut result.bililive_recorder_version, value)
                        }
                        _ => {}
                    }
                }
                if tag == "BililiveRecorder" && result.bililive_recorder_version.is_none() {
                    // Some recorder versions are represented as a child <version>.
                    active_text = Some((tag, String::new()));
                } else if ["record_start_time", "video_start_time", "room_id", "room_title",
                    "user_name", "platform", "BililiveRecorderVersion", "version"]
                    .contains(&tag.as_str()) {
                    active_text = Some((tag, String::new()));
                }
            }
            Ok(Event::Empty(element)) => {
                content_seen = true;
                let tag = String::from_utf8_lossy(element.name().as_ref()).into_owned();
                if tag == "BililiveRecorderRecordInfo" {
                    result.platform = Some("Bilibili".to_owned());
                }
                for (key, value) in decode_attributes(&element)? {
                    match key.as_str() {
                        "start_time" => set_prioritized_timestamp(&mut result.start_timestamp, &mut timestamp_priority, value, 0),
                        "roomid" => set_prioritized_string(&mut result.room_id, &mut room_id_priority, value, 0),
                        "title" => set_prioritized_string(&mut result.title, &mut title_priority, value, 0),
                        "name" => set_prioritized_string(&mut result.username, &mut username_priority, value, 1),
                        "version" if tag == "BililiveRecorder" => {
                            set_first(&mut result.bililive_recorder_version, value)
                        }
                        _ => {}
                    }
                }
            }
            Ok(Event::Text(text)) => {
                // Match the legacy regex-based metadata extraction: entity references remain encoded.
                let decoded = String::from_utf8_lossy(text.as_ref());
                let value = decoded.trim();
                if !value.is_empty() {
                    content_seen = true;
                    append_legacy_text(&mut text_content, value);
                    if let Some((_, accumulated)) = active_text.as_mut() {
                        if !accumulated.is_empty() {
                            accumulated.push(' ');
                        }
                        accumulated.push_str(value);
                    }
                }
            }
            Ok(Event::CData(text)) => {
                let decoded = text.decode()
                    .map_err(|error| format!("invalid XML CDATA: {error}"))?;
                let value = decoded.trim();
                if !value.is_empty() {
                    content_seen = true;
                    append_legacy_text(&mut text_content, value);
                    if let Some((_, accumulated)) = active_text.as_mut() {
                        if !accumulated.is_empty() {
                            accumulated.push(' ');
                        }
                        accumulated.push_str(value);
                    }
                }
            }
            Ok(Event::End(element)) => {
                let tag = String::from_utf8_lossy(element.name().as_ref()).into_owned();
                if let Some((active_tag, value)) = active_text.take() {
                    if active_tag == tag {
                        match tag.as_str() {
                            "record_start_time" => set_prioritized_timestamp(&mut result.start_timestamp, &mut timestamp_priority, value, 1),
                            "video_start_time" => set_prioritized_timestamp(&mut result.start_timestamp, &mut timestamp_priority, value, 2),
                            "room_id" => set_prioritized_string(&mut result.room_id, &mut room_id_priority, value, 1),
                            "room_title" => set_prioritized_string(&mut result.title, &mut title_priority, value, 1),
                            "user_name" => set_prioritized_string(&mut result.username, &mut username_priority, value, 0),
                            "platform" => {
                                if result.platform.is_none() && !value.is_empty() {
                                    result.platform = Some(value.to_lowercase());
                                }
                            }
                            "BililiveRecorderVersion" | "version" => {
                                set_first(&mut result.bililive_recorder_version, value)
                            }
                            "BililiveRecorder" => {
                                if let Some(version) = value.split_whitespace().next() {
                                    set_first(&mut result.bililive_recorder_version, version.to_owned());
                                }
                            }
                            _ => {}
                        }
                    } else {
                        active_text = Some((active_tag, value));
                    }
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => return Err(format!("invalid XML: {error}")),
        }
        buffer.clear();
    }

    // Preserve the legacy video-comment / OneLiveRec text fallbacks.
    for line in text_content.lines().map(str::trim) {
        if let Some(value) = line.strip_prefix("录制时间: ") {
            set_prioritized_timestamp(&mut result.start_timestamp, &mut timestamp_priority, value.to_owned(), 3);
        } else if let Some(value) = line.strip_prefix("start_time: ") {
            set_prioritized_timestamp(&mut result.start_timestamp, &mut timestamp_priority, value.to_owned(), 4);
        } else if let Some(value) = line.strip_prefix("直播标题: ") {
            set_prioritized_string(&mut result.title, &mut title_priority, value.to_owned(), 2);
        } else if let Some(value) = line.strip_prefix("title: ") {
            set_prioritized_string(&mut result.title, &mut title_priority, value.to_owned(), 3);
        } else if let Some(value) = line.strip_prefix("主播名: ") {
            set_prioritized_string(&mut result.username, &mut username_priority, value.to_owned(), 2);
        } else if let Some(value) = line.strip_prefix("user_name: ") {
            set_prioritized_string(&mut result.username, &mut username_priority, value.to_owned(), 3);
        } else if let Some(value) = line.strip_prefix("channel: ") {
            set_prioritized_string(&mut result.room_id, &mut room_id_priority, value.to_owned(), 2);
        }
    }

    if result.platform.is_none() && content_seen {
        result.platform = Some("unknown".to_owned());
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn reads_bililive_recorder_attributes_and_rfc3339_timestamp() {
        let xml = r#"<i><BililiveRecorderRecordInfo start_time="2024-08-20T09:48:07.7164935+08:00" roomid="123" title="Live &amp; fun" name="主播"/><BililiveRecorder version="2.1.0"/></i>"#;
        let metadata = parse_xml_metadata(Cursor::new(xml.as_bytes())).unwrap();
        assert_eq!(metadata.start_timestamp, Some(1724118487));
        assert_eq!(metadata.room_id.as_deref(), Some("123"));
        assert_eq!(metadata.title.as_deref(), Some("Live &amp; fun"));
        assert_eq!(metadata.username.as_deref(), Some("主播"));
        assert_eq!(metadata.platform.as_deref(), Some("Bilibili"));
        assert_eq!(metadata.bililive_recorder_version.as_deref(), Some("2.1.0"));
    }

    #[test]
    fn reads_blrec_child_elements_and_numeric_millisecond_timestamp() {
        let xml = br#"<i><metadata><record_start_time>1730000000123</record_start_time><room_id>456</room_id><room_title>Test title</room_title><user_name>streamer</user_name><platform>TWITCH</platform></metadata></i>"#;
        let metadata = parse_xml_metadata(Cursor::new(xml)).unwrap();
        assert_eq!(metadata.start_timestamp, Some(1730000000));
        assert_eq!(metadata.room_id.as_deref(), Some("456"));
        assert_eq!(metadata.title.as_deref(), Some("Test title"));
        assert_eq!(metadata.username.as_deref(), Some("streamer"));
        assert_eq!(metadata.platform.as_deref(), Some("twitch"));
    }

    #[test]
    fn zero_timestamp_does_not_block_lower_priority_legacy_fallbacks() {
        let xml = r#"<i><BililiveRecorderRecordInfo start_time="0"/><record_start_time>1730000000123</record_start_time></i>"#;
        let metadata = parse_xml_metadata(Cursor::new(xml.as_bytes())).unwrap();
        assert_eq!(metadata.start_timestamp, Some(1730000000));

        assert_eq!(parse_timestamp("0"), None);
        assert_eq!(parse_timestamp("1970-01-01T00:00:00Z"), None);
    }

    #[test]
    fn preserves_legacy_matcher_precedence_independent_of_xml_order() {
        let xml = r#"<i><metadata><record_start_time>1730000000123</record_start_time><room_id>child-room</room_id><room_title>child-title</room_title><user_name>child-user</user_name></metadata><BililiveRecorderRecordInfo start_time="2024-08-20T09:48:07.7164935+08:00" roomid="attr-room" title="attr-title" name="attr-user"/></i>"#;
        let metadata = parse_xml_metadata(Cursor::new(xml.as_bytes())).unwrap();
        assert_eq!(metadata.start_timestamp, Some(1724118487));
        assert_eq!(metadata.room_id.as_deref(), Some("attr-room"));
        assert_eq!(metadata.title.as_deref(), Some("attr-title"));
        assert_eq!(metadata.username.as_deref(), Some("child-user"));
    }

    #[test]
    fn matches_typescript_platform_detection_precedence() {
        let recorder_version_only =
            parse_xml_metadata(Cursor::new(b"<i><BililiveRecorder version=\"2.1.0\"/></i>"))
                .unwrap();
        assert_eq!(recorder_version_only.platform.as_deref(), Some("unknown"));

        let recorder_info_overrides_platform_element =
            parse_xml_metadata(Cursor::new(
                b"<i><platform>twitch</platform><BililiveRecorderRecordInfo/></i>",
            ))
            .unwrap();
        assert_eq!(
            recorder_info_overrides_platform_element.platform.as_deref(),
            Some("Bilibili")
        );
    }

    #[test]
    fn reads_legacy_video_comment_text_fallbacks() {
        let xml = "<i><comment>录制时间: 2024-11-06T15:14:02.000Z\n直播标题: Evening stream\n主播名: live-user\nchannel: 789</comment></i>";
        let metadata = parse_xml_metadata(Cursor::new(xml.as_bytes())).unwrap();
        assert_eq!(metadata.start_timestamp, Some(1730906042));
        assert_eq!(metadata.title.as_deref(), Some("Evening stream"));
        assert_eq!(metadata.username.as_deref(), Some("live-user"));
        assert_eq!(metadata.room_id.as_deref(), Some("789"));
    }

    #[test]
    fn reads_legacy_video_comment_fallbacks_from_cdata() {
        let xml = "<i><comment><![CDATA[录制时间: 2024-11-06T15:14:02.000Z
直播标题: CDATA stream
主播名: cdata-user
channel: 987]]></comment></i>";
        let metadata = parse_xml_metadata(Cursor::new(xml.as_bytes())).unwrap();
        assert_eq!(metadata.start_timestamp, Some(1730906042));
        assert_eq!(metadata.title.as_deref(), Some("CDATA stream"));
        assert_eq!(metadata.username.as_deref(), Some("cdata-user"));
        assert_eq!(metadata.room_id.as_deref(), Some("987"));
    }

    #[test]
    fn empty_document_metadata_matches_unknown_platform_fallback() {
        let metadata = parse_xml_metadata(Cursor::new(b"<i></i>")).unwrap();
        assert_eq!(metadata.platform.as_deref(), Some("unknown"));
        assert_eq!(metadata.room_id, None);
    }

    #[test]
    fn malformed_xml_is_rejected() {
        assert!(parse_xml_metadata(Cursor::new(b"<i><room_id>broken</i>")).is_err());
    }
}
