<template>
  <n-card class="webhook-history-panel" :bordered="false">
    <template #header>
      <div class="panel-heading">
        <div>
          <h2>Webhook 历史记录</h2>
          <span class="panel-caption">记录已接收的录播事件及分发状态</span>
        </div>
        <n-button size="small" secondary :loading="loading" @click="loadHistory">
          刷新
        </n-button>
      </div>
    </template>

    <div class="history-filters">
      <n-select
        v-model:value="statusFilter"
        size="small"
        clearable
        placeholder="全部状态"
        :options="statusOptions"
        @update:value="changeFilter"
      />
      <n-select
        v-model:value="eventFilter"
        size="small"
        clearable
        placeholder="全部事件"
        :options="eventOptions"
        @update:value="changeFilter"
      />
      <n-input
        v-model:value="roomFilter"
        size="small"
        clearable
        placeholder="房间号"
        @keyup.enter="changeFilter"
      />
      <n-date-picker
        v-model:value="timeRange"
        type="datetimerange"
        size="small"
        clearable
        start-placeholder="开始时间"
        end-placeholder="结束时间"
        @update:value="changeFilter"
      />
      <n-button size="small" type="primary" @click="changeFilter">筛选</n-button>
    </div>

    <div v-if="loading && items.length === 0" class="history-state">正在加载 Webhook 历史…</div>
    <n-alert v-else-if="error" type="warning" :show-icon="true">
      <div class="history-error">
        <span>{{ error }}</span>
        <n-button size="tiny" secondary @click="loadHistory">重试</n-button>
      </div>
    </n-alert>
    <n-empty v-else-if="items.length === 0" description="当前筛选条件下没有 Webhook 记录" />

    <div v-else class="history-list" :aria-busy="loading">
      <article v-for="item in items" :key="item.id" class="history-item">
        <div class="history-main">
          <div class="history-title">
            <n-tag size="small" :type="eventTagType(item.event_type)">
              {{ item.event_type }}
            </n-tag>
            <n-tag size="small" :type="statusTagType(item.status)">
              {{ statusLabel(item.status) }}
            </n-tag>
            <strong>{{ item.username || item.room_id }}</strong>
            <span class="history-room">房间 {{ item.room_id }}</span>
          </div>
          <div class="history-meta">
            {{ item.platform }} · {{ item.software }} · {{ formatTime(item.received_at) }}
          </div>
          <div class="history-path" :title="item.file_path">{{ item.file_path }}</div>
          <div v-if="item.error_message" class="history-error-message">
            {{ item.error_message }}
          </div>
          <div v-if="item.status === 'accepted'" class="history-status-note">
            已被 Webhook 处理器接收，正在等待事件配对或后续处理。
          </div>
          <div v-else-if="item.status === 'processing'" class="history-status-note">
            文件事件已配对，正在执行处理流程。
          </div>
          <div v-else-if="item.status === 'processed'" class="history-status-note">
            处理流程已执行完毕；不代表所有可选转码、同步或上传任务均成功。
          </div>
          <div v-else-if="item.status === 'skipped'" class="history-status-note">
            该事件因当前配置或文件条件未进入处理流程。
          </div>
        </div>
      </article>
    </div>

    <div v-if="pagination.total > pagination.pageSize" class="history-pagination">
      <span>共 {{ pagination.total }} 条</span>
      <n-pagination
        :page="pagination.page"
        :page-size="pagination.pageSize"
        :item-count="pagination.total"
        :page-slot="5"
        size="small"
        @update:page="changePage"
      />
    </div>
  </n-card>
</template>

<script setup lang="ts">
import { onMounted, ref } from "vue";
import { getWebhookHistory } from "@renderer/apis/webhook";
import type { WebhookHistoryItem, WebhookHistoryStatus } from "@renderer/apis/webhook";

const items = ref<WebhookHistoryItem[]>([]);
const loading = ref(false);
const error = ref("");
const statusFilter = ref<WebhookHistoryStatus | null>(null);
const eventFilter = ref<string | null>(null);
const roomFilter = ref("");
const timeRange = ref<[number, number] | null>(null);
const pagination = ref({ total: 0, page: 1, pageSize: 10 });
let requestId = 0;

const statusOptions = [
  { label: "已接收", value: "received" },
  { label: "已接受", value: "accepted" },
  { label: "已忽略", value: "ignored" },
  { label: "失败", value: "failed" },
  { label: "处理中", value: "processing" },
  { label: "已处理", value: "processed" },
  { label: "已跳过", value: "skipped" },
];
const eventOptions = [
  { label: "FileOpening", value: "FileOpening" },
  { label: "FileClosed", value: "FileClosed" },
  { label: "FileError", value: "FileError" },
];

const loadHistory = async () => {
  const currentRequest = ++requestId;
  loading.value = true;
  error.value = "";
  try {
    const result = await getWebhookHistory({
      page: pagination.value.page,
      pageSize: pagination.value.pageSize,
      status: statusFilter.value ?? undefined,
      eventType: eventFilter.value ?? undefined,
      roomId: roomFilter.value.trim() || undefined,
      startTime: timeRange.value?.[0],
      endTime: timeRange.value ? timeRange.value[1] + 1 : undefined,
    });
    if (currentRequest !== requestId) return;
    items.value = result.data;
    pagination.value = result.pagination;
  } catch (cause) {
    if (currentRequest !== requestId) return;
    console.error("加载 Webhook 历史失败:", cause);
    error.value = "Webhook 历史加载失败，请检查服务状态后重试。";
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
};

const changeFilter = () => {
  pagination.value.page = 1;
  void loadHistory();
};

const changePage = (page: number) => {
  pagination.value.page = page;
  void loadHistory();
};

const formatTime = (timestamp: number) => {
  return new Date(timestamp).toLocaleString();
};

const statusLabel = (status: WebhookHistoryStatus) => {
  const labels: Record<WebhookHistoryStatus, string> = {
    received: "已接收",
    accepted: "已接受",
    ignored: "已忽略",
    failed: "失败",
    processing: "处理中",
    processed: "已处理",
    skipped: "已跳过",
  };
  return labels[status];
};

const statusTagType = (status: WebhookHistoryStatus) => {
  if (status === "failed") return "error";
  if (status === "processed") return "success";
  if (status === "ignored" || status === "skipped") return "default";
  // Accepted only means the event was queued for pairing or follow-up processing.
  return "info";
};

const eventTagType = (eventType: string) => {
  if (eventType === "FileClosed") return "success";
  if (eventType === "FileError") return "error";
  return "info";
};

onMounted(() => {
  void loadHistory();
});
</script>

<style scoped lang="less">
.webhook-history-panel {
  margin: 24px 0;
}

.panel-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;

  h2 {
    margin: 0;
    color: var(--text-primary);
    font-size: 18px;
    font-weight: 600;
  }
}

.panel-caption,
.history-meta,
.history-room {
  color: var(--text-secondary);
  font-size: 12px;
}

.history-filters {
  display: grid;
  grid-template-columns: minmax(130px, 0.8fr) minmax(140px, 0.9fr) minmax(120px, 0.8fr) minmax(240px, 1.4fr) auto;
  gap: 10px;
  margin-bottom: 16px;
}

.history-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.history-item {
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
}

.history-main {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.history-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;

  strong {
    color: var(--text-primary);
  }
}

.history-path {
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-error-message {
  color: var(--color-error);
  font-size: 12px;
  overflow-wrap: anywhere;
}

.history-status-note {
  color: var(--text-secondary);
  font-size: 12px;
}

.history-state {
  padding: 24px 0;
  color: var(--text-secondary);
  text-align: center;
}

.history-error,
.history-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.history-pagination {
  margin-top: 16px;
}

@media (max-width: 900px) {
  .history-filters {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 560px) {
  .history-filters {
    grid-template-columns: 1fr;
  }

  .history-pagination {
    align-items: flex-start;
    flex-direction: column;
  }
}
</style>
