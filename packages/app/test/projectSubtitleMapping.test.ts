import { describe, expect, it } from "vitest";
import {
  restoreProjectSubtitles,
  serializeProjectSubtitles,
  validateProjectData,
} from "../src/renderer/src/pages/Tools/pages/VideoCut/hooks/projectSubtitleMapping";

describe("LLC subtitle link mapping", () => {
  const segments = [{ id: "segment-a" }, { id: "segment-b" }, { id: "segment-c" }];

  it("serializes runtime segment IDs to their current LLC positions", () => {
    expect(
      serializeProjectSubtitles(
        [
          { sourceId: "segment-c", content: "third" },
          { sourceId: "segment-a", content: "first" },
          { sourceId: null, content: "global" },
        ],
        segments,
      ),
    ).toEqual([
      { index: 2, content: "third" },
      { index: 0, content: "first" },
      { index: null, content: "global" },
    ]);
  });

  it("restores LLC positions to the newly generated runtime segment IDs", () => {
    expect(
      restoreProjectSubtitles(
        [
          { index: 1, content: "belongs to B" },
          { index: 0, content: "belongs to A" },
          { index: null, content: "global" },
        ],
        segments,
      ),
    ).toEqual([
      { sourceId: "segment-b", content: "belongs to B" },
      { sourceId: "segment-a", content: "belongs to A" },
      { sourceId: null, content: "global" },
    ]);
  });

  it("maps a deleted or unknown segment reference to a global subtitle", () => {
    expect(
      serializeProjectSubtitles(
        [{ sourceId: "deleted-segment", content: "orphaned" }],
        segments,
      ),
    ).toEqual([{ index: null, content: "orphaned" }]);
  });

  it("does not resolve invalid, fractional, negative, or out-of-range LLC indices", () => {
    expect(
      restoreProjectSubtitles(
        [
          { index: -1, content: "negative" },
          { index: 1.5, content: "fractional" },
          { index: 99, content: "out of range" },
          { index: null, content: "global" },
        ],
        segments,
      ),
    ).toEqual([
      { sourceId: null, content: "negative" },
      { sourceId: null, content: "fractional" },
      { sourceId: null, content: "out of range" },
      { sourceId: null, content: "global" },
    ]);
  });

  it("preserves subtitle associations after segment deletion and reordering", () => {
    const remainingSegments = [segments[2], segments[0]];
    const serialized = serializeProjectSubtitles(
      [
        { sourceId: "segment-c", content: "C subtitle" },
        { sourceId: "segment-a", content: "A subtitle" },
        { sourceId: "segment-b", content: "deleted B subtitle" },
      ],
      remainingSegments,
    );

    expect(serialized).toEqual([
      { index: 0, content: "C subtitle" },
      { index: 1, content: "A subtitle" },
      { index: null, content: "deleted B subtitle" },
    ]);
    expect(restoreProjectSubtitles(serialized, remainingSegments)).toEqual([
      { sourceId: "segment-c", content: "C subtitle" },
      { sourceId: "segment-a", content: "A subtitle" },
      { sourceId: null, content: "deleted B subtitle" },
    ]);
  });
});


describe("LLC project payload validation", () => {
  it("round-trips an LLC payload with segment and global subtitles", () => {
    const runtimeSegments = [
      { id: "runtime-a", start: 0, end: 10, name: "A" },
      { id: "runtime-b", start: 10, end: 20, name: "B" },
    ];
    const runtimeSubtitles = [
      { sourceId: "runtime-b", content: "subtitle B" },
      { sourceId: "runtime-a", content: "subtitle A" },
      { sourceId: null, content: "global subtitle" },
    ];

    const serialized = {
      version: 1,
      cutSegments: runtimeSegments.map(({ start, end, name }) => ({ start, end, name })),
      subtitles: serializeProjectSubtitles(runtimeSubtitles, runtimeSegments),
    };
    const validated = validateProjectData(JSON.parse(JSON.stringify(serialized)));
    const restoredSegments = validated.cutSegments.map((segment, index) => ({
      ...segment,
      id: `reopened-${index}`,
    }));

    expect(restoreProjectSubtitles(validated.subtitles, restoredSegments)).toEqual([
      { sourceId: "reopened-1", content: "subtitle B" },
      { sourceId: "reopened-0", content: "subtitle A" },
      { sourceId: null, content: "global subtitle" },
    ]);
  });

  it("preserves segment tags and nested tag metadata through LLC validation", () => {
    const tags = ["highlight", "chapter", { source: "userscript", confidence: 1 }];
    const validated = validateProjectData({
      version: 1,
      cutSegments: [{ start: 12, end: 34, name: "tagged chapter", tags }],
      subtitles: [],
    });

    expect(validated.cutSegments[0].tags).toEqual(tags);
  });

  it("accepts an empty project payload without stale subtitle links", () => {
    expect(validateProjectData({ version: 1, cutSegments: [], subtitles: [] })).toEqual({
      cutSegments: [],
      subtitles: [],
    });
  });

  it("accepts legacy version-one projects without a subtitles field", () => {
    expect(
      validateProjectData({
        version: 1,
        cutSegments: [{ start: 1, end: 2, name: "legacy" }],
      }),
    ).toEqual({
      cutSegments: [{ start: 1, end: 2, name: "legacy" }],
      subtitles: [],
    });
  });

  it("normalizes null and negative subtitle indices to unlinked subtitles", () => {
    expect(
      validateProjectData({
        cutSegments: [],
        subtitles: [
          { index: null, content: "global" },
          { index: -1, content: "unlinked" },
        ],
      }).subtitles,
    ).toEqual([
      { index: null, content: "global" },
      { index: null, content: "unlinked" },
    ]);
  });

  it.each([
    null,
    [],
    {},
    { cutSegments: {} },
    { cutSegments: [null] },
    { cutSegments: [{ start: "1" }] },
    { cutSegments: [{ end: 2, name: "missing start" }] },
    { cutSegments: [{ start: -0.001, end: 2, name: "negative start" }] },
    { cutSegments: [{ start: 1, end: 1, name: "zero duration" }] },
    { cutSegments: [{ start: 2, end: 1, name: "reversed interval" }] },
    { cutSegments: [{ start: 1, end: Number.POSITIVE_INFINITY, name: "infinite end" }] },
    { cutSegments: [{ start: 1, end: 2 }] },
    { cutSegments: [], subtitles: {} },
    { cutSegments: [], subtitles: [null] },
    { cutSegments: [], subtitles: [{ index: 0, content: 123 }] },
    { cutSegments: [], subtitles: [{ index: 1.5, content: "fractional" }] },
  ])("rejects malformed LLC payloads before project state is changed: %j", (payload) => {
    expect(() => validateProjectData(payload)).toThrow();
  });
});
