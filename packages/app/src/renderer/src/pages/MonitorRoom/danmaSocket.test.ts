import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMonitorDanmaSocket } from "@renderer/apis/common";
import { createMonitorDanmaSocket } from "./danmaSocket";
import { deferred } from "./test/deferred";
import { FakeSocket } from "./test/fakeSocket";
import { LoopbackWebSocket, LoopbackWebSocketService } from "./test/loopbackWebSocket";

vi.mock("@renderer/apis/common", () => ({ getMonitorDanmaSocket: vi.fn() }));

const getSocket = vi.mocked(getMonitorDanmaSocket);

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  getSocket.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("danmaku retry limit and manual priority", () => {
  async function subscribe() {
    vi.useFakeTimers();
    getSocket.mockRejectedValue(new Error("unavailable"));
    const onFatal = vi.fn();
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal,
    });
    connection.setRooms(["a"]);
    await Promise.resolve();
    return { connection, onFatal };
  }

  it("bounds repeated opens followed by an immediate abnormal close", async () => {
    const sockets = Array.from({ length: 8 }, () => new FakeSocket());
    for (const socket of sockets) getSocket.mockResolvedValueOnce(socket as unknown as WebSocket);
    const { connection } = await subscribe();
    for (const socket of sockets) {
      socket.open();
      expect(socket.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
      socket.close(1006);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect.soft(getSocket).toHaveBeenCalledTimes(8);
    expect(vi.getTimerCount()).toBe(0);
    connection.close();
  });

  it("keeps a permission refusal terminal even after subscriptions change", async () => {
    const socket = new FakeSocket();
    getSocket.mockResolvedValueOnce(socket as unknown as WebSocket);
    const { connection, onFatal } = await subscribe();
    socket.open();
    socket.close(1008);
    connection.setRooms(["b"]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onFatal).toHaveBeenCalledOnce();
    expect(getSocket).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    connection.close();
  });

  it("counts failed handshakes between short connections toward the same limit", async () => {
    const sockets = Array.from({ length: 4 }, () => new FakeSocket());
    for (const socket of sockets) {
      getSocket
        .mockResolvedValueOnce(socket as unknown as WebSocket)
        .mockRejectedValueOnce(new Error("unavailable"));
    }
    const { connection } = await subscribe();
    for (const socket of sockets) {
      socket.open();
      socket.close(1006);
      await vi.advanceTimersByTimeAsync(3000);
    }
    expect.soft(getSocket).toHaveBeenCalledTimes(8);
    expect(vi.getTimerCount()).toBe(0);
    connection.close();
  });

  it.each([
    [999, 0],
    [1000, 0],
    [999, 60_000],
    [1000, -60_000],
  ])("checks the last open after %i ms and a %i ms wall clock shift", async (ms, shift) => {
    const first = new FakeSocket();
    const last = new FakeSocket();
    getSocket.mockResolvedValueOnce(first as unknown as WebSocket);
    for (let i = 0; i < 6; i++) getSocket.mockRejectedValueOnce(new Error("unavailable"));
    getSocket.mockResolvedValueOnce(last as unknown as WebSocket);
    const { connection } = await subscribe();
    first.open();
    first.close(1006);
    await vi.advanceTimersByTimeAsync(91_000);
    expect(getSocket).toHaveBeenCalledTimes(8);
    last.open();
    await vi.advanceTimersByTimeAsync(ms);
    if (shift) vi.setSystemTime(Date.now() + shift);
    last.close(1006);
    expect(vi.getTimerCount()).toBe(ms === 1000 ? 1 : 0);
    connection.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("monitor room danmaku socket", () => {
  it("isolates room frames across a loopback disconnect and reconnect", async () => {
    const service = new LoopbackWebSocketService();
    let connection: ReturnType<typeof createMonitorDanmaSocket> | undefined;
    try {
      const address = await service.address();
      getSocket.mockImplementation(
        async () => new LoopbackWebSocket(address) as unknown as WebSocket,
      );
      const retryChanges = vi.fn();
      const callbacks = {
        onMessage: vi.fn(),
        onRoomError: vi.fn(),
        onFatal: vi.fn(),
        onRetryChange: retryChanges,
      };
      connection = createMonitorDanmaSocket(callbacks);
      connection.setRooms(["room-a", "room-b"]);

      const first = await service.waitForConnection(0);
      await vi.waitFor(() =>
        expect(first.frames).toEqual([{ type: "set_rooms", ids: ["room-a", "room-b"] }]),
      );
      service.send(first, { type: "danma", id: "room-a", message: { text: "first" } });
      service.send(first, { type: "error", id: "room-b", message: "offline" });
      await vi.waitFor(() => {
        expect(callbacks.onMessage).toHaveBeenCalledExactlyOnceWith("room-a", { text: "first" });
        expect(callbacks.onRoomError).toHaveBeenCalledExactlyOnceWith("room-b", "offline");
      });

      connection.setRooms(["room-b"]);
      await vi.waitFor(() =>
        expect(first.frames).toEqual([
          { type: "set_rooms", ids: ["room-a", "room-b"] },
          { type: "set_rooms", ids: ["room-b"] },
        ]),
      );
      service.send(first, { type: "danma", id: "room-a", message: { text: "stale" } });
      service.send(first, { type: "danma", id: "room-b", message: { text: "current" } });
      await vi.waitFor(() =>
        expect(callbacks.onMessage).toHaveBeenNthCalledWith(2, "room-b", { text: "current" }),
      );

      service.closeConnection(first);
      await vi.waitFor(() => expect(retryChanges).toHaveBeenCalledWith(expect.any(Object)));
      const second = await service.waitForConnection(1);
      await vi.waitFor(() =>
        expect(second.frames).toEqual([{ type: "set_rooms", ids: ["room-b"] }]),
      );
      service.send(second, { type: "danma", id: "room-b", message: { text: "after reconnect" } });
      await vi.waitFor(() =>
        expect(callbacks.onMessage).toHaveBeenCalledWith("room-b", { text: "after reconnect" }),
      );
      expect(retryChanges).toHaveBeenLastCalledWith(null);
      expect(callbacks.onFatal).not.toHaveBeenCalled();
    } finally {
      connection?.close();
      await service.close();
    }
  });

  it("multiplexes rooms over one socket and closes it when no room needs danmaku", async () => {
    const socket = new FakeSocket();
    getSocket.mockResolvedValue(socket as unknown as WebSocket);
    const onMessage = vi.fn();
    const connection = createMonitorDanmaSocket({
      onMessage,
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });

    connection.setRooms(["room-a"]);
    await vi.waitFor(() => expect(getSocket).toHaveBeenCalledTimes(1));
    socket.open();
    expect(JSON.parse(socket.sent[0])).toEqual({ type: "set_rooms", ids: ["room-a"] });

    connection.setRooms(["room-a", "room-b"]);
    expect(JSON.parse(socket.sent[1])).toEqual({ type: "set_rooms", ids: ["room-a", "room-b"] });
    socket.receive({ type: "danma", id: "room-b", message: { type: "comment", text: "hi" } });
    expect(onMessage).toHaveBeenCalledWith("room-b", { type: "comment", text: "hi" });

    connection.setRooms([]);
    expect(socket.readyState).toBe(3);
    connection.close();
  });

  it("reconnects after a transient close and stops after an authorization failure", async () => {
    vi.useFakeTimers();
    const first = new FakeSocket();
    const second = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(first as unknown as WebSocket)
      .mockResolvedValueOnce(second as unknown as WebSocket);
    const onFatal = vi.fn();
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal,
    });

    connection.setRooms(["room-a"]);
    await Promise.resolve();
    first.open();
    first.fail();
    expect(getSocket).toHaveBeenCalledOnce();
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(getSocket).toHaveBeenCalledTimes(2);

    second.open();
    second.close(1008);
    expect(onFatal).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getSocket).toHaveBeenCalledTimes(2);
    connection.close();
  });

  it("sends unique room IDs only when membership changes on an open socket", async () => {
    const socket = new FakeSocket();
    const replacement = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(socket as unknown as WebSocket)
      .mockResolvedValueOnce(replacement as unknown as WebSocket);
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });
    connection.setRooms(["a", "a", "b"]);
    await Promise.resolve();
    socket.open();
    connection.setRooms(["a", "b"]);
    connection.setRooms(["b", "a", "b"]);
    connection.setRooms(["b", "c"]);
    connection.setRooms(["b", "c"]);
    connection.setRooms(["a", "b"]);
    expect(socket.sentFrames).toEqual([
      { type: "set_rooms", ids: ["a", "b"] },
      { type: "set_rooms", ids: ["b", "c"] },
    ]);
    await vi.waitFor(() => expect(getSocket).toHaveBeenCalledTimes(2));
    replacement.open();
    expect(replacement.sentFrames).toEqual([{ type: "set_rooms", ids: ["a", "b"] }]);
    connection.close();
  });

  it("subscribes even when the replacement has opened before the factory resolves", async () => {
    vi.useFakeTimers();
    const first = new FakeSocket();
    const replacement = new FakeSocket();
    const pending = deferred<WebSocket>();
    getSocket
      .mockResolvedValueOnce(first as unknown as WebSocket)
      .mockReturnValueOnce(pending.promise);
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });
    connection.setRooms(["a"]);
    await Promise.resolve();
    first.open();
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    connection.setRooms(["b"]);
    replacement.open();
    pending.resolve(replacement as unknown as WebSocket);
    await Promise.resolve();
    expect(replacement.sentFrames).toEqual([{ type: "set_rooms", ids: ["b"] }]);
    connection.setRooms(["b"]);
    expect(replacement.sent).toHaveLength(1);
    connection.close();
  });

  it("reconnects when the socket factory resolves an already closed socket", async () => {
    vi.useFakeTimers();
    const closed = new FakeSocket();
    closed.close();
    const replacement = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(closed as unknown as WebSocket)
      .mockResolvedValueOnce(replacement as unknown as WebSocket);
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });

    connection.setRooms(["a"]);
    await Promise.resolve();
    expect(closed.onopen).toBeNull();
    await vi.advanceTimersByTimeAsync(999);
    expect(getSocket).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(getSocket).toHaveBeenCalledTimes(2);
    replacement.open();
    expect(replacement.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
    connection.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers when a connecting socket errors without a close event", async () => {
    vi.useFakeTimers();
    const failed = new FakeSocket();
    const replacement = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(failed as unknown as WebSocket)
      .mockResolvedValueOnce(replacement as unknown as WebSocket);
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });

    connection.setRooms(["a"]);
    await Promise.resolve();
    failed.fail();
    expect(failed.onerror).toBeNull();
    await vi.advanceTimersByTimeAsync(999);
    expect(getSocket).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(getSocket).toHaveBeenCalledTimes(2);
    replacement.open();
    expect(replacement.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
    connection.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("recovers an open socket error when close never arrives", async () => {
    vi.useFakeTimers();
    const failed = new FakeSocket();
    const replacement = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(failed as unknown as WebSocket)
      .mockResolvedValueOnce(replacement as unknown as WebSocket);
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });

    connection.setRooms(["a"]);
    await Promise.resolve();
    failed.open();
    failed.fail();
    failed.fail();
    await vi.advanceTimersByTimeAsync(999);
    expect(getSocket).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(getSocket).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(getSocket).toHaveBeenCalledTimes(2);
    replacement.open();
    expect(replacement.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
    connection.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("detaches listeners on remote close and subscribes once per replacement", async () => {
    vi.useFakeTimers();
    const callbacks = { onMessage: vi.fn(), onRoomError: vi.fn(), onFatal: vi.fn() };
    const connection = createMonitorDanmaSocket(callbacks);
    const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
    for (const socket of sockets) getSocket.mockResolvedValueOnce(socket as unknown as WebSocket);
    connection.setRooms(["a"]);
    await Promise.resolve();
    for (const [index, socket] of sockets.entries()) {
      socket.open();
      expect(socket.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
      socket.receive({ type: "danma", id: "a", message: { text: "hello" } });
      expect(callbacks.onMessage).toHaveBeenCalledTimes(index + 1);
      const refused = index === sockets.length - 1;
      socket.close(refused ? 1008 : 1006);
      expect.soft([socket.onopen, socket.onmessage, socket.onclose]).toEqual([null, null, null]);
      expect(vi.getTimerCount()).toBe(refused ? 0 : 1);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(getSocket).toHaveBeenCalledTimes(3);
    expect(callbacks.onFatal).toHaveBeenCalledOnce();
    connection.close();
  });

  it("keeps the reconnect deadline and sends only the latest rooms on open", async () => {
    vi.useFakeTimers();
    const first = new FakeSocket();
    const second = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(first as unknown as WebSocket)
      .mockResolvedValueOnce(second as unknown as WebSocket);
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });
    connection.setRooms(["a", "b"]);
    await Promise.resolve();
    first.open();
    first.close(1006);
    await vi.advanceTimersByTimeAsync(500);
    connection.setRooms(["b"]);
    connection.setRooms(["b", "c"]);
    await vi.advanceTimersByTimeAsync(499);
    expect.soft(getSocket).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getSocket).toHaveBeenCalledTimes(2);
    second.open();
    expect(second.sent.map((value) => JSON.parse(value))).toEqual([
      { type: "set_rooms", ids: ["b", "c"] },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    connection.close();
  });

  it("preserves backoff across room updates and resets it on open", async () => {
    vi.useFakeTimers();
    const recovered = new FakeSocket();
    getSocket.mockRejectedValue(new Error("unavailable"));
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });
    connection.setRooms(["a"]);
    await Promise.resolve();
    const delays = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000];
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      connection.setRooms(["a"]);
      expect(getSocket).toHaveBeenCalledTimes(index + 1);
      expect(vi.getTimerCount()).toBe(1);
      if (index === delays.length - 1) {
        getSocket.mockResolvedValueOnce(recovered as unknown as WebSocket);
      }
      await vi.advanceTimersByTimeAsync(1);
      expect(getSocket).toHaveBeenCalledTimes(index + 2);
    }
    recovered.open();
    recovered.close(1006);
    await vi.advanceTimersByTimeAsync(999);
    expect(getSocket).toHaveBeenCalledTimes(delays.length + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getSocket).toHaveBeenCalledTimes(delays.length + 2);
    connection.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores messages and errors from removed rooms and released sockets", async () => {
    const first = new FakeSocket();
    const second = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(first as unknown as WebSocket)
      .mockResolvedValueOnce(second as unknown as WebSocket);
    const callbacks = { onMessage: vi.fn(), onRoomError: vi.fn(), onFatal: vi.fn() };
    const connection = createMonitorDanmaSocket(callbacks);
    connection.setRooms(["a", "b"]);
    await Promise.resolve();
    first.open();
    const staleMessage = first.onmessage!;
    const staleOpen = first.onopen!;
    connection.setRooms(["b"]);
    first.receive({ type: "error", id: "a" });
    first.receive({ type: "danma", id: "a", message: {} });
    connection.setRooms([]);
    connection.setRooms(["a"]);
    await Promise.resolve();
    second.open();
    staleOpen();
    staleMessage({ data: JSON.stringify({ type: "error", id: "a" }) });
    second.receive({ type: "danma", id: "a", message: { text: "current" } });
    connection.close();
    second.receive({ type: "error", id: "a" });
    expect(callbacks.onRoomError).not.toHaveBeenCalled();
    expect(callbacks.onMessage).toHaveBeenCalledExactlyOnceWith("a", { text: "current" });
    expect(second.sent).toHaveLength(1);
  });

  it("does not accept a frame from a room subscription that was removed and re-added", async () => {
    const first = new FakeSocket();
    const replacement = new FakeSocket();
    getSocket
      .mockResolvedValueOnce(first as unknown as WebSocket)
      .mockResolvedValueOnce(replacement as unknown as WebSocket);
    const onMessage = vi.fn();
    const onRoomError = vi.fn();
    const connection = createMonitorDanmaSocket({
      onMessage,
      onRoomError,
      onFatal: vi.fn(),
    });

    connection.setRooms(["a", "b"]);
    await Promise.resolve();
    first.open();
    const staleMessage = first.onmessage!;
    connection.setRooms(["b"]);
    connection.setRooms(["a", "b"]);
    staleMessage({ data: JSON.stringify({ type: "danma", id: "a", message: { text: "stale" } }) });
    staleMessage({ data: JSON.stringify({ type: "error", id: "a", message: "stale" }) });

    await vi.waitFor(() => expect(getSocket).toHaveBeenCalledTimes(2));
    replacement.open();
    replacement.receive({ type: "danma", id: "a", message: { text: "current" } });
    expect(onMessage).toHaveBeenCalledExactlyOnceWith("a", { text: "current" });
    expect(onRoomError).not.toHaveBeenCalled();
    connection.close();
  });

  it("cancels pending reconnects and closes a socket that resolves after unmount", async () => {
    vi.useFakeTimers();
    const first = new FakeSocket();
    const late = new FakeSocket();
    const pending = deferred<WebSocket>();
    getSocket
      .mockResolvedValueOnce(first as unknown as WebSocket)
      .mockReturnValueOnce(pending.promise);
    const callbacks = { onMessage: vi.fn(), onRoomError: vi.fn(), onFatal: vi.fn() };
    const connection = createMonitorDanmaSocket(callbacks);
    connection.setRooms(["a"]);
    await Promise.resolve();
    first.open();
    first.close(1006);
    expect(vi.getTimerCount()).toBe(1);
    connection.setRooms([]);
    expect(vi.getTimerCount()).toBe(0);
    connection.setRooms(["b"]);
    connection.close();
    pending.resolve(late as unknown as WebSocket);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(late.readyState).toBe(3);
    expect(getSocket).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["resolve", "reject"])("does not wait for the old socket to %s", async (outcome) => {
    vi.useFakeTimers();
    const pending = deferred<WebSocket>();
    const late = new FakeSocket();
    const current = new FakeSocket();
    getSocket
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(current as unknown as WebSocket);
    const connection = createMonitorDanmaSocket({
      onMessage: vi.fn(),
      onRoomError: vi.fn(),
      onFatal: vi.fn(),
    });
    connection.setRooms(["a"]);
    connection.setRooms([]);
    connection.setRooms(["b"]);
    await Promise.resolve();
    current.open();
    expect(getSocket).toHaveBeenCalledTimes(2);
    expect(JSON.parse(current.sent[0])).toEqual({ type: "set_rooms", ids: ["b"] });
    if (outcome === "resolve") pending.resolve(late as unknown as WebSocket);
    else pending.reject(new Error("released"));
    await Promise.resolve();
    if (outcome === "resolve") expect(late.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
    connection.close();
  });
});
