import { beforeEach, describe, expect, it, vi } from "vitest";
import { TikTokParser } from "../../src/tiktok/parser.js";

const { mockFetch } = vi.hoisted(() => ({
  mockFetch: vi.fn(),
}));

vi.mock("../../src/http.js", () => ({
  HttpClient: class {},
}));
vi.mock("../../src/tiktok/api.js", () => ({
  fetchTikTokData: mockFetch,
  getTikTokLiveRoom: (data: { data?: unknown }) => data.data,
}));

function makeQuality(url = "https://stream.invalid/origin.flv") {
  return {
    pull_data: {
      stream_data: JSON.stringify({
        data: {
          origin: {
            main: {
              flv: url,
              sdk_params: JSON.stringify({
                VCodec: "H264",
                definition: "原画",
                resolution: "1920x1080",
                vbitrate: 6_000_000,
              }),
            },
          },
        },
      }),
    },
  };
}

function makeResponse(
  options: { status?: number; streamData?: unknown; hevcStreamData?: unknown } = {},
) {
  return {
    data: {
      user: {
        nickname: "合成主播",
        uniqueId: "synthetic",
        status: options.status ?? 2,
      },
      liveRoom: {
        title: "合成直播",
        streamData: options.streamData,
        hevcStreamData: options.hevcStreamData,
      },
    },
  };
}

describe("TikTok synthetic stream failure matrix", () => {
  beforeEach(() => {
    mockFetch.mockReset();
  });

  it("returns no sources for an offline room", async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ status: 4, streamData: makeQuality() }));

    await expect(new TikTokParser().getStreams("synthetic", { api: "web" })).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it.each([410, 429])("keeps a %i stream failure stable without retry", async (status) => {
    mockFetch.mockRejectedValueOnce(
      Object.assign(new Error("synthetic stream failure"), { status }),
    );

    await expect(new TikTokParser().getStreams("synthetic", { api: "web" })).rejects.toMatchObject({
      code: "PARSE_ERROR",
      platform: "tiktok",
    });
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("skips a malformed primary stream and keeps the valid HEVC fallback", async () => {
    mockFetch.mockResolvedValueOnce(
      makeResponse({
        streamData: { pull_data: { stream_data: "not-json" } },
        hevcStreamData: makeQuality(),
      }),
    );

    const result = await new TikTokParser().getStreams("synthetic", {
      api: "web",
      format: ["flv"],
    });

    expect(result).toMatchObject([
      {
        streams: [{ url: "https://stream.invalid/origin.flv?codec=H264", codec: "H264" }],
      },
    ]);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("returns an empty source list when a live response has no stream fields", async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ streamData: { pull_data: {} } }));

    await expect(new TikTokParser().getStreams("synthetic", { api: "web" })).resolves.toEqual([]);
  });

  it("returns an empty source list when a live response omits stream fields", async () => {
    mockFetch.mockResolvedValueOnce(makeResponse({ status: 2 }));

    await expect(new TikTokParser().getStreams("synthetic", { api: "web" })).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it.each([" ", "\u0000", "javascript:bad", "https:///broken", "https://stream.invalid\\live.flv"])(
    "drops an invalid %s address while keeping a valid fallback",
    async (invalidUrl) => {
      mockFetch.mockResolvedValueOnce(
        makeResponse({ streamData: makeQuality(invalidUrl), hevcStreamData: makeQuality() }),
      );

      const result = await new TikTokParser().getStreams("synthetic", {
        api: "web",
        format: ["flv"],
      });

      expect(result).toMatchObject([
        {
          streams: [{ url: "https://stream.invalid/origin.flv?codec=H264" }],
        },
      ]);
      expect(mockFetch).toHaveBeenCalledOnce();
    },
  );

  it("preserves a valid HTTP URL and existing query when adding the codec", async () => {
    mockFetch.mockResolvedValueOnce(
      makeResponse({ streamData: makeQuality("HTTP://stream.invalid/live.flv?token=abc") }),
    );

    const result = await new TikTokParser().getStreams("synthetic", {
      api: "web",
      format: ["flv"],
    });

    expect(result[0].streams[0].url).toBe(
      "HTTP://stream.invalid/live.flv?token=abc&codec=H264",
    );
  });
});
