import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import RecordHistoryModel from "../../src/db/model/recordHistory.js";

describe("RecordHistoryModel.getStreamerLeaderboard", () => {
  let db: InstanceType<typeof Database>;
  let model: RecordHistoryModel;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(`
      CREATE TABLE streamer (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        room_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        created_at INTEGER
      );
    `);
    model = new RecordHistoryModel({ db });
    db.prepare("INSERT INTO streamer (id, name, room_id, platform) VALUES (?, ?, ?, ?)").run(
      1,
      "主播 A",
      "1001",
      "Bilibili",
    );
    db.prepare("INSERT INTO streamer (id, name, room_id, platform) VALUES (?, ?, ?, ?)").run(
      2,
      "主播 B",
      "2002",
      "DouYu",
    );
  });

  afterEach(() => {
    db.close();
  });

  const insertRecord = (record: {
    streamerId: number;
    liveId?: string | null;
    start: number;
    end?: number | null;
    duration?: number | null;
    danma?: number | null;
    interact?: number | null;
  }) => {
    db.prepare(`
      INSERT INTO record_history (
        streamer_id, live_id, live_start_time, record_start_time,
        record_end_time, title, video_duration, danma_num, interact_num
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.streamerId,
      record.liveId ?? null,
      Math.floor(record.start / 1000),
      record.start,
      record.end ?? null,
      "测试直播",
      record.duration ?? null,
      record.danma ?? null,
      record.interact ?? null,
    );
  };

  it("aggregates sessions, clips and fallback durations per streamer", () => {
    insertRecord({ streamerId: 1, liveId: "live-a", start: 1_000, duration: 60, danma: 20, interact: 8 });
    insertRecord({ streamerId: 1, liveId: "live-a", start: 2_000, duration: 30, danma: 10, interact: 4 });
    insertRecord({ streamerId: 1, liveId: null, start: 3_000, end: 8_000, danma: 5, interact: 2 });
    insertRecord({ streamerId: 2, liveId: "live-b", start: 4_000, duration: 120, danma: 100, interact: 40 });

    const result = model.getStreamerLeaderboard({
      page: 1,
      pageSize: 10,
      orderBy: "totalDuration",
    });

    expect(result.total).toBe(2);
    expect(result.data[0]).toMatchObject({
      streamerId: 2,
      sessionCount: 1,
      clipCount: 1,
      totalDuration: 120,
      totalDanmaNum: 100,
      totalInteractNum: 40,
      lastRecordTime: 4_000,
    });
    expect(result.data[1]).toMatchObject({
      streamerId: 1,
      sessionCount: 2,
      clipCount: 3,
      totalDuration: 95,
      totalDanmaNum: 35,
      totalInteractNum: 14,
      lastRecordTime: 3_000,
    });
  });

  it("uses a half-open time range and supports metric ordering and pagination", () => {
    insertRecord({ streamerId: 1, liveId: "before", start: 999, duration: 500, danma: 500 });
    insertRecord({ streamerId: 1, liveId: "inside", start: 1_000, duration: 10, danma: 10 });
    insertRecord({ streamerId: 2, liveId: "inside-b", start: 1_500, duration: 20, danma: 30 });
    insertRecord({ streamerId: 2, liveId: "at-end", start: 2_000, duration: 100, danma: 100 });

    const result = model.getStreamerLeaderboard({
      page: 1,
      pageSize: 1,
      startTime: 1_000,
      endTime: 2_000,
      orderBy: "totalDanmaNum",
    });

    expect(result.total).toBe(2);
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({
      streamerId: 2,
      sessionCount: 1,
      clipCount: 1,
      totalDanmaNum: 30,
    });

    const secondPage = model.getStreamerLeaderboard({
      page: 2,
      pageSize: 1,
      startTime: 1_000,
      endTime: 2_000,
      orderBy: "totalDanmaNum",
    });
    expect(secondPage.data[0]).toMatchObject({
      streamerId: 1,
      totalDanmaNum: 10,
    });
  });

  it("returns an empty page for an empty time range", () => {
    insertRecord({ streamerId: 1, liveId: "old", start: 1_000, duration: 60 });

    expect(
      model.getStreamerLeaderboard({
        page: 1,
        pageSize: 10,
        startTime: 5_000,
        endTime: 6_000,
        orderBy: "sessionCount",
      }),
    ).toEqual({ data: [], total: 0 });
  });
});
