import { afterEach, beforeEach, vi } from "vitest";
import { provider } from "../src/index.js";

// 共用请求替身，保留网页开播检查、网页和移动端选流，录制止于下载器工厂。
const mocks = vi.hoisted(() => ({
  page: vi.fn(),
  makeUrl: vi.fn(),
  createDownloader: vi.fn(),
}));
export const { page, makeUrl, createDownloader } = mocks;
vi.mock("../src/requester.js", () => ({ requester: { get: mocks.page } }));
vi.mock("../src/anticode.js", () => ({ initInfo: mocks.makeUrl }));
vi.mock("../src/huya_wup_api.js", () => ({}));
vi.mock("huya-danma-listener", () => ({ default: class {} }));
vi.mock("../src/normalizeDanma.js", () => ({ normalizeDanma: vi.fn() }));
vi.mock("@bililive-tools/manager", () => ({
  HuYaQualities: [-1, 0, 500, 2000],
  createDownloader: mocks.createDownloader,
  utils: {
    md5: () => "synthetic-live",
    singleton: <T>(fn: T) => fn,
    checkTitleKeywordsBeforeRecord: () => false,
    shouldUseStrictQuality: () => false,
  },
}));

export const options = {
  channelId: "sample",
  api: "web" as const,
  quality: 2000 as const,
  streamPriorities: [],
  sourcePriorities: ["AL"],
  formatPriorities: ["flv", "hls"] as Array<"flv" | "hls">,
};
export const hd = { iBitRate: 2000, sDisplayName: "超清" };
export const original = { iBitRate: 0, sDisplayName: "原画" };
export const primary = {
  sCdnType: "AL",
  sStreamName: "first-imgplus",
  sFlvUrl: "https://media.invalid",
  sFlvUrlSuffix: "flv",
  sFlvAntiCode: String(true),
};
export const backup = { ...primary, sCdnType: "TX", sStreamName: "second" };
export const boundary = new Error("模拟下载器边界");

export function response(qualities: unknown, lines: unknown = [primary]) {
  const gameLiveInfo = { profileRoom: 123, startTime: 1000, gid: 42, introduction: "合成直播" };
  const stream = {
    vMultiStreamInfo: qualities,
    data: [{ gameLiveInfo, gameStreamInfoList: lines }],
  };
  return { data: "var hyPlayerConfig = " + JSON.stringify({ stream }) + ";" };
}

export function recorderWithState(api: "web" | "mp" = "web") {
  const recorder = provider.createRecorder({ ...options, api, id: "sample" });
  Object.assign(recorder, { cache: new Map() });
  const state = vi.fn();
  recorder.on("stateChange", state);
  const record = () => recorder.checkLiveStatusAndRecord({ getSavePath: vi.fn() });
  return { recorder, record, events: () => state.mock.calls.map(([event]) => event) };
}

beforeEach(() => {
  page.mockReset();
  makeUrl.mockReset().mockImplementation(({ baseUrl, sStreamName, suffix }) =>
    `${baseUrl}/${sStreamName}.${suffix}?format=sample`,
  );
  createDownloader.mockReset().mockImplementation(() => {
    throw boundary;
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});
