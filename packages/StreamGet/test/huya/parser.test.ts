import { HuyaParser } from "../../src/huya/parser.js";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/http.js", () => ({
  HttpClient: class {},
}));

describe("Huya parser", () => {
  it("keeps the room URL placeholder test", async () => {
    // const parser = new HuyaParser();
    // const roomId = await parser.extractRoomId("https://www.huya.com/229085");
    // expect(roomId).toBe("229085");
  });

  it("does not log request options when room info is unavailable", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      new HuyaParser({ cookie: "synthetic-cookie" }).getRoomInfo("synthetic"),
    ).rejects.toMatchObject({ code: "PARSE_ERROR", platform: "huya" });

    expect(log).not.toHaveBeenCalled();
  });

  it("does not log request options when streams are unavailable", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      new HuyaParser({ cookie: "synthetic-cookie" }).getStreams("synthetic"),
    ).rejects.toMatchObject({ code: "PARSE_ERROR", platform: "huya" });

    expect(log).not.toHaveBeenCalled();
  });
});
