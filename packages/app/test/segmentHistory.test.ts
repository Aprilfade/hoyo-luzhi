import { describe, expect, it } from "vitest";
import { reconcileNextSegmentIndex, reconcileSelectedSegmentId, resetHistoryForProjectLoad, seedHistoryForBatch, useHistoryStore } from "../src/renderer/src/stores/segmentHistory";

describe("segment history", () => {
  it("restores snapshots through undo and redo without sharing mutable objects", () => {
    const history = useHistoryStore<{ id: string; name: string }[]>({ limit: 10 });
    const first = [{ id: "a", name: "原片段" }];
    history.add(first);
    first[0].name = "外部修改";
    history.add([{ id: "a", name: "更新片段" }, { id: "b", name: "新增片段" }]);

    history.undo();
    expect(history.state.value).toEqual([{ id: "a", name: "原片段" }]);

    history.redo();
    expect(history.state.value).toEqual([
      { id: "a", name: "更新片段" },
      { id: "b", name: "新增片段" },
    ]);
  });

  it("restores segment and subtitle associations together", () => {
    type Snapshot = {
      segments: Array<{ id: string }>;
      subtitles: Array<{ id: string; sourceId: string | null; content: string }>;
    };
    const history = useHistoryStore<Snapshot>({ limit: 10 });
    const beforeDelete: Snapshot = {
      segments: [{ id: "segment-a" }, { id: "segment-b" }],
      subtitles: [{ id: "subtitle-b", sourceId: "segment-b", content: "B subtitle" }],
    };
    const afterDelete: Snapshot = {
      segments: [{ id: "segment-a" }],
      subtitles: [],
    };

    history.add(beforeDelete);
    history.add(afterDelete);

    history.undo();
    expect(history.state.value).toEqual(beforeDelete);

    history.redo();
    expect(history.state.value).toEqual(afterDelete);
  });

  it("restores merged subtitle links as part of the same history snapshot", () => {
    type Snapshot = {
      segments: Array<{ id: string }>;
      subtitles: Array<{ id: string; sourceId: string | null; content: string }>;
    };
    const history = useHistoryStore<Snapshot>({ limit: 10 });
    history.add({
      segments: [{ id: "segment-a" }, { id: "segment-b" }],
      subtitles: [
        { id: "subtitle-a", sourceId: "segment-a", content: "A" },
        { id: "subtitle-b", sourceId: "segment-b", content: "B" },
      ],
    });
    history.add({
      segments: [{ id: "segment-a" }],
      subtitles: [{ id: "subtitle-a", sourceId: "segment-a", content: "A\\nB" }],
    });

    history.undo();
    expect(history.state.value?.subtitles.map(({ sourceId, content }) => ({ sourceId, content }))).toEqual([
      { sourceId: "segment-a", content: "A" },
      { sourceId: "segment-b", content: "B" },
    ]);
    history.redo();
    expect(history.state.value?.subtitles).toEqual([
      { id: "subtitle-a", sourceId: "segment-a", content: "A\\nB" },
    ]);
  });

  it("drops the redo branch after recording a new state following undo", () => {
    const history = useHistoryStore<number>({ limit: 10 });
    history.add(1);
    history.add(2);
    history.add(3);
    history.undo();
    history.add(4);
    history.redo();
    expect(history.state.value).toBe(4);
    expect(history.history).toEqual([1, 2, 4]);
  });

  it("keeps the history bounded while preserving the newest snapshot", () => {
    const history = useHistoryStore<number>({ limit: 2 });
    history.add(1);
    history.add(2);
    history.add(3);
    history.undo();
    expect(history.state.value).toBe(2);
    history.redo();
    expect(history.state.value).toBe(3);
    expect(history.history).toEqual([2, 3]);
  });

  it("reports unavailable undo and redo without changing the current snapshot", () => {
    const history = useHistoryStore<number>({ limit: 10 });

    expect(history.undo()).toBe(false);
    expect(history.redo()).toBe(false);
    expect(history.state.value).toBeUndefined();

    history.add(1);
    expect(history.undo()).toBe(false);
    expect(history.state.value).toBe(1);
    expect(history.redo()).toBe(false);
    expect(history.state.value).toBe(1);
  });

  it("clears both snapshots and the exposed state", () => {
    const history = useHistoryStore<number>({ limit: 10 });
    history.add(1);
    history.clear();
    expect(history.isEmpty()).toBe(true);
    expect(history.state.value).toBeUndefined();
    history.undo();
    expect(history.state.value).toBeUndefined();
  });
});



describe("project load history baseline", () => {
  it("replaces stale project history with one complete loaded snapshot", () => {
    const history = useHistoryStore<{ id: string }[]>({ limit: 30 });
    const previousProject = [{ id: "previous-a" }, { id: "previous-b" }];
    const loadedProject = [{ id: "loaded-a" }, { id: "loaded-b" }, { id: "loaded-c" }];
    const importedProject = [...loadedProject, { id: "chapter-1" }];

    history.add(previousProject);
    history.add([{ id: "partially-loaded" }]);

    resetHistoryForProjectLoad(history, loadedProject);
    history.add(importedProject);

    expect(history.history).toHaveLength(2);
    history.undo();
    expect(history.state.value).toEqual(loadedProject);
    history.redo();
    expect(history.state.value).toEqual(importedProject);
  });

  it("does not leave snapshots from a previous project after loading an empty project", () => {
    const history = useHistoryStore<{ id: string }[]>({ limit: 30 });
    history.add([{ id: "previous-project" }]);

    resetHistoryForProjectLoad(history, []);

    expect(history.history).toEqual([[]]);
    history.undo();
    expect(history.state.value).toEqual([]);
  });
});

describe("batch import history seeding", () => {
  it("makes a batch imported into an empty project undoable back to empty", () => {
    const history = useHistoryStore<{ id: string }[]>({ limit: 10 });
    const emptyProject: { id: string }[] = [];
    const importedProject = [{ id: "chapter-1" }, { id: "chapter-2" }];

    seedHistoryForBatch(history, emptyProject);
    history.add(importedProject);

    history.undo();
    expect(history.state.value).toEqual([]);

    history.redo();
    expect(history.state.value).toEqual(importedProject);
  });

  it("keeps consecutive batch imports as separate undo and redo steps", () => {
    const history = useHistoryStore<{ id: string }[]>({ limit: 10 });
    const emptyProject: { id: string }[] = [];
    const firstBatch = [{ id: "chapter-1" }, { id: "chapter-2" }];
    const secondBatch = [...firstBatch, { id: "chapter-3" }];

    seedHistoryForBatch(history, emptyProject);
    history.add(firstBatch);
    history.add(secondBatch);

    history.undo();
    expect(history.state.value).toEqual(firstBatch);
    history.undo();
    expect(history.state.value).toEqual(emptyProject);

    history.redo();
    expect(history.state.value).toEqual(firstBatch);
    history.redo();
    expect(history.state.value).toEqual(secondBatch);
  });

  it("preserves the existing project as the single undo target for a batch import", () => {
    const history = useHistoryStore<{ id: string }[]>({ limit: 10 });
    const existingProject = [{ id: "existing-1" }, { id: "existing-2" }];
    const importedProject = [...existingProject, { id: "chapter-1" }];

    history.add(existingProject);
    seedHistoryForBatch(history, existingProject);
    history.add(importedProject);

    expect(history.history).toHaveLength(2);
    history.undo();
    expect(history.state.value).toEqual(existingProject);
    history.redo();
    expect(history.state.value).toEqual(importedProject);
  });
});

describe("segment index allocator reconciliation", () => {
  it("does not reuse indexes after undoing an added segment", () => {
    expect(
      reconcileNextSegmentIndex(2, [{ index: 0 }, { index: 1 }]),
    ).toBe(2);
  });

  it("recovers the next index after undoing a clear operation", () => {
    expect(reconcileNextSegmentIndex(0, [{ index: 0 }, { index: 1 }, { index: 2 }])).toBe(3);
  });

  it("keeps the allocator monotonic when redoing an older snapshot", () => {
    expect(reconcileNextSegmentIndex(5, [{ index: 0 }])).toBe(5);
  });
});

describe("selected segment reconciliation", () => {
  const segments = [{ id: "first" }, { id: "last" }];

  it("preserves the selected ID when it exists in the restored snapshot", () => {
    expect(reconcileSelectedSegmentId(segments, "first")).toBe("first");
  });

  it("selects the last restored segment when the previous ID disappeared", () => {
    expect(reconcileSelectedSegmentId(segments, "removed")).toBe("last");
  });

  it("clears selection when the restored project is empty", () => {
    expect(reconcileSelectedSegmentId([], "removed")).toBeNull();
  });
});
