<template>
  <n-card class="recording-statistics-card" :bordered="false">
    <template #header>
      <div class="statistics-heading">
        <div>
          <h2>直播数据总览</h2>
          <p>基于本地录制历史聚合</p>
        </div>
        <n-select v-model:value="range" size="small" :options="rangeOptions" class="range-select" />
      </div>
    </template>

    <div v-if="loading" class="statistics-state">正在汇总录制数据…</div>
    <n-alert v-else-if="error" type="warning" :show-icon="true">
      <div class="statistics-error">
        <span>{{ error }}</span>
        <n-button size="small" secondary @click="loadStats">重试</n-button>
      </div>
    </n-alert>
    <div v-else class="statistics-grid">
      <div class="statistics-item">
        <span>识别直播场次</span>
        <strong>{{ formatNumber(stats.sessionCount) }}</strong>
        <small>按主播与直播 ID 去重</small>
      </div>
      <div class="statistics-item">
        <span>录制记录</span>
        <strong>{{ formatNumber(stats.recordCount) }}</strong>
        <small>包含未关联直播 ID 的记录</small>
      </div>
      <div class="statistics-item">
        <span>弹幕总数</span>
        <strong>{{ formatNumber(stats.totalDanmaNum) }}</strong>
        <small>历史记录中的弹幕数量合计</small>
      </div>
      <div class="statistics-item">
        <span>录制时长</span>
        <strong>{{ formatDuration(stats.totalVideoDuration) }}</strong>
        <small>仅累计已保存时长的记录</small>
      </div>
      <div class="statistics-item">
        <span>互动人数累计</span>
        <strong>{{ formatNumber(stats.totalInteractNum) }}</strong>
        <small>逐条录制记录相加，不代表跨场去重人数</small>
      </div>
    </div>
  </n-card>
</template>

<script setup lang="ts">
import { onBeforeUnmount, watch, ref } from "vue";
import { recordHistoryApi } from "@renderer/apis";

type Stats = {
  recordCount: number;
  sessionCount: number;
  totalVideoDuration: number;
  totalDanmaNum: number;
  totalInteractNum: number;
};

const range = ref("30d");
const loading = ref(false);
const error = ref("");
const stats = ref<Stats>({
  recordCount: 0,
  sessionCount: 0,
  totalVideoDuration: 0,
  totalDanmaNum: 0,
  totalInteractNum: 0,
});

const rangeOptions = [
  { label: "最近 7 天", value: "7d" },
  { label: "最近 30 天", value: "30d" },
  { label: "最近 90 天", value: "90d" },
  { label: "全部时间", value: "all" },
];

let requestId = 0;

const loadStats = async () => {
  const currentRequest = ++requestId;
  loading.value = true;
  error.value = "";
  try {
    const endTime = Date.now();
    const days = range.value === "7d" ? 7 : range.value === "90d" ? 90 : 30;
    const result = await recordHistoryApi.getDashboardStats(
      range.value === "all"
        ? {}
        : { startTime: endTime - days * 24 * 60 * 60 * 1000, endTime },
    );
    if (currentRequest !== requestId) return;
    if (result.code !== 200) throw new Error("统计接口返回异常");
    stats.value = result.data;
  } catch (cause) {
    if (currentRequest === requestId) {
      console.error("获取 Dashboard 录制统计失败:", cause);
      error.value = "录制统计加载失败，请稍后重试。";
    }
  } finally {
    if (currentRequest === requestId) loading.value = false;
  }
};

watch(range, loadStats, { immediate: true });

onBeforeUnmount(() => {
  // Prevent a late response from updating a component after it leaves the Dashboard.
  requestId += 1;
});

const formatNumber = (value: number) => new Intl.NumberFormat().format(value || 0);

const formatDuration = (seconds: number) => {
  const totalMinutes = Math.floor((seconds || 0) / 60);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}天 ${hours}小时`;
  if (hours > 0) return `${hours}小时 ${minutes}分钟`;
  return `${minutes}分钟`;
};
</script>

<style scoped lang="less">
.recording-statistics-card {
  margin-bottom: 24px;
}

.statistics-heading {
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

  p {
    margin: 4px 0 0;
    color: var(--text-secondary);
    font-size: 12px;
    font-weight: 400;
  }
}

.range-select {
  width: 140px;
  flex-shrink: 0;
}

.statistics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 12px;
}

.statistics-item {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  padding: 16px;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--card-color);

  span {
    color: var(--text-secondary);
    font-size: 13px;
  }

  strong {
    overflow-wrap: anywhere;
    color: var(--text-primary);
    font-size: 22px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }

  small {
    color: var(--text-secondary);
    font-size: 11px;
    line-height: 1.4;
  }
}

.statistics-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.statistics-state {
  padding: 24px 0;
  color: var(--text-secondary);
  text-align: center;
}

@media (max-width: 640px) {
  .statistics-heading {
    align-items: flex-start;
    flex-direction: column;
  }

  .range-select {
    width: 100%;
  }

  .statistics-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>
