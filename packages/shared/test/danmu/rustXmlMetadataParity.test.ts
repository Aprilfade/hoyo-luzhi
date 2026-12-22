import { readFileSync } from "node:fs";

import { XMLParser } from "fast-xml-parser";
import { describe, expect, it } from "vitest";

import {
  matchDanmaTimestamp,
  matchPlatform,
  matchRoomId,
  matchTitle,
  matchUser,
} from "../../src/task/video.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/danmu-xml-metadata.json", import.meta.url), "utf8"),
) as {
  xml: string;
  expected: {
    startTimestamp: number;
    roomId: string;
    title: string;
    username: string;
    platform: string;
    BililiveRecorderVersion: string;
  };
};

describe("Rust recorder metadata shared compatibility fixture", () => {
  it("matches the legacy TypeScript metadata extraction contract", () => {
    const parsed = new XMLParser({ ignoreAttributes: false }).parse(fixture.xml);
    const recorderVersion =
      parsed.i?.BililiveRecorder?.["@_version"] ??
      parsed.i?.BililiveRecorder?.version ??
      parsed.i?.BililiveRecorderVersion ??
      parsed.i?.metadata?.BililiveRecorderVersion;

    expect({
      startTimestamp: matchDanmaTimestamp(fixture.xml),
      roomId: matchRoomId(fixture.xml),
      title: matchTitle(fixture.xml),
      username: matchUser(fixture.xml),
      platform: matchPlatform(fixture.xml),
      BililiveRecorderVersion: recorderVersion,
    }).toEqual(fixture.expected);
  });

  it("documents legacy source priority regardless of XML element order", () => {
    const xml = [
      "<i><metadata>",
      "<record_start_time>1730000000123</record_start_time>",
      "<room_id>child-room</room_id>",
      "<room_title>child-title</room_title>",
      "<user_name>child-user</user_name>",
      "</metadata>",
      '<BililiveRecorderRecordInfo start_time="2024-08-20T09:48:07.7164935+08:00" roomid="attr-room" title="attr-title" name="attr-user"/>',
      "</i>",
    ].join("");

    expect(matchDanmaTimestamp(xml)).toBe(1724118487);
    expect(matchRoomId(xml)).toBe("attr-room");
    expect(matchTitle(xml)).toBe("attr-title");
    expect(matchUser(xml)).toBe("child-user");
  });

  it("preserves legacy platform detection precedence", () => {
    expect(matchPlatform('<i><BililiveRecorder version="2.1.0"/></i>')).toBe("unknown");
    expect(
      matchPlatform("<i><platform>twitch</platform><BililiveRecorderRecordInfo/></i>"),
    ).toBe("Bilibili");
  });

  it("preserves the legacy plain-text video comment aliases", () => {
    const content = [
      "录制时间: 2024-11-06T15:14:02.000Z",
      "直播标题: Evening stream",
      "主播名: live-user",
      "channel: 789",
    ].join("\n");

    expect(matchDanmaTimestamp(content)).toBe(1730906042);
    expect(matchTitle(content)).toBe("Evening stream");
    expect(matchUser(content)).toBe("live-user");
    expect(matchRoomId(content)).toBe("789");
  });
});
