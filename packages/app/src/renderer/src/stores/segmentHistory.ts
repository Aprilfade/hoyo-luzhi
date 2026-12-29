import { cloneDeep } from "lodash-es";
import { ref } from "vue";

/** Keep a bounded, deep-cloned history for undo/redo operations. */
export function useHistoryStore<T>({ limit }: { limit: number }) {
  let history: T[] = [];
  let current = -1;

  const state = ref<T>();

  const add = (newState: T) => {
    if (current < history.length - 1) {
      history.splice(current + 1);
    }
    history.push(cloneDeep(newState));
    if (history.length > limit) {
      history.shift();
    } else {
      current++;
    }
    state.value = cloneDeep(newState);
  };

  const undo = (): boolean => {
    if (current <= 0) return false;
    current--;
    state.value = cloneDeep(history[current]);
    return true;
  };

  const redo = (): boolean => {
    if (current >= history.length - 1) return false;
    current++;
    state.value = cloneDeep(history[current]);
    return true;
  };

  const clear = () => {
    history = [];
    current = -1;
    state.value = undefined;
  };

  const isEmpty = () => history.length === 0;

  return {
    state,
    add,
    undo,
    redo,
    clear,
    isEmpty,
    get history() {
      return history;
    },
  };
}

/** Reset history to the loaded project's complete snapshot. */
export function resetHistoryForProjectLoad<T>(
  history: Pick<ReturnType<typeof useHistoryStore<T>>, "clear" | "add">,
  loadedState: T,
): void {
  history.clear();
  history.add(loadedState);
}

/** Seed the pre-import state only when a batch is the first history operation. */
export function seedHistoryForBatch<T>(
  history: Pick<ReturnType<typeof useHistoryStore<T>>, "isEmpty" | "add">,
  currentState: T,
): void {
  if (history.isEmpty()) history.add(currentState);
}

/** Keep the segment index allocator monotonic while restoring older snapshots. */
export function reconcileNextSegmentIndex<T extends { index: number }>(
  currentIndex: number,
  segments: T[],
): number {
  return segments.reduce((nextIndex, segment) => Math.max(nextIndex, segment.index + 1), currentIndex);
}

/** Preserve a selected segment only while its ID exists in the restored state. */
export function reconcileSelectedSegmentId<T extends { id: string }>(
  segments: T[],
  selectedId: string | null,
): string | null {
  if (selectedId && segments.some((segment) => segment.id === selectedId)) {
    return selectedId;
  }
  return segments[segments.length - 1]?.id ?? null;
}

export default useHistoryStore;
