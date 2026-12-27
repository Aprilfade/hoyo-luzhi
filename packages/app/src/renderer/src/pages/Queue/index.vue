<template>
  <div ref="queueRegion" class="container" role="region" aria-label="任务队列" tabindex="-1">
    <div style="display: flex; align-items: center; flex-wrap: wrap; gap: 10px">
      <n-select
        v-model:value="store.params.type"
        :options="typeOptions"
        style="width: 140px"
        size="small"
      />
      <n-checkbox-group v-model:value="selectedStatus" role="group" aria-label="任务状态">
        <n-checkbox value="pending">未开始</n-checkbox>
        <n-checkbox value="running">运行中</n-checkbox>
        <n-checkbox value="paused">已暂停</n-checkbox>
        <n-checkbox value="completed">已完成</n-checkbox>
        <n-checkbox value="error">错误</n-checkbox>
        <n-checkbox value="canceled">已取消</n-checkbox>
      </n-checkbox-group>

      <div class="batch-actions" role="group" aria-label="批量操作">
        <n-button
          v-if="queue.length !== 0"
          size="small"
          type="error"
          :loading="batchAction === 'cancel'"
          :aria-busy="batchAction === 'cancel'"
          :disabled="batchBlocked || needsRefresh || cancelRecordConflict || !hasCancelable"
          :title="
            cancelRecordConflict
              ? '请等待记录删除操作结束并更新队列后再取消任务'
              : '取消当前任务类型下所有支持取消的未结束任务'
          "
          @click="handleCancelTasks"
          >取消全部</n-button
        >
        <n-button
          v-if="queue.length !== 0"
          size="small"
          type="primary"
          :loading="batchAction === 'pause'"
          :aria-busy="batchAction === 'pause'"
          :disabled="batchBlocked || needsRefresh || !hasPausable"
          title="暂停当前任务类型下所有支持暂停的运行中任务"
          @click="handlePauseTasks"
          >暂停全部</n-button
        >
        <n-button
          v-if="queue.length !== 0"
          size="small"
          type="warning"
          :loading="batchAction === 'clear'"
          :aria-busy="batchAction === 'clear'"
          :disabled="batchBlocked || needsRefresh || clearConflict || removableTaskIds.length === 0"
          :title="
            clearConflict
              ? '请等待单项删除结束并更新队列后再清除记录'
              : '清除当前类型中已完成或已取消的记录，包含状态筛选隐藏的记录'
          "
          @click="handleRemoveEndTasks"
          >清除记录</n-button
        >
      </div>
    </div>
    <div
      v-if="queue.length || batchStatus || readStatus || hasSubmitted"
      class="queue-summary"
    >
      <span v-if="queue.length" role="status">显示 {{ displayQueue.length }} / {{ queue.length }} 项</span>
      <span v-if="batchAction === 'clear'" role="status">正在清除记录并刷新队列…</span>
      <span v-else-if="clearedIds.size" role="status">记录已清除，等待队列更新。</span>
      <span v-if="displayQueue.length < queue.length">
        批量操作可能影响当前类型中未显示的任务
      </span>
      <span class="batch-status" role="status" aria-atomic="true">{{ batchStatus }}</span>
      <span class="queue-read-status" role="status" aria-atomic="true">{{ readStatus }}</span>
      <span v-if="submitted.restart" class="retry-status" role="status" aria-atomic="true">
        {{ submitted.restart }} 项任务的重试已提交，等待队列更新。可刷新队列核对状态。
      </span>
      <span v-if="startStatus" class="start-status" role="status" aria-atomic="true">
        {{ startStatus }}。可刷新队列核对状态。
      </span>
      <span v-if="killStatus" class="kill-status" role="status" aria-atomic="true">
        {{ killStatus }}。可刷新队列核对状态。
      </span>
      <span v-if="submittedRecords" class="record-status" role="status" aria-atomic="true">
        {{ submittedRecords }} 项记录删除请求已提交。请刷新队列核对，无需重复删除。
      </span>
      <button
      v-if="lastBatch || readFailed || needsRefresh || hasSubmitted || refreshFocused"
        type="button"
        class="batch-refresh"
        :aria-busy="batchAction === 'refresh' || readPending"
        :aria-disabled="batchAction !== null || readPending"
        :disabled="batchAction !== null || readPending"
        @focus="refreshFocused = true"
        @blur="refreshFocused = false"
        @click="refreshOnly"
      >
        刷新队列
      </button>
    </div>
    <template v-if="displayQueue.length !== 0">
      <div
        v-for="{ item, nested, hasChildren } in displayQueue"
        :key="item.taskId"
        class="item"
        :class="{ 'sub-item': nested }"
      >
        <span v-if="item.pid && !nested" class="part-label">子任务（单独显示）</span>
        <span
          v-if="lastBatch?.failedIds.size && lastBatch.failedIds.has(item.taskId)"
          class="batch-failure"
        >
          上次批量{{ lastBatch.label }}请求失败
        </span>
        <Item
          :item="item"
          :show-progress="!hasChildren"
          :show-info="!hasChildren"
          :control="runControl(item) ?? availableAction(item)"
          :pause-control="pauseControl(item)"
          :kill-control="killControl(item)"
          :file-control="fileControl(item)"
          :record-control="recordControl(item)"
          @run="handleRun(item)"
          @pause="handlePause(item)"
          @kill="handleKill(item)"
          @remove-file="handleRemoveFile(item)"
          @remove-record="handleRemoveRecord(item)"
          @record-focus="trackRecordFocus(item.taskId, $event)"
        />
      </div>
    </template>
    <n-empty
      v-else-if="!firstRead && !readFailed"
      class="empty-state"
      :description="
        queue.length === 0 && !store.params.type
          ? '暂无任务，快去添加一个试试吧'
          : '没有符合筛选条件的任务'
      "
    />
  </div>
</template>

<script setup lang="ts">
defineOptions({
  name: "Queue",
});
import { onBeforeUnmount, shallowReactive, watch, watchEffect } from "vue";
import Item from "./components/item.vue";
import { useQueueStore } from "@renderer/stores";
import { taskApi } from "@renderer/apis";
import { useConfirm } from "@renderer/hooks";
import { TaskType } from "@biliLive-tools/shared/enum.js";

import type { Task } from "@renderer/types";

const notice = useNotification();
const confirm = useConfirm();
const store = useQueueStore();

const queue = computed(() => store.queue);
const queueRegion = ref<HTMLElement>();
let focusedRecord: string | undefined;
const trackRecordFocus = (id: string, focused: boolean) => {
  if (focused) focusedRecord = id;
  else if (focusedRecord === id) focusedRecord = undefined;
};
const batchAction = ref<"pause" | "cancel" | "clear" | "refresh" | null>(null);
const firstRead = ref(false);
const readFailed = ref(false);
const readPending = ref(false);
const manualRead = ref(false);
const refreshFocused = ref(false);
const batchBlocked = computed(() => batchAction.value !== null || readFailed.value);
const batchProgress = ref("");
// 只保留上一批的结果，按标识区分同名任务。逐项提交时不触发整列重绘。
const lastBatch = ref<{
  summary: string;
  label: string;
  failedIds: Set<string>;
  isEligible: (item: Task) => boolean;
}>();
const needsRefresh = ref(false);

const readStatus = computed(() => {
  if (firstRead.value) return "正在加载队列…";
  if (manualRead.value) return "正在刷新队列…";
  if (readFailed.value) {
    return queue.value.length
      ? "队列刷新失败，显示上次数据。单项中止和批量操作暂不可用，将自动重试。"
      : "队列加载失败，暂时无法确认任务状态，将自动重试。";
  }
  return refreshFocused.value && !lastBatch.value && !hasSubmitted.value
    ? "队列已更新。"
    : "";
});

const batchStatus = computed(() => {
  if (batchProgress.value) return batchProgress.value;
  if (!lastBatch.value) return "";
  const hint =
    needsRefresh.value && !readFailed.value
      ? "队列刷新失败，请先刷新队列再进行单项中止、批量暂停或取消。"
      : "";
  return `上次批量${lastBatch.value.summary}。${hint}`;
});

const canPause = (item: Task) => item.status === "running" && item.action.includes("pause");
const canCancel = (item: Task) =>
  (item.status === "pending" || item.status === "running" || item.status === "paused") &&
  item.action.includes("kill");
const canKill = (item: Task) =>
  (item.status === "running" || item.status === "paused") && item.action.includes("kill");
// 轮询更新时只检查是否存在可操作项，点击时再分组和排序。
const hasPausable = computed(() => queue.value.some(canPause));
const hasCancelable = computed(() => queue.value.some(canCancel));

// 计数描述当时的请求结果。已离开列表或不再适用的任务不应继续显示失败提示。
watch([queue, lastBatch], ([items, result]) => {
  if (!result?.failedIds.size) return;
  const { failedIds, isEligible } = result;
  const remaining = new Set<string>();
  for (const item of items) {
    const id = item.taskId;
    if (!failedIds.has(id) || !isEligible(item)) continue;
    remaining.add(id);
    if (remaining.size === failedIds.size) return;
  }
  result.failedIds = remaining;
});

const cancelableTasks = computed(() => {
  const tasks = queue.value.filter(canCancel);
  // 取消上传父任务时会一并取消其分 P，避免重复操作子任务。
  const parentIds = new Set(
    tasks.filter((item) => item.type === TaskType.bili).map((item) => item.taskId),
  );
  return tasks
    .filter((item) => !item.pid || !parentIds.has(item.pid))
    .sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
});

const displayQueue = computed(() => {
  const visible = queue.value.filter((item) => selectedStatus.value.includes(item.status));
  // 仅在父任务可见时缩进分 P。子任务可能先返回，也可能是类型筛选后的唯一结果。
  const parts = new Map<string, Task[]>();
  for (const item of visible) {
    if (!item.pid) parts.set(item.taskId, []);
  }
  const roots: Task[] = [];
  for (const item of visible) {
    const siblings = item.pid ? parts.get(item.pid) : undefined;
    if (siblings) siblings.push(item);
    else roots.push(item);
  }

  // 用同一层的任务标识作键，分组切换时可复用仍在列表中的任务行。
  const rows: { item: Task; nested: boolean; hasChildren: boolean }[] = [];
  for (const item of roots) {
    const children = parts.get(item.taskId) ?? [];
    rows.push({ item, nested: false, hasChildren: children.length > 0 });
    for (const child of children) {
      rows.push({ item: child, nested: true, hasChildren: false });
    }
  }
  return rows;
});

const typeOptions = ref([
  {
    value: "",
    label: "全部",
  },
  {
    value: TaskType.ffmpeg,
    label: "FFmpeg处理",
  },
  {
    value: TaskType.bili,
    label: "B站上传",
  },
  {
    value: TaskType.biliUpload,
    label: "B站分P上传",
  },
  {
    value: TaskType.danmu,
    label: "弹幕转换",
  },
  {
    value: TaskType.biliDownload,
    label: "B站视频下载",
  },
  {
    value: TaskType.douyuDownload,
    label: "斗鱼视频下载",
  },
  {
    value: TaskType.sync,
    label: "同步",
  },
]);

const selectedStatus = ref<string[]>([
  "pending",
  "running",
  "paused",
  "completed",
  "error",
  "canceled",
]);

const actions = {
  pending: { method: "start", label: "开始", submittedLabel: "开始请求已提交" },
  paused: { method: "resume", label: "恢复", submittedLabel: "恢复请求已提交" },
  error: { method: "restart", label: "重试", submittedLabel: "重试已提交" },
  pause: { method: "pause", label: "暂停", submittedLabel: "暂停请求已提交" },
} as const;

const availableAction = (item: Task) => {
  if (item.status === "pending" || item.status === "paused") return actions[item.status];
  if (item.status === "error" && item.action.includes("restart")) return actions.error;
  return undefined;
};

// 筛选会卸载任务行。按标识保留原操作，不能因状态变化把开始误报为恢复或重试。
type RowAction = (typeof actions)[keyof typeof actions];
type RequestState =
  | { state: "pending" }
  | { state: "refreshing" | "submitted"; acceptedAfter: number };
type PauseAction = (typeof actions)["pause"];
type RunAction = Exclude<RowAction, PauseAction>;
type RowRequest = RowAction & RequestState;
type RunRequest = RunAction & RequestState;
type PauseRequest = PauseAction & RequestState;
const requests = ref(new Map<string, RowRequest>());
const pauseRequests = ref(new Map<string, RowRequest>());
const isRunRequest = (request: RowRequest): request is RunRequest => request.method !== "pause";
const isPauseRequest = (request: RowRequest): request is PauseRequest => request.method === "pause";
const runControl = (item: Task) => {
  const request = requests.value.get(item.taskId);
  return request && isRunRequest(request) ? request : undefined;
};
const pauseControl = (item: Task) => {
  const request = pauseRequests.value.get(item.taskId);
  return request && isPauseRequest(request) ? request : undefined;
};
type KillRequest = Pick<Task, "type" | "pid" | "startTime"> & {
  scope: typeof store.params.type;
  state: "confirming" | "pending" | "refreshing" | "submitted";
};
const killRequests = shallowReactive(new Map<string, KillRequest>());
const killNeedsRefresh = computed(() => readFailed.value || needsRefresh.value);
type RecordRemoval = { type: Task["type"] } &
  ({ state: "pending" } | { state: "refreshing" | "submitted"; acceptedAfter: number });
const recordRemovals = shallowReactive(new Map<string, RecordRemoval>());
const submittedRecords = computed(() => {
  let count = 0;
  for (const request of recordRemovals.values()) {
    if (request.state === "submitted" && (!store.params.type || store.params.type === request.type)) {
      count++;
    }
  }
  return count;
});
const submitted = computed(() => {
  const counts = { start: 0, resume: 0, restart: 0, pause: 0, kill: 0 };
  for (const request of [...requests.value.values(), ...pauseRequests.value.values()]) {
    if (request.state === "submitted") counts[request.method]++;
  }
  for (const request of killRequests.values()) {
    if (request.state === "submitted") counts.kill++;
  }
  return counts;
});
const startStatus = computed(() => {
  const { start, resume, pause } = submitted.value;
  const parts: string[] = [];
  if (start) parts.push(`${start} 项${actions.pending.submittedLabel}`);
  if (resume) parts.push(`${resume} 项${actions.paused.submittedLabel}`);
  if (pause) parts.push(`${pause} 项${actions.pause.submittedLabel}`);
  return parts.join("，");
});
const killStatus = computed(() =>
  submitted.value.kill ? `${submitted.value.kill} 项中止请求已提交` : "",
);
const hasSubmitted = computed(
  () => !!(submittedRecords.value || submitted.value.restart || killStatus.value || startStatus.value),
);

// 提交前就已发出的读取可能迟到，只有之后发出的读取能确认这次操作的状态。
let readSequence = 0;
let lastUpdatedRead = 0;
const activeReads = new Set<number>();
// 新列表确认过的操作仍可能被更早的轮询覆盖。只保留旧读取结束前需要的标识和操作信息。
type Receipt = RowAction & { state: "submitted"; acceptedAfter: number };
const confirmedRequests = new Map<string, Receipt>();
const confirmedPauseRequests = new Map<string, Receipt>();
const confirmedRecords = new Map<string, { read: number; request: RecordRemoval }>();
const oldestRead = () => activeReads.values().next().value;
const confirmRecords = (read: number, scope: typeof store.params.type) => {
  if (read < lastUpdatedRead) return;
  const oldest = oldestRead();
  // 提交后发起、范围覆盖该任务的读取才能确认记录已消失。
  for (const [id, request] of recordRemovals) {
    if (request.state === "pending" || read <= request.acceptedAfter) continue;
    if (scope && scope !== request.type) continue;
    if (store.params.type && store.params.type !== request.type) continue;
    if (rowsById.value.has(id)) continue;
    if (oldest !== undefined && oldest < read) {
      confirmedRecords.set(id, { read, request: { ...request, state: "submitted" } });
    }
    recordRemovals.delete(id);
  }
};
const confirmRequests = (read: number) => {
  if (read <= lastUpdatedRead) return;
  lastUpdatedRead = read;
  const oldest = oldestRead();
  for (const [requestMap, receiptMap] of [
    [requests.value, confirmedRequests],
    [pauseRequests.value, confirmedPauseRequests],
  ] as const) {
    for (const [id, request] of requestMap) {
      if (request.state === "pending" || read <= request.acceptedAfter) continue;
      if (oldest !== undefined && oldest <= request.acceptedAfter) {
        receiptMap.set(id, { ...request, state: "submitted" });
      }
      requestMap.delete(id);
    }
  }
};

const refreshQueue = async () => {
  const read = ++readSequence;
  const previous = queue.value;
  const scope = store.params.type;
  activeReads.add(read);
  try {
    await store.getQuenu();
    if (previous === queue.value) return;
    confirmRecords(read, scope);
    if (read < lastUpdatedRead && (confirmedRequests.size || confirmedPauseRequests.size)) {
      // 迟到的旧列表重新出现可点击行时，只保护被覆盖的操作，不能影响后来发出的请求。
      for (const [requestMap, receiptMap, canRestore] of [
        [requests.value, confirmedRequests, availableAction],
        [pauseRequests.value, confirmedPauseRequests, canPause],
      ] as const) {
        for (const item of queue.value) {
          const id = item.taskId;
          const receipt = receiptMap.get(id);
          if (receipt && read <= receipt.acceptedAfter && !requestMap.has(id) && canRestore(item)) {
            requestMap.set(id, receipt);
          }
        }
      }
    }
    confirmRequests(read);
  } finally {
    activeReads.delete(read);
    const oldest = oldestRead();
    for (const [id, receipt] of confirmedRecords) {
      if (oldest === undefined || oldest >= receipt.read) confirmedRecords.delete(id);
    }
    for (const receiptMap of [confirmedRequests, confirmedPauseRequests]) {
      for (const [id, receipt] of receiptMap) {
        if (oldest === undefined || oldest > receipt.acceptedAfter) receiptMap.delete(id);
      }
    }
  }
};

const handleRun = async (item: Task) => {
  const { taskId } = item;
  const action = availableAction(item);
  if (
    !action ||
    requests.value.has(taskId) ||
    removingFile(taskId) ||
    recordRemovals.has(taskId) ||
    !queue.value.includes(item)
  ) {
    return;
  }
  requests.value.set(taskId, { ...action, state: "pending" });
  try {
    await taskApi[action.method](taskId);
  } catch {
    requests.value.delete(taskId);
    notice.error({
      title: `任务${action.label}失败`,
      content: "请检查任务状态，稍后再试。",
      duration: 5000,
    });
    return;
  }

  const acceptedAfter = readSequence;
  requests.value.set(taskId, { ...action, state: "refreshing", acceptedAfter });
  let refreshFailed = false;
  try {
    await refreshQueue();
  } catch {
    refreshFailed = true;
  }
  if (lastUpdatedRead > acceptedAfter) return;
  requests.value.set(taskId, { ...action, state: "submitted", acceptedAfter });
  if (refreshFailed) {
    notice.warning({
      title: `${action.submittedLabel}，队列刷新失败`,
      content: "请刷新队列或等待自动更新，无需再次提交。",
      duration: 5000,
    });
  }
};

const handlePause = async (item: Task) => {
  const { taskId } = item;
  const action = actions.pause;
  if (!canPause(item) || pauseRequests.value.has(taskId) || !queue.value.includes(item)) return;
  pauseRequests.value.set(taskId, { ...action, state: "pending" });
  try {
    await taskApi.pause(taskId);
  } catch {
    pauseRequests.value.delete(taskId);
    notice.error({
      title: "暂停任务失败",
      content: "请检查任务状态，稍后重试。",
      duration: 5000,
    });
    return;
  }

  const acceptedAfter = readSequence;
  pauseRequests.value.set(taskId, { ...action, state: "refreshing", acceptedAfter });
  let refreshFailed = false;
  try {
    await refreshQueue();
  } catch {
    refreshFailed = true;
  }
  if (lastUpdatedRead > acceptedAfter) {
    const currentItem = queue.value.find((candidate) => candidate.taskId === taskId);
    if (currentItem && canPause(currentItem)) {
      pauseRequests.value.set(taskId, { ...action, state: "submitted", acceptedAfter });
    }
    return;
  }
  pauseRequests.value.set(taskId, { ...action, state: "submitted", acceptedAfter });
  if (refreshFailed) {
    notice.warning({
      title: "暂停请求已提交，队列刷新失败",
      content: "请刷新队列核对任务状态，无需重复提交。",
      duration: 5000,
    });
  }
};

// 按需建立共享索引。确认和回执只跟踪目标字段，普通轮询可替换行对象。
const rowsById = computed(() => new Map(queue.value.map((row) => [row.taskId, row])));
const sameKillRun = (row: Task, request: KillRequest) =>
  row.type === request.type && row.pid === request.pid && row.startTime === request.startTime;
const matchesKillTarget = (id: string, request: KillRequest) => {
  if (request.state === "confirming" && (killNeedsRefresh.value || request.scope !== store.params.type)) {
    return false;
  }
  const row = rowsById.value.get(id);
  return !!row && canKill(row) && sameKillRun(row, request);
};

const killControls = {
  stale: { label: "请先刷新队列再中止任务", busy: false },
  switching: { label: "等待任务类型更新，暂不能中止", busy: false },
  previous: { label: "上一次中止请求仍在处理中", busy: true },
  confirming: { label: "等待确认中止任务", busy: true },
  pending: { label: "正在提交中止请求", busy: true },
  refreshing: { label: "中止请求已提交，正在刷新", busy: true },
  submitted: { label: "中止请求已提交，等待刷新", busy: false },
};
const killControl = (item: Task) => {
  if (!canKill(item)) return;
  const request = killRequests.get(item.taskId);
  if (request) return sameKillRun(item, request) ? killControls[request.state] : killControls.previous;
  if (killNeedsRefresh.value) return killControls.stale;
  if (store.params.type && store.params.type !== item.type) return killControls.switching;
  return undefined;
};

watchEffect(() => {
  for (const [id, request] of killRequests) {
    // 已经发送的请求在返回前仍占用该标识，避免任务短暂消失后重复提交。
    if (request.state === "pending" || request.state === "refreshing") continue;
    if (!matchesKillTarget(id, request)) killRequests.delete(id);
  }
});

const handleKill = async (item: Task) => {
  const { taskId, type, pid, startTime } = item;
  if (!canKill(item) || killControl(item) || rowsById.value.get(taskId) !== item) return;
  const current = activation;
  let request: KillRequest = { type, pid, startTime, scope: store.params.type, state: "confirming" };
  killRequests.set(taskId, request);
  try {
    const ffmpeg = type === TaskType.ffmpeg;
    const [confirmed, notSaveProcess] = await confirm.warning({
      content: ffmpeg ? "确定要中止任务吗？注意保存进度需要额外时间" : "确定要中止任务吗？",
      showCheckbox: ffmpeg,
      checkboxText: "不保存进度",
      positiveText: "确认中止",
      negativeText: "保留任务",
    });
    if (!confirmed || current !== activation) return;
    // 确认回调可能先于 Vue 的下一次更新执行，提交前再核对一次。
    if (killRequests.get(taskId) !== request || !matchesKillTarget(taskId, request)) {
      notice.warning({
        title: "未提交中止请求",
        content: "任务已变化或状态无法确认，请刷新队列并重新核对任务。",
        duration: 5000,
      });
      return;
    }

    request = { ...request, state: "pending" };
    killRequests.set(taskId, request);
    if (ffmpeg && !notSaveProcess) await taskApi.interrupt(taskId);
    else await taskApi.cancel(taskId);

    request = { ...request, state: "refreshing" };
    killRequests.set(taskId, request);
    let refreshFailed = false;
    try {
      await refreshQueue();
    } catch {
      refreshFailed = true;
    }
    if (!matchesKillTarget(taskId, request)) return;
    killRequests.set(taskId, { ...request, state: "submitted" });
    if (refreshFailed) {
      notice.warning({
        title: "中止请求已提交，队列刷新失败",
        content: "请刷新队列核对任务状态，无需重复提交。",
        duration: 5000,
      });
    }
  } catch {
    const confirming = request.state === "confirming";
    if (confirming && current !== activation) return;
    notice.error({
      title: confirming ? "中止确认失败" : "中止任务失败",
      content: confirming ? "未提交中止请求，请重试。" : "请检查任务状态，稍后重试。",
      duration: 5000,
    });
  } finally {
    // 旧弹窗关闭时不能释放新确认或已提交的回执。
    if (killRequests.get(taskId) === request) killRequests.delete(taskId);
  }
};

// 删除接口只接收任务标识。确认绑定到当时的输出和运行批次，普通轮询可替换行对象。
type FileRemoval = Pick<Task, "output" | "startTime" | "status"> & {
  state: "confirming" | "deleting" | "submitted";
};
const fileRemovals = shallowReactive(new Map<string, FileRemoval>());
const fileControls = {
  ready: { label: "删除输出文件", busy: false, disabled: false },
  confirming: { label: "等待确认删除输出文件", busy: true, disabled: true },
  deleting: { label: "正在删除输出文件…", busy: true, disabled: true },
  submitted: { label: "输出文件删除请求已提交", busy: false, disabled: true },
  stale: { label: "请先刷新队列再删除文件", busy: false, disabled: true },
  blocked: { label: "暂不能删除输出文件", busy: false, disabled: true },
};
const canRemoveFile = (item: Task) =>
  item.type === TaskType.ffmpeg &&
  (item.status === "completed" || item.status === "error") &&
  typeof item.output === "string" &&
  item.output.trim().length > 0;
const sameOutput = (item: Task, target: FileRemoval) =>
  canRemoveFile(item) &&
  item.output === target.output &&
  item.startTime === target.startTime &&
  item.status === target.status;

watchEffect(() => {
  for (const [id, request] of fileRemovals) {
    if (request.state === "deleting") continue;
    const row = rowsById.value.get(id);
    if (!row || !sameOutput(row, request) || (request.state === "confirming" && readFailed.value)) {
      fileRemovals.delete(id);
    }
  }
});

const removingFile = (id: string) => {
  const state = fileRemovals.get(id)?.state;
  return state === "confirming" || state === "deleting";
};
const fileBlocked = (id: string) =>
  batchAction.value === "clear" ||
  clearedIds.value.has(id) ||
  requests.value.has(id) ||
  recordRemovals.has(id);
const fileControl = (item: Task) => {
  if (!canRemoveFile(item)) return;
  const request = fileRemovals.get(item.taskId);
  if (request) return fileControls[request.state];
  if (readFailed.value) return fileControls.stale;
  return fileBlocked(item.taskId) ? fileControls.blocked : fileControls.ready;
};

const handleRemoveFile = async (item: Task) => {
  const control = fileControl(item);
  if (!control || control.disabled || rowsById.value.get(item.taskId) !== item) return;
  const { taskId, output, status, startTime } = item;
  const current = activation;
  let request: FileRemoval = { output, status, startTime, state: "confirming" };
  fileRemovals.set(taskId, request);
  try {
    const [confirmed] = await confirm.warning({
      content: "确定要删除此任务的输出文件吗？任务记录将保留。",
      positiveText: "删除输出文件",
      negativeText: "保留文件",
      showCheckbox: false,
    });
    if (!confirmed || current !== activation) return;
    const latest = rowsById.value.get(taskId);
    if (
      fileRemovals.get(taskId) !== request ||
      !latest ||
      !sameOutput(latest, request) ||
      readFailed.value ||
      fileBlocked(taskId)
    ) {
      notice.warning({
        title: "未删除输出文件",
        content: "任务已变化或状态无法确认，请重新核对队列和输出文件。",
        duration: 5000,
      });
      return;
    }
    request = { ...request, state: "deleting" };
    fileRemovals.set(taskId, request);
    await taskApi.removeFile(taskId);
    const row = rowsById.value.get(taskId);
    if (row && sameOutput(row, request)) {
      fileRemovals.set(taskId, { ...request, state: "submitted" });
      if (current === activation) notice.success({ title: "输出文件删除请求已提交", duration: 3000 });
    }
  } catch {
    const confirming = request.state === "confirming";
    if (confirming && current !== activation) return;
    notice.error({
      title: confirming ? "删除确认失败" : "删除输出文件失败",
      content: confirming ? "未提交删除请求，请重试。" : "请核对输出文件是否仍存在后再试。",
      duration: 5000,
    });
  } finally {
    if (fileRemovals.get(taskId) === request) fileRemovals.delete(taskId);
  }
};

// 清除成功后，旧列表中的记录不能再次提交。列表更新后只保留仍显示的标识。
const clearedIds = ref(new Set<string>());
const removableStatuses = new Set<Task["status"]>(["completed", "error", "pending", "canceled"]);
const recordControls = {
  ready: { label: "删除记录", busy: false, disabled: false, locksRun: false },
  blocked: { label: "暂不能删除记录", busy: false, disabled: true, locksRun: false },
  stale: { label: "请先刷新队列再删除记录", busy: false, disabled: true, locksRun: false },
  switching: { label: "等待任务类型更新", busy: false, disabled: true, locksRun: false },
  pending: { label: "正在删除记录…", busy: true, disabled: true, locksRun: true },
  refreshing: { label: "记录删除已提交，刷新中…", busy: true, disabled: true, locksRun: true },
  submitted: { label: "记录删除已提交，待刷新", busy: false, disabled: true, locksRun: true },
};
const recordControl = (item: Task) => {
  if (!removableStatuses.has(item.status)) return;
  const id = item.taskId;
  const request = recordRemovals.get(id);
  if (request) return recordControls[request.state];
  if (clearedIds.value.has(id)) return recordControls.submitted;
  if (readFailed.value) return recordControls.stale;
  if (store.params.type && store.params.type !== item.type) return recordControls.switching;
  if (
    batchAction.value === "clear" ||
    batchAction.value === "cancel" ||
    requests.value.has(id) ||
    removingFile(id)
  ) {
    return recordControls.blocked;
  }
  return recordControls.ready;
};

const handleRemoveRecord = async (item: Task) => {
  const { taskId, type } = item;
  if (recordControl(item) !== recordControls.ready || rowsById.value.get(taskId) !== item) return;
  recordRemovals.set(taskId, { type, state: "pending" });
  try {
    await taskApi.removeRecord(taskId);
  } catch {
    recordRemovals.delete(taskId);
    notice.error({
      title: "删除任务记录失败",
      content: "请核对队列中的记录后重试。",
      duration: 5000,
    });
    return;
  }

  const request = { type, state: "refreshing", acceptedAfter: readSequence } as const;
  recordRemovals.set(taskId, request);
  let failed = false;
  try {
    await refreshQueue();
  } catch {
    failed = true;
  }
  // 其他读取可能已确认删除，同标识的新请求不能被迟到的结果覆盖。
  if (recordRemovals.get(taskId) !== request) return;
  recordRemovals.set(taskId, { ...request, state: "submitted" });
  if (failed) {
    notice.warning({
      title: "记录删除已提交，队列刷新失败",
      content: "请刷新队列或等待自动更新，无需重复删除。",
      duration: 5000,
    });
  }
};

watch(queue, (items) => {
  // 在按钮卸载前接住焦点。用户已经离开按钮时不移动焦点。
  if (focusedRecord && recordRemovals.has(focusedRecord) && !rowsById.value.has(focusedRecord)) {
    focusedRecord = undefined;
    queueRegion.value?.focus();
  }
  // 存储在列表请求成功后替换数组。仅切换状态筛选不能解除旧列表保护。
  firstRead.value = false;
  readFailed.value = false;
  needsRefresh.value = false;
  // 列表也能由其他组件替换。来源未明时按最早的在途读取判断，本页请求完成后再精确确认。
  const oldest = oldestRead();
  const read = oldest ?? ++readSequence;
  if (oldest === undefined) {
    confirmRecords(read, store.params.type);
  } else {
    // 旧轮询可能重新发布原数组，在渲染可点击行之前恢复保护。
    for (const [id, receipt] of confirmedRecords) {
      if (oldest < receipt.read && !recordRemovals.has(id) && rowsById.value.has(id)) {
        recordRemovals.set(id, receipt.request);
      }
    }
  }
  confirmRequests(read);
  if (!clearedIds.value.size) return;
  const listed = new Set(items.map((item) => item.taskId));
  for (const id of clearedIds.value) {
    if (!listed.has(id)) clearedIds.value.delete(id);
  }
});

const removableTaskIds = computed(() => {
  // 沿用当前类型的完整列表，保护未完成或未取消的父任务及其分 P。
  const protectedIds = new Set<string>();
  for (const item of queue.value) {
    if (item.status !== "completed" && item.status !== "canceled") {
      protectedIds.add(item.taskId);
    }
  }
  return queue.value
    .filter((item) =>
      !protectedIds.has(item.taskId) &&
      (!item.pid || !protectedIds.has(item.pid)) &&
      !clearedIds.value.has(item.taskId),
    )
    .map((item) => item.taskId);
});

// 批量操作保持原范围，冲突时不静默跳过单项。
const clearConflict = computed(
  () =>
    (fileRemovals.size > 0 || recordRemovals.size > 0) &&
    removableTaskIds.value.some((id) => removingFile(id) || recordRemovals.has(id)),
);
const cancelRecordConflict = computed(
  () =>
    recordRemovals.size > 0 &&
    queue.value.some((item) => canCancel(item) && recordRemovals.has(item.taskId)),
);

// 确认窗口可能跨过一次轮询。只接受仍代表同一任务的原目标，后来加入的任务不纳入本批次。
const batchTargetMatches = (
  target: Task,
  action: "pause" | "cancel",
  scope: typeof store.params.type,
  currentById: Map<string, Task>,
  taskId = target.taskId,
) => {
  if (store.params.type !== scope) return false;
  const current = currentById.get(taskId);
  if (!current || current.type !== target.type || current.pid !== target.pid) return false;
  return action === "pause" ? canPause(current) : canCancel(current);
};

const createBatchQueueIndex = () => {
  const indexedQueue = queue.value;
  const byId = new Map<string, Task>();
  const indexById = new Map<string, number>();
  indexedQueue.forEach((item, index) => {
    const taskId = item.taskId;
    byId.set(taskId, item);
    indexById.set(taskId, index);
  });
  return {
    queue: indexedQueue,
    byId,
    indexById,
  };
};

const batchTargetsChanged = (
  tasks: Task[],
  action: "pause" | "cancel",
  scope: typeof store.params.type,
) => {
  const queueIndex = createBatchQueueIndex();
  return tasks.some((target) => !batchTargetMatches(target, action, scope, queueIndex.byId));
};

const handleRemoveEndTasks = async () => {
  if (batchBlocked.value || needsRefresh.value || clearConflict.value) return;
  const taskIds = removableTaskIds.value;
  if (!taskIds.length) return;

  batchAction.value = "clear";
  try {
    try {
      await taskApi.removeBatch(taskIds);
    } catch {
      notice.error({
        title: "清除记录失败",
        content: "请核对队列状态后重试。",
        duration: 5000,
      });
      return;
    }

    for (const id of taskIds) clearedIds.value.add(id);
    try {
      await refreshQueue();
    } catch {
      needsRefresh.value = true;
      notice.warning({
        title: "记录已清除，队列刷新失败",
        content: "请等待队列自动更新，无需再次清除。",
        duration: 5000,
      });
      return;
    }
    notice.success({ title: "记录已清除", duration: 2000 });
  } finally {
    batchAction.value = null;
  }
};

// 批量请求和手动恢复共用只读刷新。若轮询已替换数组，迟到的失败不能锁住新列表。
const refreshBatchQueue = async () => {
  const previous = queue.value;
  batchProgress.value = "正在刷新队列…";
  try {
    await refreshQueue();
    needsRefresh.value = false;
    return true;
  } catch {
    needsRefresh.value = previous === queue.value;
    return false;
  }
};

const refreshOnly = async () => {
  if (batchAction.value || readPending.value) return;
  if (readFailed.value || !lastBatch.value) return readQueue(true);
  batchAction.value = "refresh";
  try {
    if (!(await refreshBatchQueue())) {
      notice.warning({
        title: "本次队列刷新失败",
        content: "未重新提交任务操作，请核对队列状态。",
        duration: 5000,
      });
    }
  } finally {
    batchProgress.value = "";
    batchAction.value = null;
  }
};

const handleBatchTasks = async (action: "pause" | "cancel") => {
  if (batchBlocked.value || needsRefresh.value) return;
  if (action === "cancel" && cancelRecordConflict.value) return;
  const tasks = action === "pause" ? queue.value.filter(canPause) : cancelableTasks.value;
  if (tasks.length === 0) return;

  batchAction.value = action;
  const label = action === "pause" ? "暂停" : "取消";
  const scope = store.params.type;
  try {
    if (action === "cancel") {
      batchProgress.value = "等待确认批量取消…";
      try {
        const [confirmed] = await confirm.warning({
          content: `确定要取消当前类型下的 ${tasks.length} 项任务吗？状态筛选不限制取消范围，取消上传父任务也会取消其分 P。`,
          positiveText: "确认取消任务",
          negativeText: "保留任务",
        });
        if (!confirmed) return;
        if (readFailed.value) {
          notice.warning({
            title: "未提交批量取消",
            content: "确认期间队列刷新失败，请更新列表并重新核对任务。",
            duration: 5000,
          });
          return;
        }
        if (batchTargetsChanged(tasks, action, scope)) {
          notice.warning({
            title: `未提交批量${label}`,
            content: "确认期间任务列表发生变化，请刷新队列并重新核对任务。",
            duration: 5000,
          });
          return;
        }
      } catch {
        notice.error({
          title: "取消确认失败",
          content: "未提交取消请求，请重试。",
          duration: 5000,
        });
        return;
      }
    }

    batchProgress.value = `正在提交 ${tasks.length} 项${label}请求…`;
    const failures: string[] = [];
    let submittedCount = 0;
    let stoppedForChange = false;
    let queueIndex = createBatchQueueIndex();
    for (const item of tasks) {
      const taskId = item.taskId;
      if (queue.value !== queueIndex.queue) {
        queueIndex = createBatchQueueIndex();
      } else {
        const index = queueIndex.indexById.get(taskId);
        if (index === undefined || queueIndex.queue[index]?.taskId !== taskId) {
          queueIndex = createBatchQueueIndex();
        } else {
          queueIndex.byId.set(taskId, queueIndex.queue[index]);
        }
      }
      if (!batchTargetMatches(item, action, scope, queueIndex.byId, taskId)) {
        stoppedForChange = true;
        break;
      }
      try {
        if (action === "cancel" && item.type === TaskType.ffmpeg) {
          await taskApi.interrupt(item.taskId);
        } else {
          await taskApi[action](item.taskId);
        }
        submittedCount++;
      } catch {
        failures.push(item.taskId);
      }
    }
    const failed = failures.length;
    const unsubmitted = tasks.length - submittedCount - failed;
    const summary = unsubmitted
      ? `${label}请求已提交 ${submittedCount} 项，未提交 ${unsubmitted} 项，失败 ${failed} 项`
      : `${label}请求已提交 ${tasks.length - failed} 项，失败 ${failed} 项`;
    const refreshed = await refreshBatchQueue();
    lastBatch.value = {
      summary,
      label,
      failedIds: new Set(failures),
      isEligible: action === "pause" ? canPause : canCancel,
    };
    if (failed || !refreshed || stoppedForChange) {
      const level = failed === tasks.length ? "error" : "warning";
      notice[level]({
        title: refreshed ? summary : `${summary}，队列刷新失败`,
        content: stoppedForChange
          ? "队列在提交期间发生变化，已停止后续操作。请刷新队列核对已提交任务。"
          : needsRefresh.value
            ? "请先刷新队列并核对任务状态，避免重复提交。"
            : "请核对任务状态，避免重复提交。",
        duration: 5000,
      });
    } else {
      notice.success({ title: summary, duration: 3000 });
    }
  } finally {
    batchProgress.value = "";
    batchAction.value = null;
  }
};

const handlePauseTasks = () => handleBatchTasks("pause");
const handleCancelTasks = () => handleBatchTasks("cancel");

// 激活、周期读取和错误后的手动刷新共享在途状态。后台重试不反复播报相同错误。
let activation = 0;
const readQueue = async (manual = false) => {
  if (readPending.value || batchAction.value === "refresh") return;
  const current = activation;
  const previous = queue.value;
  readPending.value = true;
  manualRead.value = manual;
  try {
    await refreshQueue();
    if (current !== activation) return;
    readFailed.value = false;
    needsRefresh.value = false;
  } catch {
    if (current === activation && previous === queue.value) readFailed.value = true;
  } finally {
    if (current === activation) {
      firstRead.value = false;
      readPending.value = false;
      manualRead.value = false;
    }
  }
};

const resetRead = () => {
  activation++;
  focusedRecord = undefined;
  for (const [id, request] of killRequests) {
    if (request.state === "confirming") killRequests.delete(id);
  }
  for (const [id, request] of fileRemovals) {
    if (request.state === "confirming") fileRemovals.delete(id);
  }
  firstRead.value = false;
  readPending.value = false;
  manualRead.value = false;
  refreshFocused.value = false;
};

let intervalId: NodeJS.Timeout | null = null;
const createInterval = () => {
  if (intervalId) return;
  const interval = window.isWeb ? 2000 : 1000;
  intervalId = setInterval(() => {
    void readQueue();
  }, interval);
};
function cleanInterval() {
  intervalId && clearInterval(intervalId);
  intervalId = null;
}

onDeactivated(() => {
  resetRead();
  cleanInterval();
});
onBeforeUnmount(resetRead);

onActivated(() => {
  firstRead.value = !queue.value.length && !readFailed.value;
  void readQueue();
  createInterval();
});
</script>

<style scoped lang="less">
.container {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  &:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: -2px;
  }
  .batch-actions {
    display: flex;
    flex-wrap: wrap;
    min-width: 0;
    margin-left: auto;
    gap: 10px;
  }
  .queue-summary {
    display: flex;
    align-items: center;
    min-width: 0;
    overflow-wrap: anywhere;
    gap: 4px 12px;
    flex-wrap: wrap;
  }
  .queue-read-status,
  .start-status,
  .retry-status {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--text-color);
  }
  .batch-refresh {
    min-width: 0;
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
    min-height: 32px;
    padding: 4px 8px;
    color: var(--text-color);
    font: inherit;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 4px;
    cursor: pointer;
    &:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 2px;
    }
    &[aria-disabled="true"] {
      cursor: progress;
    }
  }
  .queue-summary,
  .part-label {
    color: var(--text-secondary);
    font-size: 0.875rem;
  }
  .batch-failure {
    display: block;
    color: var(--text-color);
    font-size: 0.875rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .item {
    min-width: 0;
    padding: 0 5px;
  }
  .item + .item:not(.sub-item) {
    border-top: 1px solid var(--border-secondary);
    padding-top: 10px;
  }
  .sub-item {
    margin-left: 15px;
  }

  .empty-state {
    padding: 48px 0;
  }
}
</style>
