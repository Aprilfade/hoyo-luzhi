use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::{Map, Value};
use std::io::BufRead;

const EVENT_TAGS: &[&str] = &["d", "sc", "gift", "guard"];

#[derive(Debug, Default, PartialEq, Eq)]
pub struct XmlEventCounts {
    pub danmu: usize,
    pub sc: usize,
    pub gift: usize,
    pub guard: usize,
}

impl XmlEventCounts {
    fn increment(&mut self, tag: &str) {
        match tag {
            "d" => self.danmu += 1,
            "sc" => self.sc += 1,
            "gift" => self.gift += 1,
            "guard" => self.guard += 1,
            _ => {}
        }
    }
}

/// Parse recorder XML incrementally and invoke the visitor once per event.
///
/// Unlike the current TypeScript path this does not construct a full XML
/// string or DOM. Callers that need bounded memory should process each item
/// in the visitor instead of collecting the events.
pub fn visit_xml_events<R, F>(
    input: R,
    parse_raw: bool,
    mut visitor: F,
) -> Result<XmlEventCounts, String>
where
    R: BufRead,
    F: FnMut(&str, Value) -> Result<(), String>,
{
    let mut reader = Reader::from_reader(input);
    reader.config_mut().trim_text(false);
    let mut buffer = Vec::with_capacity(16 * 1024);
    let mut active: Option<(String, Map<String, Value>, String, usize)> = None;
    let mut counts = XmlEventCounts::default();

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element)) => {
                let tag = String::from_utf8_lossy(element.name().as_ref()).into_owned();
                if let Some((_, _, _, depth)) = active.as_mut() {
                    *depth += 1;
                } else if EVENT_TAGS.contains(&tag.as_str()) {
                    let mut attributes = Map::new();
                    for attribute in element.attributes() {
                        let attribute = attribute.map_err(|error| format!("invalid XML attribute: {error}"))?;
                        let key = format!("@_{}", String::from_utf8_lossy(attribute.key.as_ref()));
                        if !parse_raw && key == "@_raw" {
                            continue;
                        }
                        let value = attribute.unescape_value()
                            .map_err(|error| format!("invalid XML attribute value: {error}"))?;
                        attributes.insert(key, Value::String(value.into_owned()));
                    }
                    active = Some((tag, attributes, String::new(), 1));
                }
            }
            Ok(Event::Empty(element)) => {
                let tag = String::from_utf8_lossy(element.name().as_ref()).into_owned();
                if EVENT_TAGS.contains(&tag.as_str()) && active.is_none() {
                    let mut item = Map::new();
                    for attribute in element.attributes() {
                        let attribute = attribute.map_err(|error| format!("invalid XML attribute: {error}"))?;
                        let key = format!("@_{}", String::from_utf8_lossy(attribute.key.as_ref()));
                        if !parse_raw && key == "@_raw" {
                            continue;
                        }
                        let value = attribute.unescape_value()
                            .map_err(|error| format!("invalid XML attribute value: {error}"))?;
                        item.insert(key, Value::String(value.into_owned()));
                    }
                    counts.increment(&tag);
                    visitor(&tag, Value::Object(item))?;
                }
            }
            Ok(Event::Text(text)) => {
                if let Some((_, _, content, _)) = active.as_mut() {
                    let decoded = text.unescape()
                        .map_err(|error| format!("invalid XML text: {error}"))?;
                    content.push_str(&decoded);
                }
            }
            Ok(Event::CData(text)) => {
                if let Some((_, _, content, _)) = active.as_mut() {
                    let decoded = text.decode()
                        .map_err(|error| format!("invalid XML CDATA: {error}"))?;
                    content.push_str(&decoded);
                }
            }
            Ok(Event::End(element)) => {
                if let Some((tag, mut attributes, content, depth)) = active.as_mut() {
                    if *depth == 1 {
                        let finished_tag = tag.clone();
                        let mut item = std::mem::take(attributes);
                        let text = std::mem::take(content);
                        if !text.trim().is_empty() {
                            item.insert("#text".to_owned(), Value::String(text.trim().to_owned()));
                        }
                        counts.increment(&finished_tag);
                        visitor(&finished_tag, Value::Object(item))?;
                        active = None;
                    } else {
                        *depth -= 1;
                    }
                }
                let _ = element;
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(error) => return Err(format!("invalid XML: {error}")),
        }
        buffer.clear();
    }

    if active.is_some() {
        return Err("invalid XML: unterminated danmaku event".to_owned());
    }

    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn visits_supported_events_and_decodes_text_incrementally() {
        let xml = br#"<?xml version="1.0"?><i>
          <d p="1.250,1" user="alice" raw="{&quot;ignored&quot;:true}">A &amp; B</d>
          <sc ts="2.5" user="bob"><![CDATA[paid <3]]></sc>
          <gift ts="3" user="carol" giftname="rose" />
          <guard ts="4" user="dave"> </guard>
        </i>"#;
        let mut seen = Vec::new();
        let counts = visit_xml_events(Cursor::new(xml), false, |tag, item| {
            seen.push((tag.to_owned(), item));
            Ok(())
        }).unwrap();

        assert_eq!(counts, XmlEventCounts { danmu: 1, sc: 1, gift: 1, guard: 1 });
        assert_eq!(seen[0].1["@_p"], "1.250,1");
        assert_eq!(seen[0].1["#text"], "A & B");
        assert!(seen[0].1.get("@_raw").is_none());
        assert_eq!(seen[1].1["#text"], "paid <3");
        assert_eq!(seen[2].1["@_giftname"], "rose");
        assert!(seen[2].1.get("#text").is_none());
    }

    #[test]
    fn optionally_preserves_raw_attribute() {
        let xml = br#"<i><d p="1,1" raw="{&quot;coin_type&quot;:&quot;gold&quot;}">x</d></i>"#;
        let mut seen = Vec::new();
        visit_xml_events(Cursor::new(xml), true, |_, item| {
            seen.push(item);
            Ok(())
        }).unwrap();
        assert_eq!(seen[0]["@_raw"], r#"{"coin_type":"gold"}"#);
    }

    #[test]
    fn reports_malformed_xml() {
        let xml = br#"<i><d p="1,1">unfinished</i>"#;
        let error = visit_xml_events(Cursor::new(xml), false, |_, _| Ok(())).unwrap_err();
        assert!(error.contains("invalid XML"));
    }

    #[test]
    fn propagates_visitor_errors() {
        let xml = br#"<i><d p="1,1">x</d></i>"#;
        let error = visit_xml_events(Cursor::new(xml), false, |_, _| Err("stop".to_owned())).unwrap_err();
        assert_eq!(error, "stop");
    }
}
