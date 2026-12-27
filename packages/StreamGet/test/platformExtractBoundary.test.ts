import { beforeEach, describe, expect, it, vi } from "vitest";
import { BilibiliParser } from "../src/bilibili/parser.js";
import { DouyuParser } from "../src/douyu/parser.js";
import { HuyaParser } from "../src/huya/parser.js";
import { TikTokParser } from "../src/tiktok/parser.js";
import { XhsParser } from "../src/xhs/parser.js";

const { mockGetText, mockRequest } = vi.hoisted(() => ({
  mockGetText: vi.fn(),
  mockRequest: vi.fn(),
}));

vi.mock("../src/http.js", () => ({
  HttpClient: class {
    getText = mockGetText;
    request = mockRequest;
  },
}));
vi.mock("../src/bilibili/api.js", () => ({
  getRoomInit: vi.fn(),
  getRoomBaseInfo: vi.fn(),
  getRoomInfo: vi.fn(),
  getMasterInfo: vi.fn(),
  getRoomPlayInfo: vi.fn(),
}));
vi.mock("../src/douyu/api.js", () => ({
  getLiveInfo: vi.fn(),
  getRoomInfo: vi.fn(),
}));
vi.mock("../src/tiktok/api.js", () => ({
  fetchTikTokData: vi.fn(),
  getTikTokLiveRoom: vi.fn(),
}));
vi.mock("../src/xhs/api.js", () => ({
  getXhsStreamUrl: vi.fn(),
  getCurrentRoomInfo: vi.fn(),
  getUserInfo: vi.fn(),
  userSearch: vi.fn(),
}));

describe("platform room ID extraction boundaries", () => {
  beforeEach(() => {
    mockGetText.mockReset();
    mockRequest.mockReset();
  });

  it.each([
    ["bilibili", () => new BilibiliParser(), "https://evil.test/live.bilibili.com/123"],
    ["douyu", () => new DouyuParser(), "https://evil.test/douyu.com/123"],
    ["huya", () => new HuyaParser(), "https://evil.test/huya.com/123"],
    ["tiktok", () => new TikTokParser(), "https://evil.test/tiktok.com/@synthetic/live"],
    ["xhs", () => new XhsParser(), "https://evil.test/xiaohongshu.com/livestream/123"],
  ] as const)(
    "rejects an unrelated host before extracting a %s room",
    async (_, makeParser, url) => {
      await expect(makeParser().extractRoomId(url)).rejects.toThrow();
      expect(mockGetText).not.toHaveBeenCalled();
      expect(mockRequest).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["douyu", () => new DouyuParser(), "https://www.douyu.com/123?rid=456", "456"],
    ["huya", () => new HuyaParser(), "https://www.huya.com/123", "123"],
    ["tiktok", () => new TikTokParser(), "https://www.tiktok.com/@synthetic/live", "synthetic"],
    ["xhs", () => new XhsParser(), "https://www.xiaohongshu.com/livestream/123", "123"],
  ] as const)("keeps valid %s extraction available", async (_, makeParser, url, expected) => {
    await expect(makeParser().extractRoomId(url)).resolves.toBe(expected);
  });

  it.each([
    ["douyu", () => new DouyuParser(), "ftp://www.douyu.com/123"],
    ["huya", () => new HuyaParser(), "https://huya.com.evil.test/123"],
    ["tiktok", () => new TikTokParser(), "https://tiktok.com.evil.test/@synthetic/live"],
    ["xhs", () => new XhsParser(), "https://xhslink.com.evil.test/m/synthetic"],
  ] as const)(
    "rejects a malformed %s URL without invoking transport",
    async (_, makeParser, url) => {
      await expect(makeParser().extractRoomId(url)).rejects.toThrow();
      expect(mockGetText).not.toHaveBeenCalled();
      expect(mockRequest).not.toHaveBeenCalled();
    },
  );

  it("rejects an XHS short-link redirect to an unrelated host", async () => {
    mockRequest.mockResolvedValueOnce({
      headers: { location: "https://evil.test/livestream/123" },
    });

    await expect(
      new XhsParser().extractRoomId("https://xhslink.com/m/synthetic"),
    ).rejects.toThrow();
    expect(mockRequest).toHaveBeenCalledOnce();
  });

  it("keeps an XHS short-link redirect on an allowed host", async () => {
    mockRequest.mockResolvedValueOnce({
      headers: { location: "https://www.xiaohongshu.com/livestream/123?host_id=synthetic" },
    });

    await expect(new XhsParser().extractRoomId("https://xhslink.com/m/synthetic")).resolves.toBe(
      "123",
    );
    expect(mockRequest).toHaveBeenCalledOnce();
  });
});
