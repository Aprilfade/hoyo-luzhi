<template>
  <div class="container">
    <div class="content-container">
      <div class="name-container">
        <span class="name" :title="item.output">{{ item.name }}</span>
        <span
          class="status"
          :style="{
            color: statusMap[item.status].color,
            marginRight: '5px',
          }"
          >{{ statusMap[item.status].text }}</span
        >
        <details v-if="item.error" class="task-error">
          <summary>查看任务错误</summary>
          <span class="task-error-text" role="alert">{{ item.error }}</span>
        </details>
      </div>
      <div class="btns">
        <!-- <n-icon
          v-if="['completed'].includes(item.status) && item.type === TaskType.bili"
          :size="20"
          class="btn pointer"
          title="视频状态"
          @click="queryVideoStatus(item.taskId)"
        >
          <SearchInfo24Regular />
        </n-icon> -->
        <button
          v-if="control || focusedMethod"
          type="button"
          :class="(control?.method ?? focusedMethod) === 'restart' ? 'retry-button' : 'start-button'"
          :title="actionLabel"
          :aria-label="`${actionLabel}：${item.name}`"
          :aria-disabled="runDisabled"
          :disabled="runBusy"
          :aria-busy="control?.state === 'pending' || control?.state === 'refreshing'"
          @focus="focusedMethod = control?.method"
          @blur="focusedMethod = undefined"
          @click="!runDisabled && emit('run')"
        >
          <n-icon v-if="control && !control.state" :size="16" aria-hidden="true">
            <Refresh v-if="control?.method === 'restart'" />
            <PlaySharp v-else />
          </n-icon>
          {{ control && !control.state ? control.label : actionLabel }}
        </button>
        <button
          v-if="
            ['pending', 'running', 'paused'].includes(item.status) && item.type === TaskType.bili
          "
          type="button"
          class="icon-button"
          title="添加视频"
          :aria-label="`添加视频，${item.name}`"
          @click="addExtraVideoTask(item.taskId)"
        >
          <AddCircleOutline aria-hidden="true" />
        </button>
        <button
          v-if="
            ['pending', 'running', 'paused'].includes(item.status) &&
            item.type === TaskType.biliUpload
          "
          type="button"
          class="icon-button"
          title="编辑名称"
          :aria-label="`编辑名称，${item.name}`"
          @click="editVideoPartName(item.taskId, item)"
        >
          <PencilOutline aria-hidden="true" />
        </button>

        <button
          v-if="item.action.includes('pause') && item.status === 'running'"
          type="button"
          class="icon-button"
          :title="pauseLabel"
          :aria-label="`${pauseLabel}，${item.name}`"
          :aria-busy="pauseControl?.state === 'pending' || pauseControl?.state === 'refreshing'"
          :aria-disabled="Boolean(pauseControl)"
          :disabled="Boolean(pauseControl)"
          @click="emit('pause')"
        >
          <PauseSharp aria-hidden="true" />
        </button>
        <button
          v-if="
            item.action.includes('kill') && ['running', 'paused'].includes(item.status)
          "
          type="button"
          class="icon-button"
          :title="killLabel"
          :aria-label="`${killLabel}，${item.name}`"
          :aria-busy="killControl?.busy ?? false"
          :aria-disabled="Boolean(killControl)"
          :disabled="Boolean(killControl)"
          @click="emit('kill')"
        >
          <CloseOutline aria-hidden="true" />
        </button>
        <template v-if="!isWeb">
          <button
            v-if="
              item.status === 'completed' &&
              item.type !== TaskType.biliUpload &&
              item.type !== TaskType.bili &&
              item.output
            "
            type="button"
            class="icon-button"
            title="打开文件夹"
            :aria-label="`打开文件夹，${item.name}`"
            @click="handleOpenDir(item)"
          >
            <FolderOpenOutlined aria-hidden="true" />
          </button>
          <button
            v-if="
              item.status === 'completed' &&
              item.type !== TaskType.biliUpload &&
              item.type !== TaskType.bili &&
              item.type !== TaskType.flvRepair &&
              item.output
            "
            type="button"
            class="icon-button"
            title="打开文件"
            :aria-label="`打开文件，${item.name}`"
            @click="handleOpenFile(item)"
          >
            <FileOpenOutlined aria-hidden="true" />
          </button>
        </template>
        <template v-else>
          <button
            v-if="item.status === 'completed' && item.type === TaskType.ffmpeg && item.output"
            type="button"
            class="icon-button"
            title="下载"
            :aria-label="`下载，${item.name}`"
            @click="handleDownload(item)"
          >
            <DownloadOutline aria-hidden="true" />
          </button>
        </template>

        <button
          v-if="item.status === 'completed' && item.type === TaskType.bili && item.output"
          type="button"
          class="icon-button"
          title="打开稿件"
          :aria-label="`打开稿件，${item.name}`"
          @click="openExternal(item)"
        >
          <LiveTvOutlined aria-hidden="true" />
        </button>
        <button
          v-if="fileControl"
          type="button"
          class="remove-file"
          :aria-label="`${fileControl.label}，${item.name}`"
          :aria-busy="fileControl.busy"
          :aria-disabled="fileControl.disabled"
          @click="!fileControl.disabled && emit('removeFile')"
        >
          <span aria-live="polite">{{ fileControl.label }}</span>
        </button>
        <button
          v-if="recordControl"
          type="button"
          class="remove-record"
          title="删除记录"
          :aria-label="`${recordControl.label}，${item.name}`"
          :aria-disabled="recordControl.disabled"
          :aria-busy="recordControl.busy"
          @focus="emit('recordFocus', true)"
          @blur="emit('recordFocus', false)"
          @click="!recordControl.disabled && emit('removeRecord')"
        >
          {{ recordControl.label }}
        </button>
      </div>
    </div>
    <n-progress
      v-if="showProgress"
      class="progress"
      :status="statusMap[item.status].progressStatus"
      type="line"
      :percentage="item.progress"
      :indicator-placement="'outside'"
      :show-indicator="true"
      style="--n-rail-height: 6px"
    >
      {{ item?.progress && item.progress.toFixed(1) }}%
    </n-progress>

    <div v-if="showInfo && item.startTime" class="detail-info">
      <span>开始时间：{{ new Date(item.startTime).toLocaleString() }}</span>
      <span>持续时间：{{ formatSeconds(item.duration / 1000) }}</span>
      <span v-if="item.status === 'running'">
        预计还需：{{
          formatSeconds(
            Number(((item.duration / 1000 / item.progress) * (100 - item.progress)).toFixed(0)),
          )
        }}
      </span>
      <span v-if="item.type === TaskType.biliUpload && item.extra?.fileSize !== undefined">
        文件大小：{{ formatFileSize(item.extra.fileSize) }}
      </span>
      <span>{{ item.custsomProgressMsg }}</span>
    </div>

    <details v-if="hasFileDetails" class="file-details">
      <summary>文件参数</summary>
      <div v-if="inputFiles.length > 0" class="file-detail-row">
        <span class="file-detail-label">输入文件</span>
        <span v-for="(file, index) in inputFiles" :key="index + '-' + file" class="file-detail-path" :title="file">
          {{ file }}
        </span>
      </div>
      <div v-if="item.output" class="file-detail-row">
        <span class="file-detail-label">输出文件</span>
        <span class="file-detail-path" :title="String(item.output)">{{ item.output }}</span>
      </div>
      <div v-if="typeof item.extra?.fileSize === 'number'" class="file-detail-row">
        <span class="file-detail-label">文件大小</span>
        <span>{{ formatFileSize(item.extra.fileSize) }}</span>
      </div>
      <div v-if="typeof item.extra?.title === 'string' && item.extra.title" class="file-detail-row">
        <span class="file-detail-label">文件标题</span>
        <span>{{ item.extra.title }}</span>
      </div>
    </details>
  </div>
</template>

<script setup lang="ts">
import {
  PlaySharp,
  PauseSharp,
  CloseOutline,
  AddCircleOutline,
  DownloadOutline,
  PencilOutline,
  Refresh,
} from "@vicons/ionicons5";
import { FileOpenOutlined, FolderOpenOutlined, LiveTvOutlined } from "@vicons/material";
// import { SearchInfo24Regular } from "@vicons/fluent";
import { useQueueStore } from "@renderer/stores";
import { formatSeconds, supportedVideoExtensions } from "@renderer/utils";
import { TaskType } from "@biliLive-tools/shared/enum.js";
import { taskApi } from "@renderer/apis";
import { showFileDialog } from "@renderer/utils/fileSystem";
import showInput from "@renderer/components/showInput";

import type { Task } from "@renderer/types";

interface Props {
  item: Task;
  control?: {
    method: "start" | "resume" | "restart";
    label: string;
    submittedLabel: string;
    state?: "pending" | "refreshing" | "submitted";
  };
  pauseControl?: {
    method: "pause";
    label: string;
    submittedLabel: string;
    state?: "pending" | "refreshing" | "submitted";
  };
  killControl?: {
    label: string;
    busy: boolean;
  };
  fileControl?: {
    label: string;
    busy: boolean;
    disabled: boolean;
  };
  recordControl?: {
    label: string;
    busy: boolean;
    disabled: boolean;
    locksRun: boolean;
  };
  showProgress?: boolean;
  showInfo?: boolean;
}

const emit = defineEmits<{
  run: [];
  pause: [];
  kill: [];
  removeFile: [];
  removeRecord: [];
  recordFocus: [focused: boolean];
}>();
const props = withDefaults(defineProps<Props>(), {
  showProgress: true,
  showInfo: true,
});

const item = computed(() => props.item);
const runDisabled = computed(
  () =>
    !props.control ||
    !!props.control.state ||
    !!props.fileControl?.busy ||
    !!props.recordControl?.locksRun,
);
const runBusy = computed(
  () =>
    props.control?.state === "pending" ||
    props.control?.state === "refreshing" ||
    !!props.fileControl?.busy,
);
const pauseLabel = computed(() => {
  const control = props.pauseControl;
  if (!control) return "暂停";
  if (control.state === "pending") return "正在提交暂停请求…";
  if (control.state === "refreshing") return "暂停请求已提交，正在刷新…";
  return "暂停请求已提交，等待刷新";
});
// 列表更新后若当前操作消失，保留已聚焦按钮并说明新状态，失焦后再移除。
const focusedMethod = ref<NonNullable<Props["control"]>["method"]>();
const actionLabel = computed(() => {
  const control = props.control;
  if (!control) return statusMap[item.value.status].text;
  const { label, state, submittedLabel } = control;
  if (state === "submitted") return `${submittedLabel}，待刷新`;
  if (state === "refreshing") return `${submittedLabel}，刷新中…`;
  if (state === "pending" && control.method === "start") return "正在提交开始请求…";
  return state === "pending" ? `${label}中…` : `${label}任务`;
});
const isWeb = computed(() => window.isWeb);
const inputFiles = computed(() => {
  const files = item.value.extra?.inputFiles;
  return Array.isArray(files)
    ? files.filter((file): file is string => typeof file === "string" && file.length > 0)
    : [];
});
const hasFileDetails = computed(
  () =>
    inputFiles.value.length > 0 ||
    Boolean(item.value.output) ||
    typeof item.value.extra?.fileSize === "number" ||
    (typeof item.value.extra?.title === "string" && item.value.extra.title.length > 0),
);

const formatFileSize = (size: number) => {
  if (!Number.isFinite(size) || size < 0) return "--";
  if (size < 1024) return `${size} B`;

  const units = ["KB", "MB", "GB", "TB"];
  let value = size / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }

  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unitIndex]}`;
};

const store = useQueueStore();
const killLabel = computed(() => props.killControl?.label ?? "中止");

const statusMap: {
  [key in Task["status"]]: {
    text: string;
    color: string;
    progressStatus: "default" | "success" | "warning" | "error";
  };
} = {
  pending: {
    text: "等待中",
    color: "#999",
    progressStatus: "default",
  },
  running: {
    text: "运行中",
    color: "#1890ff",
    progressStatus: "default",
  },
  paused: {
    text: "已暂停",
    color: "#faad14",
    progressStatus: "warning",
  },
  completed: {
    text: "已完成",
    color: "#52c41a",
    progressStatus: "success",
  },
  error: {
    text: "错误",
    color: "#f5222d",
    progressStatus: "error",
  },
  canceled: {
    text: "已取消",
    color: "#f5222d",
    progressStatus: "error",
  },
};

const handleOpenDir = (item: Task) => {
  window.api.common.showItemInFolder(item.output!);
};
const handleOpenFile = (item: Task) => {
  window.api.openPath(item.output!);
};

const openExternal = (item: Task) => {
  if (isWeb.value) {
    window.open(
      `https://member.bilibili.com/platform/upload/video/frame?type=edit&version=new&aid=${item?.output}`,
      "_blank",
    );
  } else {
    window.api.openExternal(
      `https://member.bilibili.com/platform/upload/video/frame?type=edit&version=new&aid=${item?.output}`,
    );
  }
};

const handleDownload = async (item: Task) => {
  const url = await taskApi.downloadFile(item.taskId);
  const a = document.createElement("a");
  a.href = url;
  a.download = window.path.basename(item.output!);
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
};

const addExtraVideoTask = async (taskId: string) => {
  const files = await showFileDialog({
    extensions: supportedVideoExtensions,
  });
  if (!files) return;

  const filePath = files?.[0];
  const partName = window.path.parse(filePath).name.slice(0, 80);
  taskApi.addExtraVideoTask(taskId, filePath, partName);
  store.getQuenu();
};

const editVideoPartName = async (taskId: string, item: Task) => {
  const partName = await showInput({
    title: "编辑分p名称",
    placeholder: "请输入分p名称",
    defaultValue: item?.extra?.title,
  });
  if (!partName) return;
  await taskApi.editVideoPartName(taskId, partName);
  await store.getQuenu();
};

// const queryVideoStatus = async (taskId: string) => {
//   const res = await taskApi.queryVideoStatus(taskId);
//   console.log(res);
// };
</script>

<style scoped lang="less">
.container {
  .file-details {
    margin-top: 6px;
    color: var(--text-secondary);
    font-size: 12px;

    summary {
      width: fit-content;
      cursor: pointer;
      user-select: none;
    }

    .file-detail-row {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 10px;
      margin-top: 5px;
      min-width: 0;
    }

    .file-detail-label {
      flex: none;
      color: var(--text-color);
    }

    .file-detail-path {
      min-width: 0;
      overflow-wrap: anywhere;
      user-select: text;
    }
  }

  .detail-info {
    // margin-top: 10px;
    font-size: 12px;
    color: #999;
    display: flex;
    flex-wrap: wrap;
    overflow-wrap: anywhere;
    gap: 10px;
  }
  .content-container {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    justify-content: space-between;
    align-items: center;
  }
  .progress {
    // margin-top: 10px;
  }

  .name-container {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    min-width: 0;

    .name {
      margin-right: 10px;
      font-size: 16px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .task-error {
      flex: 1 1 100%;
      min-width: 0;
      max-width: 100%;
      color: var(--color-error);
      overflow-wrap: anywhere;

      summary {
        min-height: 32px;
        padding: 4px 8px;
        cursor: pointer;
        overflow-wrap: anywhere;
        &:focus-visible {
          outline: 2px solid currentColor;
          outline-offset: 2px;
        }
      }

      .task-error-text {
        display: block;
        max-width: 100%;
        max-height: 12rem;
        padding: 4px 8px 8px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        overflow: auto;
      }
    }
    .status {
      flex: none;
      font-size: 12px;
      margin-right: 10px;
    }
  }
  .btns {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    margin-left: auto;
    max-width: 100%;
    gap: 4px;
    .remove-record,
    .remove-file,
    .retry-button,
    .start-button {
      display: inline-flex;
      gap: 4px;
      align-items: center;
      min-width: 0;
      max-width: 100%;
      white-space: normal;
      overflow-wrap: anywhere;
      padding: 4px 8px;
      min-height: 32px;
      font: inherit;
      color: inherit;
      border: 1px solid currentColor;
      border-radius: 4px;
      background: transparent;
      cursor: pointer;
      &:focus-visible {
        outline: 2px solid currentColor;
        outline-offset: 2px;
      }
      &:hover {
        background: var(--bg-hover);
      }
      &[aria-disabled="true"] {
        cursor: not-allowed;
      }
      &[aria-busy="true"] {
        cursor: progress;
      }
    }
    .btn {
      padding: 5px;
    }
    .btn:hover {
      background: var(--bg-hover);
      border-radius: 50%;
      // padding: 5px;
    }
    .icon-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 32px;
      min-height: 32px;
      padding: 4px;
      color: inherit;
      font: inherit;
      border: 1px solid transparent;
      border-radius: 4px;
      background: transparent;
      cursor: pointer;

      &:focus-visible {
        outline: 2px solid currentColor;
        outline-offset: 2px;
      }
      &:hover {
        background: var(--bg-hover);
      }
      &:disabled {
        cursor: progress;
        opacity: 0.7;
      }
    }
  }
}
</style>
