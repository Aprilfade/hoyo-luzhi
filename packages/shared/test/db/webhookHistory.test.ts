import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import WebhookHistoryModel from "../../src/db/model/webhookHistory.js";

describe("WebhookHistoryModel", () => {
  let db: InstanceType<typeof Database> | undefined;
  let model: WebhookHistoryModel;

  const createModel = () => {
    db = new Database(":memory:");
    model = new WebhookHistoryModel({ db });
    return model;
  };

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  const record = (eventId: string, receivedAt: number, overrides: Partial<{
    event_type: string;
    room_id: string;
    status: "received" | "accepted" | "ignored" | "failed";
  }> = {}) => ({
    event_id: eventId,
    event_type: overrides.event_type ?? "FileClosed",
    room_id: overrides.room_id ?? "1001",
    platform: "bilibili",
    software: "blrec",
    file_path: `C:/recordings/${eventId}.mp4`,
    title: "直播标题",
    username: "主播",
    received_at: receivedAt,
  });

  it("creates an index for event-type history filtering", () => {
    const store = createModel();
    const indexes = db!
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((row: any) => row.name);
    expect(indexes).toContain("idx_webhook_history_event_received");
    expect(store.queryPage({ page: 1, pageSize: 10, eventType: "FileClosed" }).total).toBe(0);
  });

  it("persists normalized events and starts them in received state", () => {
    const store = createModel();
    store.add(record("event-1", 1_000));
    const result = store.queryPage({ page: 1, pageSize: 10 });
    expect(result.total).toBe(1);
    expect(result.data[0]).toMatchObject({
      event_id: "event-1",
      event_type: "FileClosed",
      room_id: "1001",
      status: "received",
      error_message: null,
      received_at: 1_000,
    });
  });

  it("updates lifecycle status and preserves the failure reason", () => {
    const store = createModel();
    store.add(record("event-1", 1_000));
    expect(store.updateStatus("event-1", "failed", "测试失败")).toBe(1);
    expect(store.queryPage({ page: 1, pageSize: 10 }).data[0]).toMatchObject({
      status: "failed",
      error_message: "测试失败",
    });
  });

  it("filters by status, event type, room and a half-open time range", () => {
    const store = createModel();
    store.add(record("event-1", 1_000, { status: "received", room_id: "1001" }));
    store.add(record("event-2", 2_000, { event_type: "FileOpening", room_id: "1001" }));
    store.add(record("event-3", 2_000, { room_id: "2002" }));
    store.add(record("event-4", 3_000, { event_type: "FileOpening", room_id: "1001" }));
    store.updateStatus("event-2", "accepted");
    store.updateStatus("event-4", "accepted");

    const result = store.queryPage({
      page: 1,
      pageSize: 10,
      status: "accepted",
      eventType: "FileOpening",
      roomId: "1001",
      startTime: 2_000,
      endTime: 3_000,
    });
    expect(result.total).toBe(1);
    expect(result.data.map((item) => item.event_id)).toEqual(["event-2"]);
  });

  it("paginates newest events first with stable ordering", () => {
    const store = createModel();
    store.add(record("event-1", 1_000));
    store.add(record("event-2", 2_000));
    store.add(record("event-3", 2_000));
    const firstPage = store.queryPage({ page: 1, pageSize: 2 });
    const secondPage = store.queryPage({ page: 2, pageSize: 2 });
    expect(firstPage.data.map((item) => item.event_id)).toEqual(["event-3", "event-2"]);
    expect(secondPage.data.map((item) => item.event_id)).toEqual(["event-1"]);
  });

  it("supports the complete processing lifecycle status set", () => {
    const store = createModel();
    store.add(record("event-1", 1_000));

    expect(store.updateStatus("event-1", "processing")).toBe(1);
    expect(store.queryPage({ page: 1, pageSize: 10 }).data[0].status).toBe("processing");

    expect(store.updateStatus("event-1", "processed")).toBe(1);
    expect(store.queryPage({ page: 1, pageSize: 10 }).data[0].status).toBe("processed");

    expect(store.updateStatus("event-1", "skipped", "文件大小不符合要求")).toBe(1);
    expect(store.queryPage({ page: 1, pageSize: 10 }).data[0]).toMatchObject({
      status: "skipped",
      error_message: "文件大小不符合要求",
    });
  });

  it("rejects duplicate event identifiers", () => {
    const store = createModel();
    store.add(record("event-1", 1_000));
    expect(() => store.add(record("event-1", 2_000))).toThrow();
  });
});
