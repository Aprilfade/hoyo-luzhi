import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it, expect } from "vitest";
import { buildConcatFileList, parseMeta, parseParallelBurnProbeOutput, parseParallelBurnAudioProbeOutput, resolveParallelBurnFilterComplexThreads } from "../../src/task/video.js";
import {
  matchDanmaTimestamp,
  matchPlatform,
  matchRoomId,
  matchTitle,
  matchUser,
} from "../../src/task/videoMetadata.js";

describe("resolveParallelBurnFilterComplexThreads", () => {
  it("accepts integer overrides from 1 through 32", () => {
    expect(resolveParallelBurnFilterComplexThreads(1)).toBe(1);
    expect(resolveParallelBurnFilterComplexThreads(2)).toBe(2);
    expect(resolveParallelBurnFilterComplexThreads(32)).toBe(32);
  });

  it("keeps FFmpeg defaults for missing or invalid overrides", () => {
    for (const value of [undefined, 0, -1, 1.5, 33, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveParallelBurnFilterComplexThreads(value)).toBeUndefined();
    }
  });
});

describe("parseParallelBurnProbeOutput", () => {
  it("extracts stream metadata and sorted unique keyframe timestamps", () => {
    const result = parseParallelBurnProbeOutput(
      JSON.stringify({
        streams: [
          { codec_type: "video", start_time: "0.000000" },
          { codec_type: "audio", start_time: "0.021333" },
        ],
        format: { duration: "240.166000" },
        frames: [
          { best_effort_timestamp_time: "6.000000" },
          { best_effort_timestamp_time: "0.000000" },
          { best_effort_timestamp_time: "6.000000" },
          { best_effort_timestamp_time: "12.000000" },
          { best_effort_timestamp_time: "N/A" },
        ],
      }),
    );
    expect(result?.videoMeta.format?.duration).toBe("240.166000");
    expect(result?.videoMeta.streams.map((stream) => stream.codec_type)).toEqual(["video", "audio"]);
    expect(result?.keyframeTimes).toEqual([0, 6, 12]);
  });

  it("returns null for malformed or incomplete ffprobe output", () => {
    expect(parseParallelBurnProbeOutput("{")).toBeNull();
    expect(parseParallelBurnProbeOutput(JSON.stringify({ streams: [], format: {} }))).toBeNull();
    expect(parseParallelBurnProbeOutput(JSON.stringify({ frames: [], format: {} }))).toBeNull();
  });
});

describe("parseParallelBurnAudioProbeOutput", () => {
  it("returns all audio streams from the separate audio-only probe", () => {
    const streams = parseParallelBurnAudioProbeOutput(JSON.stringify({
      streams: [
        { codec_type: "audio", start_time: "0.002000" },
        { codec_type: "audio", start_time: "1.500000" },
      ],
    }));
    expect(streams?.map((stream) => stream.codec_type)).toEqual(["audio", "audio"]);
    expect(streams?.map((stream) => stream.start_time)).toEqual(["0.002000", "1.500000"]);
  });

  it("distinguishes a valid no-audio input from malformed probe output", () => {
    expect(parseParallelBurnAudioProbeOutput(JSON.stringify({ streams: [] }))).toEqual([]);
    expect(parseParallelBurnAudioProbeOutput("{")).toBeNull();
    expect(parseParallelBurnAudioProbeOutput(JSON.stringify({}))).toBeNull();
  });
});

describe("buildConcatFileList", () => {
  it("转义目录名和文件名中的所有单引号，保留 Windows 路径分隔符", () => {
    const file = String.raw`C:\主播's 录播\it's.mp4`;
    expect(buildConcatFileList([file])).toBe(String.raw`file 'C:\主播'\''s 录播\it'\''s.mp4'`);
  });

  it("按输入顺序逐行写入普通路径和带单引号的路径", () => {
    expect(buildConcatFileList(["/videos/part 1.mp4", "/videos/it's.mp4"])).toBe(
      "file '/videos/part 1.mp4'\nfile '/videos/it'\\''s.mp4'",
    );
  });
});

describe("matchDanmaTimestamp", () => {
  it("should return the correct timestamp from a valid string", () => {
    const str = 'start_time="2024-08-20T09:48:07.7164935+08:00"';
    const result = matchDanmaTimestamp(str);
    expect(result).toBe(1724118487); // Expected timestamp
  });

  it("should return the correct timestamp from a string with record_start_time", () => {
    const str = "<video_start_time>2024-11-06T15:14:02.000Z</video_start_time>";
    const result = matchDanmaTimestamp(str);
    expect(result).toBe(1730906042); // Expected timestamp
  });

  it("should return the correct timestamp from a string with video_start_time", () => {
    const str = "2121<video_start_time>2024-07-23T18:26:30+08:00</video_start_time>212";
    const result = matchDanmaTimestamp(str);
    expect(result).toBe(1721730390); // Expected timestamp
  });

  it("should return the correct timestamp from a string with 录制时间", () => {
    const str = "录制时间: 2024-01-18T19:01:47.8252335+08:00";
    const result = matchDanmaTimestamp(str);
    expect(result).toBe(1705575707); // Expected timestamp
  });

  it("should return the correct timestamp from a string with 毫秒时间戳", () => {
    const str = "<video_start_time>1744734385686</video_start_time>";
    const result = matchDanmaTimestamp(str);
    expect(result).toBe(1744734385); // Expected timestamp
  });

  it("should return null if parsed time id unvalid", () => {
    const str = "2121<record_start_time>20ewewe</record_start_time>212";
    const result = matchDanmaTimestamp(str);
    expect(result).toBeNull();
  });

  it("should return null if no timestamp is found", () => {
    const str = "no timestamp here";
    const result = matchDanmaTimestamp(str);
    expect(result).toBeNull();
  });
});

describe("matchRoomId", () => {
  it("should return the correct room ID from a valid string", () => {
    const str = '<BililiveRecorderRecordInfo roomid="23141761" shortid="0" ';
    const result = matchRoomId(str);
    expect(result).toBe("23141761"); // Expected room ID
  });

  it("should return the correct room ID from a string with extra characters", () => {
    const str = "1<room_id>22747736</room_id>1";
    const result = matchRoomId(str);
    expect(result).toBe("22747736"); // Expected room ID
  });

  it("should return null if no room ID is found", () => {
    const str = "no room ID here";
    const result = matchRoomId(str);
    expect(result).toBeNull();
  });
});

describe("matchTitle", () => {
  it("should return the correct title from a valid string", () => {
    const str = '1 title="Live Stream Title" 1';
    const result = matchTitle(str);
    expect(result).toBe("Live Stream Title"); // Expected title
  });

  it("should return the correct title from a string 直播标题 regex", () => {
    const str = "直播标题: 精通人性女讲师上线";
    const result = matchTitle(str);
    expect(result).toBe("精通人性女讲师上线"); // Expected title
  });

  it("should return the correct title from a string with room_title regex", () => {
    const str = "1<room_title>新游戏 恋爱单选题 直播</room_title>1";
    const result = matchTitle(str);
    expect(result).toBe("新游戏 恋爱单选题 直播"); // Expected title
  });

  it("should return null if no title is found", () => {
    const str = "no title here";
    const result = matchTitle(str);
    expect(result).toBeNull();
  });
});

describe("matchUser", () => {
  it("should return the correct user from a valid string", () => {
    const str = '12 name="username" 12';
    const result = matchUser(str);
    expect(result).toBe("username"); // Expected user
  });

  it("should return the correct user from a string with user_name regex", () => {
    const str = "1<user_name>不死鸟总监</user_name>1";
    const result = matchUser(str);
    expect(result).toBe("不死鸟总监"); // Expected user
  });
  it("should return the correct user from a string with user_name regex", () => {
    const str = "1<user_name>不死鸟总监</user_name>1";
    const result = matchUser(str);
    expect(result).toBe("不死鸟总监"); // Expected user
  });

  it("should return the correct user from a string with 主播名 regex", () => {
    const str = "主播名: 棋手战鹰";
    const result = matchUser(str);
    expect(result).toBe("棋手战鹰"); // Expected user
  });

  it("should return null if no user is found", () => {
    const str = "no user here";
    const result = matchUser(str);
    expect(result).toBeNull();
  });
});


describe("matchPlatform", () => {
  it("识别 BililiveRecorder 录制信息标记", () => {
    expect(matchPlatform("<BililiveRecorderRecordInfo/>")).toBe("Bilibili");
  });

  it("将平台标签统一转换为小写", () => {
    expect(matchPlatform("<platform>TWITCH</platform>")).toBe("twitch");
  });

  it("缺少平台标记时返回 unknown", () => {
    expect(matchPlatform("<i></i>")).toBe("unknown");
  });
});


describe("metadata fallback values inside XML comments", () => {
  it("does not include closing XML tags in OneLiveRec fallback values", () => {
    const content = [
      "<i><comment>",
      "录制时间: 2024-11-06T15:14:02.000Z",
      "直播标题: Fixture title",
      "主播名: fixture-host",
      "channel: 987</comment></i>",
    ].join("\n");

    expect(matchDanmaTimestamp(content)).toBe(1730906042);
    expect(matchTitle(content)).toBe("Fixture title");
    expect(matchUser(content)).toBe("fixture-host");
    expect(matchRoomId(content)).toBe("987");
  });
});


describe("parseMeta file integration", () => {
  it("extracts clean OneLiveRec values from XML-wrapped comment metadata", async () => {
    const directory = await mkdtemp(join(tmpdir(), "biliLive-parse-meta-"));
    const danmaFilePath = join(directory, "metadata.xml");
    try {
      await writeFile(
        danmaFilePath,
        [
          "<i><comment>",
          "录制时间: 2024-11-06T15:14:02.000Z",
          "直播标题: Fixture title",
          "主播名: fixture-host",
          "channel: 987</comment></i>",
        ].join("\n"),
        "utf8",
      );

      await expect(parseMeta({ danmaFilePath })).resolves.toMatchObject({
        startTimestamp: 1730906042,
        roomId: "987",
        title: "Fixture title",
        username: "fixture-host",
        platform: "unknown",
        duration: 0,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
