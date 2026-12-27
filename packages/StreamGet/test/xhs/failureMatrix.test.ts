import { beforeEach, describe, expect, it, vi } from "vitest";
import { XhsParser } from "../../src/xhs/parser.js";
import { ParseError } from "../../src/errors.js";

const { mockGetXhsStreamUrl, mockGetCurrentRoomInfo } = vi.hoisted(() => ({
  mockGetXhsStreamUrl: vi.fn(),
  mockGetCurrentRoomInfo: vi.fn(),
}));

vi.mock("../../src/http.js", () => ({
  HttpClient: class {},
}));
vi.mock("../../src/xhs/api.js", () => ({
  getXhsStreamUrl: mockGetXhsStreamUrl,
  getCurrentRoomInfo: mockGetCurrentRoomInfo,
  getUserInfo: vi.fn(),
  userSearch: vi.fn(),
}));

describe("XHS synthetic stream failure matrix", () => {
  beforeEach(() => {
    mockGetXhsStreamUrl.mockReset();
    mockGetCurrentRoomInfo.mockReset();
  });

  it("returns no sources for an offline room", async () => {
    mockGetXhsStreamUrl.mockResolvedValueOnce({ is_live: false });

    await expect(new XhsParser().getStreams("synthetic")).resolves.toEqual([]);
    expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
  });

  it.each([410, 429])("keeps a %i stream failure stable without retry", async (status) => {
    mockGetXhsStreamUrl.mockRejectedValueOnce(
      Object.assign(new Error("synthetic stream failure"), { status }),
    );

    await expect(new XhsParser().getStreams("synthetic")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "xhs",
    });
    expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
  });

  it("preserves an upstream parse error without nesting the adapter context", async () => {
    mockGetXhsStreamUrl.mockRejectedValueOnce(new ParseError("synthetic upstream", "xhs"));

    await expect(new XhsParser().getStreams("synthetic")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "xhs",
      message: "解析错误: synthetic upstream",
    });
    expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
  });

  it("preserves an upstream room-info parse error without nesting context", async () => {
    mockGetCurrentRoomInfo.mockRejectedValueOnce(new ParseError("synthetic upstream", "xhs"));

    await expect(new XhsParser().getRoomInfo("synthetic")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "xhs",
      message: "解析错误: synthetic upstream",
    });
    expect(mockGetCurrentRoomInfo).toHaveBeenCalledOnce();
  });

  it("does not construct a source when a live response has no addresses", async () => {
    mockGetXhsStreamUrl.mockResolvedValueOnce({ is_live: true });

    await expect(new XhsParser().getStreams("synthetic")).resolves.toEqual([]);
  });

  it.each([{}, { is_live: undefined }, { is_live: null }])(
    "treats a missing live marker as an empty source response %#",
    async (response) => {
      mockGetXhsStreamUrl.mockResolvedValueOnce(response);

      await expect(new XhsParser().getStreams("synthetic")).resolves.toEqual([]);
      expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
    },
  );

  it.each(["false", "true", 0, 1, {}])(
    "does not treat a non-boolean live marker as an active stream %#",
    async (is_live) => {
      mockGetXhsStreamUrl.mockResolvedValueOnce({
        is_live,
        flv_url: "https://stream.invalid/live.flv",
      });

      await expect(new XhsParser().getStreams("synthetic")).resolves.toEqual([]);
      expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
    },
  );

  it("keeps the selected format as a deterministic fallback source", async () => {
    mockGetXhsStreamUrl.mockResolvedValueOnce({
      is_live: true,
      flv_url: "http://stream.invalid/live.flv",
      m3u8_url: "http://stream.invalid/live.m3u8",
    });

    const result = await new XhsParser().getStreams("synthetic", { format: ["hls"] });

    expect(result).toEqual([
      {
        name: "默认线路",
        streams: [
          {
            url: "http://stream.invalid/live.m3u8",
            quality: "原画",
            qualityDesc: "原画",
            format: "hls",
          },
        ],
      },
    ]);
    expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
  });

  it.each(["", " ", "javascript:bad", "https:///broken", "http://stream.invalid\\live.flv"])(
    "drops an invalid FLV address while keeping a valid HLS fallback %#",
    async (invalidUrl) => {
      mockGetXhsStreamUrl.mockResolvedValueOnce({
        is_live: true,
        flv_url: invalidUrl,
        m3u8_url: "https://stream.invalid/live.m3u8",
      });

      const result = await new XhsParser().getStreams("synthetic");

      expect(result).toHaveLength(1);
      expect(result[0].streams).toHaveLength(1);
      expect(result).toMatchObject({
        0: { streams: [{ url: "https://stream.invalid/live.m3u8", format: "hls" }] },
      });
      expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
    },
  );

  it.each(["https:///expired", "ftp://stream.invalid/live.flv"])(
    "returns no source when every returned address is unusable %#",
    async (invalidUrl) => {
      mockGetXhsStreamUrl.mockResolvedValueOnce({
        is_live: true,
        flv_url: invalidUrl,
        m3u8_url: invalidUrl,
      });

      await expect(new XhsParser().getStreams("synthetic")).resolves.toEqual([]);
      expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
    },
  );

  it("preserves a valid HTTP query when the requested format has one source", async () => {
    mockGetXhsStreamUrl.mockResolvedValueOnce({
      is_live: true,
      flv_url: "HTTP://stream.invalid/live.flv?token=synthetic",
      m3u8_url: "javascript:bad",
    });

    const result = await new XhsParser().getStreams("synthetic", { format: ["flv"] });

    expect(result).toMatchObject({
      0: {
        streams: [
          {
            url: "HTTP://stream.invalid/live.flv?token=synthetic",
            format: "flv",
          },
        ],
      },
    });
    expect(mockGetXhsStreamUrl).toHaveBeenCalledOnce();
  });
});
