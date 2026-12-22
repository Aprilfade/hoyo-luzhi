import { describe, expect, it } from "vitest";
import { reconcileSelectedSegmentId, useHistoryStore } from "../src/renderer/src/stores/segmentHistory";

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
