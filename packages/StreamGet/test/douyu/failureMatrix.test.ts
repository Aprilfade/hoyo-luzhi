import { beforeEach, describe, expect, it, vi } from "vitest";
import { DouyuParser } from "../../src/douyu/parser.js";
import { ParseError } from "../../src/errors.js";

const { mockGetLiveInfo, mockGetRoomInfo } = vi.hoisted(() => ({
  mockGetLiveInfo: vi.fn(),
  mockGetRoomInfo: vi.fn(),
}));

vi.mock("../../src/http.js", () => ({
  HttpClient: class {},
}));
vi.mock("../../src/douyu/api.js", () => ({
  getLiveInfo: mockGetLiveInfo,
  getRoomInfo: mockGetRoomInfo,
}));

function livingStream(overrides: Record<string, unknown> = {}) {
  return {
    living: true,
    sources: [{ name: "主线路", cdn: "main", isH265: false }],
    streams: [{ name: "原画", rate: 0, highBit: 0, bit: 0, diamondFan: 0 }],
    isSupportRateSwitch: false,
    isOriginalStream: true,
    currentStream: {
      onlyAudio: false,
      source: "main",
      name: "原画",
      rate: 0,
      url: "https://stream.invalid/main.flv",
      ...overrides,
    },
  };
}

describe("Douyu synthetic stream failure matrix", () => {
  beforeEach(() => {
    mockGetLiveInfo.mockReset();
    mockGetRoomInfo.mockReset();
  });

  it("returns no sources for an offline room", async () => {
    mockGetLiveInfo.mockResolvedValueOnce({ living: false });

    await expect(new DouyuParser().getStreams("123")).resolves.toEqual([]);
    expect(mockGetLiveInfo).toHaveBeenCalledOnce();
  });

  it.each([410, 429])("keeps a %i stream failure stable without retry", async (status) => {
    mockGetLiveInfo.mockRejectedValueOnce(
      Object.assign(new Error("synthetic stream failure"), { status }),
    );

    await expect(new DouyuParser().getStreams("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "douyu",
    });
    expect(mockGetLiveInfo).toHaveBeenCalledOnce();
  });

  it("preserves an upstream parse error without nesting the adapter context", async () => {
    mockGetLiveInfo.mockRejectedValueOnce(new ParseError("synthetic upstream", "douyu"));

    await expect(new DouyuParser().getStreams("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "douyu",
      message: "解析错误: synthetic upstream",
    });
    expect(mockGetLiveInfo).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, {}, { url: "" }, { source: "main" }])(
    "rejects a living response with a missing current stream %#",
    async (currentStream) => {
      const response = livingStream() as { currentStream?: unknown };
      response.currentStream = currentStream;
      mockGetLiveInfo.mockResolvedValueOnce(response);

      await expect(new DouyuParser().getStreams("123")).rejects.toMatchObject({
        code: "PARSE_ERROR",
        platform: "douyu",
        message: expect.stringContaining("斗鱼直播流信息缺失"),
      });
      expect(mockGetLiveInfo).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "javascript:bad",
    "ftp://stream.invalid/live.flv",
    "https://stream.invalid\\live.flv",
    "https://stream.invalid@evil.invalid/live.flv",
    " ",
  ])(
    "rejects an unsafe current stream address %#",
    async (url) => {
      mockGetLiveInfo.mockResolvedValueOnce(
        livingStream({ url }),
      );

      await expect(new DouyuParser().getStreams("123")).rejects.toMatchObject({
        code: "PARSE_ERROR",
        platform: "douyu",
      });
      expect(mockGetLiveInfo).toHaveBeenCalledOnce();
    },
  );

  it("preserves a valid uppercase HTTP address and its query", async () => {
    mockGetLiveInfo.mockResolvedValueOnce(
      livingStream({ url: "HTTP://stream.invalid/live.flv?line=backup" }),
    );

    await expect(new DouyuParser().getStreams("123")).resolves.toMatchObject([
      { streams: [{ url: "HTTP://stream.invalid/live.flv?line=backup" }] },
    ]);
    expect(mockGetLiveInfo).toHaveBeenCalledOnce();
  });

  it("rejects missing required room fields with a stable parse error", async () => {
    mockGetRoomInfo.mockResolvedValueOnce({
      room: {
        show_status: 1,
        videoLoop: 0,
        show_time: 1710000000,
        room_pic: null,
        owner_avatar: undefined,
      },
    });

    await expect(new DouyuParser().getRoomInfo("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "douyu",
      message: expect.stringContaining("斗鱼房间信息缺失"),
    });
    expect(mockGetRoomInfo).toHaveBeenCalledOnce();
  });

  it.each([undefined, null, {}])("rejects a missing room container %#", async (roomInfo) => {
    mockGetRoomInfo.mockResolvedValueOnce(roomInfo);

    await expect(new DouyuParser().getRoomInfo("123")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "douyu",
      message: expect.stringContaining("斗鱼房间信息缺失"),
    });
  });

  it("normalizes optional room fields to empty strings", async () => {
    mockGetRoomInfo.mockResolvedValueOnce({
      room: {
        room_name: "合成直播",
        nickname: "合成主播",
        show_status: 0,
        videoLoop: 0,
        show_time: 0,
      },
    });

    await expect(new DouyuParser().getRoomInfo("123")).resolves.toMatchObject({
      title: "合成直播",
      owner: "合成主播",
      living: false,
      avatar: "",
      cover: "",
      area: "",
      liveStartTime: undefined,
    });
  });

  it("preserves an explicit backup-source request as a single fresh query", async () => {
    mockGetLiveInfo.mockResolvedValueOnce(
      livingStream({ source: "backup", url: "https://stream.invalid/backup.flv" }),
    );

    const result = await new DouyuParser().getStreams("123", { cdn: "backup" });

    expect(result).toMatchObject([
      {
        name: "默认线路",
        streams: [{ url: "https://stream.invalid/backup.flv" }],
        cdn: "backup",
      },
    ]);
    expect(mockGetLiveInfo).toHaveBeenCalledOnce();
    expect(mockGetLiveInfo.mock.calls[0][1]).toMatchObject({ cdn: "backup" });
  });
});
