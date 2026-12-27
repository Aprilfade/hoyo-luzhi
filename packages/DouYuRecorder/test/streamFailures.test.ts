import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStream } from "../src/stream.js";

const { getLiveInfo } = vi.hoisted(() => ({ getLiveInfo: vi.fn() }));
vi.mock("@bililive-tools/manager", () => ({ DouyuQualities: [0] }));
vi.mock("@bililive-tools/stream-get", () => ({
  DouyuParser: class {
    getLiveInfo = getLiveInfo;
  },
}));

const options = { channelId: "123", quality: 0, api: "auto", codecName: "auto" } as const;
const backup = {
  living: true,
  sources: [{ cdn: "backup" }],
  currentStream: { source: "backup", rate: 0, url: "https://media.invalid/backup.flv" },
};
const edge = {
  living: true,
  sources: [{ cdn: "scdnctshh" }, ...backup.sources],
  currentStream: { source: "scdn", rate: 0, url: "https://media.invalid/edge.flv" },
};

describe("斗鱼合成取流故障", () => {
  beforeEach(() => {
    getLiveInfo.mockReset();
  });

  it("线路列表为空时拒绝返回流", async () => {
    getLiveInfo.mockResolvedValueOnce({ ...backup, sources: [] });
    await expect(getStream(options)).rejects.toThrow("Source list is empty");
  });

  it.each([undefined, null, {}, { source: "backup", url: "  " }])(
    "live info 当前流字段为 %j 时返回稳定错误",
    async (currentStream) => {
      getLiveInfo.mockResolvedValueOnce({ living: true, sources: backup.sources, currentStream });
      await expect(getStream(options)).rejects.toThrow("Current stream is missing");
      expect(getLiveInfo).toHaveBeenCalledTimes(1);
    },
  );

  it("live info 缺少当前流时不猜测备用地址", async () => {
    getLiveInfo.mockResolvedValueOnce({ living: true, sources: backup.sources });
    await expect(getStream(options)).rejects.toThrow("Current stream is missing");
    expect(getLiveInfo).toHaveBeenCalledTimes(1);
  });

  it.each([
    [410, "地址过期"],
    [429, "请求限流"],
  ] as const)("%i %s 时保留错误且不重复请求", async (status, message) => {
    const error = Object.assign(new Error(message), { status });
    getLiveInfo.mockRejectedValueOnce(error);

    await expect(getStream(options)).rejects.toBe(error);
    expect(getLiveInfo).toHaveBeenCalledTimes(1);
  });

  it("缺少实际画质时不能通过严格画质检查", async () => {
    getLiveInfo.mockResolvedValueOnce({
      ...backup,
      currentStream: { source: "backup", url: backup.currentStream.url },
    });
    await expect(getStream({ ...options, strictQuality: true })).rejects.toThrow("strictQuality");
  });

  it("边缘源回退到首个非边缘源，保留画质、音频和编码选项", async () => {
    getLiveInfo.mockResolvedValueOnce(edge).mockResolvedValueOnce(backup);

    const result = await getStream({ ...options, onlyAudio: true, codecName: "hevc" });
    expect(result.currentStream).toEqual(backup.currentStream);
    expect(getLiveInfo).toHaveBeenCalledTimes(2);
    expect(getLiveInfo).toHaveBeenLastCalledWith(
      options.channelId,
      expect.objectContaining({ cdn: "backup", rate: 0, onlyAudio: true, hevc: true }),
    );
  });

  it("备用源响应缺少当前流时停止回退，不复用边缘地址", async () => {
    getLiveInfo.mockResolvedValueOnce(edge).mockResolvedValueOnce({
      living: true,
      sources: backup.sources,
    });

    await expect(getStream(options)).rejects.toThrow("Current stream is missing");
    expect(getLiveInfo).toHaveBeenCalledTimes(2);
  });

  it.each([410, 429])("备用线路返回 %i 时不继续请求或复用旧地址", async (status) => {
    const error = Object.assign(new Error("备用线路不可用"), { status });
    getLiveInfo.mockResolvedValueOnce(edge).mockRejectedValueOnce(error);
    await expect(getStream(options)).rejects.toBe(error);
    expect(getLiveInfo).toHaveBeenCalledTimes(2);
  });
});
