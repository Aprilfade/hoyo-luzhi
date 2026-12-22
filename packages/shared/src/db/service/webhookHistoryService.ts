import type WebhookHistoryModel, {
  WebhookHistoryQuery,
  WebhookHistoryRecord,
  WebhookHistoryStatus,
} from "../model/webhookHistory.js";

export default class WebhookHistoryService {
  constructor(private readonly model: WebhookHistoryModel) {}

  add(record: Omit<WebhookHistoryRecord, "status" | "error_message" | "updated_at">) {
    return this.model.add(record);
  }

  updateStatus(eventId: string, status: WebhookHistoryStatus, errorMessage: string | null = null) {
    return this.model.updateStatus(eventId, status, errorMessage);
  }

  paginate(query: WebhookHistoryQuery) {
    return this.model.paginate(query);
  }
}
