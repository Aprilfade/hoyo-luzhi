import Parser from "../../src/bilibili/parser.js";
import { describe, it, expect, vi } from "vitest";

vi.mock("../../src/http.js", () => ({
  HttpClient: class {
    async get(url: string) {
      const id = new URL(url).searchParams.get("id");
      return { code: 0, data: { room_id: id === "14" ? 46937 : Number(id) } };
    }
  },
}));

describe("B站链接解析", () => {
  it("标准直播链接：https://live.bilibili.com/xxx", async () => {
    const parser = new Parser();
    const roomId = await parser.extractRoomId("https://live.bilibili.com/47867");
    expect(roomId).toBe("47867");
  });
  it("短号直播链接：https://live.bilibili.com/14", async () => {
    const parser = new Parser();
    const roomId = await parser.extractRoomId("https://live.bilibili.com/14");
    expect(roomId).toBe("46937");
  });
});
