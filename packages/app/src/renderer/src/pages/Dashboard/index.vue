<template>
  <div class="dashboard-container">
    <!-- 页面标题 -->
    <div class="page-header">
      <h1 class="page-title">数据看板</h1>
      <n-button
        type="primary"
        :loading="dashboardRefreshPending"
        :aria-busy="dashboardRefreshPending"
        :aria-disabled="dashboardRefreshPending"
        :disabled="dashboardRefreshPending"
        @click="refreshDashboard"
        secondary
      >
        <template #icon>
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path
              d="M21.5 2v6h-6M2.5 22v-6h6M2 11.5a10 10 0 0 1 18.8-4.3M22 12.5a10 10 0 0 1-18.8 4.2"
            />
          </svg>
        </template>
        刷新数据
      </n-button>
    </div>

    <div class="summary-feedback" :class="{ 'has-message': summaryStatus }">
      <span class="summary-status" role="status" aria-atomic="true">{{ summaryStatus }}</span>
      <template v-for="source in readings" :key="source.label">
        <!-- 键盘重试成功后保留当前按钮，移出焦点时再收起。 -->
        <button
          v-if="source.failed || focusedReading === source.label"
          type="button"
          class="summary-retry"
          :aria-busy="source.loading"
          :aria-disabled="source.loading"
          @focus="focusedReading = source.label"
          @blur="focusedReading = ''"
          @click="source.refresh"
        >
          刷新{{ source.label }}
        </button>
      </template>
    </div>

    <!-- 统计卡片区域 -->
    <div class="stats-grid">
      <n-card class="stat-card" hoverable>
        <div class="stat-content">
          <div class="stat-icon running-icon">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="12" cy="12" r="10" />
              <polyline points="12 6 12 12 16 14" />
            </svg>
          </div>
          <div class="stat-info">
            <div class="stat-label">软件运行时长</div>
            <div class="stat-value">{{ uptime }}</div>
            <div v-if="staleStatistics" class="stat-extra">上次数据</div>
          </div>
        </div>
      </n-card>

      <n-card class="stat-card" hoverable>
        <div class="stat-content">
          <div class="stat-icon record-icon">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M12 20h9" />
              <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
          </div>
          <div class="stat-info">
            <div class="stat-label">最近30天录制时长</div>
            <div class="stat-value">
              {{ recordedTime }}
            </div>
            <div v-if="staleStatistics" class="stat-extra">上次数据</div>
          </div>
        </div>
      </n-card>

      <n-card
        class="stat-card clickable"
        hoverable
        role="link"
        :tabindex="0"
        @click="navigateToRecorder"
        @keydown="(event) => activateNavigationCard(event, navigateToRecorder)"
      >
        <div class="stat-content">
          <div class="stat-icon streamer-icon">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
              <path d="M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
          </div>
          <div class="stat-info">
            <div class="stat-label">主播总数</div>
            <div class="stat-value">{{ statistics?.recorderNum ?? "—" }}</div>
            <div v-if="staleStatistics" class="stat-extra">上次数据</div>
          </div>
        </div>
      </n-card>

      <n-card
        class="stat-card clickable"
        hoverable
        role="link"
        :tabindex="0"
        @click="navigateToRecorder"
        @keydown="(event) => activateNavigationCard(event, navigateToRecorder)"
      >
        <div class="stat-content">
          <div class="stat-icon recording-icon">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="12" cy="12" r="10" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </div>
          <div class="stat-info">
            <div class="stat-label">正在录制</div>
            <div class="stat-value">{{ statistics?.recordingNum ?? "—" }}</div>
            <div v-if="staleStatistics" class="stat-extra">上次数据</div>
          </div>
        </div>
      </n-card>

      <n-card
        class="stat-card clickable"
        hoverable
        role="link"
        :tabindex="0"
        @click="navigateToQueue"
        @keydown="(event) => activateNavigationCard(event, navigateToQueue)"
      >
        <div class="stat-content">
          <div class="stat-icon task-icon">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="16" y1="13" x2="8" y2="13" />
              <line x1="16" y1="17" x2="8" y2="17" />
              <polyline points="10 9 9 9 8 9" />
            </svg>
          </div>
          <div class="stat-info">
            <div class="stat-label">正在运行的任务</div>
            <div class="stat-value">{{ runningTaskNum }}</div>
            <div class="stat-extra task-status" role="status" aria-atomic="true">
              {{ taskStatus }}
            </div>
            <button
              v-if="taskPhase === 'failed' || taskRetryFocused"
              type="button"
              class="summary-retry task-retry"
              :aria-busy="taskPhase === 'connecting'"
              :aria-disabled="taskPhase !== 'failed'"
              @focus="taskRetryFocused = true"
              @blur="taskRetryFocused = false"
              @click.stop="connectTasks"
            >
              重新连接任务数
            </button>
          </div>
        </div>
      </n-card>

      <n-card
        class="stat-card"
        :class="
          diskSpace && diskSpace.usedPercentage > 98
            ? 'disk-space-error'
            : diskSpace && diskSpace.usedPercentage > 90
              ? 'disk-space-warning'
              : ''
        "
        hoverable
      >
        <div class="stat-content">
          <div class="stat-icon disk-icon" :class="{ 'disk-icon-warning': lowSpace }">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <ellipse cx="12" cy="5" rx="9" ry="3" />
              <path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3" />
              <path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5" />
            </svg>
          </div>
          <div class="stat-info">
            <div class="stat-label">录制磁盘空间</div>
            <div class="stat-value" :class="{ 'text-error': lowSpace }">
              {{ diskSpace ? `剩余 ${diskSpace.free.toFixed(2)}GB` : "—" }}
            </div>
            <div v-if="diskSpace" class="stat-extra" :class="{ 'text-error': lowSpace }">
              已用 {{ diskSpace.usedPercentage.toFixed(1) }}%
              <span v-if="lowSpace">，空间不足</span>
              <span v-else-if="diskSpace.usedPercentage > 90">，使用率偏高</span>
            </div>
            <div v-if="diskSpace && diskReading.failed" class="stat-extra">上次数据</div>
          </div>
        </div>
      </n-card>
    </div>

    <DashboardRecordStats />

    <n-card class="streamer-management-card" :bordered="false">
      <template #header>
        <div class="streamer-section-heading">
          <div>
            <h2>主播管理</h2>
            <span class="streamer-section-caption">
              {{ dashboardStreamers.length }} / {{ streamerTotal }} 位主播
            </span>
          </div>
          <div class="streamer-section-actions">
            <n-input
              v-model:value="streamerSearch"
              clearable
              size="small"
              placeholder="搜索主播名、备注或房间号"
              class="streamer-search"
            />
            <n-button size="small" secondary @click="getDashboardStreamers">刷新主播</n-button>
            <n-button size="small" type="primary" @click="navigateToRecorder">管理全部</n-button>
          </div>
        </div>
      </template>

      <div v-if="streamerLoading && dashboardStreamers.length === 0" class="streamer-loading">正在加载主播列表…</div>
      <n-alert v-if="streamerLoadError" type="warning" :show-icon="true">
        {{ streamerLoadError }}
      </n-alert>
      <n-empty
        v-if="!streamerLoading && !streamerLoadError && filteredDashboardStreamers.length === 0"
        description="没有找到匹配的主播"
        class="streamer-empty"
      />
      <div
        v-if="filteredDashboardStreamers.length > 0"
        class="streamer-grid"
        :aria-busy="streamerLoading"
      >
        <button
          v-for="item in filteredDashboardStreamers"
          :key="item.id"
          type="button"
          class="streamer-card"
          @click="viewDashboardStreamer(item)"
        >
          <n-avatar
            round
            :size="48"
            :src="item.avatar"
            :fallback-src="undefined"
          >
            {{ item.owner.slice(0, 1) || "主" }}
          </n-avatar>
          <div class="streamer-card-main">
            <div class="streamer-card-title">
              <strong>{{ item.owner }}</strong>
              <n-tag v-if="item.recording" type="success" size="small" round>正在录制</n-tag>
              <n-tag v-else type="default" size="small" round>空闲</n-tag>
            </div>
            <span class="streamer-card-meta">
              {{ item.remarks || item.channelId }} · {{ item.providerId }}
            </span>
          </div>
          <span class="streamer-card-arrow">查看详情 ›</span>
        </button>
      </div>
      <div v-if="!streamerLoadError && streamerTotal > dashboardStreamers.length" class="streamer-list-note">
        当前展示前 {{ dashboardStreamers.length }} 位；共有 {{ streamerTotal }} 位主播。
      </div>
    </n-card>

    <n-card class="leaderboard-card" :bordered="false">
      <template #header>
        <div class="leaderboard-heading">
          <div>
            <h2>主播数据排行榜</h2>
            <span class="streamer-section-caption">根据录制历史聚合，最多显示前 10 位</span>
          </div>
          <div class="leaderboard-actions">
            <n-select
              v-model:value="leaderboardRange"
              size="small"
              :options="[
                { label: '最近 7 天', value: '7' },
                { label: '最近 30 天', value: '30' },
                { label: '最近 90 天', value: '90' },
                { label: '全部时间', value: 'all' },
              ]"
              @update:value="refreshLeaderboard"
            />
            <n-select
              v-model:value="leaderboardOrder"
              size="small"
              :options="leaderboardOrderOptions"
              @update:value="refreshLeaderboard"
            />
            <n-button size="small" secondary :loading="leaderboardLoading" @click="refreshLeaderboard">
              刷新
            </n-button>
          </div>
        </div>
      </template>

      <div v-if="leaderboardLoading && leaderboard.length === 0" class="leaderboard-state">
        正在加载主播统计…
      </div>
      <n-alert v-if="leaderboardError" type="warning" :show-icon="true">
        <div class="leaderboard-error">
          <span>{{ leaderboardError }}</span>
          <n-button size="small" secondary @click="refreshLeaderboard">重试</n-button>
        </div>
      </n-alert>
      <n-empty v-if="!leaderboardLoading && !leaderboardError && leaderboard.length === 0" description="当前时间范围内暂无录制统计" />
      <div v-if="leaderboard.length > 0" class="leaderboard-list" :aria-busy="leaderboardLoading">
        <div v-for="(item, index) in leaderboard" :key="item.streamerId" class="leaderboard-row">
          <span class="leaderboard-rank">{{ index + 1 }}</span>
          <div class="leaderboard-identity">
            <strong>{{ item.name || item.roomId }}</strong>
            <span>{{ item.platform }} · 房间 {{ item.roomId }}</span>
          </div>
          <div class="leaderboard-metrics">
            <strong v-if="leaderboardOrder === 'totalDuration'">
              {{ formatLeaderboardDuration(item.totalDuration) }}
            </strong>
            <strong v-else-if="leaderboardOrder === 'sessionCount'">
              {{ item.sessionCount.toLocaleString() }} 场
            </strong>
            <strong v-else-if="leaderboardOrder === 'totalDanmaNum'">
              {{ item.totalDanmaNum.toLocaleString() }} 条
            </strong>
            <strong v-else>
              {{ item.totalInteractNum.toLocaleString() }} 人
            </strong>
            <span>{{ item.clipCount }} 个录制片段</span>
          </div>
        </div>
      </div>
    </n-card>

    <WebhookHistoryPanel />

    <!-- 操作按钮区域 -->
    <n-card title="快捷操作" class="action-card">
      <div class="action-buttons">
        <n-button type="warning" @click="whyUploadFailed" size="large">
          <template #icon>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
          </template>
          诊断上传问题
        </n-button>
        <n-button type="error" @click="handleWebhook" size="large" style="display: none">
          <template #icon>
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path
                d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"
              />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          </template>
          修复Webhook卡住
        </n-button>
      </div>
    </n-card>

    <!-- TODO: 图表区域 -->
    <!-- <div class="charts-section">
      <n-card title="录制时长趋势">
        折线图
      </n-card>
    </div> -->
  </div>

  <!-- 输入直播间号弹框 -->
  <n-modal v-model:show="roomIdModalVisible" :mask-closable="false" auto-focus>
    <n-card
      style="width: min(500px, calc(100vw - 32px)); max-width: calc(100vw - 32px)"
      :bordered="false"
      role="dialog"
      aria-modal="true"
    >
      <template #header>
        <div style="font-size: 16px; font-weight: bold">输入直播间号</div>
      </template>
      <n-input
        v-model:value="roomIdInput"
        placeholder="请输入直播间号"
        maxlength="20"
        @keyup.enter="handleRoomIdConfirm"
      />
      <template #footer>
        <div style="text-align: right">
          <n-button @click="roomIdModalVisible = false">取消</n-button>
          <n-button type="primary" style="margin-left: 10px" @click="handleRoomIdConfirm">
            确认
          </n-button>
        </div>
      </template>
    </n-card>
  </n-modal>

  <!-- 结果显示弹框 -->
  <n-modal v-model:show="resultModalVisible" :mask-closable="false" auto-focus>
    <n-card
      style="width: min(600px, calc(100vw - 32px)); max-width: calc(100vw - 32px)"
      :bordered="false"
      role="dialog"
      aria-modal="true"
    >
      <template #header>
        <div style="font-size: 16px; font-weight: bold">检测结果</div>
      </template>
      <div v-if="checkResult">
        <div
          :class="checkResult.hasError ? 'result-error' : 'result-success'"
          class="result-status"
        >
          {{ checkResult.hasError ? "发现问题" : "配置正常" }}
        </div>
        <div class="result-info">
          {{ checkResult.errorInfo }}
        </div>
      </div>
      <template #footer>
        <div style="text-align: right">
          <n-button type="primary" @click="resultModalVisible = false">关闭</n-button>
        </div>
      </template>
    </n-card>
  </n-modal>
</template>

<script setup lang="ts">
import { onBeforeUnmount, reactive, shallowRef } from "vue";
import { commonApi, recoderApi, recordHistoryApi } from "@renderer/apis";
import { useConfirm } from "@renderer/hooks";
import { useRouter } from "vue-router";
import { useQueueStore } from "@renderer/stores";
import DashboardRecordStats from "./DashboardRecordStats.vue";
import WebhookHistoryPanel from "./WebhookHistoryPanel.vue";

defineOptions({
  name: "Dashboard",
});

const router = useRouter();

type DashboardStreamer = {
  id: string;
  channelId: string;
  remarks?: string;
  providerId: string;
  owner: string;
  avatar?: string;
  recording: boolean;
};

const dashboardStreamers = ref<DashboardStreamer[]>([]);
const streamerTotal = ref(0);
const streamerLoading = ref(false);
const streamerLoadError = ref("");
const streamerSearch = ref("");
let streamerRequestId = 0;

const filteredDashboardStreamers = computed(() => {
  const keyword = streamerSearch.value.trim().toLocaleLowerCase();
  if (!keyword) return dashboardStreamers.value;

  return dashboardStreamers.value.filter((item) =>
    [item.owner, item.remarks, item.channelId, item.providerId]
      .filter(Boolean)
      .some((value) => value!.toLocaleLowerCase().includes(keyword)),
  );
});

const getDashboardStreamers = async () => {
  if (streamerLoading.value) return;
  const requestId = ++streamerRequestId;
  streamerLoading.value = true;
  streamerLoadError.value = "";

  try {
    const result = await recoderApi.infoList({
      page: 1,
      pageSize: 100,
      sortField: "state",
      sortDirection: "desc",
    });
    if (requestId !== streamerRequestId) return;

    const liveInfos =
      result.data.length > 0
        ? await recoderApi.getLiveInfo(
            result.data.map((item) => item.id),
            false,
          )
        : [];
    if (requestId !== streamerRequestId) return;

    const liveInfoByChannel = new Map(liveInfos.map((item) => [item.channelId, item]));
    dashboardStreamers.value = result.data.map((item) => {
      const liveInfo = item.liveInfo || liveInfoByChannel.get(item.channelId);
      return {
        id: item.id,
        channelId: item.channelId,
        remarks: item.remarks,
        providerId: item.providerId,
        owner: liveInfo?.owner || item.remarks || item.channelId,
        avatar: liveInfo?.avatar || item.extra?.avatar,
        recording: Boolean(item.recordHandle),
      };
    });
    streamerTotal.value = result.pagination.total;
  } catch {
    if (requestId === streamerRequestId) {
      streamerLoadError.value = "主播列表加载失败，请重试或前往直播录制页面查看。";
    }
  } finally {
    if (requestId === streamerRequestId) {
      streamerLoading.value = false;
    }
  }
};

const viewDashboardStreamer = (item: DashboardStreamer) => {
  router.push({
    path: "/streamerDetail",
    query: {
      recorderId: item.id,
      name: item.owner,
    },
  });
};

type LeaderboardOrder =
  | "totalDuration"
  | "sessionCount"
  | "totalDanmaNum"
  | "totalInteractNum";

type DashboardLeaderboardItem = {
  streamerId: number;
  name: string;
  platform: string;
  roomId: string;
  sessionCount: number;
  clipCount: number;
  totalDuration: number;
  totalDanmaNum: number;
  totalInteractNum: number;
  lastRecordTime: number | null;
};

const leaderboard = ref<DashboardLeaderboardItem[]>([]);
const leaderboardLoading = ref(false);
const leaderboardError = ref("");
const leaderboardRange = ref<"7" | "30" | "90" | "all">("30");
const leaderboardOrder = ref<LeaderboardOrder>("totalDuration");
let leaderboardRequestId = 0;

const leaderboardOrderOptions = [
  { label: "录制时长", value: "totalDuration" },
  { label: "直播场次", value: "sessionCount" },
  { label: "弹幕数量", value: "totalDanmaNum" },
  { label: "互动人数", value: "totalInteractNum" },
];

const formatLeaderboardDuration = (seconds: number) => {
  const safeSeconds = Math.max(0, Math.floor(seconds || 0));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  return hours > 0 ? `${hours}小时${minutes}分钟` : `${minutes}分钟`;
};

const loadLeaderboard = async () => {
  if (leaderboardLoading.value) return;
  const requestId = ++leaderboardRequestId;
  leaderboardLoading.value = true;
  leaderboardError.value = "";
  const now = Date.now();
  const days = Number(leaderboardRange.value);
  try {
    const result = await recordHistoryApi.getStreamerLeaderboard({
      page: 1,
      pageSize: 10,
      startTime: leaderboardRange.value === "all" ? undefined : now - days * 24 * 60 * 60 * 1000,
      endTime: now + 1,
      orderBy: leaderboardOrder.value,
    });
    if (requestId !== leaderboardRequestId) return;
    leaderboard.value = result.data;
  } catch {
    if (requestId === leaderboardRequestId) {
      leaderboardError.value = "排行榜加载失败，请重试。";
    }
  } finally {
    if (requestId === leaderboardRequestId) {
      leaderboardLoading.value = false;
    }
  }
};

const refreshLeaderboard = () => {
  void loadLeaderboard();
};

const quenuStore = useQueueStore();
const runningTaskNum = computed(() => quenuStore.runningTaskNum);
const focusedReading = ref("");

// 两组读数各自提交结果。保留上次有效值，离开看板后丢弃仍在途的响应。
function useReading<T>(label: string, read: () => Promise<T | null>) {
  const data = shallowRef<T | null>(null);
  const loading = ref(false);
  const failed = ref(false);
  let generation = 0;

  const refresh = async () => {
    if (loading.value) return;
    const current = ++generation;
    loading.value = true;
    try {
      const next = await read();
      if (current !== generation) return;
      failed.value = next == null;
      if (next != null) data.value = next;
    } catch {
      if (current === generation) failed.value = true;
    } finally {
      if (current === generation) loading.value = false;
    }
  };

  const invalidate = () => {
    generation++;
    loading.value = false;
  };
  onDeactivated(invalidate);
  onBeforeUnmount(invalidate);

  const message = computed(() => {
    if (loading.value) return label + (data.value ? "刷新中…" : "加载中…");
    if (failed.value) return label + (data.value ? "刷新失败，显示上次数据。" : "加载失败。");
    return focusedReading.value === label ? label + "已更新。" : "";
  });
  return reactive({ label, data, loading, failed, message, refresh });
}

const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const validReading = (value: number) => Number.isFinite(value) && value >= 0;

const statsReading = useReading("基础统计", async () => {
  const data = await commonApi.appStatistics();
  if (!data) return null;
  const { startTime, videoTotalDuaration, recordingNum, recorderNum } = data;
  if (!validCount(recordingNum) || !validCount(recorderNum)) return null;
  if (startTime != null && !validReading(startTime)) return null;
  if (
    videoTotalDuaration != null &&
    (!validReading(videoTotalDuaration) || !Number.isFinite(videoTotalDuaration * 1000))
  ) {
    return null;
  }
  return { startTime, videoTotalDuaration, recordingNum, recorderNum, sampledAt: Date.now() };
});

const diskReading = useReading("磁盘空间", async () => {
  const data = await commonApi.getDiskSpace();
  if (!data) return null;
  const { free, usedPercentage } = data;
  if (!validReading(free) || !validReading(usedPercentage) || usedPercentage > 100) return null;
  return { free, usedPercentage };
});

const readings = [statsReading, diskReading];
const statistics = computed(() => statsReading.data);
const staleStatistics = computed(() => statistics.value != null && statsReading.failed);
const diskSpace = computed(() => diskReading.data);
const lowSpace = computed(() => diskSpace.value != null && diskSpace.value.free < 5);
const summaryStatus = computed(() =>
  readings.map((source) => source.message).filter(Boolean).join(" "),
);

const dashboardRefreshPending = ref(false);
let dashboardRefreshGeneration = 0;
const runDashboardReads = () => {
  const reads = [
    ...readings.map((source) => source.refresh()),
    connectTasks(),
    getDashboardStreamers(),
    loadLeaderboard(),
  ];
  return Promise.allSettled(reads);
};
const refreshDashboard = () => {
  if (dashboardRefreshPending.value) return;
  const current = ++dashboardRefreshGeneration;
  dashboardRefreshPending.value = true;
  void runDashboardReads().then(() => {
    if (current === dashboardRefreshGeneration) dashboardRefreshPending.value = false;
  });
};

const now = ref(Date.now());
const uptime = computed(() => {
  const current = statistics.value;
  if (!current?.startTime) return "—";
  const end = staleStatistics.value ? current.sampledAt : now.value;
  return formatTime(Math.max(0, end - current.startTime));
});
const recordedTime = computed(() => {
  const seconds = statistics.value?.videoTotalDuaration;
  return seconds == null ? "—" : formatTime(seconds * 1000);
});

const formatTime = (time: number) => {
  const seconds = Math.floor((time / 1000) % 60);
  const minutes = Math.floor((time / 1000 / 60) % 60);
  const hours = Math.floor((time / 1000 / 60 / 60) % 24);
  const days = Math.floor(time / 1000 / 60 / 60 / 24);

  if (days > 0) {
    return `${days}天${hours}小时${minutes}分钟${seconds}秒`;
  } else {
    return `${hours}小时${minutes}分钟${seconds}秒`;
  }
};

let intervalId: NodeJS.Timeout | null = null;
const createInterval = () => {
  if (intervalId) return;
  const interval = window.isWeb ? 1000 : 1000;
  intervalId = setInterval(() => {
    now.value = Date.now();
  }, interval);
};
function cleanInterval() {
  intervalId && clearInterval(intervalId);
  intervalId = null;
}

// 保留共享计数。只有本次连接收到有效消息后，才把它视为已确认的实时读数。
const taskHints = {
  inactive: "",
  connecting: "任务数连接中，数值未确认。",
  waiting: "等待实时更新，任务数未确认。",
  reconnecting: "连接中断，正在自动重连，任务数未确认。",
  invalid: "任务数异常，等待有效更新。",
  failed: "任务数连接失败，数值未确认。",
  live: "",
};
const taskPhase = ref<keyof typeof taskHints>("inactive");
const taskRetryFocused = ref(false);
const taskStatus = computed(() =>
  taskPhase.value === "live" && taskRetryFocused.value
    ? "任务数已更新。"
    : taskHints[taskPhase.value],
);
let taskSource: EventSource | null = null;
let taskGeneration = 0;

function closeTaskSource() {
  if (!taskSource) return;
  taskSource.onmessage = null;
  taskSource.onerror = null;
  taskSource.onopen = null;
  taskSource.close();
  taskSource = null;
}

function parseTaskCount(data: string) {
  try {
    const count: unknown = JSON.parse(data)?.num;
    return typeof count === "number" && validCount(count) ? count : null;
  } catch {
    return null;
  }
}

async function connectTasks() {
  if (taskPhase.value === "inactive" || taskPhase.value === "connecting") return;
  // EventSource 会自行重连，只替换已终止的连接。
  if (taskSource && taskSource.readyState !== 2) return;
  closeTaskSource();
  const current = ++taskGeneration;
  taskPhase.value = "connecting";
  try {
    const source: EventSource = await commonApi.getRunningTaskNum();
    if (current !== taskGeneration) {
      source.close();
      return;
    }
    taskSource = source;
    // 即使已解绑，先前排队的回调也不能再写入共享状态。
    const checkConnection = () => {
      if (current !== taskGeneration || taskSource !== source) return false;
      if (source.readyState !== 2) return true;
      closeTaskSource();
      taskPhase.value = "failed";
      return false;
    };
    if (!checkConnection()) return;
    taskPhase.value = "waiting";
    source.onopen = () => {
      if (checkConnection() && source.readyState === 1) taskPhase.value = "waiting";
    };
    source.onerror = () => {
      if (checkConnection()) taskPhase.value = "reconnecting";
    };
    source.onmessage = (event) => {
      if (!checkConnection() || source.readyState !== 1) return;
      const count = parseTaskCount(event.data);
      if (count === null) {
        taskPhase.value = "invalid";
        return;
      }
      if (runningTaskNum.value !== count) quenuStore.setRunningTaskNum(count);
      taskPhase.value = "live";
    };
  } catch {
    if (current !== taskGeneration) return;
    closeTaskSource();
    taskPhase.value = "failed";
  }
}

onActivated(() => {
  taskPhase.value = "waiting";
  now.value = Date.now();
  void runDashboardReads();
  createInterval();
});

function deactivateDashboard() {
  dashboardRefreshGeneration++;
  dashboardRefreshPending.value = false;
  taskGeneration++;
  taskPhase.value = "inactive";
  taskRetryFocused.value = false;
  focusedReading.value = "";
  streamerRequestId++;
  streamerLoading.value = false;
  leaderboardRequestId++;
  leaderboardLoading.value = false;
  closeTaskSource();
  cleanInterval();
}
onDeactivated(deactivateDashboard);
onBeforeUnmount(deactivateDashboard);

const confirm = useConfirm();
const notice = useNotice();
const handleWebhook = async () => {
  const res = await commonApi.testWebhook();
  if (res.length === 0) {
    notice.warning("没有发现问题");
    return false;
  }
  const list = res.map((item) => `${item.file}`).join("\n");

  const [status] = await confirm.warning({
    title: "以下数据存在问题，是否处理，以下数据将会被认为是错误数据，请手动处理？",
    content: `${list}`,
  });
  if (!status) return false;
  await commonApi.handleWebhook(res);
  notice.success("处理成功");
  return true;
};

// 直播间号输入相关
const roomIdModalVisible = ref(false);
const roomIdInput = ref("");
const resultModalVisible = ref(false);
const checkResult = ref<{ hasError: boolean; errorInfo: string } | null>(null);

const whyUploadFailed = () => {
  roomIdInput.value = "";
  roomIdModalVisible.value = true;
};

const handleRoomIdConfirm = async () => {
  if (!roomIdInput.value.trim()) {
    notice.warning("请输入直播间号");
    return;
  }

  roomIdModalVisible.value = false;

  try {
    const res = await commonApi.whyUploadFailed(roomIdInput.value.trim());
    checkResult.value = res;
    resultModalVisible.value = true;
  } catch (error) {
    notice.error("检测失败，请检查直播间号是否正确");
  }
};

const navigateToRecorder = () => {
  router.push({ name: "recorder" });
};

const navigateToQueue = () => {
  router.push({ name: "Queue" });
};

const activateNavigationCard = (event: KeyboardEvent, navigate: () => void) => {
  if (event.target !== event.currentTarget) return;
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  navigate();
};
</script>

<style scoped lang="less">
.dashboard-container {
  padding: 24px;
  // max-width: 1800px;
  margin: 0 auto;
}

.page-header {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 24px;

  .page-title {
    margin: 0;
    font-size: 28px;
    font-weight: 600;
    color: var(--text-primary);
  }
}

.summary-feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--text-primary);

  &.has-message {
    margin-bottom: 16px;
  }
}

.summary-retry {
  min-height: 36px;
  max-width: 100%;
  padding: 4px 10px;
  border: 1px solid currentColor;
  border-radius: 4px;
  color: inherit;
  font: inherit;
  background: transparent;
  cursor: pointer;

  &:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 2px;
  }

  &[aria-disabled="true"] {
    cursor: progress;
  }
}

.task-status:empty {
  margin-top: 0;
}

.task-retry {
  margin-top: 8px;
  white-space: normal;
  overflow-wrap: anywhere;

  &[aria-disabled="true"][aria-busy="false"] {
    cursor: default;
  }
}

.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 20px;
  margin-bottom: 24px;
}

.stat-card {
  min-width: 0;
  overflow-wrap: anywhere;
  transition: all 0.3s ease;

  &.disk-space-warning {
    border-color: var(--color-warning);
  }

  &.disk-space-error {
    border-color: var(--color-error);
  }

  &.clickable {
    cursor: pointer;

    &:hover {
      transform: translateY(-6px);
    }

    &:focus-visible {
      outline: 2px solid var(--primary-color);
      outline-offset: 2px;
    }
  }

  &:hover {
    transform: translateY(-4px);
    box-shadow: 0 12px 24px var(--shadow-color);
  }

  .stat-content {
    display: flex;
    align-items: center;
    gap: 16px;
  }

  .stat-icon {
    width: 64px;
    height: 64px;
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;

    &.running-icon {
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      color: white;
    }

    &.record-icon {
      background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%);
      color: white;
    }

    &.streamer-icon {
      background: linear-gradient(135deg, #4facfe 0%, #00f2fe 100%);
      color: white;
    }

    &.recording-icon {
      background: linear-gradient(135deg, #43e97b 0%, #38f9d7 100%);
      color: white;
      animation: pulse 2s ease-in-out infinite;
    }

    &.task-icon {
      background: linear-gradient(135deg, #fa709a 0%, #fee140 100%);
      color: white;
    }

    &.disk-icon {
      background: linear-gradient(135deg, #ff9a56 0%, #ffeaa7 100%);
      color: white;
    }

    &.disk-icon-warning {
      background: linear-gradient(135deg, #ff6b6b 0%, #ee5a6f 100%);
      animation: pulse 2s ease-in-out infinite;
    }
  }

  .stat-info {
    flex: 1;
    min-width: 0;

    .stat-label {
      font-size: 14px;
      color: var(--text-muted);
      margin-bottom: 8px;
    }

    .stat-value {
      font-size: 20px;
      font-weight: 600;
      color: var(--text-primary);
      word-break: break-all;
    }

    .stat-extra {
      font-size: 12px;
      color: var(--text-muted);
      margin-top: 4px;
    }

    .text-error {
      color: #ff6b6b !important;
      font-weight: 700;
    }
  }
}

.action-card {
  margin-bottom: 24px;

  .action-buttons {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
  }
}

.charts-section {
  margin-top: 24px;
}

.result-status {
  font-weight: 500;
  font-size: 16px;
  margin-bottom: 12px;

  &.result-error {
    color: var(--color-error);
  }

  &.result-success {
    color: var(--color-success);
  }
}

.result-info {
  margin-top: 12px;
  white-space: pre-wrap;
  line-height: 1.5;
  color: var(--text-secondary);
}

@keyframes pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.7;
  }
}

@media (max-width: 628px) {
  .dashboard-container {
    padding: 16px;
  }

  .page-header {
    flex-direction: column;
    align-items: flex-start;
    gap: 16px;
  }

  .stats-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .stat-card .stat-value {
    font-size: 18px;
  }
}
.leaderboard-card {
  margin-bottom: 24px;
}

.leaderboard-heading,
.leaderboard-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.leaderboard-heading {
  justify-content: space-between;

  h2 {
    margin: 0;
    color: var(--text-primary);
    font-size: 18px;
    font-weight: 600;
  }
}

.leaderboard-actions {
  justify-content: flex-end;

  :deep(.n-select) {
    width: 132px;
  }
}

.leaderboard-state {
  padding: 24px 0;
  color: var(--text-secondary);
  text-align: center;
}

.leaderboard-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.leaderboard-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.leaderboard-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 14px;
  padding: 12px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
}

.leaderboard-rank {
  display: grid;
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  place-items: center;
  border-radius: 8px;
  background: var(--hover-color);
  color: var(--text-secondary);
  font-weight: 700;
}

.leaderboard-identity,
.leaderboard-metrics {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
}

.leaderboard-identity {
  flex: 1;

  strong {
    overflow: hidden;
    color: var(--text-primary);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  span {
    color: var(--text-secondary);
    font-size: 12px;
  }
}

.leaderboard-metrics {
  align-items: flex-end;
  text-align: right;

  strong {
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }

  span {
    color: var(--text-secondary);
    font-size: 12px;
  }
}

@media (max-width: 720px) {
  .leaderboard-heading,
  .leaderboard-actions {
    align-items: stretch;
    flex-direction: column;
  }

  .leaderboard-actions :deep(.n-select) {
    width: 100%;
  }

  .leaderboard-row {
    gap: 8px;
    padding: 10px 8px;
  }
}

.streamer-management-card {
  margin-bottom: 24px;
}

.streamer-section-heading {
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

.streamer-section-caption,
.streamer-card-meta,
.streamer-list-note {
  color: var(--text-secondary);
  font-size: 12px;
}

.streamer-section-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.streamer-search {
  width: 240px;
}

.streamer-loading,
.streamer-empty {
  padding: 28px 0;
}

.streamer-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 10px;
}

.streamer-card {
  display: flex;
  width: 100%;
  min-width: 0;
  align-items: center;
  gap: 12px;
  padding: 14px;
  border: 1px solid var(--border-color);
  border-radius: 12px;
  background: var(--card-color);
  color: var(--text-primary);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.18s ease, background 0.18s ease;

  &:hover {
    border-color: var(--primary-color);
    background: var(--hover-color);
  }

  &:focus-visible {
    outline: 2px solid var(--primary-color);
    outline-offset: 2px;
  }
}

.streamer-card-main {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 5px;
}

.streamer-card-title {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 8px;

  strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.streamer-card-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.streamer-card-arrow {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-size: 12px;
}

.streamer-list-note {
  margin-top: 12px;
}

@media (max-width: 720px) {
  .streamer-section-heading,
  .streamer-section-actions {
    align-items: stretch;
    flex-direction: column;
  }

  .streamer-search {
    width: 100%;
  }
}

</style>
