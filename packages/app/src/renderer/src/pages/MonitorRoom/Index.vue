<template>
  <div class="monitor-room">
    <header v-if="toolbarVisible" class="monitor-room__toolbar">
      <div class="monitor-room__title">
        <h1>监控室</h1>
        <span>3 × 3 · 已使用 {{ occupiedCells }} / 9 格</span>
      </div>
      <n-button
        type="primary"
        :disabled="!layoutLoaded"
        title="按 Ctrl+M 可隐藏顶部栏"
        aria-haspopup="dialog"
        :aria-expanded="roomPickerVisible"
        @click="openRoomPicker"
      >
        管理
      </n-button>
    </header>

    <div
      v-if="
        boardLoadError ||
        boardSaveError ||
        layoutRetry ||
        listRetry ||
        danmakuRetry ||
        danmakuFatalVisible ||
        boardCancelClose
      "
      class="monitor-room__load-error"
      role="status"
    >
      <div v-if="boardCancelClose">
        {{ closeNotice }}
        <n-button text type="primary" v-on="{ click: boardCancelClose }">取消关窗</n-button>
      </div>
      <div v-if="boardLoadError">
        {{ boardLoadError.message }}
        <n-button text type="primary" v-on="{ click: boardLoadError.retry }">
          {{ layoutLoaded ? "重试列表" : "重试布局" }}
        </n-button>
      </div>
      <div v-if="boardSaveError">
        {{ boardSaveError.message }}
        <n-button text type="primary" v-on="{ click: boardSaveError.retry }">
          重试保存
        </n-button>
      </div>
      <div v-if="layoutRetry">
        监控室布局加载较慢，可继续等待
        <n-button text type="primary" v-on="{ click: layoutRetry }">重试布局</n-button>
      </div>
      <div v-if="listRetry">
        房间列表加载较慢，可继续等待
        <n-button text type="primary" v-on="{ click: listRetry }">重试列表</n-button>
      </div>
      <div v-if="danmakuRetry">
        {{ danmakuRetry.paused ? "弹幕自动重连已暂停" : "弹幕连接中断，等待自动重连" }}
        <n-button text type="primary" v-on="{ click: danmakuRetry.retry }">重试弹幕</n-button>
      </div>
      <div v-if="danmakuFatalVisible">{{ danmakuFatalMessage }}</div>
    </div>

    <div ref="board" class="monitor-room__board" aria-label="监控室九宫格">
      <div
        v-for="cell in 9"
        :key="`cell-${cell}`"
        class="monitor-room__cell"
        :style="cellStyle(cell)"
        aria-hidden="true"
      ></div>
      <div
        v-if="!placements.length && !loadError"
        class="monitor-room__placeholder monitor-room__empty"
      >
        <span v-if="!layoutLoaded || loadingRooms" role="status">正在加载监控室…</span>
        <template v-else>
          <span role="status">
            {{ rooms.length ? "尚未添加直播间" : "房间列表为空，可在管理中刷新列表" }}
          </span>
          <n-button
            type="primary"
            aria-haspopup="dialog"
            :aria-expanded="roomPickerVisible"
            @click="openRoomPicker"
          >
            管理房间
          </n-button>
        </template>
      </div>
      <article
        v-for="placement in placements"
        :key="placement.id"
        class="monitor-room__tile"
        :style="placementStyle(placement)"
        :aria-label="roomNameById(placement.id)"
        :data-room-id="placement.id"
        :data-row="placement.row"
        :tabindex="
          roomStates[placement.id]?.status === 'playing' &&
          !roomStates[placement.id]?.playbackHint?.stopped
            ? 0
            : undefined
        "
        @focusin="hoveredRoomId = null"
        @fullscreenchange="handleFullscreenChange"
        @pointerenter="hoveredRoomId = placement.id"
        @pointerleave="clearHoveredRoom(placement.id)"
      >
        <Artplayer
          v-if="roomStates[placement.id]?.status === 'playing' && roomStates[placement.id]?.url"
          :key="`${placement.id}:${roomStates[placement.id].requestId}`"
          :option="playerOptions[placement.id]"
          :plugins="playerPlugins"
          is-live
          v-on="playerEvents(placement.id, roomStates[placement.id].requestId)"
        />
        <!-- Keep the player mounted so a late ready or playing event can dismiss the hint. -->
        <div
          v-if="!roomStates[placement.id]?.url || roomStates[placement.id]?.playbackHint"
          class="monitor-room__placeholder"
          :class="{ 'monitor-room__startup': roomStates[placement.id]?.playbackHint }"
        >
          <n-spin v-if="roomStates[placement.id]?.status === 'loading'" size="small" />
          <!-- A new check must not inherit the scroll position of the previous result. -->
          <span
            :key="roomStates[placement.id]?.requestId"
            role="status"
            class="monitor-room__status"
            :title="roomNameById(placement.id)"
          >
            <span v-if="retryLabel(placement.id)" class="monitor-room__status-name">
              {{ roomNameById(placement.id) }}<span>：</span>
            </span>
            <span>{{ roomMessage(placement.id) }}</span>
          </span>
          <div v-if="retryLabel(placement.id)" class="monitor-room__tile-actions">
            <n-button
              type="primary"
              size="small"
              :class="{ 'monitor-room__paired-retry': recoveryTileId === placement.id }"
              :aria-label="`${retryLabel(placement.id)} ${roomNameById(placement.id)}`"
              v-on="retryEvents(placement.id, roomStates[placement.id])"
            >
              {{ retryLabel(placement.id) }}
            </n-button>
            <button
              v-if="recoveryTileId === placement.id"
              type="button"
              class="monitor-room__manage"
              aria-label="管理房间"
              aria-haspopup="dialog"
              :aria-expanded="roomPickerVisible"
              v-on="{ click: openRecoveryManager }"
            >
              管理
            </button>
          </div>
        </div>
      </article>
    </div>

    <n-drawer
      v-model:show="roomPickerVisible"
      width="min(460px, 100vw)"
      placement="right"
      :on-after-leave="restoreManagerFocusAfterLeave"
    >
      <n-drawer-content title="管理" closable>
        <div v-if="!isWeb" class="monitor-room__window-setting">
          <div class="monitor-room__window-setting-label">
            <strong>隐藏窗口标题栏</strong>
            <span>隐藏最小化等窗口按钮；重新打开监控室后生效。</span>
          </div>
          <n-switch
            aria-label="隐藏窗口标题栏"
            :value="hideTitleBar"
            :disabled="!layoutLoaded"
            @update:value="setHideTitleBar"
          />
        </div>
        <div v-if="roomPickerVisible && saveError" role="status">
          {{ isWeb ? saveError.message : "配置保存失败，请重试后再关闭窗口。" }}
          <n-button text type="primary" v-on="{ click: saveError.retry }">重试保存</n-button>
        </div>
        <div v-if="roomPickerVisible && cancelClose" role="status">
          {{ closeNotice }}
          <n-button text type="primary" v-on="{ click: cancelClose }">取消关窗</n-button>
        </div>
        <div v-if="!isWeb" class="monitor-room__window-actions">
          <n-button
            size="small"
            type="error"
            tertiary
            :loading="!!cancelClose"
            title="快捷键：Ctrl+W"
            aria-keyshortcuts="Control+W"
            @click="closeMonitorRoom"
          >
            关闭监控室窗口
          </n-button>
        </div>
        <n-divider v-if="!isWeb" />
        <div class="monitor-room__section-heading">
          <h2>已添加</h2>
          <span>{{ occupiedCells }} / 9 格</span>
        </div>
        <p class="monitor-room__hint">
          每个房间默认占 1 × 1 格，上下箭头可调整九宫格顺序。鼠标移入画面或用 Tab 聚焦画面后，按
          M 可开声或静音，按 Ctrl+M 可显示或隐藏右上角顶部栏。弹幕可使用播放器内的开关控制。
        </p>
        <div
          v-for="(room, index) in selectedRooms"
          :key="room.id"
          class="monitor-room__managed-room"
          role="group"
          :aria-label="managerAction('房间', room)"
        >
          <div class="monitor-room__managed-room-heading">
            <div class="monitor-room__room-label">
              <strong :title="roomName(room)">{{ roomName(room) }}</strong>
              <span>{{ platformName(room.providerId) }} · {{ room.channelId }}</span>
            </div>
            <div class="monitor-room__order-controls">
              <n-button
                quaternary
                circle
                size="small"
                title="上移"
                :aria-label="managerAction('上移房间', room)"
                :disabled="index === 0"
                @click="moveRoom(room.id, -1)"
              >
                <template #icon
                  ><n-icon><ArrowUpOutline /></n-icon
                ></template>
              </n-button>
              <n-button
                quaternary
                circle
                size="small"
                title="下移"
                :aria-label="managerAction('下移房间', room)"
                :disabled="index === selectedRooms.length - 1"
                @click="moveRoom(room.id, 1)"
              >
                <template #icon
                  ><n-icon><ArrowDownOutline /></n-icon
                ></template>
              </n-button>
            </div>
          </div>
          <div class="monitor-room__controls">
            <n-select
              :aria-label="managerAction('画面尺寸', room)"
              :value="roomSize(room.id)"
              :options="sizeOptionsFor(room.id)"
              size="small"
              class="monitor-room__size-select"
              @update:value="setRoomSize(room.id, $event)"
            />
            <n-button
              size="small"
              :aria-label="managerAction('刷新', room)"
              :loading="roomStates[room.id]?.status === 'loading'"
              @click="refreshRoom(room.id)"
            >
              刷新
            </n-button>
            <n-button size="small" v-bind="soundButton(room)">
              {{ soundAction(room.id) }}
            </n-button>
            <n-button
              size="small"
              type="error"
              tertiary
              :aria-label="managerAction('移除', room)"
              @click="removeRoom(room.id)"
            >
              移除
            </n-button>
          </div>
        </div>
        <n-empty v-if="!selectedRooms.length" description="尚未添加直播间" />

        <n-divider />
        <div class="monitor-room__section-heading">
          <h2>添加房间</h2>
          <n-button
            v-if="!loadingRooms"
            text
            type="primary"
            v-on="{ click: loadError?.retry ?? loadRooms }"
          >
            刷新列表
          </n-button>
          <span v-else-if="listRetry" role="status">
            加载较慢
            <n-button text type="primary" v-on="{ click: listRetry }">重试列表</n-button>
          </span>
        </div>
        <div v-if="roomPickerVisible && loadError" role="status">{{ loadError.message }}</div>
        <n-input v-model:value="searchText" placeholder="搜索备注、主播或房间号" clearable />
        <n-spin :show="loadingRooms">
          <div class="monitor-room__picker-list">
            <div v-for="room in availableRooms" :key="room.id" class="monitor-room__picker-item">
              <div class="monitor-room__room-label">
                <strong :title="roomName(room)">{{ roomName(room) }}</strong>
                <span>{{ platformName(room.providerId) }} · {{ room.channelId }}</span>
              </div>
              <n-button
                size="small"
                :aria-label="managerAction('添加', room)"
                :disabled="!canAddRoom(room.id)"
                @click="addRoom(room.id)"
              >
                添加
              </n-button>
            </div>
            <n-empty
              v-if="!loadingRooms && !availableRooms.length"
              description="没有可添加的直播间"
            />
          </div>
        </n-spin>
      </n-drawer-content>
    </n-drawer>
  </div>
</template>

<script lang="ts">
import type { MonitorRoomLayout } from "@biliLive-tools/http/types/monitorRoom.js";
import { saveMonitorRoomLayout } from "@renderer/apis/monitorRoom";

// A room switch can still be saving when this page mounts again in the same renderer.
type SaveObserver = (error?: string) => void;
type PendingSave = {
  layout: MonitorRoomLayout;
  owner: { active: boolean };
  replaceable: "edit" | "titleBar" | false;
  superseded?: boolean;
  observers: Set<SaveObserver>;
};
let saveQueue = Promise.resolve(true);
let pendingSave: PendingSave | undefined;

// The queue can outlive several views. Never close over setup state in a queued write.
const enqueueSave = (save: PendingSave) => {
  pendingSave = save;
  saveQueue = saveQueue.then(async () => {
    // Stop merging before calling storage so a synchronous edit schedules a new write.
    save.replaceable = false;
    let error = "";
    try {
      if (!save.superseded && (save.owner.active || pendingSave === save)) {
        await saveMonitorRoomLayout(save.layout);
      }
    } catch {
      error = "保存监控室配置失败";
    } finally {
      if (pendingSave === save) pendingSave = undefined;
      for (const notify of save.observers) notify(error);
      save.observers.clear();
    }
    return !error;
  });
};
</script>

<script setup lang="ts">
import {
  computed,
  onBeforeUnmount,
  onErrorCaptured,
  onMounted,
  onUpdated,
  reactive,
  ref,
  shallowReactive,
  shallowRef,
  watch,
} from "vue";
import Artplayer from "@renderer/components/Artplayer/Index.vue";
import { createMonitorDanmaSocket, type DanmakuRetry } from "./danmaSocket";
import { recoderApi } from "@renderer/apis";
import { getMonitorRoomLayout } from "@renderer/apis/monitorRoom";
import { platformOptions } from "../Tools/pages/Recorder/data";
import { getGridSize, GRID_SIZES, packGrid } from "./grid";
import { normalizeRoomAudio } from "./audio";
import { ArrowUpOutline, ArrowDownOutline } from "@vicons/ionicons5";
import { useMessage } from "naive-ui";

import type ArtplayerType from "artplayer";
import type { Result as DanmukuResult } from "@renderer/components/Artplayer/artplayer-plugin-danmuku";
import type { RecorderAPI } from "@biliLive-tools/http/types/recorder.js";
import type { GridPlacement, GridSize } from "./grid";
import type { RoomAudio } from "./audio";

defineOptions({ name: "MonitorRoom" });

const message = useMessage();
const isWeb = window.isWeb;

type Room = RecorderAPI["getRecorders"]["Resp"]["data"][number];
type RoomState = {
  status: "loading" | "slow" | "offline" | "playing" | "ended" | "error";
  requestId: number;
  url?: string;
  message?: string;
  recovering?: boolean;
  replacementKey?: symbol;
  playbackHint?: { text: string; stopped?: true };
};
const selectedIds = ref<string[]>([]);
const roomSizes = ref<Record<string, GridSize>>({});
const roomAudio = ref<Record<string, RoomAudio>>({});
const toolbarVisible = ref(true);
const rooms = ref<Room[]>([]);
const roomStates = reactive<Record<string, RoomState>>({});
const danmakuVisible = reactive<Record<string, boolean>>({});
const danmakuFailed = reactive<Record<string, boolean>>({});
const danmakuFatal = ref(false);
const danmakuFatalMessage = ref("");
const danmakuFatalVisible = computed(() => danmakuFatal.value && selectedIds.value.length > 0);
const danmakuRetry = shallowRef<DanmakuRetry | null>(null);
// Never reuse a request number when a removed room is added back.
let nextRequestId = 0;
// Track ready and release without proxying player instances or their plugins.
const players = shallowReactive(new Map<string, ArtplayerType>());
// A destroy event can precede the instance flag and a duplicate ready.
const destroyedPlayers = new WeakSet<ArtplayerType>();
const DANMAKU_BATCH_SIZE = 200;
const DANMAKU_INTERVAL_MS = 250;
type DanmakuBatch = { count: number; nextAt: number; stopWaiting?: () => void };
const danmakuBatches = new WeakMap<ArtplayerType, DanmakuBatch>();
const hoveredRoomId = ref<string | null>(null);
const board = ref<HTMLElement | null>(null);
const roomPickerVisible = ref(false);
type FocusTarget = {
  focus?: (options?: FocusOptions) => void;
  isConnected?: boolean;
};
let managerTrigger: FocusTarget | undefined;
let managerOpenId = 0;
const openRoomPicker = (event?: Event) => {
  if (disposed || roomPickerVisible.value) return;
  const target = event?.currentTarget as FocusTarget | null | undefined;
  managerOpenId++;
  managerTrigger = target && typeof target.focus === "function" ? target : undefined;
  roomPickerVisible.value = true;
};
// A replacement can remove the recovery entry while the drawer is closing.
const isTriggerConnected = (target: FocusTarget) => target.isConnected !== false;
// A tile can recover while the drawer stays open. Release only a detached button after patching.
onUpdated(() => {
  if (managerTrigger && !isTriggerConnected(managerTrigger)) managerTrigger = undefined;
});
const restoreManagerFocus = () => {
  const openId = managerOpenId;
  const target = managerTrigger;
  managerTrigger = undefined;
  if (!target || !isTriggerConnected(target)) return;
  // The same button can reopen and close again before the transition callback runs.
  if (disposed || openId !== managerOpenId || roomPickerVisible.value) return;
  if (!isTriggerConnected(target)) return;
  target.focus?.({ preventScroll: true });
};
const restoreManagerFocusAfterLeave = () => {
  // Naive UI keeps the drawer in its transition tree after `show` turns false.
  // Returning focus here avoids fighting the drawer's focus trap during exit.
  if (!roomPickerVisible.value) restoreManagerFocus();
};
const layoutLoaded = ref(false);
const initializing = ref(false);
const loadingRooms = ref(false);
const layoutRetry = shallowRef<() => void>();
const listRetry = shallowRef<() => void>();
type RetryNotice = { message: string; retry: () => void };
const loadError = shallowRef<RetryNotice>();
const saveError = shallowRef<RetryNotice>();
const boardLoadError = computed(() => (roomPickerVisible.value ? undefined : loadError.value));
const boardSaveError = computed(() => (roomPickerVisible.value ? undefined : saveError.value));
const searchText = ref("");
const hideTitleBar = ref(false);
const closeNotice = "正在保存配置，成功后将关闭窗口。取消关窗不影响保存。";
const cancelClose = shallowRef<() => void>();
const boardCancelClose = computed(() => (roomPickerVisible.value ? undefined : cancelClose.value));
let savingLayout = false;
let disposed = false;

// Bind each action to one failure, even when a later attempt returns the same message.
const showFailure = (target: typeof loadError, message: string, action: () => void) => {
  const retry = () => {
    if (!disposed && target.value?.retry === retry) action();
  };
  target.value = { message, retry };
};

const setHideTitleBar = (value: boolean) => {
  if (isWeb || !layoutLoaded.value || hideTitleBar.value === value) return;
  hideTitleBar.value = value;
  return persistLayout("titleBar");
};

// Reuse the latest save notification. Repeated cancel/close cycles must not accumulate waiters.
const finishClose = () => {
  if (disposed || !cancelClose.value) return;
  if (volumeSaveTimer) void persistLayout();
  if (savingLayout) return;
  cancelClose.value();
  if (!saveError.value) window.close();
};

const closeMonitorRoom = () => {
  if (disposed || isWeb || cancelClose.value) return;
  return new Promise<void>((resolve) => {
    const cancel = () => {
      if (cancelClose.value !== cancel) return;
      cancelClose.value = undefined;
      resolve();
    };
    cancelClose.value = cancel;
    // Keep the close guard through this turn so a second click or an edit cannot slip past it.
    queueMicrotask(() => {
      if (cancelClose.value === cancel) finishClose();
    });
  });
};

const roomsById = computed(() => new Map(rooms.value.map((room) => [room.id, room])));
const selectedRooms = computed(() =>
  selectedIds.value.map((id) => roomsById.value.get(id)).filter((room): room is Room => !!room),
);
const placements = computed<GridPlacement[]>((previous) => {
  const packed = packGrid(
    selectedRooms.value.map((room) => room.id),
    roomSizes.value,
  );
  if (!packed) return [];
  // Move tiles by grid coordinates. Keep mounted video elements in their original DOM order.
  const order = new Map(previous?.map(({ id }, index) => [id, index]));
  return packed.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
});
const occupiedCells = computed(() =>
  placements.value.reduce((total, placement) => total + placement.width * placement.height, 0),
);
const availableRooms = computed(() => {
  const query = searchText.value.trim().toLowerCase();
  return rooms.value.filter(
    (room) =>
      !selectedIds.value.includes(room.id) &&
      (!query ||
        [room.remarks, room.liveInfo?.owner, room.channelId].some((value) =>
          value?.toLowerCase().includes(query),
        )),
  );
});
const activeDanmakuIds = computed(() =>
  selectedIds.value.filter(
    (id) =>
      !danmakuFatal.value &&
      !danmakuFailed[id] &&
      roomStates[id]?.status === "playing" &&
      danmakuVisible[id] === true,
  ),
);

const roomName = (room: Room) => room.remarks || room.liveInfo?.owner || room.channelId;
const platformName = (providerId: string) =>
  platformOptions.find((option) => option.value === providerId)?.label || providerId;
const normalizeLabel = (value?: string) => value?.trim().replace(/\s+/g, " ") || "";

// The board keeps its DOM order when tiles move. Use the visible grid position, without
// disclosing the drawer's extra room details or changing labels when a neighbor recovers.
const tileNames = computed(() => {
  const tiles = placements.value.map(({ id, row, column }) => {
    const room = roomsById.value.get(id);
    const name = (room && normalizeLabel(roomName(room))) || "未命名房间";
    return { id, name, located: `第 ${row} 行第 ${column} 列，${name}` };
  });
  return new Map(
    tiles.map(({ id, name, located }) => {
      // A literal remark may also match another tile's position and name.
      const ambiguous = tiles.some(
        (other) => other.id !== id && (other.name === name || other.located === name),
      );
      return [id, ambiguous ? located : name];
    }),
  );
});
const roomNameById = (id: string) => tileNames.value.get(id) ?? "未命名房间";

// Use the full list so filtering, reordering and switching between sections keep the same name.
const managerRoomNames = computed(() => {
  const used = new Set<string>();
  const duplicates = new Set<string>();
  const names = new Map(
    rooms.value.map((room) => {
      const name = normalizeLabel(roomName(room)) || normalizeLabel(room.channelId) || "未命名房间";
      if (used.has(name)) duplicates.add(name);
      used.add(name);
      return [room.id, name];
    }),
  );
  if (!duplicates.size) return names;

  // Reserve literal names too. A remark can itself look like a qualified name.
  const ordinals = new Map<string, number>();
  for (const room of rooms.value) {
    const name = names.get(room.id)!;
    if (!duplicates.has(name)) continue;
    const platform = normalizeLabel(platformName(room.providerId));
    const channel = normalizeLabel(room.channelId);
    const detail = [platform, name !== channel && channel].filter(Boolean).join(" · ");
    const qualified = `${name}（${detail || "未标明平台"}）`;
    let label = qualified;
    let ordinal = ordinals.get(qualified) ?? 1;
    while (used.has(label)) label = `${qualified}，第 ${++ordinal} 项`;
    ordinals.set(qualified, ordinal);
    used.add(label);
    names.set(room.id, label);
  }
  return names;
});
const managerAction = (action: string, room: Room) =>
  `${action} ${managerRoomNames.value.get(room.id)}`;

const cellStyle = (cell: number) => ({
  gridColumn: String(((cell - 1) % 3) + 1),
  gridRow: String(Math.floor((cell - 1) / 3) + 1),
});
const placementStyle = (placement: GridPlacement) => ({
  gridColumn: `${placement.column} / span ${placement.width}`,
  gridRow: `${placement.row} / span ${placement.height}`,
});
const roomSize = (id: string) => getGridSize(roomSizes.value[id]);
const roomAudioFor = (id: string) => normalizeRoomAudio(roomAudio.value[id]);
const playerPlugins = ["danmuku", "sc"];
type PlayerOption = RoomAudio & { url: string; fullscreen: boolean; mutex: boolean };
// Each player's option prop identifies its request even before ready or after removal.
const playerRequests = new WeakMap<PlayerOption, { id: string; requestId: number }>();
const playerOptions = computed<Record<string, PlayerOption>>((previous) => {
  const options: Record<string, PlayerOption> = {};
  for (const [id, { url, requestId }] of Object.entries(roomStates)) {
    if (!url) continue;
    const { muted, volume } = roomAudioFor(id);
    const last = previous?.[id];
    if (
      last?.url === url &&
      last.muted === muted &&
      last.volume === volume &&
      playerRequests.get(last)?.requestId === requestId
    ) {
      options[id] = last;
    } else {
      options[id] = { url, fullscreen: true, muted, volume, mutex: false };
      playerRequests.set(options[id], { id, requestId });
    }
  }
  return options;
});
const currentLayout = (): MonitorRoomLayout => ({
  manageButtonVisible: toolbarVisible.value,
  hideTitleBar: hideTitleBar.value,
  rooms: selectedIds.value.map((id) => ({ id, size: roomSize(id), ...roomAudioFor(id) })),
});
let volumeSaveTimer: ReturnType<typeof setTimeout> | undefined;
const saveOwner = { active: true };
const observedSaves = new Map<PendingSave, SaveObserver>();
let lastSaveResult = Promise.resolve(false);
// Only the current view's latest title change can announce success, even after A → B → A.
let titleBarSave: PendingSave | undefined;
const observeSave = async (save: PendingSave) => {
  if (disposed) return false;
  const queue = saveQueue;
  savingLayout = true;
  const error = await new Promise<string | undefined>((resolve) => {
    observedSaves.set(save, resolve);
    save.observers.add(resolve);
  });
  observedSaves.delete(save);
  if (error === undefined) return false;
  if (titleBarSave === save) {
    titleBarSave = undefined;
    if (!disposed && !error) {
      message.info("已保存，重新打开监控室窗口后生效", { duration: 3000 });
    }
  }
  if (!disposed && queue === saveQueue) {
    savingLayout = false;
    if (error) showFailure(saveError, error, persistLayout);
    else saveError.value = undefined;
    finishClose();
  }
  return !error;
};
const persistLayout = (kind: "rooms" | "edit" | "titleBar" = "edit"): Promise<boolean> => {
  if (!layoutLoaded.value) return Promise.resolve(false);
  saveError.value = undefined;
  if (volumeSaveTimer) {
    clearTimeout(volumeSaveTimer);
    volumeSaveTimer = undefined;
  }
  // Keep a single title change separate from adjacent edits. A later toggle can supersede
  // that change in the newest queued snapshot, including any intervening room edits.
  const group = kind === "titleBar" ? "titleBar" : "edit";
  const supersedesTitle = kind === "titleBar" && !!titleBarSave;
  if (pendingSave?.replaceable && (pendingSave.replaceable === group || supersedesTitle)) {
    pendingSave.layout = currentLayout();
    if (kind === "titleBar") {
      // An intervening edit already carries the full layout. Skip the obsolete queued setting.
      if (titleBarSave?.replaceable && titleBarSave !== pendingSave) titleBarSave.superseded = true;
      // A reopened view can take over a queued setting. Keep its write before later edits.
      pendingSave.owner = saveOwner;
      titleBarSave = pendingSave;
    }
    return lastSaveResult;
  }
  const save: PendingSave = {
    layout: currentLayout(),
    owner: saveOwner,
    replaceable: kind === "edit" && !pendingSave ? false : group,
    observers: new Set(),
  };
  if (kind === "titleBar") titleBarSave = save;
  enqueueSave(save);
  lastSaveResult = observeSave(save);
  return lastSaveResult;
};
const scheduleVolumeSave = () => {
  if (volumeSaveTimer) clearTimeout(volumeSaveTimer);
  volumeSaveTimer = setTimeout(() => {
    volumeSaveTimer = undefined;
    void persistLayout();
  }, 250);
};
const sizeOptionsFor = (id: string) =>
  GRID_SIZES.map((size) => ({
    label: size.replace("x", " × "),
    value: size,
    disabled: !packGrid(selectedIds.value, { ...roomSizes.value, [id]: size }),
  }));
const setRoomSize = (id: string, value: string) => {
  if (!selectedIds.value.includes(id)) return;
  const size = getGridSize(value);
  const nextSizes = { ...roomSizes.value, [id]: size };
  if (!packGrid(selectedIds.value, nextSizes)) return;
  roomSizes.value = nextSizes;
  void persistLayout();
};
const canAddRoom = (id: string) =>
  packGrid([...selectedIds.value, id], { ...roomSizes.value, [id]: "1x1" }) !== null;

const requestFailures = {
  live: "播放失败，无法查询直播状态",
  stream: "无法获取直播流",
  layout: "加载监控室配置失败",
  list: "加载房间列表失败",
} as const;

const requestError = (error: unknown, stage: keyof typeof requestFailures) => {
  // Classify ordinary errors without evaluating getters or putting diagnostics on the board.
  const detail: unknown =
    error instanceof Error ? Object.getOwnPropertyDescriptor(error, "message")?.value : undefined;
  const reason = typeof detail === "string" ? detail.trim() : "";
  if (reason === "Failed to fetch" || reason === "Network Error") {
    return "网络请求失败，请检查网络连接";
  }
  return requestFailures[stage];
};

const roomMessage = (id: string) => {
  const state = roomStates[id];
  if (state?.status === "loading") return "正在检查直播状态…";
  if (state?.status === "slow") return "请求较慢，可继续等待或重试";
  if (state?.playbackHint) return state.playbackHint.text;
  if (state?.status === "offline") return "直播间未开播";
  if (state?.status === "ended") return "直播流已结束";
  if (state?.status === "error") return state.message || "播放失败";
  return "请在房间管理中刷新";
};

const releasePlayer = (id: string) => {
  const player = players.get(id);
  if (!player) return;
  players.delete(id);
  danmakuBatches.get(player)?.stopWaiting?.();
};

const stopPlayer = (id: string, status: "ended" | "error") => {
  clearRetryHint(id);
  releasePlayer(id);
  delete danmakuVisible[id];
  roomStates[id] = { status, requestId: roomStates[id].requestId };
};

const registerPlayer = (id: string, player: ArtplayerType) => {
  const state = roomStates[id];
  players.set(id, player);
  const isCurrentPlayer = () => players.get(id) === player && !player.isDestroy;
  player.on("destroy", () => {
    if (players.get(id) !== player) return;
    destroyedPlayers.add(player);
    clearRetryHint(id);
    releasePlayer(id);
    delete danmakuVisible[id];
    // Keep the wrapper mounted for a replacement ready, but offer manual recovery immediately.
    state.recovering = true;
    state.playbackHint = { text: "播放器已停止，可重试播放", stopped: true };
  });
  // The media can end while the room is still live. Only a live check confirms offline status.
  player.on("video:ended", () => {
    if (isCurrentPlayer()) stopPlayer(id, "ended");
  });
  // Playback may start before ready. Retire that wait without a delayed success notice.
  if (state.recovering && player.playing) state.recovering = false;
  if (state.recovering) {
    const waitForPlayback = () => {
      if (!isCurrentPlayer() || !state.recovering) return;
      if (!state.playbackHint && !retryHintTimers.has(id)) scheduleRetryHint(id, state.requestId);
    };
    const stopWaiting = (event: "pause" | "playing") => {
      if (!isCurrentPlayer() || !state.recovering) return;
      clearRetryHint(id);
      delete state.playbackHint;
      if (event === "playing") {
        state.recovering = false;
        message.info(`${roomNameById(id)}：播放已恢复`);
      }
    };
    player.on("video:pause", () => stopWaiting("pause"));
    player.on("video:play", waitForPlayback);
    player.on("video:playing", () => stopWaiting("playing"));
    waitForPlayback();
  }
  // The shared live control replays its original URL. Monitor rooms need a fresh lookup.
  try {
    player.controls?.update?.({
      name: "refreshStream",
      position: "left",
      click: () => {
        if (isCurrentPlayer()) void refreshRoom(id);
      },
    });
  } catch {
    // Management refresh remains available. Continue setting up audio and danmaku.
  }
  if (!isCurrentPlayer()) return;
  delete danmakuFailed[id];
  const danmakuPlugin = (player as DanmakuPlayer).artplayerPluginDanmuku;
  danmakuVisible[id] = danmakuPlugin?.option?.visible === true;
  const updateDanmakuVisibility = () => {
    if (!isCurrentPlayer()) return;
    const wasVisible = danmakuVisible[id] === true;
    danmakuVisible[id] = danmakuPlugin?.option?.visible === true;
    if (!wasVisible && danmakuVisible[id]) delete danmakuFailed[id];
  };
  player.on("artplayerPluginDanmuku:show", updateDanmakuVisibility);
  player.on("artplayerPluginDanmuku:hide", updateDanmakuVisibility);
  player.on("artplayerPluginDanmuku:config", updateDanmakuVisibility);
  const savedAudio = roomAudioFor(id);
  player.volume = savedAudio.volume;
  player.muted = savedAudio.muted;
  player.on("video:volumechange", () => {
    if (!isCurrentPlayer()) return;
    const previous = roomAudioFor(id);
    const next = normalizeRoomAudio({ muted: player.muted, volume: player.volume });
    if (previous.muted === next.muted && previous.volume === next.volume) return;
    roomAudio.value = { ...roomAudio.value, [id]: next };
    if (previous.muted !== next.muted) void persistLayout();
    else scheduleVolumeSave();
  });
};

const soundAction = (id: string) => (roomAudioFor(id).muted ? "开声" : "静音");
const soundPlayer = (id: string) => {
  if (roomStates[id]?.status !== "playing") return;
  const player = players.get(id);
  if (player && !player.isDestroy) return player;
  return undefined;
};

const toggleSound = (id: string) => {
  const player = soundPlayer(id);
  if (!player) return;
  const audio = roomAudioFor(id);
  roomAudio.value = { ...roomAudio.value, [id]: { ...audio, muted: !audio.muted } };
  player.muted = !audio.muted;
  void persistLayout();
};

type DanmakuPlayer = ArtplayerType & {
  artplayerPluginDanmuku?: DanmukuResult;
  artplayerPluginSC?: {
    emit: (value: { text: string; user?: string; price?: number; avatar?: string }) => void;
  };
};

const danmaSocket = createMonitorDanmaSocket({
  async onMessage(id, data) {
    if (danmakuFatal.value || danmakuFailed[id] || roomStates[id]?.status !== "playing") return;
    const player = players.get(id) as DanmakuPlayer | undefined;
    if (!player || player.isDestroy) return;

    if (data.type === "super_chat") {
      if (typeof data.text !== "string") return;
      const sender = data.sender as { name?: string; avatar?: string } | undefined;
      player.artplayerPluginSC?.emit({
        text: data.text,
        user: sender?.name,
        price: typeof data.price === "number" ? data.price : undefined,
        avatar: sender?.avatar,
      });
      return;
    }
    if (data.type !== "comment") return;
    const text = typeof data.text === "string" ? data.text.trim() : "";
    const img = typeof data.img === "string" ? data.img.trim() : "";
    if (!text && !img) return;
    const plugin = player.artplayerPluginDanmuku;
    if (!plugin?.option?.visible) return;

    // Throttling and reload deadlines must survive system clock adjustments.
    const now = performance.now();
    let batch = danmakuBatches.get(player);
    if (!batch) {
      batch = { count: 0, nextAt: 0 };
      danmakuBatches.set(player, batch);
    }
    if (batch.stopWaiting || now < batch.nextAt) return;
    batch.nextAt = now + DANMAKU_INTERVAL_MS;
    if (batch.count >= DANMAKU_BATCH_SIZE) {
      // A full player must finish clearing its previous batch before accepting more.
      // A pending plugin promise must not keep the retired player and page alive.
      const released = new Promise<void>((resolve) => {
        batch.stopWaiting = resolve;
      });
      try {
        await Promise.race([plugin.load(), released]);
        batch.count = 0;
      } catch {
        // Retry on traffic at the previous maximum reload rate, without a timer.
        batch.nextAt = performance.now() + DANMAKU_BATCH_SIZE * DANMAKU_INTERVAL_MS;
        return;
      } finally {
        batch.stopWaiting = undefined;
      }
      if (
        performance.now() >= batch.nextAt ||
        players.get(id) !== player ||
        player.isDestroy ||
        player.artplayerPluginDanmuku !== plugin ||
        !plugin.option?.visible ||
        danmakuFatal.value ||
        danmakuFailed[id]
      ) {
        return;
      }
    }
    batch.count++;
    plugin.emit({
      text: text.slice(0, 200),
      img: img || undefined,
      emoticons: data.emoticons as Record<string, string> | undefined,
      mode: data.mode === 4 ? 2 : data.mode === 5 ? 1 : 0,
      color: typeof data.color === "string" ? data.color : "#fff",
      border: false,
    });
  },
  onRoomError(id) {
    const player = players.get(id);
    if (
      disposed ||
      !selectedIds.value.includes(id) ||
      danmakuFailed[id] ||
      roomStates[id]?.status !== "playing" ||
      danmakuVisible[id] !== true ||
      !player ||
      player.isDestroy
    ) {
      return;
    }
    danmakuFailed[id] = true;
    message.error(`${roomNameById(id)}：弹幕连接失败。可关闭并重新开启播放器弹幕重试`);
  },
  onRetryChange(retry) {
    danmakuRetry.value = retry;
  },
  onFatal(error) {
    message.error(error);
    danmakuFatalMessage.value = error;
    danmakuFatal.value = true;
  },
});

watch(activeDanmakuIds, (ids) => danmaSocket.setRooms(ids), { flush: "post" });

const clearHoveredRoom = (id: string) => {
  if (hoveredRoomId.value === id) hoveredRoomId.value = null;
};

const toggleToolbar = () => {
  if (!layoutLoaded.value) return;
  toolbarVisible.value = !toolbarVisible.value;
  void persistLayout();
};

const handleToolbarHotkey = (event: KeyboardEvent) => {
  if (
    event.key.toLowerCase() !== "m" ||
    !event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    event.repeat ||
    event.isComposing ||
    !layoutLoaded.value
  ) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  toggleToolbar();
};

const fullscreenRoomId = (element: Element) =>
  board.value?.contains(element)
    ? element.closest(".monitor-room__tile")?.getAttribute("data-room-id")
    : null;

const handleFullscreenChange = (event: Event) => {
  if (document.fullscreenElement || roomPickerVisible.value) return;
  const tile = event.currentTarget as HTMLElement;
  if (!tile.isConnected || tile.tabIndex < 0) return;
  // Fullscreen can blur the tile and expose a different room under a stationary pointer.
  if (document.activeElement === document.body) tile.focus({ preventScroll: true });
  if (tile.contains(document.activeElement)) hoveredRoomId.value = null;
};

const editingSelector = "input, textarea, select, [contenteditable], [role='textbox']";

// Let the player and its controls handle Escape first.
const handleFullscreenEscape = (event: KeyboardEvent) => {
  if (
    event.key !== "Escape" ||
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    roomPickerVisible.value ||
    !layoutLoaded.value
  ) {
    return;
  }
  const fullscreen = window.document?.fullscreenElement;
  if (!fullscreen || !fullscreenRoomId(fullscreen)) return;
  if (event.target instanceof HTMLElement && event.target.closest(editingSelector)) return;
  // Let one paint complete if the player started an exit without canceling the key.
  const exitIfStillFullscreen = () => {
    if (disposed || event.defaultPrevented || document.fullscreenElement !== fullscreen) return;
    void document.exitFullscreen().catch(() => {
      if (!disposed && document.fullscreenElement === fullscreen) {
        message.error("退出全屏失败，请使用播放器的全屏按钮");
      }
    });
  };
  window.requestAnimationFrame(() => window.requestAnimationFrame(exitIfStillFullscreen));
};

const handleMuteHotkey = (event: KeyboardEvent) => {
  if (
    event.key.toLowerCase() !== "m" ||
    event.repeat ||
    event.isComposing ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    roomPickerVisible.value
  ) {
    return;
  }
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (target?.closest(editingSelector)) return;
  const fullscreen = window.document?.fullscreenElement;
  // Focus clears the old hover. A later pointer entry takes precedence until it leaves.
  const id =
    fullscreen && !fullscreen.contains(board.value)
      ? fullscreenRoomId(fullscreen)
      : hoveredRoomId.value ?? target?.closest(".monitor-room__tile")?.getAttribute("data-room-id");
  if (!id || !soundPlayer(id)) return;

  event.preventDefault();
  event.stopImmediatePropagation();
  toggleSound(id);
};

const isCurrentRequest = (id: string, requestId: number) =>
  !disposed && roomStates[id]?.requestId === requestId;

const soundButton = (room: Room) => {
  const { id } = room;
  const { requestId, replacementKey, status, playbackHint } = roomStates[id] ?? {};
  const waiting = status === "playing" && !players.has(id);
  const label = managerAction(soundAction(id), room);
  const hint = playbackHint?.stopped
    ? "播放器已停止，请刷新"
    : waiting
      ? "等待播放器就绪"
      : undefined;
  return {
    disabled: !soundPlayer(id),
    loading: waiting,
    title: hint,
    "aria-label": hint ? `${label}，${hint}` : label,
    onClick: () => {
      if (isCurrentRequest(id, requestId) && roomStates[id]?.replacementKey === replacementKey) {
        toggleSound(id);
      }
    },
  };
};

// Lookup, startup and recovery each get a full wait. Never retry automatically.
const RETRY_HINT_MS = 30_000;
const retryHintTimers = new Map<string, ReturnType<typeof setTimeout>>();
const clearRetryHint = (id: string) => {
  clearTimeout(retryHintTimers.get(id));
  retryHintTimers.delete(id);
};

const scheduleRetryHint = (id: string, requestId: number) => {
  const timer = setTimeout(() => {
    if (!isCurrentRequest(id, requestId)) return;
    retryHintTimers.delete(id);
    const state = roomStates[id];
    if (state.status === "loading") state.status = "slow";
    else if (state.status === "playing") {
      const player = players.get(id);
      if (!player) state.playbackHint = { text: "播放器启动较慢，可继续等待或重试" };
      else if (state.recovering && !player.isDestroy) {
        if (player.playing) state.recovering = false;
        else state.playbackHint = { text: "播放恢复较慢，可继续等待或重试" };
      }
    }
  }, RETRY_HINT_MS);
  retryHintTimers.set(id, timer);
};

// The API may outlive this page. Release only the replaced room's wait at either stage.
const stopped = Symbol();
const lookupStops = new Map<string, () => void>();
const stopLookup = (id: string) => {
  lookupStops.get(id)?.();
  lookupStops.delete(id);
};

const refreshRoom = async (id: string) => {
  if (disposed || !selectedIds.value.includes(id)) return;
  stopLookup(id);
  clearRetryHint(id);
  const requestId = ++nextRequestId;
  releasePlayer(id);
  delete danmakuVisible[id];
  const recovering = roomStates[id]?.status === "error" || roomStates[id]?.recovering;
  roomStates[id] = { status: "loading", requestId, recovering };

  const isCurrent = () => isCurrentRequest(id, requestId) && selectedIds.value.includes(id);
  const interrupted = new Promise<typeof stopped>((resolve) => {
    lookupStops.set(id, () => resolve(stopped));
  });
  scheduleRetryHint(id, requestId);
  let stage: "live" | "stream" = "live";
  try {
    const liveInfos = await Promise.race([recoderApi.getLiveInfo([id], true), interrupted]);
    if (liveInfos === stopped || !isCurrent()) return;
    const liveInfo = liveInfos[0];
    if (liveInfo?.living === false) {
      roomStates[id] = { status: "offline", requestId };
      return;
    }

    stage = "stream";
    const stream = await Promise.race([recoderApi.getStreamUrl(id), interrupted]);
    if (stream === stopped || !isCurrent()) return;
    roomStates[id] = stream.url
      ? { status: "playing", requestId, url: stream.url, recovering }
      : { status: "error", requestId, message: requestFailures.stream };
  } catch (error) {
    if (!isCurrent()) return;
    roomStates[id] = {
      status: "error",
      requestId,
      message: requestError(error, stage),
    };
  } finally {
    if (isCurrent()) {
      lookupStops.delete(id);
      clearRetryHint(id);
      if (roomStates[id].status === "playing") scheduleRetryHint(id, requestId);
    }
  }
};

const retryLabel = (id: string) => {
  const state = roomStates[id];
  const status = state?.status;
  if (status === "error" || status === "slow" || state?.playbackHint) return "重试播放";
  return status === "offline" || status === "ended" ? "刷新状态" : "";
};

// Keep one drawer trigger beside a retry, without covering a player or restoring the toolbar.
const recoveryTileId = computed(() =>
  toolbarVisible.value || !layoutLoaded.value
    ? undefined
    : placements.value.find(({ id }) => retryLabel(id))?.id,
);
const openRecoveryManager = shallowRef<(event?: Event) => void>();
// Retire the handler even when there are no placeholders left to render.
watch(recoveryTileId, (id) => {
  if (id === undefined) {
    openRecoveryManager.value = undefined;
    return;
  }
  const open = (event?: Event) => {
    if (!disposed && recoveryTileId.value === id && openRecoveryManager.value === open) {
      openRoomPicker(event);
    }
  };
  openRecoveryManager.value = open;
});

const retryEvents = (id: string, { requestId, status, playbackHint }: RoomState) => ({
  click() {
    // A slow request can finish and change the action without changing its id.
    if (!isCurrentRequest(id, requestId) || roomStates[id].status !== status) return;
    // Ready and pause/resume can replace a hint within the same request and status.
    if (roomStates[id].playbackHint === playbackHint && retryLabel(id)) void refreshRoom(id);
  },
});

// Capture the rendered request now. Reading its id inside a late event would target a new player.
const playerEvents = (id: string, requestId: number) => {
  const isCurrent = () => isCurrentRequest(id, requestId) && roomStates[id].status === "playing";
  return {
    ready(player: ArtplayerType) {
      if (!isCurrent() || players.has(id)) return;
      if (destroyedPlayers.has(player) || player.isDestroy) return;
      clearRetryHint(id);
      const state = roomStates[id];
      // A replacement shares the request. Retire prior sound actions without retaining the player.
      if (state.playbackHint?.stopped) state.replacementKey = Symbol();
      delete state.playbackHint;
      registerPlayer(id, player);
    },
    error() {
      if (isCurrent()) stopPlayer(id, "error");
    },
  };
};

// Mount can fail before the shared player starts forwarding errors. Leave other
// components' exceptions to Vue, and apply the same stale-event guard as on error.
onErrorCaptured((_error, child) => {
  const option = (child?.$props as { option?: PlayerOption } | undefined)?.option;
  const request = option && playerRequests.get(option);
  if (!request) return;
  playerEvents(request.id, request.requestId).error();
  return false;
});

const addRoom = (id: string) => {
  if (!roomsById.value.has(id) || selectedIds.value.includes(id) || !canAddRoom(id)) return;
  roomSizes.value = { ...roomSizes.value, [id]: "1x1" };
  roomAudio.value = { ...roomAudio.value, [id]: normalizeRoomAudio(undefined) };
  selectedIds.value = [...selectedIds.value, id];
  void persistLayout("rooms");
  void refreshRoom(id);
};

const disposeRoom = (id: string) => {
  stopLookup(id);
  clearRetryHint(id);
  clearHoveredRoom(id);
  releasePlayer(id);
  delete danmakuVisible[id];
  delete danmakuFailed[id];
  delete roomStates[id];
};
const removeRoom = (id: string) => {
  disposeRoom(id);
  selectedIds.value = selectedIds.value.filter((item) => item !== id);
  const nextSizes = { ...roomSizes.value };
  delete nextSizes[id];
  roomSizes.value = nextSizes;
  const nextAudio = { ...roomAudio.value };
  delete nextAudio[id];
  roomAudio.value = nextAudio;
  void persistLayout("rooms");
};

const moveRoom = (id: string, direction: -1 | 1) => {
  const index = selectedIds.value.indexOf(id);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= selectedIds.value.length) return;

  const nextIds = [...selectedIds.value];
  [nextIds[index], nextIds[nextIndex]] = [nextIds[nextIndex], nextIds[index]];
  if (!packGrid(nextIds, roomSizes.value)) return;
  selectedIds.value = nextIds;
  void persistLayout();
};

// A missing layout is valid. A stopped or superseded attempt starts another read.
const createLoadWait = (retry: typeof listRetry) => {
  let stop: (() => void) | undefined;
  let generation = 0;
  const start = () =>
    (() => {
      const id = ++generation;
      let resolveInterrupted!: (value: typeof stopped) => void;
      const interrupted = new Promise<typeof stopped>((resolve) => {
        resolveInterrupted = resolve;
      });
      // Bind the button to this attempt so a retained click cannot stop its replacement.
      const interrupt = () => {
        clearTimeout(timer);
        if (generation === id) generation++;
        resolveInterrupted(stopped);
      };
      const timer = setTimeout(() => {
        retry.value = interrupt;
      }, RETRY_HINT_MS);
      stop = interrupt;
      return { id, interrupted };
    })();
  const isCurrent = (id: number) => generation === id;
  const clear = () => {
    stop?.();
    stop = undefined;
    retry.value = undefined;
  };
  return { start, isCurrent, clear };
};
const layoutWait = createLoadWait(layoutRetry);
const listWait = createLoadWait(listRetry);

const readLayout = async () => {
  while (!disposed) {
    const attempt = layoutWait.start();
    try {
      const result = await Promise.race([getMonitorRoomLayout(), attempt.interrupted]);
      if (result !== stopped && layoutWait.isCurrent(attempt.id)) return result;
    } finally {
      layoutWait.clear();
    }
  }
  return undefined;
};

const incompleteList = new Error("房间列表不完整，请重试");
// One deadline spans all pages.
const readRoomList = async () => {
  const attempt = listWait.start();
  try {
    const allRooms: Room[] = [];
    const existingIds = new Set<string>();
    const pageSize = 100;
    let expectedTotal: number | undefined;
    let page = 1;
    while (true) {
      if (disposed || !listWait.isCurrent(attempt.id)) return;
      const result = await Promise.race([
        recoderApi.infoList({ page, pageSize }),
        attempt.interrupted,
      ]);
      if (disposed || result === stopped || !listWait.isCurrent(attempt.id)) return;
      allRooms.push(...result.data);
      for (const room of result.data) existingIds.add(room.id);
      const { total } = result.pagination;
      expectedTotal ??= total;
      const lastPage = result.data.length === 0 || page * pageSize >= total;
      // Overlapping or shifting pages can hide a live room and permanently prune its layout.
      if (
        total !== expectedTotal ||
        existingIds.size !== allRooms.length ||
        (lastPage && existingIds.size !== total)
      ) {
        throw incompleteList;
      }
      if (lastPage) break;
      page += 1;
    }
    return { allRooms, existingIds };
  } finally {
    listWait.clear();
  }
};

const loadRooms = async () => {
  if (disposed || loadingRooms.value) return;
  loadingRooms.value = true;
  loadError.value = undefined;
  try {
    // Keep a single caller (including initialization) until the latest list finishes.
    let result;
    do {
      result = await readRoomList();
    } while (!disposed && !result);
    if (disposed || !result) return;
    const { allRooms, existingIds } = result;

    const previousLayout = JSON.stringify(currentLayout());
    rooms.value = allRooms;
    const nextIds: string[] = [];
    const nextSizes: Record<string, GridSize> = {};
    const nextAudio: Record<string, RoomAudio> = {};
    for (const id of selectedIds.value) {
      if (!existingIds.has(id) || nextIds.includes(id)) continue;
      const preferredSize = getGridSize(roomSizes.value[id]);
      const size = packGrid([...nextIds, id], { ...nextSizes, [id]: preferredSize })
        ? preferredSize
        : "1x1";
      if (!packGrid([...nextIds, id], { ...nextSizes, [id]: size })) continue;
      nextIds.push(id);
      nextSizes[id] = size;
      nextAudio[id] = roomAudioFor(id);
    }
    selectedIds.value.filter((id) => !nextIds.includes(id)).forEach(disposeRoom);
    roomSizes.value = nextSizes;
    roomAudio.value = nextAudio;
    selectedIds.value = nextIds;
    if (previousLayout !== JSON.stringify(currentLayout())) void persistLayout("rooms");
    // A list retry may finish after a manual refresh. Only start rooms with no playback state.
    for (const id of nextIds) {
      if (!roomStates[id]) void refreshRoom(id);
    }
  } catch (error) {
    if (!disposed) {
      const reason = error === incompleteList ? incompleteList.message : requestError(error, "list");
      showFailure(loadError, reason, loadRooms);
    }
  } finally {
    if (!disposed) loadingRooms.value = false;
  }
};

const initialize = async () => {
  if (disposed || initializing.value) return;
  initializing.value = true;
  loadError.value = undefined;
  try {
    if (pendingSave) lastSaveResult = observeSave(pendingSave);
    const layout = pendingSave?.layout ?? (await readLayout());
    if (disposed) return;

    toolbarVisible.value = layout?.manageButtonVisible ?? true;
    hideTitleBar.value = layout?.hideTitleBar ?? false;
    selectedIds.value = layout?.rooms.map((room) => room.id) || [];
    roomSizes.value = Object.fromEntries(layout?.rooms.map((room) => [room.id, room.size]) || []);
    roomAudio.value = Object.fromEntries(
      layout?.rooms.map((room) => [room.id, normalizeRoomAudio(room)]) || [],
    );
    layoutLoaded.value = true;
    if (!toolbarVisible.value) {
      message.info("顶部栏已隐藏，按 Ctrl+M 可重新显示", { duration: 4000 });
    }
    await loadRooms();
    if (!disposed && !loadError.value && selectedIds.value.length === 0) {
      openRoomPicker();
    }
  } catch (error) {
    if (!disposed) {
      showFailure(loadError, requestError(error, "layout"), initialize);
    }
  } finally {
    if (!disposed) initializing.value = false;
  }
};

onMounted(() => {
  window.addEventListener("keydown", handleToolbarHotkey, true);
  window.addEventListener("keydown", handleMuteHotkey, true);
  window.addEventListener("keydown", handleFullscreenEscape, false);
  void initialize();
});

onBeforeUnmount(() => {
  disposed = true;
  managerTrigger = undefined;
  saveOwner.active = false;
  // Only detach this view. A reopened monitor can still observe the same write.
  for (const [save, notify] of observedSaves) {
    save.observers.delete(notify);
    notify();
  }
  observedSaves.clear();
  cancelClose.value?.();
  layoutWait.clear();
  listWait.clear();
  for (const id of lookupStops.keys()) stopLookup(id);
  for (const id of retryHintTimers.keys()) clearRetryHint(id);
  for (const id of players.keys()) releasePlayer(id);
  danmaSocket.close();
  window.removeEventListener("keydown", handleToolbarHotkey, true);
  window.removeEventListener("keydown", handleMuteHotkey, true);
  window.removeEventListener("keydown", handleFullscreenEscape, false);
  if (volumeSaveTimer) void persistLayout();
  layoutLoaded.value = false;
});
</script>

<style scoped lang="less">
.monitor-room {
  box-sizing: border-box;
  position: relative;
  display: grid;
  grid-template: auto minmax(0, 1fr) / minmax(0, 1fr) auto;
  width: 100%;
  height: 100dvh;
  overflow: hidden;
  background: #101114;
  color: #fff;
}

.monitor-room__toolbar,
.monitor-room__title,
.monitor-room__section-heading,
.monitor-room__controls,
.monitor-room__picker-item {
  display: flex;
  align-items: center;
  gap: 10px;
}

.monitor-room__toolbar {
  grid-area: 1 / 2;
  align-self: start;
  z-index: 3;
  margin: 12px 12px 0 0;
  padding: 6px 8px;
  border: 1px solid #343942;
  border-radius: 8px;
  background: rgb(16 17 20 / 88%);

  h1 {
    margin: 0;
    font-size: 18px;
  }

  span {
    color: #a9adb7;
    font-size: 12px;
  }
}

.monitor-room__load-error {
  grid-area: 1 / 1;
  place-self: start;
  z-index: 3;
  box-sizing: border-box;
  max-height: 25dvh;
  overflow: auto;
  overflow-wrap: anywhere;
  margin: 4px 0 0 4px;
  padding: 8px 12px;
  border-radius: 6px;
  background: var(--color-error-bg);
  color: var(--color-error);
}

.monitor-room__board {
  box-sizing: border-box;
  position: relative;
  grid-area: 1 / 1 / -1 / -1;
  display: grid;
  reading-flow: grid-rows;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-template-rows: repeat(3, minmax(0, 1fr));
  width: 100%;
  height: 100%;
  gap: 4px;
  padding: 4px;
  overflow: hidden;
  background: #0b0d10;
}

.monitor-room__load-error + .monitor-room__board {
  grid-row-start: 2;
}

.monitor-room__cell {
  min-width: 0;
  min-height: 0;
  border: 1px solid #242830;
  background: #181b20;
}

.monitor-room__tile {
  position: relative;
  z-index: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 1px solid #343942;
  background: #000;
}

.monitor-room__startup {
  position: absolute;
  inset: 0;
  z-index: 10;
  background: rgb(0 0 0 / 80%);
  pointer-events: none;

  > * {
    pointer-events: auto;
  }
}

.monitor-room__tile-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.monitor-room__manage {
  height: 28px;
  padding: 0 8px;
  border: 1px solid #8794a6;
  border-radius: 4px;
  background: #181b20;
  color: #fff;
  font: inherit;
  cursor: pointer;

  &:hover {
    background: #343942;
  }

  &:focus-visible {
    outline: 2px solid #fff;
    outline-offset: -3px;
  }
}

/* Keep both targets on one line in a 1 × 1 tile at 320px. */
@media (max-width: 720px) {
  .monitor-room__tile-actions .monitor-room__paired-retry,
  .monitor-room__manage {
    padding-inline: 2px;
    font-size: 12px;
  }
}

.monitor-room__tile:focus-visible {
  outline: 2px solid #fff;
  outline-offset: -3px;
}

.monitor-room__empty {
  grid-area: 1 / 1 / -1 / -1;
  flex-direction: column;
}

.monitor-room__room-label {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;

  strong,
  span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  span {
    color: var(--text-muted);
    font-size: 12px;
  }
}

.monitor-room__placeholder {
  box-sizing: border-box;
  display: flex;
  width: 100%;
  height: 100%;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px;
  color: #b4b8c2;
  text-align: center;

  > span {
    min-width: 0;
    max-height: 100%;
    overflow: auto;
    overflow-wrap: anywhere;
  }
}

.monitor-room__section-heading {
  justify-content: space-between;
  margin-bottom: 12px;

  h2 {
    margin: 0;
    font-size: 16px;
  }

  span {
    color: var(--text-muted);
  }
}

.monitor-room__window-setting {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.monitor-room__window-setting-label {
  display: flex;
  flex-direction: column;
  gap: 4px;

  span {
    color: var(--text-muted);
    font-size: 12px;
  }
}

.monitor-room__window-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}

.monitor-room__managed-room {
  padding: 12px 0;
  border-bottom: 1px solid var(--border-secondary);
}

.monitor-room__managed-room-heading,
.monitor-room__order-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.monitor-room__hint {
  margin: 0 0 8px;
  color: var(--text-muted);
  font-size: 12px;
}

.monitor-room__controls {
  flex-wrap: wrap;
  margin-top: 10px;
}

.monitor-room__size-select {
  width: 92px;
}

.monitor-room__picker-list {
  margin-top: 12px;
}

.monitor-room__picker-item {
  padding: 10px 0;
  border-bottom: 1px solid var(--border-secondary);
}

/* Long status messages can scroll below the floating desktop toolbar. */
@media (min-width: 601px) and (min-height: 541px) {
  .monitor-room__toolbar + .monitor-room__board [data-row="1"] .monitor-room__placeholder {
    padding-block: 56px;
  }
}

/* In small windows, keep the toolbar clear of the first row of controls. */
@media (max-width: 600px), (max-height: 540px) {
  .monitor-room__toolbar {
    margin: 4px 4px 0 0;
  }

  .monitor-room__board {
    grid-row-start: 2;
  }

  .monitor-room__tile .monitor-room__placeholder {
    padding: 4px;
    gap: 4px;
  }
}

@media (max-width: 600px) {
  .monitor-room__toolbar span {
    display: none;
  }

  .monitor-room__tile .monitor-room__placeholder {
    flex-direction: column;
    padding-block: 0;
    gap: 2px;
  }
}

/* Put the result before the name when tile padding or the toolbar leaves little space. */
.monitor-room__tile .monitor-room__placeholder {
  container-type: size;
}

@container (max-width: 16em) or (max-height: 6em) {
  .monitor-room__status {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    column-gap: 0.5em;
  }

  .monitor-room__status-name {
    order: 1;

    > span {
      display: none;
    }
  }
}

/* Only one line may fit above the action, with a scrollbar beside it. */
@container (max-width: 16em) and (max-height: 6em) {
  .monitor-room__status {
    font-size: 12px;
    line-height: 21px;
    line-break: anywhere;
  }
}
</style>
