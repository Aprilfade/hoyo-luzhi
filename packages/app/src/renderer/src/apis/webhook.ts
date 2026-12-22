import request from "./request";

export type WebhookHistoryStatus =
  | "received"
  | "accepted"
  | "ignored"
  | "failed"
  | "processing"
  | "processed"
  | "skipped";

export interface WebhookHistoryItem {
  id: number;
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
  page?: number;
  pageSize?: number;
  status?: WebhookHistoryStatus;
  eventType?: string;
  roomId?: string;
  startTime?: number;
  endTime?: number;
}

export interface WebhookHistoryResponse {
  code: number;
  data: WebhookHistoryItem[];
  pagination: {
    total: number;
    page: number;
    pageSize: number;
  };
}

export async function getWebhookHistory(params: WebhookHistoryQuery = {}) {
  const res = await request.get("/record-history/webhook-history", { params });
  return res.data as WebhookHistoryResponse;
}

export default { getWebhookHistory };
