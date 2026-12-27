import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpClient } from "../../src/http.js";
import { BilibiliParser } from "../../src/bilibili/parser.js";

vi.mock("../../src/http.js", () => ({
  HttpClient: class {
    async get() {
      throw new Error("unmocked HTTP request");
    }
  },
}));

describe("BilibiliParser.getRoomInfo", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not log merged request options", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      new BilibiliParser({ cookie: "synthetic-cookie" }).getRoomInfo("14"),
    ).rejects.toMatchObject({ code: "PARSE_ERROR", platform: "bilibili" });

    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    { live_status: 1, encrypted: false, living: true },
    { live_status: 0, encrypted: false, living: false },
    { live_status: 2, encrypted: false, living: false },
    { live_status: 1, encrypted: true, living: false },
  ])("解析房间详情：%j", async ({ live_status, encrypted, living }) => {
    const get = vi.spyOn(HttpClient.prototype, "get").mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/room_init")) {
        expect(searchParams.get("id")).toBe("14");
        return {
          code: 0,
          data: { room_id: 46937, uid: 12345, live_status, encrypted, live_time: 1704067200 },
        };
      }
      if (pathname.endsWith("/get_info")) {
        expect(searchParams.get("id")).toBe("46937");
        return {
          code: 0,
          data: {
            title: "直播标题",
            user_cover: "cover_url",
            live_time: "2024-01-01 08:00:00",
          },
        };
      }
      if (pathname.endsWith("/Master/info")) {
        expect(searchParams.get("uid")).toBe("12345");
        return { code: 0, data: { info: { uname: "主播", face: "avatar_url" } } };
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const info = await new BilibiliParser().getRoomInfo("14");

    expect(info).toEqual({
      platform: "bilibili",
      roomId: "14",
      living,
      title: "直播标题",
      owner: "主播",
      avatar: "avatar_url",
      cover: "cover_url",
      liveStartTime: new Date(1704067200000),
      area: "",
    });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["缺少标题", { user_cover: "cover_url" }, { info: { uname: "主播", face: "avatar_url" } }, 2],
    ["详情不是对象", [], { info: { uname: "主播", face: "avatar_url" } }, 2],
    ["缺少主播名称", { title: "直播标题", user_cover: "cover_url" }, { info: { face: "avatar_url" } }, 3],
    ["缺少主播对象", { title: "直播标题", user_cover: "cover_url" }, {}, 3],
    ["主播信息不是对象", { title: "直播标题", user_cover: "cover_url" }, [], 3],
  ] as const)("主详情%s时返回稳定的平台解析错误", async (_, roomInfo, masterInfo, requestCount) => {
    const get = vi.spyOn(HttpClient.prototype, "get").mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/room_init")) {
        expect(searchParams.get("id")).toBe("14");
        return {
          code: 0,
          data: {
            room_id: 46937,
            uid: 12345,
            live_status: 1,
            encrypted: false,
            live_time: 1704067200,
          },
        };
      }
      if (pathname.endsWith("/get_info")) {
        expect(searchParams.get("id")).toBe("46937");
        return { code: 0, data: roomInfo };
      }
      if (pathname.endsWith("/Master/info")) {
        expect(searchParams.get("uid")).toBe("12345");
        return { code: 0, data: masterInfo };
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    await expect(new BilibiliParser().getRoomInfo("14")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "bilibili",
      message: expect.stringContaining("房间详情信息缺失"),
    });
    expect(get).toHaveBeenCalledTimes(requestCount);
  });

  it("主详情缺少封面或头像时归一化为空字符串", async () => {
    const get = vi.spyOn(HttpClient.prototype, "get").mockImplementation(async (url) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith("/room_init")) {
        return {
          code: 0,
          data: {
            room_id: 46937,
            uid: 12345,
            live_status: 1,
            encrypted: false,
            live_time: 1704067200,
          },
        };
      }
      if (pathname.endsWith("/get_info")) return { code: 0, data: { title: "直播标题" } };
      if (pathname.endsWith("/Master/info")) return { code: 0, data: { info: { uname: "主播" } } };
      throw new Error(`Unexpected request: ${url}`);
    });

    await expect(new BilibiliParser().getRoomInfo("14")).resolves.toMatchObject({
      title: "直播标题",
      owner: "主播",
      avatar: "",
      cover: "",
    });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["缺少房间条目", {}],
    ["缺少房间映射", undefined],
    ["缺少标题", { 14: { uname: "主播", live_time: "2024-01-01 08:00:00" } }],
    ["缺少主播", { 14: { title: "直播标题", live_time: "2024-01-01 08:00:00" } }],
    ["缺少开播时间", { 14: { title: "直播标题", uname: "主播" } }],
    ["开播时间无效", { 14: { title: "直播标题", uname: "主播", live_time: "invalid" } }],
  ] as const)("基础信息%s时返回稳定的平台解析错误", async (_, byRoomIds) => {
    const get = vi.spyOn(HttpClient.prototype, "get").mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith("/room_init")) {
        expect(searchParams.get("id")).toBe("14");
        return {
          code: 0,
          data: { room_id: 46937, uid: 12345, live_status: 0, encrypted: false, live_time: 0 },
        };
      }
      if (pathname.endsWith("/get_info")) {
        expect(searchParams.get("id")).toBe("46937");
        return { code: 0, data: null };
      }
      if (pathname.endsWith("/getRoomBaseInfo")) {
        expect(searchParams.get("room_ids")).toBe("14");
        return {
          code: 0,
          data: byRoomIds === undefined ? {} : { by_room_ids: byRoomIds },
        };
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    await expect(new BilibiliParser().getRoomInfo("14")).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "bilibili",
      message: expect.stringContaining("房间基础信息缺失"),
    });
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("房间详情为空时使用完整的基础信息和封面回退", async () => {
    const get = vi.spyOn(HttpClient.prototype, "get").mockImplementation(async (url) => {
      const { pathname } = new URL(url);
      if (pathname.endsWith("/room_init")) {
        return {
          code: 0,
          data: { room_id: 46937, uid: 12345, live_status: 1, encrypted: false, live_time: 0 },
        };
      }
      if (pathname.endsWith("/get_info")) return { code: 0, data: null };
      if (pathname.endsWith("/getRoomBaseInfo")) {
        return {
          code: 0,
          data: {
            by_room_ids: {
              14: {
                title: "基础标题",
                uname: "基础主播",
                live_time: "2024-02-01 08:00:00",
                keyframe: "keyframe_url",
              },
            },
          },
        };
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    await expect(new BilibiliParser().getRoomInfo("14")).resolves.toEqual({
      platform: "bilibili",
      roomId: "14",
      living: true,
      title: "基础标题",
      owner: "基础主播",
      avatar: "",
      cover: "keyframe_url",
      liveStartTime: new Date("2024-02-01 08:00:00"),
      area: "",
    });
    expect(get).toHaveBeenCalledTimes(3);
  });
});
