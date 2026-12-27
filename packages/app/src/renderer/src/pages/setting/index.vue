<template>
  <n-modal
    :show="showModal"
    :close-on-esc="!busy"
    @update:show="!$event && close()"
    :mask-closable="false"
    :on-after-enter="handleOpen"
    class="setting-modal"
    :class="breakpoint"
  >
    <n-card
      :bordered="false"
      size="huge"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      class="card"
      :style="{
        width: breakpoint === 'mobile' ? '100%' : 'calc(100% - 60px)',
      }"
    >
      <n-tabs
        v-if="initConfig"
        :key="draftVersion"
        v-model:value="selectTab"
        type="bar"
        animated
        placement="left"
        class="setting-tab"
        :inert="busy || undefined"
        :aria-busy="busy"
      >
        <n-tab-pane name="common" tab="基本">
          <n-form ref="formRef" label-placement="left" :label-width="labelWidth">
            <n-form-item v-if="!isWeb">
              <template #label>
                <Tip text="上传崩溃报告" tip="上传崩溃报告至Sentry服务器"></Tip>
              </template>
              <n-switch v-model:value="config.uploadCrashReport" />
            </n-form-item>
            <n-form-item>
              <template #label>
                <Tip
                  text="删除至回收站"
                  tip="关闭后若使用“删除源文件”等选项，文件将被直接删除，不会进入回收站，如果使用的文件为smb等远程协议挂载，可能会删除失败，Docker环境不会生效"
                ></Tip>
              </template>
              <n-switch v-model:value="config.trash" />
            </n-form-item>
            <n-form-item>
              <template #label>
                <span class="inline-flex"> 自动检查更新 </span>
              </template>
              <div style="display: inline-flex; align-items: center; gap: 10px">
                <n-switch v-if="!isWeb" v-model:value="config.autoUpdate" />
                <n-button type="primary" ghost @click="checkForUpdates">检查更新</n-button>
              </div>
            </n-form-item>
            <n-form-item v-if="!isWeb">
              <template #label>
                <Tip text="阻止系统休眠" tip="开启后，客户端运行期间系统不会自动进入休眠"></Tip>
              </template>
              <n-switch v-model:value="config.preventSystemSleep" />
            </n-form-item>
            <n-form-item v-if="!isWeb">
              <template #label>
                <span class="inline-flex"> 开启自启动 </span>
              </template>
              <n-switch v-model:value="config.autoLaunch" />
            </n-form-item>
            <n-form-item v-if="!isWeb">
              <template #label>
                <span class="inline-flex"> 最小化到托盘 </span>
              </template>
              <n-switch v-model:value="config.minimizeToTray" />
            </n-form-item>
            <n-form-item v-if="!isWeb">
              <template #label>
                <span class="inline-flex"> 关闭到托盘 </span>
              </template>
              <n-switch v-model:value="config.closeToTray" />
            </n-form-item>
            <n-form-item label="log等级"
              ><n-select v-model:value="config.logLevel" :options="logLevelOptions" />
            </n-form-item>
            <!-- <n-form-item>
              <template #label>
                <span class="inline-flex">
                  https
                  <Tip
                    tip="需重启生效，开启后使用https协议，默认使用自签名证书，所有外部访问如webhook需修改为https协议，桌面版用户如无必要请勿开启"
                  ></Tip>
                </span>
              </template>
              <n-switch v-model:value="config.https" />
            </n-form-item> -->
            <n-form-item>
              <template #label>
                <Tip text="host" :tip="`修改后需重启生效`"></Tip>
              </template>
              <n-input v-model:value="config.host"> </n-input>
            </n-form-item>
            <n-form-item>
              <template #label>
                <Tip
                  text="port"
                  :tip="`你可以在浏览器访问 http://127.0.0.1:${config.port} 查询是否启动成功<br/><b>修改后需重启生效</b>`"
                ></Tip>
              </template>
              <n-input-number v-model:value="config.port" min="1" max="65535"> </n-input-number>
            </n-form-item>
            <n-form-item>
              <template #label>
                <Tip text="鉴权密钥" tip="用于webui鉴权，修改后需重启生效"></Tip>
              </template>
              <n-input v-model:value="config.passKey" type="password" show-password-on="click">
              </n-input>
            </n-form-item>
            <n-form-item>
              <template #label>
                <span class="inline-flex">
                  <Tip
                    text="事件订阅"
                    :tip="`可以通过webhook接收本软件的事件，具体使用方法请查看文档`"
                  ></Tip>
                </span>
              </template>
              <n-input v-model:value="config.externalWebhook" placeholder="请输入地址" />
            </n-form-item>

            <n-form-item>
              <template #label>
                <span class="inline-flex">
                  <Tip
                    text="自定义二进制文件"
                    :tip="`开启后，将无法自动使用项目内二进制文件，可能导致应用无法使用，请谨慎开启`"
                  ></Tip>
                </span>
              </template>
              <n-switch v-model:value="config.customExecPath" />
            </n-form-item>
            <template v-if="config.customExecPath">
              <n-form-item label="ffmpeg路径">
                <n-input
                  v-model:value="config.ffmpegPath"
                  placeholder="请输入ffmpeg可执行文件路径，需要重启软件"
                />
                <button v-if="!isWeb" class="path-button" v-bind="pathButton('ffmpegPath')">
                  <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
                </button>
                <button class="path-button" v-bind="pathButton('ffmpegPath', true)">
                  <n-icon :size="22" aria-hidden="true"><Refresh /></n-icon>
                </button>
              </n-form-item>
              <n-form-item label="ffprobe路径">
                <n-input
                  v-model:value="config.ffprobePath"
                  placeholder="请输入ffprobe可执行文件路径，需要重启软件"
                />
                <button v-if="!isWeb" class="path-button" v-bind="pathButton('ffprobePath')">
                  <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
                </button>
                <button class="path-button" v-bind="pathButton('ffprobePath', true)">
                  <n-icon :size="22" aria-hidden="true"><Refresh /></n-icon>
                </button>
              </n-form-item>
              <n-form-item label="danmakuFactory路径">
                <n-input
                  v-model:value="config.danmuFactoryPath"
                  placeholder="请输入danmakuFactory可执行文件路径，需要重启软件"
                />
                <button v-if="!isWeb" class="path-button" v-bind="pathButton('danmuFactoryPath')">
                  <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
                </button>
                <button class="path-button" v-bind="pathButton('danmuFactoryPath', true)">
                  <n-icon :size="22" aria-hidden="true"><Refresh /></n-icon>
                </button>
              </n-form-item>
              <n-form-item>
                <template #label>
                  <Tip
                    text="mesio路径"
                    tip="最新测试过的版本为0.4.0，请先去项目查看文档：https://github.com/hua0512/rust-srec/blob/main/mesio-cli/README.md"
                  ></Tip>
                </template>
                <n-input v-model:value="config.mesioPath" placeholder="请输入mesio可执行文件路径" />
                <button v-if="!isWeb" class="path-button" v-bind="pathButton('mesioPath')">
                  <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
                </button>
              </n-form-item>
              <n-form-item>
                <template #label>
                  <Tip
                    text="录播姬命令行路径"
                    tip="并非官方版本，请先去项目下载：https://github.com/renmu123/BililiveRecorder"
                  ></Tip>
                </template>
                <n-input
                  v-model:value="config.bililiveRecorderPath"
                  placeholder="请输入bililiveRecorder可执行文件路径"
                />
                <button v-if="!isWeb" class="path-button" v-bind="pathButton('bililiveRecorderPath')">
                  <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
                </button>
              </n-form-item>
              <n-form-item>
                <template #label>
                  <Tip text="audiowaveform路径" tip="根据文档选择对应版本，用于提取音频波形"></Tip>
                </template>
                <n-input
                  v-model:value="config.audiowaveformPath"
                  placeholder="请输入audiowaveform可执行文件路径"
                />
                <button v-if="!isWeb" class="path-button" v-bind="pathButton('audiowaveformPath')">
                  <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
                </button>
              </n-form-item>
            </template>

            <n-form-item label="lossless-cut路径">
              <n-input
                v-model:value="config.losslessCutPath"
                placeholder="请输入lossless-cut可执行文件路径，设置为空使用默认桌面程序"
              />
              <button v-if="!isWeb" class="path-button" v-bind="pathButton('losslessCutPath')">
                <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
              </button>
            </n-form-item>
            <n-form-item>
              <template #label>
                <Tip
                  text="缓存文件夹"
                  tip="用于存放乱七八糟的临时文件，默认使用系统临时文件夹"
                ></Tip>
              </template>
              <n-input
                v-model:value="config.cacheFolder"
                placeholder="请输入缓存文件夹路径，默认使用系统临时文件夹"
              />
              <button class="path-button" v-bind="pathButton('cacheFolder')">
                <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
              </button>
              <n-button
                v-if="!isWeb"
                style="margin-left: 10px"
                type="primary"
                @click="openCacheFolder"
              >
                打开
              </n-button>
            </n-form-item>
            <n-form-item>
              <template #label>
                <Tip
                  text="配置"
                  tip="导出配置文件，导入后重启应用生效，尽量保持版本一致，如果按钮无法使用，请参照常见问题进行手动备份"
                ></Tip>
              </template>
              <div class="config-actions">
                <n-button
                  type="primary"
                  :disabled="busy"
                  :loading="exportLoading"
                  @click="exportSettingZip"
                >
                  导出配置
                </n-button>
                <n-button
                  ref="importButton"
                  type="primary"
                  :disabled="!canImport"
                  :aria-busy="importBusy"
                  @click="importSettingZip"
                >
                  导入配置
                </n-button>
              </div>
            </n-form-item>
          </n-form>
        </n-tab-pane>
        <n-tab-pane name="webhook" tab="Webhook">
          <n-form label-placement="left" :label-width="labelWidth2">
            <n-form-item>
              <template #label>
                <Tip
                  text="webhook总开关"
                  :tip="`如果本软件的录制想使用该功能，请打开录制配置中的发送到webhook选项<br/>其他软件webhook路径：<br/>B站录播姬：http://127.0.0.1:${config.port}/webhook/bililiverecorder<br/>blrec：http://127.0.0.1:${config.port}/webhook/blrec<br/>DDTV：http://127.0.0.1:${config.port}/webhook/ddtv<br/>oneLiveRec：http://127.0.0.1:${config.port}/webhook/oneliverec<br/>自定义（参数见文档）：http://127.0.0.1:${config.port}/webhook/custom <br/>`"
                ></Tip>
              </template>
              <n-switch v-model:value="config.webhook.open" />
            </n-form-item>
            <template v-if="config.webhook.open">
              <n-form-item>
                <template #label>
                  <Tip
                    text="黑名单"
                    tip="设置后相应直播间的视频不会被处理，用英文逗号分隔，如: 123456,1234567，也可以使用*，代表所有房间号"
                  ></Tip>
                </template>
                <n-input
                  v-model:value="config.webhook.blacklist"
                  placeholder="设置需要屏蔽的房间号，用英文逗号分隔"
                />
              </n-form-item>
              <n-form-item label="录播姬工作目录">
                <template #label>
                  <Tip
                    text="录播姬工作目录"
                    tip="仅当你使用录播姬的webhook时，需要配置此选项"
                  ></Tip>
                </template>
                <n-input
                  v-model:value="config.webhook.recoderFolder"
                  placeholder="请选择录播姬工作目录"
                />
                <button class="path-button" v-bind="pathButton('recoderFolder')">
                  <n-icon :size="22" aria-hidden="true"><FolderOpenOutline /></n-icon>
                </button>
              </n-form-item>
              <CommonSetting
                v-model:data="config.webhook"
                :biliup-presets-options="presetsOptions"
                :ffmpeg-options="ffmpegOptions"
                :global-value="webhookDefaultValue"
                :global-fields-obj="{}"
                :syncConfigs="config.sync.syncConfigs"
                type="global"
                @navigate="navigate"
              ></CommonSetting>

              <h2 style="display: inline-flex; align-items: center">
                独立配置<Tip tip="单独设置房间号的上传配置，会覆盖全局配置" :size="22"></Tip>
              </h2>
              <!-- <div class="flex" style="align-items: center"> -->
              <div class="room-list">
                <span
                  v-for="room in roomList"
                  :key="room.id"
                  class="room"
                  @click="handleRoomDetail(room.id)"
                  >{{ room.id }}<span v-if="room.remark">({{ room.remark }})</span></span
                >
                <n-button type="primary" @click="addRoom"> 添加 </n-button>
              </div>
            </template>
          </n-form>
        </n-tab-pane>
        <n-tab-pane name="sync" tab="文件同步">
          <SyncSetting v-model:data="config"></SyncSetting>
        </n-tab-pane>
        <n-tab-pane name="upload" tab="B站上传">
          <BiliSetting v-model:data="config"></BiliSetting>
        </n-tab-pane>
        <n-tab-pane name="recorder" tab="直播录制">
          <RecordSetting v-model:data="config" @login="handleRecorderLogin"></RecordSetting>
        </n-tab-pane>
        <n-tab-pane name="virtualRecord" tab="虚拟录制">
          <VirtualRecordSetting v-model:data="config"></VirtualRecordSetting>
        </n-tab-pane>
        <n-tab-pane name="cut" tab="切片">
          <CutSetting v-model:data="config"></CutSetting>
        </n-tab-pane>
        <n-tab-pane name="ai" tab="AI配置">
          <AISetting v-model:data="config"></AISetting>
        </n-tab-pane>
        <n-tab-pane name="task" tab="任务">
          <TaskSetting v-model:data="config"></TaskSetting>
        </n-tab-pane>
        <n-tab-pane name="translate" tab="视频订阅">
          <VideoSetting v-model:data="config"></VideoSetting>
        </n-tab-pane>

        <!-- <n-tab-pane name="translate" tab="翻译">
          <TranslateSetting v-model:data="config"></TranslateSetting>
        </n-tab-pane> -->
        <n-tab-pane name="notification" tab="通知">
          <NotificationSetting v-model:data="config"></NotificationSetting>
        </n-tab-pane>
        <n-tab-pane name="other" tab="UI界面">
          <OtherSetting v-model:data="config"></OtherSetting>
        </n-tab-pane>
      </n-tabs>
      <p v-else-if="phase === 'failed'" role="alert">设置加载失败，请重新加载后再编辑。</p>
      <p v-else-if="phase === 'waitingImport'" role="status">
        上次导入尚未结束，完成后将重新加载设置。
      </p>
      <p v-else-if="showModal" role="status">正在加载设置…</p>
      <template #footer>
        <div class="footer">
          <span v-if="submitError" class="save-message" role="alert">{{ submitError }}</span>
          <span v-else-if="phase === 'confirming'" class="save-message" role="status">
            等待确认是否保存并跳转…
          </span>
          <span v-else-if="phase === 'saving'" class="save-message" role="status">正在保存…</span>
          <span v-else-if="importBusy" class="save-message" role="status" aria-atomic="true">
            {{ importStatus }}
          </span>
          <span v-else-if="savingDraft && phase === 'ready'" class="save-message" role="status">
            上次保存尚未结束，可继续编辑。完成后请先核对最新设置。
          </span>
          <span v-else-if="phase === 'reviewing'" class="save-message" role="status">
            正在核对最新设置，不会自动保存…
          </span>
          <span v-else-if="phase === 'resolving'" class="save-message" role="status">
            等待确认如何处理设置冲突…
          </span>
          <span v-else-if="needsReview && phase === 'ready'" class="save-message" role="status">
            打开设置时，上次保存仍在进行。请先核对再保存或撤销，未冲突的修改会保留。
          </span>
          <span v-else-if="exportLoading && phase === 'ready'" class="save-message" role="status">
            正在导出配置，完成后可导入。
          </span>
          <template v-if="phase === 'choosingImport'">
            <input
              ref="importInput"
              class="import-file"
              type="file"
              accept=".zip"
              aria-label="选择 ZIP 配置文件"
              @change="onImportSelection"
              @cancel="onImportSelection"
            />
            <button type="button" class="discard-paths" @click="cancelImportSelection">
              放弃选择
            </button>
          </template>
          <span v-if="pathErrors.size" class="save-message" role="alert" aria-atomic="true">
            {{ Array.from(pathErrors.values()).join(" ") }}
          </span>
          <template v-if="pendingPaths.size && !busy">
            <span class="save-message" role="status" aria-atomic="true">
              正在等待 {{ pendingPaths.size }} 项路径操作，完成或放弃等待后可{{
                needsReview ? "核对设置" : "保存或导入"
              }}。
            </span>
            <button type="button" class="discard-paths" @click="pendingPaths.clear()">
              放弃等待
            </button>
          </template>
          <n-button :disabled="busy" @click="close">取消</n-button>
          <n-button v-if="phase === 'failed'" type="primary" @click="handleOpen">
            重新加载
          </n-button>
          <template v-else-if="initConfig">
            <n-button
              v-if="needsReview"
              ref="reviewButton"
              :disabled="!canReview"
              :aria-busy="phase === 'reviewing'"
              @click="reviewSettings"
            >
              核对最新设置
            </n-button>
            <button
              v-if="phase === 'reviewing'"
              class="discard-paths"
              type="button"
              @click="stopReview"
            >
              停止等待
            </button>
            <n-button :disabled="busy || needsReview" @click="undoChanges">撤销更改</n-button>
            <n-button
              ref="saveButton"
              type="primary"
              :loading="phase === 'saving'"
              :disabled="!canWrite"
              @click="saveConfig()"
            >
              保存
            </n-button>
          </template>
        </div>
      </template>
    </n-card>
  </n-modal>

  <RoomSettingDialog
    v-if="initConfig"
    v-model:visible="roomDetailVisible"
    v-model:data="tempRoomDetail"
    :type="roomType"
    :rooms="config.webhook?.rooms ?? {}"
    :biliup-presets-options="presetsOptions"
    :ffmpeg-options="ffmpegOptions"
    :global-fields-obj="roomGlobalCheckObj"
    :global-value="webhookDefaultValue"
    :syncConfigs="config.sync.syncConfigs"
    @save="saveRoomDetail"
    @delete="deleteRoom"
    @navigate="navigate"
  ></RoomSettingDialog>

  <!-- 检查更新弹框 -->
  <CheckUpdateModal v-model:visible="checkUpdateVisible" />
</template>

<script setup lang="ts">
defineOptions({
  name: "Setting",
});
import { nextTick } from "vue";
import { isNavigationFailure, NavigationFailureType, useRouter } from "vue-router";

import RoomSettingDialog from "./RoomSettingDialog.vue";
import CommonSetting from "./CommonWebhookSetting.vue";
import NotificationSetting from "./NotificationSetting.vue";
import BiliSetting from "./BiliSetting.vue";
import RecordSetting from "./RecordSetting.vue";
import TaskSetting from "./TaskSetting.vue";
import VideoSetting from "./VideoSetting.vue";
import SyncSetting from "./SyncSetting.vue";
import CutSetting from "./CutSetting.vue";
import OtherSetting from "./OtherSetting.vue";
import AISetting from "./AISetting.vue";
import VirtualRecordSetting from "./VirtualRecordSetting.vue";
import CheckUpdateModal from "@renderer/components/checkUpdateModal.vue";
// import TranslateSetting from "./TranslateSetting.vue";
import { useAppConfig } from "@renderer/stores";
import { cloneDeep, isEqual } from "lodash-es";
import { saveAs } from "file-saver";
import { useConfirm } from "@renderer/hooks";
import { FolderOpenOutline, Refresh } from "@vicons/ionicons5";
import { deepRaw } from "@renderer/utils";
import { showDirectoryDialog } from "@renderer/utils/fileSystem";
import { videoPresetApi, ffmpegPresetApi, configApi, commonApi } from "@renderer/apis";
import { useThemeStore } from "@renderer/stores/theme";
import { useBreakpoints } from "@renderer/hooks/useBreakpoints";

import type { AppConfig, BiliupPreset, AppRoomConfig } from "@biliLive-tools/types";

const notice = useNotification();
const router = useRouter();
const appConfigStore = useAppConfig();
const showModal = defineModel<boolean>({ required: true, default: false });
const isWeb = computed(() => window.isWeb);
const { breakpoint, isMobile } = useBreakpoints();
const labelWidth = computed(() => {
  return isMobile.value ? "90px" : "150px";
});

const labelWidth2 = computed(() => {
  return isMobile.value ? "90px" : "135px";
});

// @ts-ignore
const config: Ref<AppConfig> = ref({
  task: {
    maxNum: 300,
    ffmpegMaxNum: 3,
    douyuDownloadMaxNum: -1,
    biliUploadMaxNum: -1,
    biliDownloadMaxNum: -1,
    syncMaxNum: 3,
  },
  sync: {
    syncConfigs: [],
  },
});
const emptyConfig = config.value;
const initConfig = shallowRef<AppConfig>();
type Phase =
  | "idle"
  | "loading"
  | "failed"
  | "ready"
  | "confirming"
  | "saving"
  | "undoing"
  | "reviewing"
  | "resolving"
  | "confirmingImport"
  | "choosingImport"
  | "importing"
  | "waitingImport";
const phase = ref<Phase>("idle");
const importStatus = computed(() => {
  switch (phase.value) {
    case "confirmingImport":
      return "等待确认是否导入配置…";
    case "choosingImport":
      return "请选择一个 ZIP 配置文件。若未弹出窗口，可手动选择或放弃选择。";
    case "importing":
      return "正在导入配置，请稍候…";
    default:
      return "";
  }
});
const importBusy = computed(() => !!importStatus.value);
const busy = computed(
  () =>
    importBusy.value ||
    phase.value === "reviewing" ||
    phase.value === "resolving" ||
    phase.value === "confirming" ||
    phase.value === "saving" ||
    phase.value === "undoing",
);
const savingDraft = ref(false);
const needsReview = ref(false);
let pendingImport: Promise<boolean> | undefined;
const submitError = ref("");
const draftVersion = ref(0);
let generation = 0;
let undoDecision: Promise<unknown> | undefined;
let pendingRoomId: string | undefined;

// 关闭或卸载后，先前打开的弹窗不能再更新当前草稿。
watch(showModal, (visible) => {
  if (visible) return;
  generation++;
  undoDecision = undefined;
  needsReview.value = false;
  phase.value = "idle";
  submitError.value = "";
  roomDetailVisible.value = false;
  pendingRoomId = undefined;
  initConfig.value = undefined;
  config.value = emptyConfig;
});
onBeforeUnmount(() => {
  generation++;
});

const logLevelOptions = ref<{ label: string; value: any }[]>([
  { label: "debug", value: "debug" },
  { label: "info", value: "info" },
  { label: "warn", value: "warn" },
  { label: "error", value: "error" },
]);

const confirm = useConfirm();
const { setTheme } = useThemeStore();
const validateConfig = async (original: AppConfig): Promise<boolean> => {
  if (
    !isWeb.value &&
    original.webhook.recoderFolder &&
    original.webhook.recoderFolder !== config.value.webhook.recoderFolder
  ) {
    const isExits = await window.api.exits(
      window.path.join(config.value.webhook.recoderFolder, "config.json"),
    );
    if (original !== initConfig.value) return false;
    if (!isExits) {
      const [status] = await confirm.warning({
        content: "录播姬目录下应该有一个名为config.json的文件，请确认选择的目录是否正确？",
      });
      if (!status || original !== initConfig.value) return false;
    }
  }
  // passKey 为空时不保存
  if (!config.value.passKey) {
    notice.error({
      title: "鉴权密钥不能为空",
      duration: 1000,
    });
    return false;
  }

  return true;
};

// 写入完成后独立应用各项设置。刷新变慢或失败不应阻塞关窗或触发重复写入。
const applySavedConfig = (draft: AppConfig) => {
  void Promise.all([
    Promise.resolve().then(() => setTheme(draft.theme)),
    Promise.resolve().then(() => window.api?.common?.setOpenAtLogin?.(!!draft.autoLaunch)),
    Promise.resolve().then(() => appConfigStore.getAppConfig()),
  ]).catch(() => {
    notice.warning({
      title: "设置已保存，部分更改未能立即应用",
      content: "请重新打开应用确认，无需重复保存。",
      duration: 5000,
    });
  });
};

const saveConfig = async (platformName?: string): Promise<boolean> => {
  if (!canWrite.value || !initConfig.value) return false;
  const current = generation;
  submitError.value = "";
  try {
    if (platformName) {
      phase.value = "confirming";
      const [confirmed] = await confirm.warning({
        title: `前往${platformName}登录`,
        content: `即将保存当前设置并跳转到用户页的${platformName}页面。是否继续？`,
        positiveText: "保存并跳转",
        negativeText: "取消",
      });
      if (!confirmed || current !== generation) return false;
    }
    phase.value = "saving";
    if (!(await validateConfig(initConfig.value)) || current !== generation) return false;
    const draft = deepRaw(config.value);
    // 外部强制关窗不会中止已发送的写入。重开后仍可编辑，但要等它结束再写。
    savingDraft.value = true;
    try {
      await configApi.save(draft);
    } finally {
      savingDraft.value = false;
    }
    if (current !== generation) return false;

    applySavedConfig(draft);
    showModal.value = false;
    return true;
  } catch {
    if (current === generation) {
      submitError.value =
        phase.value === "confirming"
          ? "跳转确认失败，设置未保存。修改已保留，请重试。"
          : "保存失败，修改已保留。请检查设置后重试。";
    }
    return false;
  } finally {
    if (current === generation) phase.value = "ready";
  }
};

const handleRecorderLogin = async (platform: "bilibili" | "douyu") => {
  const platformName = platform === "bilibili" ? "B站" : "斗鱼";
  if (!(await saveConfig(platformName))) return;

  // 保存已关窗。若用户重新编辑，旧跳转的结果不能提示新草稿已保存。
  const current = generation;
  try {
    const failure = await router.push({ name: "User", query: { tab: platform } });
    if (!failure || isNavigationFailure(failure, NavigationFailureType.duplicated)) return;
  } catch {
    // 路由既可能返回导航失败，也可能抛出异常。此时设置已写入。
  }
  if (current !== generation || showModal.value) return;
  notice.warning({
    title: "设置已保存，未能完成跳转",
    content: `请手动前往用户页的${platformName}页面，无需重复保存。`,
    duration: 5000,
  });
};

const close = () => {
  if (!busy.value) showModal.value = false;
};

const undoChanges = async () => {
  if (!showModal.value || phase.value !== "ready" || !initConfig.value || needsReview.value) return;
  const current = generation;
  phase.value = "undoing";
  try {
    const decision = confirm.warning({
        content: "撤销所有选项卡中未保存的更改，恢复到最近一次读取的设置？",
      positiveText: "撤销更改",
      negativeText: "继续编辑",
    });
    undoDecision = decision;
    const [confirmed] = await decision;
    if (!confirmed || current !== generation) return;
    config.value = cloneDeep(initConfig.value);
    draftVersion.value++;
    submitError.value = "";
  } catch {
    if (current === generation) {
      notice.error({ title: "撤销失败，当前修改已保留", duration: 3000 });
    }
  } finally {
    if (current === generation) {
      undoDecision = undefined;
      phase.value = "ready";
    }
  }
};

const pathLabels = {
  ffmpegPath: "ffmpeg 文件",
  ffprobePath: "ffprobe 文件",
  danmuFactoryPath: "danmakuFactory 文件",
  mesioPath: "mesio 文件",
  bililiveRecorderPath: "录播姬命令行文件",
  audiowaveformPath: "audiowaveform 文件",
  losslessCutPath: "lossless-cut 文件",
  cacheFolder: "缓存文件夹",
  recoderFolder: "录播姬工作目录",
} as const;
type PathField = keyof typeof pathLabels;
const resetTypes = {
  ffmpegPath: "ffmpeg",
  ffprobePath: "ffprobe",
  danmuFactoryPath: "danmakuFactory",
} as const;
const pendingPaths = ref(new Map<PathField, { id: symbol; reset: boolean }>());
const draftReady = computed(
  () => showModal.value && phase.value === "ready" && !savingDraft.value && !pendingPaths.value.size,
);
const canWrite = computed(() => draftReady.value && !needsReview.value);
const canReview = computed(() => draftReady.value && needsReview.value);
const pathErrors = ref(new Map<PathField, string>());
const pathValue = (field: PathField) =>
  field === "recoderFolder" ? config.value.webhook?.recoderFolder : config.value[field];
const pathEnabled = (field: PathField) => {
  if (field === "recoderFolder") return config.value.webhook?.open;
  return field === "cacheFolder" || field === "losslessCutPath" || config.value.customExecPath;
};

// 只监听目标字段、开关及草稿替换。同一轮输入后改回原值，也不接收旧选择。
for (const field of Object.keys(pathLabels) as PathField[]) {
  watch(
    [config, () => pathValue(field), () => pathEnabled(field)],
    () => {
      pendingPaths.value.delete(field);
      pathErrors.value.delete(field);
    },
    { flush: "sync" },
  );
}

const readPath = async (field: PathField, reset: boolean) => {
  if (reset) {
    if (field === "ffmpegPath" || field === "ffprobePath" || field === "danmuFactoryPath") {
      return configApi.resetBin(resetTypes[field]);
    }
    throw new Error("不支持重置此路径");
  }
  const defaultPath = pathValue(field);
  if (field === "cacheFolder" || field === "recoderFolder") {
    return showDirectoryDialog({ defaultPath });
  }
  const files = await window.api.openFile({ multi: false, defaultPath });
  if (!files || (Array.isArray(files) && !files.length)) return;
  if (!Array.isArray(files)) throw new Error("选择结果无效");
  return files[0];
};

const changePath = async (field: PathField, reset: boolean) => {
  if (
    !showModal.value ||
    phase.value !== "ready" ||
    !pathEnabled(field) ||
    pendingPaths.value.has(field)
  ) {
    return;
  }
  const current = generation;
  const id = Symbol();
  const ownsField = () => pendingPaths.value.get(field)?.id === id;
  const canApply = () =>
    ownsField() && current === generation && showModal.value && phase.value === "ready";
  pendingPaths.value.set(field, { id, reset });
  pathErrors.value.delete(field);
  try {
    const result = await readPath(field, reset).then(
      (path) => ({ ok: true, path } as const),
      () => ({ ok: false } as const),
    );
    // 撤销先决定是否替换草稿。继续编辑或确认失败时，仍可接收原草稿的选择结果。
    if (ownsField() && undoDecision) await undoDecision.catch(() => {});
    if (!canApply()) return;
    if (result.ok && !reset && (result.path == null || result.path === "")) return;
    if (!result.ok || typeof result.path !== "string" || !result.path.trim()) {
      const action = reset ? "重置" : "选择";
      pathErrors.value.set(
        field,
        `${action}${pathLabels[field]}失败，原值已保留。请重试或手动输入。`,
      );
      return;
    }
    if (field === "recoderFolder") config.value.webhook.recoderFolder = result.path;
    else config.value[field] = result.path;
  } finally {
    // 被放弃的旧对话框可能晚于下一次选择返回。
    if (ownsField()) pendingPaths.value.delete(field);
  }
};

const pathButton = (field: PathField, reset = false) => {
  const pending = pendingPaths.value.get(field);
  const label = `${reset ? "重置" : "选择"}${pathLabels[field]}`;
  return {
    type: "button",
    title: label,
    "aria-label": label,
    "aria-busy": pending?.reset === reset,
    "aria-disabled": !!pending || busy.value,
    onClick: () => changePath(field, reset),
  } as const;
};

const openCacheFolder = async () => {
  const cachePath = await commonApi.getTempPath();

  // 使用系统默认程序打开文件夹
  window.api.openPath(cachePath);
};

const validConfig = (data: AppConfig | null | undefined): data is AppConfig =>
  !!data?.webhook && Array.isArray(data.sync?.syncConfigs);

// 只展示固定的界面名称，未列出的字段仅计数，避免在确认框暴露配置内容。
const reviewLabels = new Map<string, string>([
  ...Object.entries(pathLabels),
  ["sync", "文件同步"],
  ["task", "任务"],
  ["webhook", "Webhook"],
  ["logLevel", "日志级别"],
  ["theme", "主题"],
  ["trash", "删除至回收站"],
]);

// 仅在用户核对时比较三份配置。每个顶层项连同其子项整体处理，避免按下标拼接列表。
const reconcileSettings = (base: AppConfig, edited: AppConfig, latest: AppConfig) => {
  const merged = new Map(Object.entries(latest));
  const conflicts: (string | undefined)[] = [];
  for (const key of new Set([...Object.keys(base), ...Object.keys(edited)])) {
    const field = key as keyof AppConfig;
    const owns = (value: AppConfig) => Object.prototype.hasOwnProperty.call(value, key);
    const same = (a: AppConfig, b: AppConfig) =>
      owns(a) === owns(b) && isEqual(a[field], b[field]);
    if (same(edited, base) || same(edited, latest)) continue;
    if (!same(base, latest)) {
      conflicts.push(reviewLabels.get(key));
      continue;
    }
    if (owns(edited)) merged.set(key, edited[field]);
    else merged.delete(key);
  }
  return { merged: Object.fromEntries(merged) as AppConfig, conflicts };
};

const reviewButton = shallowRef<{ focus?: () => void }>();
const saveButton = shallowRef<{ focus?: () => void }>();
let reviewAttempt = 0;
const finishReview = () => {
  phase.value = "ready";
  const current = generation;
  void nextTick(() => {
    if (current !== generation || !draftReady.value) return;
    const target = needsReview.value ? reviewButton : saveButton;
    target.value?.focus?.();
  });
};

const stopReview = () => {
  if (phase.value !== "reviewing") return;
  reviewAttempt++;
  finishReview();
};

const reviewSettings = async () => {
  const base = initConfig.value;
  if (!canReview.value || !base) return;
  const current = generation;
  const attempt = ++reviewAttempt;
  const active = () => current === generation && attempt === reviewAttempt && showModal.value;
  submitError.value = "";
  phase.value = "reviewing";
  try {
    const data = await configApi.get();
    if (!active()) return;
    if (!validConfig(data)) {
      submitError.value = "最新设置不完整，修改已保留。请重新核对。";
      return;
    }
    const latest = cloneDeep(data);
    const edited = cloneDeep(config.value);
    const { merged, conflicts } = reconcileSettings(base, edited, latest);
    if (conflicts.length) {
      phase.value = "resolving";
      const names = conflicts.filter(Boolean).slice(0, 4);
      const remaining = conflicts.length - names.length;
      if (remaining) names.push(`其他 ${remaining} 组`);
      const [confirmed] = await confirm.warning({
        title: "设置修改有冲突",
        content: `有 ${conflicts.length} 组设置存在冲突（${names.join("、")}）。是否整组使用最新保存值？这会放弃冲突组内的本次修改，其他修改仍保留。取消可保留原草稿。`,
        positiveText: "冲突组使用最新值",
        negativeText: "保留原草稿",
      });
      if (!active() || !confirmed) return;
      // 等待确认期间，子组件仍可能交回之前发起的异步修改。
      if (!isEqual(config.value, edited)) {
        submitError.value = "确认期间草稿有变化，修改已保留。请重新核对。";
        return;
      }
    }
    // 完成比较和确认后再一起替换，撤销以最新读取为准，不能和编辑中的对象共享引用。
    config.value = cloneDeep(merged);
    initConfig.value = latest;
    draftVersion.value++;
    needsReview.value = false;
    notice.success({
      title: "已核对最新设置",
      content: "请检查当前修改后再保存。撤销将恢复到刚读取的设置。",
      duration: 5000,
    });
  } catch {
    if (active()) {
      submitError.value =
        phase.value === "resolving"
          ? "冲突确认失败，原草稿已保留。请重新核对。"
          : "读取最新设置失败，修改已保留。请重新核对。";
    }
  } finally {
    if (active()) finishReview();
  }
};

const handleOpen = async () => {
  if (!showModal.value || (phase.value !== "idle" && phase.value !== "failed")) return;
  const current = ++generation;
  if (pendingImport) {
    // 导入会替换整份配置。新窗口等它结束后再读取，不能用旧快照初始化撤销。
    phase.value = "waitingImport";
    const imported = await pendingImport;
    if (current !== generation || !showModal.value) return;
    if (imported) {
      notice.success({ title: "上次配置导入成功", content: "请重启应用使配置生效。", duration: 5000 });
    } else {
      notice.warning({ title: "未能确认上次导入结果", content: "请核对配置后再操作。", duration: 5000 });
    }
  }
  phase.value = "loading";
  // 即使写入先返回，较早发出的读取仍可能带回旧配置。
  const overlapsSave = savingDraft.value;
  try {
    const [data, videoPresets, options] = await Promise.all([
      configApi.get(),
      videoPresetApi.list(),
      ffmpegPresetApi.options(),
    ]);
    if (current !== generation) return;
    if (!validConfig(data) || !Array.isArray(videoPresets) || !Array.isArray(options)) {
      phase.value = "failed";
      return;
    }
    presets.value = videoPresets;
    ffmpegOptions.value = options;
    // 编辑、撤销使用独立副本，不深度监听整个表单。
    config.value = cloneDeep(data);
    initConfig.value = cloneDeep(data);
    needsReview.value = overlapsSave;
    phase.value = "ready";
  } catch {
    if (current === generation) phase.value = "failed";
    return;
  }
  if (pendingRoomId && config.value.webhook?.rooms?.[pendingRoomId]) {
    handleRoomDetail(pendingRoomId);
  }
  pendingRoomId = undefined;
};

const presets = ref<BiliupPreset[]>([]);
const presetsOptions = computed(() => {
  return presets.value.map((item) => {
    return {
      label: item.name,
      value: item.id,
    };
  });
});

const roomList = computed(() => {
  return Object.entries(config.value.webhook.rooms).map(([id, value]) => {
    return {
      id,
      ...value,
    };
  });
});

// 房间具体设置
const roomType = ref<"edit" | "add">("add");
const roomDetailVisible = ref(false);
const roomGlobalCheckObj = ref<{
  [key: string]: boolean;
}>({});
const globalFields = ref([
  "uid",
  "minSize",
  "title",
  "uploadPresetId",
  "danmu",
  "burnWithoutDanmu",
  "ffmpegPreset",
  "danmuPreset",
  "autoPartMerge",
  "partMergeMinute",
  "hotProgressSample",
  "hotProgressHeight",
  "hotProgressColor",
  "hotProgressFillColor",
  "hotProgress",
  "useLiveCover",
  "convert2Mp4",
  "flvRepair",
  "syncId",
  "afterConvertAction",
  "uploadHandleTime",
  "limitUploadTime",
  "uploadNoDanmu",
  "uploadToSameMedia",
  "noDanmuVideoPreset",
  "limitVideoConvertTime",
  "videoHandleTime",
  "partTitleTemplate",
  "afterUploadDeletAction",
]);
const webhookDefaultValue = computed(() => {
  if (!config.value.webhook) return {};

  const data = cloneDeep(config.value.webhook);
  // @ts-ignore
  delete data.rooms;
  // @ts-ignore
  delete data.blacklist;
  // @ts-ignore
  delete data.recoderFolder;

  return data;
});

const handleRoomDetail = (roomId: string) => {
  roomType.value = "edit";
  const room = config.value.webhook.rooms[roomId];
  tempRoomDetail.value = {
    id: roomId,
    ...cloneDeep(room),
  };

  const noGlobalFields = room.noGlobal ?? [];
  for (const key of globalFields.value) {
    roomGlobalCheckObj.value[key] = !noGlobalFields.includes(key);

    if (roomGlobalCheckObj.value[key]) {
      tempRoomDetail.value[key] = cloneDeep(webhookDefaultValue.value[key]);
    }
  }

  roomDetailVisible.value = true;
};

const tempRoomDetail = ref<AppRoomConfig & { id?: string }>({
  id: undefined,
  uid: undefined,
  open: true,
  minSize: 0,
  title: "",
  uploadPresetId: "",
  remark: "",
  danmu: false,
  burnWithoutDanmu: false,
  ffmpegPreset: undefined,
  danmuPreset: undefined,
  autoPartMerge: false,
  partMergeMinute: 10,
  hotProgress: false,
  useLiveCover: false,
  hotProgressSample: 30,
  hotProgressHeight: 60,
  hotProgressColor: "#f9f5f3",
  hotProgressFillColor: "#333333",
  convert2Mp4: false,
  flvRepair: false,
  syncId: undefined,
  afterConvertAction: [],
  uploadHandleTime: ["00:00:00", "23:59:59"],
  limitUploadTime: false,
  uploadNoDanmu: false,
  uploadToSameMedia: false,
  noDanmuVideoPreset: undefined,
  limitVideoConvertTime: false,
  videoHandleTime: ["00:00:00", "23:59:59"],
  partTitleTemplate: "",
  afterUploadDeletAction: "none",
});
const saveRoomDetail = (data: AppRoomConfig & { id?: string }) => {
  config.value.webhook.rooms[data.id!] = data;
};
const deleteRoom = (roomId: string) => {
  delete config.value.webhook.rooms[roomId];
  roomDetailVisible.value = false;
};

const ffmpegOptions = ref<any[]>([]);

const addRoom = () => {
  roomType.value = "add";
  // @ts-ignore
  tempRoomDetail.value = {
    id: undefined,
    open: true,
    remark: "",
    ...cloneDeep(webhookDefaultValue.value),
  };
  roomDetailVisible.value = true;

  for (const key of globalFields.value) {
    roomGlobalCheckObj.value[key] = true;
  }
};
const exportLoading = ref(false);
// 导入明确确认替换全部配置，不会提交当前草稿中的旧值。
const canImport = computed(() => draftReady.value && !exportLoading.value);

// 导出配置
const exportSettingZip = async () => {
  if (!showModal.value || phase.value !== "ready" || exportLoading.value) return;
  exportLoading.value = true;
  try {
    const version = await commonApi.version();
    const name = `biliLive-tools-${version}-${new Date().getTime()}-配置备份.zip`;

    // 导出文件
    const blob = await configApi.exportConfig();
    saveAs(blob, name);
  } catch {
    notice.error({
      title: "导出失败",
      duration: 1000,
    });
  } finally {
    exportLoading.value = false;
  }
};

// 每次选择使用独立的原生输入框，放弃、关窗后不接受上次选择的事件。
const importInput = shallowRef<HTMLInputElement>();
const importButton = shallowRef<{ focus?: () => void }>();

const finishImport = (message = "") => {
  phase.value = "ready";
  submitError.value = message;
  const current = generation;
  void nextTick(() => {
    if (current === generation && canImport.value) importButton.value?.focus?.();
  });
};

const cancelImportSelection = () => {
  if (phase.value === "choosingImport") finishImport();
};

const importSettingZip = async () => {
  if (!canImport.value || !initConfig.value) return;
  const current = generation;
  phase.value = "confirmingImport";
  submitError.value = "";
  try {
    const [confirmed] = await confirm.warning({
      title: "导入配置",
      content:
        "导入将替换全部配置并丢弃未保存的更改。请尽量使用相同版本的备份，导入后需要重启应用。是否继续？",
      positiveText: "选择 ZIP 文件",
      negativeText: "继续编辑",
    });
    if (current !== generation || !showModal.value) return;
    if (!confirmed) return finishImport();
    phase.value = "choosingImport";
    await nextTick();
    if (current !== generation || !showModal.value) return;
    if (!importInput.value) return finishImport("无法打开文件选择窗口，未导入配置。请重试。");
    importInput.value.focus();
    importInput.value.click();
  } catch {
    if (current !== generation || !showModal.value) return;
    if (phase.value === "confirmingImport") finishImport("确认失败，未导入配置。请重试。");
    else if (phase.value === "choosingImport") finishImport("无法选择文件，未导入配置。请重试。");
  }
};

const writeImport = async (file: File) => {
  try {
    await configApi.importConfig(file);
    return true;
  } catch {
    return false;
  }
};

const onImportSelection = async (event: Event) => {
  const input = importInput.value;
  if (
    !input ||
    input !== event.currentTarget ||
    !showModal.value ||
    phase.value !== "choosingImport"
  ) {
    return;
  }
  const files = input.files;
  if (event.type === "cancel" || !files?.length) return finishImport();
  if (files.length !== 1 || !files[0]?.name?.toLowerCase().endsWith(".zip")) {
    return finishImport("请选择一个 ZIP 配置文件，未导入配置。");
  }
  const current = generation;
  phase.value = "importing";
  pendingImport = writeImport(files[0]);
  const imported = await pendingImport;
  pendingImport = undefined;
  if (current !== generation || !showModal.value) return;
  if (!imported) return finishImport("未能确认导入结果，当前修改已保留。请核对配置后再重试。");
  showModal.value = false;
  notice.success({ title: "配置导入成功", content: "请重启应用使配置生效。", duration: 5000 });
};

const selectTab = ref<string>("common");
defineExpose({
  set: async (
    tab?: string,
    extra?: {
      roomId?: string;
    },
  ) => {
    if (tab) {
      selectTab.value = tab;
    }
    pendingRoomId = selectTab.value === "webhook" ? extra?.roomId : undefined;
    if (initConfig.value && pendingRoomId && config.value.webhook?.rooms?.[pendingRoomId]) {
      handleRoomDetail(pendingRoomId);
      pendingRoomId = undefined;
    }
  },
});

const checkUpdateVisible = ref(false);
// 检查更新
const checkForUpdates = async () => {
  if (isWeb.value) {
    // const res = await commonApi.checkUpdate();
    checkUpdateVisible.value = true;
    return;
  } else {
    await window.api.common.checkUpdate();
  }
};

const navigate = (tab: string) => {
  selectTab.value = tab;
};
</script>

<style scoped lang="less">
.config-actions {
  display: flex;
  flex-wrap: wrap;
  max-width: 100%;
  gap: 8px;
}
.import-file {
  min-width: 0;
  max-width: 100%;
  font: inherit;
  color: inherit;
  &::file-selector-button {
    min-height: 32px;
    font: inherit;
  }
  &:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 2px;
  }
}
.path-button,
.discard-paths {
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  min-height: 32px;
  cursor: pointer;
  &:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: 2px;
  }
  &:hover {
    background: var(--bg-hover);
  }
}
.path-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 32px;
  margin-left: 6px;
  padding: 4px;
  &[aria-disabled="true"] {
    cursor: not-allowed;
  }
  &[aria-busy="true"] {
    border-color: currentColor;
    cursor: progress;
  }
}
.discard-paths {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
  border-color: currentColor;
}
.footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  .save-message {
    flex: 1 1 12rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  [role="alert"] {
    color: var(--color-error);
  }
}
.room-list {
  gap: 15px;
  flex-wrap: wrap;
  display: flex;
  align-items: center;
  .room {
    padding: 8px 14px;
    cursor: pointer;
    border: 1px solid #eee;
    border-radius: 4px;
    &:hover {
      border: 1px solid #358457;
    }
  }
}
.setting-modal {
  max-height: calc(100vh - 16px);
  max-height: calc(100dvh - 16px);
  overflow: auto;
}
.setting-modal > :deep(.n-card-content) {
  padding-bottom: 0 !important;
  padding-right: 0px !important;
}
.setting-modal.mobile > :deep(.n-card-content) {
  padding-left: 0 !important;
}
.setting-tab > :deep(.n-tab-pane) {
  overflow: auto;
  height: calc(100vh - 170px);
  scrollbar-gutter: stable;
  padding-right: 6px;
}
</style>
