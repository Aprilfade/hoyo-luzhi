import { getMonitorDanmaSocket } from "@renderer/apis/common";

const retryDelays = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000];
const openErrorGraceMs = retryDelays[0];

export type DanmakuRetry = {
  paused: boolean;
  retry: () => void;
};

type Callbacks = {
  onMessage: (id: string, message: Record<string, unknown>) => void;
  onRoomError: (id: string, error: string) => void;
  onFatal: (error: string) => void;
  onRetryChange?: (retry: DanmakuRetry | null) => void;
};

export function createMonitorDanmaSocket(callbacks: Callbacks) {
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let openErrorTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingRetry: DanmakuRetry | null = null;
  let retryIndex = 0;
  let retriesAfterQuickClose: number | undefined;
  let generation = 0;
  let opening = false;
  let destroyed = false;
  let roomIds: string[] = [];
  // A room that leaves an open subscription may still have frames in flight.
  // Force a fresh socket before accepting that room again, since the protocol
  // carries no subscription generation with each frame.
  const retiredRoomIds = new Set<string>();

  const clearReconnect = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (pendingRetry) {
      pendingRetry = null;
      callbacks.onRetryChange?.(null);
    }
  };
  const resetRetries = () => {
    retryIndex = 0;
    retriesAfterQuickClose = undefined;
  };
  const detachSocket = () => {
    const current = socket;
    if (!current) return;
    if (openErrorTimer) clearTimeout(openErrorTimer);
    openErrorTimer = null;
    current.onopen = null;
    current.onmessage = null;
    current.onclose = null;
    current.onerror = null;
    socket = null;
    retiredRoomIds.clear();
    return current;
  };
  const sendRooms = () => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "set_rooms", ids: roomIds }));
    }
  };
  const scheduleReconnect = () => {
    if (destroyed || !roomIds.length || pendingRetry) return;
    const paused =
      retryIndex >= retryDelays.length || retriesAfterQuickClose === retryDelays.length;
    // Only the first of a click and its timer may start this attempt.
    const run = (manual: boolean) => {
      if (pendingRetry !== attempt) return;
      clearReconnect();
      if (manual) {
        resetRetries();
      } else {
        retryIndex++;
        if (retriesAfterQuickClose !== undefined) retriesAfterQuickClose++;
      }
      void connect();
    };
    const attempt: DanmakuRetry = { paused, retry: () => run(true) };
    pendingRetry = attempt;
    if (!paused) reconnectTimer = setTimeout(() => run(false), retryDelays[retryIndex]);
    callbacks.onRetryChange?.(attempt);
  };
  const connect = async () => {
    if (destroyed || opening || socket || !roomIds.length) return;
    opening = true;
    const currentGeneration = ++generation;
    try {
      const nextSocket = await getMonitorDanmaSocket();
      if (destroyed || currentGeneration !== generation || !roomIds.length) {
        nextSocket.close();
        return;
      }
      socket = nextSocket;
      let openedAt: number | undefined;
      const onOpen = () => {
        if (socket !== nextSocket) return;
        openedAt = performance.now();
        retryIndex = 0;
        sendRooms();
      };
      nextSocket.onmessage = (event) => {
        if (socket !== nextSocket) return;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!data || typeof data !== "object" || typeof data.id !== "string") return;
        if (!roomIds.includes(data.id)) return;
        if (data.type === "danma" && data.message && typeof data.message === "object") {
          callbacks.onMessage(data.id, data.message as Record<string, unknown>);
        } else if (data.type === "error") {
          callbacks.onRoomError(data.id, String(data.message || "弹幕连接失败"));
        }
      };
      nextSocket.onerror = () => {
        // Some WebSocket implementations can report an error without delivering
        // a follow-up close event. Do not replace a healthy socket immediately,
        // but recover it when the close callback stays missing.
        if (socket !== nextSocket) return;
        if (nextSocket.readyState === WebSocket.OPEN) {
          // An open socket should normally emit close after error. Keep the
          // current subscription for a short grace period, then recover when
          // that follow-up event is missing.
          if (openErrorTimer) return;
          openErrorTimer = setTimeout(() => {
            openErrorTimer = null;
            if (socket !== nextSocket || nextSocket.readyState !== WebSocket.OPEN) return;
            detachSocket();
            try {
              nextSocket.close();
            } catch {
              // The retry is still scheduled when a failed implementation rejects close.
            }
            scheduleReconnect();
          }, openErrorGraceMs);
          return;
        }
        detachSocket();
        try {
          nextSocket.close();
        } catch {
          // The retry is still scheduled when a failed implementation rejects close.
        }
        scheduleReconnect();
      };
      nextSocket.onclose = (event) => {
        if (socket !== nextSocket) return;
        detachSocket();
        if (event.code === 1008) {
          destroyed = true;
          callbacks.onFatal("弹幕连接被拒绝，请检查连接权限");
          return;
        }
        // Opening resets the delay. Keep counting retries until a connection lasts at least 1s.
        if (openedAt !== undefined) {
          if (performance.now() - openedAt < retryDelays[0]) retriesAfterQuickClose ??= 0;
          else retriesAfterQuickClose = undefined;
        }
        scheduleReconnect();
      };
      if (nextSocket.readyState === WebSocket.OPEN) onOpen();
      else if (nextSocket.readyState === WebSocket.CLOSED) {
        // A factory can resolve after the handshake has already failed. No close
        // event is guaranteed after listeners are attached, so schedule recovery
        // explicitly instead of leaving a closed socket installed forever.
        detachSocket();
        scheduleReconnect();
      } else nextSocket.onopen = onOpen;
    } catch {
      if (currentGeneration === generation) scheduleReconnect();
    } finally {
      if (currentGeneration === generation) opening = false;
    }
  };

  const releaseSocket = () => {
    generation += 1;
    opening = false;
    clearReconnect();
    resetRetries();
    detachSocket()?.close();
  };

  return {
    setRooms(ids: string[]) {
      if (destroyed) return;
      // Reordering tiles changes the next connection's order, not the current subscriptions.
      const next = [...new Set(ids)];
      const changed = next.length !== roomIds.length || next.some((id) => !roomIds.includes(id));
      const removed = roomIds.filter((id) => !next.includes(id));
      for (const id of removed) retiredRoomIds.add(id);
      const readded = next.some((id) => retiredRoomIds.has(id));
      roomIds = next;
      if (!roomIds.length) {
        releaseSocket();
      } else if (socket && readded) {
        retiredRoomIds.clear();
        releaseSocket();
        void connect();
      } else if (socket) {
        if (changed) sendRooms();
      } else if (!pendingRetry) {
        retiredRoomIds.clear();
        void connect();
      }
    },
    close() {
      destroyed = true;
      roomIds = [];
      releaseSocket();
    },
  };
}
