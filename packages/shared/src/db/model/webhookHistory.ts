import BaseModel from "./baseModel.js";

import type { Database } from "better-sqlite3";

export type WebhookHistoryStatus =
  | "received"
  | "accepted"
  | "ignored"
  | "failed"
  | "processing"
  | "processed"
  | "skipped";

export interface WebhookHistoryRecord {
  event_id: string;
  event_type: string;
  room_id: string;
  platform: string;
  software: string;
  file_path: string;
  title: string;
  username: string;
  status: WebhookHistoryStatus;
  error_message: string | null;
  received_at: number;
  updated_at: number;
}

export interface WebhookHistoryQuery {
  page: number;
  pageSize: number;
  status?: WebhookHistoryStatus;
  eventType?: string;
  roomId?: string;
  startTime?: number;
  endTime?: number;
}

export default class WebhookHistoryModel extends BaseModel<WebhookHistoryRecord> {
  constructor({ db }: { db: Database }) {
    super(db, "webhook_event_history");
    this.createTable();
  }

  createTable() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_event_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        room_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        software TEXT NOT NULL,
        file_path TEXT NOT NULL,
        title TEXT NOT NULL,
        username TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('received', 'accepted', 'ignored', 'failed', 'processing', 'processed', 'skipped')
        ),
        error_message TEXT,
        received_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_webhook_history_received_at
        ON webhook_event_history(received_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_webhook_history_status_received
        ON webhook_event_history(status, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_webhook_history_room_received
        ON webhook_event_history(room_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS idx_webhook_history_event_received
        ON webhook_event_history(event_type, received_at DESC, id DESC);
    `);
  }

  add(record: Omit<WebhookHistoryRecord, "status" | "error_message" | "updated_at">) {
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO webhook_event_history (
        event_id, event_type, room_id, platform, software, file_path,
        title, username, status, error_message, received_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'received', NULL, ?, ?)
    `).run(
      record.event_id,
      record.event_type,
      record.room_id,
      record.platform,
      record.software,
      record.file_path,
      record.title,
      record.username,
      record.received_at,
      now,
    );
  }

  updateStatus(eventId: string, status: WebhookHistoryStatus, errorMessage: string | null = null) {
    return this.db.prepare(`
      UPDATE webhook_event_history
      SET status = ?, error_message = ?, updated_at = ?
      WHERE event_id = ?
    `).run(status, errorMessage, Date.now(), eventId).changes;
  }

  queryPage(query: WebhookHistoryQuery) {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (query.status) {
      conditions.push("status = ?");
      params.push(query.status);
    }
    if (query.eventType) {
      conditions.push("event_type = ?");
      params.push(query.eventType);
    }
    if (query.roomId) {
      conditions.push("room_id = ?");
      params.push(query.roomId);
    }
    if (query.startTime !== undefined) {
      conditions.push("received_at >= ?");
      params.push(query.startTime);
    }
    if (query.endTime !== undefined) {
      conditions.push("received_at < ?");
      params.push(query.endTime);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const total = (this.db.prepare(`
      SELECT COUNT(*) AS total FROM webhook_event_history ${where}
    `).get(...params) as { total: number }).total;
    const data = this.db.prepare(`
      SELECT * FROM webhook_event_history
      ${where}
      ORDER BY received_at DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(...params, query.pageSize, (query.page - 1) * query.pageSize) as WebhookHistoryRecord[];
    return { data, total, page: query.page, pageSize: query.pageSize };
  }
}
