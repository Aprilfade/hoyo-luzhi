import { describe, expect, it, vi } from "vitest";
import { BilibiliParser } from "../src/bilibili/parser.js";
import { DouyuParser } from "../src/douyu/parser.js";
import { HuyaParser } from "../src/huya/parser.js";
import { StreamParser } from "../src/index.js";
import { TikTokParser } from "../src/tiktok/parser.js";
import { XhsParser } from "../src/xhs/parser.js";

vi.mock("../src/http.js", () => ({
  HttpClient: class {},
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
  userSearch: vi.fn(),
  getUserInfo: vi.fn(),
  getCurrentRoomInfo: vi.fn(),
}));

describe("platform URL host matching", () => {
  it.each([
    ["bilibili", new BilibiliParser(), "https://live.bilibili.com/123"],
    ["douyu", new DouyuParser(), "https://www.douyu.com/123"],
    ["huya", new HuyaParser(), "https://www.huya.com/123"],
    ["tiktok", new TikTokParser(), "https://www.tiktok.com/@synthetic/live"],
    ["xhs", new XhsParser(), "https://www.xiaohongshu.com/livestream/123"],
  ] as const)("accepts a valid %s host", (_, parser, url) => {
    expect(parser.matchURL(url)).toBe(true);
  });

  it.each([
    ["bilibili", new BilibiliParser(), "https://evil.test/live.bilibili.com/123"],
    ["douyu", new DouyuParser(), "https://evil.test/douyu.com/123"],
    ["huya", new HuyaParser(), "https://evil.test/huya.com/123"],
    ["tiktok", new TikTokParser(), "https://evil.test/tiktok.com/@synthetic/live"],
    ["xhs", new XhsParser(), "https://evil.test/xiaohongshu.com/livestream/123"],
  ] as const)("rejects a %s name embedded in an unrelated host", (_, parser, url) => {
    expect(parser.matchURL(url)).toBe(false);
  });

  it.each([
    ["douyu", new DouyuParser(), "https://m.douyu.com/123"],
    ["huya", new HuyaParser(), "https://m.huya.com/123"],
    ["xhs", new XhsParser(), "https://xhslink.com/m/synthetic"],
  ] as const)("accepts an allowed %s subdomain", (_, parser, url) => {
    expect(parser.matchURL(url)).toBe(true);
  });

  it.each([
    ["bilibili", new BilibiliParser(), "https://live.bilibili.com.evil.test/123"],
    ["douyu", new DouyuParser(), "https://douyu.com.evil.test/123"],
    ["huya", new HuyaParser(), "https://huya.com.evil.test/123"],
    ["xhs", new XhsParser(), "https://xiaohongshu.com.evil.test/123"],
  ] as const)("rejects a lookalike %s suffix", (_, parser, url) => {
    expect(parser.matchURL(url)).toBe(false);
  });

  it.each([
    ["bilibili", new BilibiliParser()],
    ["douyu", new DouyuParser()],
    ["huya", new HuyaParser()],
    ["tiktok", new TikTokParser()],
    ["xhs", new XhsParser()],
  ] as const)("rejects malformed input for %s", (_, parser) => {
    expect(parser.matchURL("synthetic platform text")).toBe(false);
  });

  it.each([
    ["bilibili", new BilibiliParser(), "ftp://live.bilibili.com/123"],
    ["douyu", new DouyuParser(), "ftp://www.douyu.com/123"],
    ["huya", new HuyaParser(), "ftp://www.huya.com/123"],
    ["tiktok", new TikTokParser(), "ftp://www.tiktok.com/@synthetic/live"],
    ["xhs", new XhsParser(), "ftp://www.xiaohongshu.com/123"],
  ] as const)("rejects a non-web protocol for %s", (_, parser, url) => {
    expect(parser.matchURL(url)).toBe(false);
  });

  it.each([
    "https://evil.test/live.bilibili.com/123",
    "https://evil.test/douyu.com/123",
    "https://evil.test/huya.com/123",
    "https://evil.test/xiaohongshu.com/123",
  ])("does not route a lookalike host through the registry", (url) => {
    expect(new StreamParser().detectPlatform(url)).toBeNull();
  });
});
