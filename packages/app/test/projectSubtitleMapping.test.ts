import { describe, expect, it } from "vitest";
import {
  restoreProjectSubtitles,
  serializeProjectSubtitles,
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
