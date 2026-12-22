import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import RecordHistoryModel from "../../src/db/model/recordHistory.js";

describe("RecordHistoryModel.getDashboardStats", () => {
  let db: InstanceType<typeof Database> | undefined;

  const createModel = () => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    // record_history declares a foreign key to streamer; provide the minimal
    // referenced table so these tests exercise the real insert path.
    db.exec("CREATE TABLE streamer (id INTEGER PRIMARY KEY)");
    db.prepare("INSERT INTO streamer (id) VALUES (1), (2)").run();
    return new RecordHistoryModel({ db });
  };

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it("aggregates records and deduplicates live sessions per streamer", () => {
    const model = createModel();
    model.add({
      streamer_id: 1,
      live_id: "live-1",
      live_start_time: 900,
      record_start_time: 1_000,
      title: "first segment",
      video_duration: 120,
      danma_num: 20,
      interact_num: 5,
    });
    model.add({
      streamer_id: 1,
      live_id: "live-1",
      live_start_time: 900,
      record_start_time: 2_000,
      title: "second segment",
      video_duration: 30,
      danma_num: 5,
      interact_num: 2,
    });
    model.add({
      streamer_id: 2,
      live_id: "live-1",
      live_start_time: 900,
      record_start_time: 3_000,
      title: "another streamer",
      video_duration: 10,
      danma_num: 1,
      interact_num: 1,
    });
    model.add({
      streamer_id: 2,
      live_start_time: 3_900,
      record_start_time: 4_000,
      title: "legacy record without live id",
      danma_num: 4,
    });

    expect(model.getDashboardStats()).toEqual({
      recordCount: 4,
      sessionCount: 2,
      totalVideoDuration: 160,
      totalDanmaNum: 30,
      totalInteractNum: 8,
    });
  });

  it("uses an inclusive start and exclusive end timestamp", () => {
    const model = createModel();
    for (const recordStartTime of [1_000, 2_000, 3_000]) {
      model.add({
        streamer_id: 1,
        live_id: `live-${recordStartTime}`,
        live_start_time: recordStartTime,
        record_start_time: recordStartTime,
        title: "range record",
        video_duration: 10,
        danma_num: 2,
        interact_num: 1,
      });
    }

    expect(model.getDashboardStats({ startTime: 2_000, endTime: 3_000 })).toEqual({
      recordCount: 1,
      sessionCount: 1,
      totalVideoDuration: 10,
      totalDanmaNum: 2,
      totalInteractNum: 1,
    });
  });

  it("returns zero values when there are no matching records", () => {
    const model = createModel();
    expect(model.getDashboardStats()).toEqual({
      recordCount: 0,
      sessionCount: 0,
      totalVideoDuration: 0,
      totalDanmaNum: 0,
      totalInteractNum: 0,
    });
  });
});
