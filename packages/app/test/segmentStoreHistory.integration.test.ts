import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The store barrel also imports the renderer API layer. Keep this store-only
// integration suite in Node without constructing the browser hash router.
vi.mock("vue-router", () => ({
  createRouter: () => ({ afterEach: vi.fn() }),
  createWebHashHistory: () => ({}),
}));
import { useSegmentStore } from "../src/renderer/src/stores";
import { useSubtitles } from "../src/renderer/src/stores/subtitles";
import { parseBilibiliUserscriptChapters } from "../src/renderer/src/pages/Tools/pages/VideoCut/importers/bilibiliUserscriptChapters";
import { validateProjectData } from "../src/renderer/src/pages/Tools/pages/VideoCut/hooks/projectSubtitleMapping";

describe("segment and subtitle store history integration", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("undoes and redoes subtitle edits as part of the segment history", () => {
    const segments = useSegmentStore();
    const subtitles = useSubtitles();
    segments.init([{ start: 0, end: 10, name: "A", checked: true }]);

    const segmentId = segments.rawCuts[0].id;
    subtitles.setForSegment(segmentId, "subtitle A");

    segments.undo();
    expect(subtitles.getBySourceId(segmentId)).toHaveLength(0);

    segments.redo();
    expect(subtitles.getBySourceId(segmentId).map((item) => item.content)).toEqual(["subtitle A"]);
  });

  it("restores deleted segment subtitles on undo and removes them again on redo", () => {
    const segments = useSegmentStore();
    const subtitles = useSubtitles();
    segments.init([
      { start: 0, end: 10, name: "A", checked: true },
      { start: 10, end: 20, name: "B", checked: true },
    ]);

    const deletedId = segments.rawCuts[1].id;
    subtitles.setForSegment(deletedId, "subtitle B");
    segments.removeSegment(deletedId);

    segments.undo();
    expect(segments.rawCuts.some((item) => item.id === deletedId)).toBe(true);
    expect(subtitles.getBySourceId(deletedId).map((item) => item.content)).toEqual(["subtitle B"]);

    segments.redo();
    expect(segments.rawCuts.some((item) => item.id === deletedId)).toBe(false);
    expect(subtitles.getBySourceId(deletedId)).toHaveLength(0);
  });

  it("restores both subtitle links when undoing a forward merge", () => {
    const segments = useSegmentStore();
    const subtitles = useSubtitles();
    segments.init([
      { start: 0, end: 10, name: "A", checked: true },
      { start: 10, end: 20, name: "B", checked: true },
    ]);

    const firstId = segments.rawCuts[0].id;
    const secondId = segments.rawCuts[1].id;
    subtitles.setForSegment(firstId, "subtitle A");
    subtitles.setForSegment(secondId, "subtitle B");

    expect(segments.mergeForward(secondId)).toBe(true);
    expect(subtitles.getBySourceId(firstId)).toHaveLength(0);
    expect(subtitles.getBySourceId(secondId)[0].content).toBe("subtitle A\nsubtitle B");

    segments.undo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual([firstId, secondId]);
    expect(subtitles.getBySourceId(firstId)[0].content).toBe("subtitle A");
    expect(subtitles.getBySourceId(secondId)[0].content).toBe("subtitle B");

    segments.redo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual([secondId]);
    expect(subtitles.getBySourceId(secondId)[0].content).toBe("subtitle A\nsubtitle B");
  });
  it("restores both subtitle links when undoing a backward merge", () => {
    const segments = useSegmentStore();
    const subtitles = useSubtitles();
    segments.init([
      { start: 0, end: 10, name: "A", checked: true },
      { start: 10, end: 20, name: "B", checked: true },
    ]);

    const firstId = segments.rawCuts[0].id;
    const secondId = segments.rawCuts[1].id;
    subtitles.setForSegment(firstId, "subtitle A");
    subtitles.setForSegment(secondId, "subtitle B");

    expect(segments.mergeBackward(firstId)).toBe(true);
    expect(subtitles.getBySourceId(secondId)).toHaveLength(0);
    expect(subtitles.getBySourceId(firstId)[0].content).toBe("subtitle A\nsubtitle B");

    segments.undo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual([firstId, secondId]);
    expect(subtitles.getBySourceId(firstId)[0].content).toBe("subtitle A");
    expect(subtitles.getBySourceId(secondId)[0].content).toBe("subtitle B");

    segments.redo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual([firstId]);
    expect(subtitles.getBySourceId(firstId)[0].content).toBe("subtitle A\nsubtitle B");
  });

  it("keeps global subtitles intact when a segment is removed and history is replayed", () => {
    const segments = useSegmentStore();
    const subtitles = useSubtitles();
    segments.init(
      [
        { start: 0, end: 10, name: "A", checked: true },
        { start: 10, end: 20, name: "B", checked: true },
      ],
      [{ sourceId: null, content: "global subtitle" }],
    );

    const deletedId = segments.rawCuts[1].id;
    subtitles.setForSegment(deletedId, "subtitle B");
    segments.removeSegment(deletedId);

    expect(subtitles.getGlobal().map((item) => item.content)).toEqual(["global subtitle"]);
    segments.undo();
    expect(subtitles.getGlobal().map((item) => item.content)).toEqual(["global subtitle"]);
    expect(subtitles.getBySourceId(deletedId).map((item) => item.content)).toEqual(["subtitle B"]);

    segments.redo();
    expect(subtitles.getGlobal().map((item) => item.content)).toEqual(["global subtitle"]);
    expect(subtitles.getBySourceId(deletedId)).toHaveLength(0);
  });

  it("undoes and redoes a batch import into an empty project as one operation", () => {
    const segments = useSegmentStore();
    segments.init([]);

    const imported = segments.addSegments([
      { start: 0, end: 10, name: "chapter A", checked: true },
      { start: 10, end: 20, name: "chapter B", checked: true },
      { start: 20, end: 30, name: "chapter C", checked: true },
    ]);

    expect(segments.rawCuts.map((item) => item.name)).toEqual(["chapter A", "chapter B", "chapter C"]);
    segments.undo();
    expect(segments.rawCuts).toHaveLength(0);

    segments.redo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual(imported.map((item) => item.id));
  });

  it("imports Bilibili chapter JSON as one undoable batch and reuses generated IDs on redo", () => {
    const segments = useSegmentStore();
    const subtitles = useSubtitles();
    segments.init([{ start: 0, end: 10, name: "existing", checked: true }]);
    const existingId = segments.rawCuts[0].id;
    subtitles.setForSegment(existingId, "existing subtitle");

    const imported = parseBilibiliUserscriptChapters({
      bvid: "BV1xx411c7mD",
      cid: 456,
      title: "fixture",
      chapters: [
        { from: 10, to: 20, title: "chapter A" },
        { from: 20, to: 30, title: "chapter B" },
      ],
    }, 30);
    const added = segments.addSegments(imported.chapters);
    const importedIds = added.map((segment) => segment.id);

    expect(segments.rawCuts.map((segment) => segment.name)).toEqual([
      "existing",
      "chapter A",
      "chapter B",
    ]);
    expect(subtitles.getBySourceId(existingId).map((item) => item.content)).toEqual([
      "existing subtitle",
    ]);

    segments.undo();
    expect(segments.rawCuts.map((segment) => segment.id)).toEqual([existingId]);
    expect(subtitles.getBySourceId(existingId).map((item) => item.content)).toEqual([
      "existing subtitle",
    ]);

    segments.redo();
    expect(segments.rawCuts.map((segment) => segment.id)).toEqual([existingId, ...importedIds]);
    expect(subtitles.getBySourceId(existingId).map((item) => item.content)).toEqual([
      "existing subtitle",
    ]);
  });

  it("preserves existing segments and separates consecutive batch import undo steps", () => {
    const segments = useSegmentStore();
    segments.init([{ start: 0, end: 10, name: "existing", checked: true }]);
    const existingId = segments.rawCuts[0].id;

    segments.addSegments([{ start: 10, end: 20, name: "chapter A", checked: true }]);
    const firstBatchId = segments.rawCuts[1].id;
    segments.addSegments([{ start: 20, end: 30, name: "chapter B", checked: true }]);

    segments.undo();
    expect(segments.rawCuts.map((item) => item.name)).toEqual(["existing", "chapter A"]);
    segments.undo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual([existingId]);

    segments.redo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual([existingId, firstBatchId]);
    segments.redo();
    expect(segments.rawCuts.map((item) => item.name)).toEqual(["existing", "chapter A", "chapter B"]);
  });

  it("preserves LLC segment tags through validation, store loading, and save projection", () => {
    const segments = useSegmentStore();
    const tags = ["highlight", "chapter", { source: "legacy-llc", color: "gold" }];
    const validated = validateProjectData({
      version: 1,
      cutSegments: [{ start: 5, end: 15, name: "tagged legacy segment", tags }],
      subtitles: [],
    });

    segments.init(validated.cutSegments.map((item) => ({ ...item, checked: true })));

    expect(segments.rawCuts[0].tags).toEqual(tags);
    const savedCutSegments = segments.rawCuts.map(({ start, end, name, tags: segmentTags }) => ({
      start,
      end,
      name,
      tags: segmentTags,
    }));
    expect(savedCutSegments).toEqual([
      { start: 5, end: 15, name: "tagged legacy segment", tags },
    ]);
  });

  it("does not restore the previous project's segment or subtitle history after loading another project", () => {
    const segments = useSegmentStore();
    const subtitles = useSubtitles();

    segments.init(
      [{ start: 0, end: 10, name: "project A", checked: true }],
      (loaded) => [{ sourceId: loaded[0].id, content: "project A subtitle" }],
    );
    const projectAId = segments.rawCuts[0].id;
    segments.addSegments([{ start: 10, end: 20, name: "project A imported", checked: true }]);

    segments.init(
      [{ start: 0, end: 15, name: "project B", checked: true }],
      (loaded) => [{ sourceId: loaded[0].id, content: "project B subtitle" }],
    );
    const projectBId = segments.rawCuts[0].id;

    expect(subtitles.getBySourceId(projectAId)).toHaveLength(0);
    expect(subtitles.getBySourceId(projectBId).map((item) => item.content)).toEqual(["project B subtitle"]);

    segments.undo();
    expect(segments.rawCuts.map((item) => item.id)).toEqual([projectBId]);
    expect(segments.rawCuts.map((item) => item.name)).toEqual(["project B"]);
    expect(subtitles.getBySourceId(projectAId)).toHaveLength(0);
    expect(subtitles.getBySourceId(projectBId).map((item) => item.content)).toEqual(["project B subtitle"]);
  });

});
