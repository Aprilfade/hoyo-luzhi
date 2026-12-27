// node --test --test-concurrency=1 packages/app/test/Dashboard/statistics.offline.cjs
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { setImmediate: flush } = require("node:timers/promises");
const ts = require("typescript");
const Vue = require("vue");
const { parse, compileScript } = require("vue/compiler-sfc");

function compileDashboard() {
  const filename = "Dashboard/index.vue";
  const source = readFileSync(resolve(__dirname, "../../src/renderer/src/pages", filename), "utf8");
  const { descriptor, errors } = parse(source, { filename });
  assert.equal(errors.length, 0);
  const script = compileScript(descriptor, { id: "dashboard", inlineTemplate: true });
  const result = ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: true,
  });
  assert.equal(result.diagnostics.length, 0);
  return new Function(
    "require", "exports", "window", "Date", "setInterval", "clearInterval", "console", "useNotice",
    "const { ref, computed, onActivated, onDeactivated } = require('vue');\n" + result.outputText,
  );
}
const load = compileDashboard();

// Use the real KeepAlive lifecycle. All elements, the clock and the data sources stay in memory.
const element = (tag, text = "") => ({ tag, text, props: {}, children: [] });
function remove(node) {
  if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
  node.parent = null;
}
const renderer = Vue.createRenderer({
  createElement: (tag) => element(tag),
  createText: (text) => element("#text", text),
  createComment: () => element("#comment"),
  insert(node, parent, anchor) {
    remove(node);
    node.parent = parent;
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, node);
  },
  remove,
  patchProp: (node, key, _, value) => (node.props[key] = value),
  setText: (node, text) => (node.text = text),
  setElementText(node, text) {
    node.text = text;
    node.children = [];
  },
  parentNode: (node) => node.parent,
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1],
});

function find(node, match) {
  if (match(node)) return node;
  for (const child of node.children) {
    const result = find(child, match);
    if (result) return result;
  }
}
const byClass = (name) => (node) => node.props.class?.split(" ").includes(name);
const textOf = (node) => (node ? (node.text + node.children.map(textOf).join("")).trim() : "");
const initialTime = 1_800_000_000_000;
const stats = (count = 7) => ({
  startTime: initialTime - 3_661_000,
  videoTotalDuaration: 90,
  recordingNum: 2,
  recorderNum: count,
});
const disk = (free = 4) => ({ total: 200, free, used: 200 - free, usedPercentage: 100 - free / 2 });
const reject = () => Promise.reject(Error("fixture diagnostic"));

function taskSource() {
  return {
    readyState: 1, closes: 0, onmessage: null, onerror: null, onopen: null,
    close() { this.closes++; this.readyState = 2; },
    send(data) { this.onmessage?.({ data }); },
    fail(state) { this.readyState = state; this.onerror?.({}); },
  };
}

function mount(t, options = {}) {
  let now = initialTime;
  let tick;
  let logs = 0;
  const calls = { stats: 0, disk: 0, streamers: 0, board: 0 };
  let connections = 0;
  const writes = [];
  const navigations = [];
  const queue = Vue.reactive({
    runningTaskNum: 3,
    setRunningTaskNum(value) {
      writes.push(value);
      this.runningTaskNum = value;
    },
  });
  const empty = { __esModule: true, default: () => null };
  const modules = {
    vue: Vue,
    "vue-router": {
      useRouter: () => ({
        push: async (target) => navigations.push(target),
      }),
    },
    "@renderer/hooks": { useConfirm: () => ({}) },
    "@renderer/stores": { useQueueStore: () => queue },
    "@renderer/apis": {
      commonApi: {
        appStatistics: () => (options.stats ?? (() => stats()))(++calls.stats),
        getDiskSpace: () => (options.disk ?? (() => disk()))(++calls.disk),
        getRunningTaskNum: () => (options.stream ?? taskSource)(++connections),
      },
      recoderApi: {
        infoList: async () => {
          calls.streamers++;
          return options.streamers?.(calls.streamers) ?? { data: [], pagination: { total: 0 } };
        },
        getLiveInfo: async () => options.liveInfo?.() ?? [],
      },
      recordHistoryApi: {
        getStreamerLeaderboard: async () => {
          calls.board++;
          return options.board?.(calls.board) ?? { data: [] };
        },
      },
    },
    "./DashboardRecordStats.vue": empty,
    "./WebhookHistoryPanel.vue": empty,
  };
  const output = {};
  load(
    (id) => {
      assert.ok(Object.hasOwn(modules, id), "Unexpected Dashboard fixture module");
      return modules[id];
    },
    output,
    { isWeb: options.isWeb ?? true },
    { now: () => now },
    (fn) => {
      tick = fn;
      return 1;
    },
    () => {
      tick = undefined;
    },
    { error: () => logs++ },
    () => ({}),
  );
  const active = Vue.ref(true);
  const app = renderer.createApp({
    setup: () => () =>
      Vue.h(Vue.KeepAlive, null, {
        default: () => (active.value ? Vue.h(output.default) : null),
      }),
  });
  for (const tag of ["button", "card", "empty", "modal", "input", "select", "alert", "avatar", "tag"]) {
    app.component("n-" + tag, {
      setup: (_, { slots }) => () => Vue.h("n-" + tag, slots.default?.()),
    });
  }
  const root = element("root");
  const errors = [];
  app.config.errorHandler = () => errors.push("component error");
  app.mount(root);
  let mounted = true;
  const unmount = () => {
    if (mounted) app.unmount();
    mounted = false;
  };
  t.after(() => {
    unmount();
    assert.equal(errors.length, 0, "unexpected Vue rendering or event error");
  });
  const button = (label) =>
    find(root, (n) => (n.tag === "n-button" || n.tag === "button") && textOf(n) === label);
  const card = (label) =>
    find(root, (n) =>
      byClass("stat-card")(n) &&
      (label === undefined
        ? byClass("clickable")(n)
        : textOf(find(n, byClass("stat-label"))) === label),
    );
  return {
    calls,
    queue,
    writes,
    navigations,
    connections: () => connections,
    unmount,
    button,
    refreshButton: () =>
      find(root, (node) => node.tag === "n-button" && node.props["aria-busy"] === true),
    card,
    streamerGrid: () => find(root, byClass("streamer-grid")),
    logs: () => logs,
    text: () => textOf(root),
    value(label) {
      const container = card(label);
      return container ? textOf(find(container, byClass("stat-value"))) : "";
    },
    refresh: () => button("刷新数据").props.onClick(),
    async activate(enabled) {
      active.value = enabled;
      await Vue.nextTick();
    },
    async advance(ms) {
      now += ms;
      tick?.();
      await Vue.nextTick();
    },
  };
}

test("dashboard successful readings keep units, warning thresholds and the independent task count", async (t) => {
  const view = mount(t);
  await flush();
  assert.equal(view.value("软件运行时长"), "1小时1分钟1秒");
  assert.equal(view.value("最近30天录制时长"), "0小时1分钟30秒");
  assert.equal(view.value("主播总数"), "7");
  assert.equal(view.value("正在录制"), "2");
  assert.equal(view.value("录制磁盘空间"), "剩余 4.00GB");
  assert.match(view.card("录制磁盘空间").props.class, /disk-space-warning/);
  assert.equal(view.value("正在运行的任务"), "3");
  await view.advance(1000);
  assert.equal(view.value("软件运行时长"), "1小时1分钟2秒");
  assert.deepEqual(view.calls, { stats: 1, disk: 1, streamers: 1, board: 1 });
});

test("dashboard diagnostic dialogs fit narrow viewports", () => {
  const source = readFileSync(
    resolve(__dirname, "../../src/renderer/src/pages/Dashboard/index.vue"),
    "utf8",
  );
  const widths = [
    ...source.matchAll(/style="width: ([^;]+); max-width: calc\(100vw - 32px\)"/g),
  ].map((match) => match[1]);
  assert.deepEqual(widths, [
    "min(500px, calc(100vw - 32px))",
    "min(600px, calc(100vw - 32px))",
  ]);
  const narrowWidth = (expression, viewport) => {
    const [, cap, gutter] = expression.match(/^min\((\d+)px, calc\(100vw - (\d+)px\)\)$/);
    return Math.min(Number(cap), viewport - Number(gutter));
  };
  assert.deepEqual(
    [narrowWidth(widths[0], 320), narrowWidth(widths[0], 800), narrowWidth(widths[1], 800)],
    [288, 500, 600],
  );
});

test("navigation cards expose a keyboard activation target", async (t) => {
  const view = mount(t);
  const card = view.card();
  const source = readFileSync(
    resolve(__dirname, "../../src/renderer/src/pages/Dashboard/index.vue"),
    "utf8",
  );
  assert.match(source, /&\.clickable[\s\S]*&\:focus-visible[\s\S]*outline: 2px/);
  assert.equal(card.props.role, "link");
  assert.equal(card.props.tabindex, 0);
  let prevented = false;
  card.props.onKeydown({
    key: "Enter",
    target: card,
    currentTarget: card,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.deepEqual(view.navigations, [{ name: "recorder" }]);
});

test("navigation card keys ignore nested controls and unrelated keys", async (t) => {
  const view = mount(t, { stream: () => { throw Error("fixture diagnostic"); } });
  await flush();
  const card = view.card(taskLabel);
  const retry = reconnect(view);
  assert.ok(card && retry);
  let nestedPrevented = false;
  card.props.onKeydown({
    key: "Enter",
    target: retry,
    currentTarget: card,
    preventDefault() {
      nestedPrevented = true;
    },
  });
  assert.equal(nestedPrevented, false);
  assert.deepEqual(view.navigations, []);

  let spacePrevented = false;
  card.props.onKeydown({
    key: " ",
    target: card,
    currentTarget: card,
    preventDefault() {
      spacePrevented = true;
    },
  });
  assert.equal(spacePrevented, true);
  assert.deepEqual(view.navigations, [{ name: "Queue" }]);

  let escapePrevented = false;
  card.props.onKeydown({
    key: "Escape",
    target: card,
    currentTarget: card,
    preventDefault() {
      escapePrevented = true;
    },
  });
  assert.equal(escapePrevented, false);
  assert.deepEqual(view.navigations, [{ name: "Queue" }]);
});

test("stats pending at first paint never implies epoch uptime or zero counts", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { stats: () => pending.promise });
  await flush();
  assert.equal(view.value("软件运行时长"), "—");
  assert.equal(view.value("主播总数"), "—");
  assert.match(view.text(), /基础统计.*加载中/);
  pending.resolve(stats());
  await flush();
  assert.equal(view.value("主播总数"), "7");
});

test("disk query starts and displays low space while statistics are pending", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { stats: () => pending.promise, disk: () => disk(1) });
  await flush();
  assert.equal(view.calls.disk, 1);
  assert.equal(view.value("录制磁盘空间"), "剩余 1.00GB");
  assert.match(view.card("录制磁盘空间").props.class, /disk-space-error/);
  pending.resolve(stats());
  await flush();
  assert.equal(view.calls.disk, 1);
});

test("stats rejection leaves disk and task counts available with a safe error", async (t) => {
  const view = mount(t, { stats: reject });
  await flush();
  assert.equal(view.value("录制磁盘空间"), "剩余 4.00GB");
  assert.match(view.text(), /基础统计.*失败/);
  assert.doesNotMatch(view.text(), /fixture diagnostic/);
  assert.equal(view.logs(), 0);
  view.queue.runningTaskNum = 5;
  await Vue.nextTick();
  assert.equal(view.value("正在运行的任务"), "5");
});

test("disk rejection keeps its card visible and does not log the exception", async (t) => {
  const view = mount(t, { disk: reject });
  await flush();
  assert.equal(view.value("主播总数"), "7");
  assert.equal(view.logs(), 0);
  assert.equal(view.value("录制磁盘空间"), "—");
  assert.match(view.text(), /磁盘空间.*失败/);
  assert.doesNotMatch(view.text(), /fixture diagnostic/);
});

test("disk refresh failure preserves the last warning and labels old data", async (t) => {
  const view = mount(t, { disk: (n) => n === 1 ? disk(1) : reject(), stats: (n) => stats(n) });
  await flush();
  view.refresh();
  await flush();
  assert.equal(view.value("主播总数"), "2");
  assert.equal(view.value("录制磁盘空间"), "剩余 1.00GB");
  assert.match(view.card("录制磁盘空间").props.class, /disk-space-error/);
  assert.match(textOf(view.card("录制磁盘空间")), /上次数据/);
  assert.doesNotMatch(textOf(view.card("主播总数")), /上次数据/);
});

test("dashboard reactivation discards an older statistics success and disk failure", async (t) => {
  const slowStats = Promise.withResolvers();
  const slowDisk = Promise.withResolvers();
  const view = mount(t, {
    stats: (n) => n === 1 ? slowStats.promise : stats(12),
    disk: (n) => n === 1 ? slowDisk.promise : disk(40),
  });
  await flush();
  await view.activate(false);
  await view.activate(true);
  await flush();
  slowStats.resolve(stats(6));
  await flush();
  slowDisk.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(view.value("主播总数"), "12");
  assert.equal(view.value("录制磁盘空间"), "剩余 40.00GB");
  assert.equal(view.logs(), 0);
  assert.doesNotMatch(view.text(), /失败|上次数据/);
});

test("dashboard reactivation replaces pending streamer and leaderboard reads", async (t) => {
  const oldStreamers = Promise.withResolvers();
  const oldBoard = Promise.withResolvers();
  const view = mount(t, {
    streamers: (n) => n === 1
      ? oldStreamers.promise
      : { data: [{ id: "new-room", channelId: "new-channel", remarks: "new-owner", providerId: "fixture" }], pagination: { total: 1 } },
    board: (n) => n === 1
      ? oldBoard.promise
      : { data: [{ streamerId: 2, name: "new-board", platform: "fixture", roomId: "new-room", sessionCount: 1, clipCount: 1, totalDuration: 60, totalDanmaNum: 2, totalInteractNum: 3, lastRecordTime: null }] },
  });
  await flush();
  await view.activate(false);
  await view.activate(true);
  await flush();
  assert.equal(view.calls.streamers, 2);
  assert.equal(view.calls.board, 2);
  assert.match(view.text(), /new-owner/);
  assert.match(view.text(), /new-board/);
  oldStreamers.resolve({ data: [{ id: "old-room", channelId: "old-channel", remarks: "old-owner", providerId: "fixture" }], pagination: { total: 1 } });
  oldBoard.resolve({ data: [{ streamerId: 1, name: "old-board", platform: "fixture", roomId: "old-room", sessionCount: 1, clipCount: 1, totalDuration: 60, totalDanmaNum: 2, totalInteractNum: 3, lastRecordTime: null }] });
  await flush();
  assert.doesNotMatch(view.text(), /old-owner|old-board/);
});

test("dashboard repeated refresh reads pending statistics and disk space just once", async (t) => {
  const a = Promise.withResolvers();
  const b = Promise.withResolvers();
  const view = mount(t, { stats: () => a.promise, disk: () => b.promise });
  view.refresh();
  view.refresh();
  a.resolve(stats());
  b.resolve(disk());
  await flush();
  assert.equal(view.calls.stats, 1);
  assert.equal(view.calls.disk, 1);
  assert.equal(view.value("主播总数"), "7");
});

test("dashboard refresh shares pending streamer and leaderboard reads", async (t) => {
  const streamers = Promise.withResolvers();
  const board = Promise.withResolvers();
  const view = mount(t, {
    streamers: () => streamers.promise,
    board: () => board.promise,
  });
  await flush();
  view.refresh();
  view.refresh();
  await flush();
  assert.equal(view.calls.streamers, 1);
  assert.equal(view.calls.board, 1);
  streamers.resolve({ data: [], pagination: { total: 0 } });
  board.resolve({ data: [] });
  await flush();
  assert.doesNotMatch(view.text(), /澶辫触|fixture diagnostic/);
});

test("dashboard batch refresh exposes a native pending state", async (t) => {
  const statsRead = Promise.withResolvers();
  const diskRead = Promise.withResolvers();
  const view = mount(t, {
    stats: (n) => (n === 1 ? stats() : statsRead.promise),
    disk: (n) => (n === 1 ? disk() : diskRead.promise),
  });
  await flush();
  view.refresh();
  await flush();
  const refresh = view.refreshButton();
  assert.ok(refresh);
  assert.equal(refresh.props["aria-busy"], true);
  assert.equal(refresh.props["aria-disabled"], true);
  assert.equal(refresh.props.disabled, true);
  statsRead.resolve(stats());
  diskRead.resolve(disk());
  await flush();
  assert.equal(!!refresh.props["aria-busy"], false);
  assert.equal(!!refresh.props.disabled, false);
});

test("dashboard refresh keeps cached streamer and leaderboard data beside safe errors", async (t) => {
  const view = mount(t, {
    streamers: (n) => n === 1
      ? { data: [{ id: "room-1", channelId: "channel-1", remarks: "cached-owner", providerId: "fixture" }], pagination: { total: 1 } }
      : reject(),
    board: (n) => n === 1
      ? { data: [{ streamerId: 1, name: "cached-board", platform: "fixture", roomId: "room-1", sessionCount: 1, clipCount: 1, totalDuration: 60, totalDanmaNum: 2, totalInteractNum: 3, lastRecordTime: null }] }
      : reject(),
  });
  await flush();
  assert.match(view.text(), /cached-owner/);
  assert.match(view.text(), /cached-board/);
  view.refresh();
  await flush();
  assert.match(view.text(), /cached-owner/);
  assert.match(view.text(), /cached-board/);
  assert.match(view.text(), /主播列表加载失败/);
  assert.match(view.text(), /排行榜加载失败/);
  assert.doesNotMatch(view.text(), /fixture diagnostic/);
  assert.equal(view.logs(), 0);
});

test("dashboard refresh marks cached streamer data busy and permits one later read", async (t) => {
  const next = Promise.withResolvers();
  const view = mount(t, {
    streamers: (n) => n === 1
      ? { data: [{ id: "room-1", channelId: "channel-1", remarks: "cached-owner", providerId: "fixture" }], pagination: { total: 1 } }
      : next.promise,
  });
  await flush();
  assert.equal(view.streamerGrid().props["aria-busy"], false);
  view.refresh();
  await flush();
  assert.equal(view.calls.streamers, 2);
  assert.equal(view.streamerGrid().props["aria-busy"], true);
  view.refresh();
  await flush();
  assert.equal(view.calls.streamers, 2);
  next.resolve({ data: [], pagination: { total: 0 } });
  await flush();
  assert.equal(view.streamerGrid(), undefined);
});

test("dashboard independent retries preserve focus and do not reload unrelated panels", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, {
    stats: (n) => n === 1 ? reject() : pending.promise,
    disk: (n) => n === 1 ? reject() : disk(18),
    isWeb: false,
  });
  await flush();
  const a = view.button("刷新基础统计");
  const b = view.button("刷新磁盘空间");
  assert.equal(a?.props.type, "button");
  assert.equal(b?.props.type, "button");
  const status = find(a.parent, byClass("summary-status"));
  assert.equal(status?.props.role, "status");
  assert.equal(status.props["aria-atomic"], "true");
  assert.match(textOf(status), /基础统计加载失败.*磁盘空间加载失败/);
  a.props.onFocus();
  a.props.onClick();
  a.props.onClick();
  await flush();
  assert.equal(a.props["aria-busy"], true);
  assert.equal(a.props["aria-disabled"], true);
  assert.equal(b.props["aria-disabled"], false);
  assert.deepEqual(view.calls, { stats: 2, disk: 1, streamers: 1, board: 1 });
  pending.resolve(stats(9));
  await flush();
  assert.equal(view.value("主播总数"), "9");
  assert.ok(a === view.button("刷新基础统计"));
  assert.equal(a.props["aria-busy"], false);
  assert.match(textOf(status), /基础统计已更新.*磁盘空间加载失败/);
  a.props.onBlur();
  await Vue.nextTick();
  assert.equal(view.button("刷新基础统计"), undefined);
  b.props.onClick();
  await flush();
  assert.equal(view.value("录制磁盘空间"), "剩余 18.00GB");
  assert.doesNotMatch(view.text(), /失败|上次数据|fixture diagnostic/);
  assert.equal(view.logs(), 0);
  assert.deepEqual(view.calls, { stats: 2, disk: 2, streamers: 1, board: 1 });
});

test("stats failure freezes the last sample, labels only its own cards and recovers", async (t) => {
  const view = mount(t, { stats: (n) => n === 2 ? reject() : stats(n) });
  await flush();
  await view.advance(5000);
  view.refresh();
  await flush();
  for (const label of ["软件运行时长", "最近30天录制时长", "主播总数", "正在录制"]) {
    assert.match(textOf(view.card(label)), /上次数据/);
  }
  assert.doesNotMatch(textOf(view.card("录制磁盘空间")), /上次数据/);
  assert.doesNotMatch(textOf(view.card("正在运行的任务")), /上次数据/);
  await view.advance(60000);
  assert.equal(view.value("软件运行时长"), "1小时1分钟1秒");
  assert.equal(view.value("主播总数"), "1");
  view.refresh();
  await flush();
  assert.equal(view.value("主播总数"), "3");
  assert.equal(view.value("软件运行时长"), "1小时2分钟6秒");
  assert.doesNotMatch(view.text(), /上次数据|失败/);
});

test("dashboard valid zero values, unknown times and clock skew stay distinct", async (t) => {
  const view = mount(t, {
    stats: (n) => ({
      recorderNum: 0, recordingNum: 0,
      startTime: [null, 0, initialTime + 1000][n - 1],
      videoTotalDuaration: n === 1 ? null : 0,
    }),
    disk: () => disk(0),
  });
  await flush();
  assert.equal(view.value("软件运行时长"), "—");
  assert.equal(view.value("最近30天录制时长"), "—");
  assert.equal(view.value("正在录制"), "0");
  assert.equal(view.value("主播总数"), "0");
  assert.equal(view.value("录制磁盘空间"), "剩余 0.00GB");
  view.refresh();
  await flush();
  assert.equal(view.value("软件运行时长"), "—");
  assert.equal(view.value("最近30天录制时长"), "0小时0分钟0秒");
  view.refresh();
  await flush();
  assert.equal(view.value("软件运行时长"), "0小时0分钟0秒");
  assert.doesNotMatch(view.text(), /失败|NaN|Infinity/);
});

test("disk warnings keep strict thresholds and a text cue without relying on color", async (t) => {
  const values = [20, 5, 4, 0, 25];
  const view = mount(t, { disk: (n) => disk(values[n - 1]) });
  for (const [i, free] of values.entries()) {
    if (i) view.refresh();
    await flush();
    const card = view.card("录制磁盘空间");
    const pct = 100 - free / 2;
    assert.equal(byClass("disk-space-error")(card), pct > 98);
    assert.equal(byClass("disk-space-warning")(card), pct > 90 && pct <= 98);
    assert.equal(Boolean(find(card, byClass("disk-icon-warning"))), free < 5);
    assert.equal(textOf(card).includes("空间不足"), free < 5);
    assert.equal(textOf(card).includes("使用率偏高"), free >= 5 && pct > 90);
    assert.ok(textOf(card).includes(pct.toFixed(1) + "%"));
  }
});

test("dashboard invalid replies never replace valid samples or leak unrenderable values", async (t) => {
  const invalidStats = [
    null, {}, { recorderNum: -1 }, { recordingNum: 1.2 }, { startTime: Infinity },
    { videoTotalDuaration: -1 }, { videoTotalDuaration: Number.MAX_VALUE },
  ];
  const invalidDisk = [
    null, { free: "3" }, { free: -1 }, { free: NaN }, { usedPercentage: -1 },
    { usedPercentage: Infinity }, { usedPercentage: 101 },
  ];
  function responses(valid, invalid) {
    return (n) => {
      const patch = invalid[n - 2];
      if (n === 1 || n > invalid.length + 1) return valid;
      return patch === null || !Object.keys(patch).length ? patch : { ...valid, ...patch };
    };
  }
  const view = mount(t, {
    stats: responses(stats(), invalidStats),
    disk: responses(disk(), invalidDisk),
  });
  await flush();
  for (let i = 0; i < invalidStats.length; i++) {
    view.refresh();
    await flush();
    assert.equal(view.value("主播总数"), "7");
    assert.equal(view.value("录制磁盘空间"), "剩余 4.00GB");
    assert.match(view.text(), /基础统计刷新失败.*磁盘空间刷新失败/);
    assert.doesNotMatch(view.text(), /Infinity|NaN/);
  }
  view.refresh();
  await flush();
  assert.doesNotMatch(view.text(), /失败|上次数据/);
});

test("dashboard old failures cannot release a newer pending read or overwrite the disk", async (t) => {
  const earlier = Promise.withResolvers();
  const newer = Promise.withResolvers();
  const oldDisk = Promise.withResolvers();
  const view = mount(t, {
    stats: (n) => n === 1 ? earlier.promise : newer.promise,
    disk: (n) => n === 1 ? oldDisk.promise : disk(15),
  });
  await flush();
  await view.activate(false);
  await view.activate(true);
  await flush();
  earlier.reject(Error("fixture diagnostic"));
  oldDisk.resolve(disk(0));
  await flush();
  assert.match(view.text(), /基础统计加载中/);
  assert.doesNotMatch(view.text(), /失败|空间不足/);
  assert.equal(view.value("录制磁盘空间"), "剩余 15.00GB");
  view.refresh();
  assert.equal(view.calls.stats, 2);
  newer.resolve(stats(16));
  await flush();
  assert.equal(view.value("主播总数"), "16");
  assert.equal(view.logs(), 0);
});

test("stats uptime is current on reactivation before the first tick", async (t) => {
  const view = mount(t);
  await flush();
  await view.activate(false);
  await view.advance(86_400_000);
  await view.activate(true);
  await flush();
  assert.equal(view.value("软件运行时长"), "1天1小时1分钟1秒");
  await view.advance(1000);
  assert.equal(view.value("软件运行时长"), "1天1小时1分钟2秒");
});

test("disk can fail synchronously, reject a retry and recover while statistics hang", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, {
    stats: () => pending.promise,
    disk: (n) => {
      if (n === 1) throw Error("fixture diagnostic");
      return n === 2 ? reject() : disk(0);
    },
  });
  await flush();
  const button = view.button("刷新磁盘空间");
  button.props.onClick();
  await flush();
  assert.ok(button === view.button("刷新磁盘空间"));
  assert.equal(button.props["aria-disabled"], false);
  assert.match(view.text(), /基础统计加载中.*磁盘空间加载失败/);
  button.props.onClick();
  await flush();
  assert.equal(view.value("录制磁盘空间"), "剩余 0.00GB");
  assert.deepEqual(view.calls, { stats: 1, disk: 3, streamers: 1, board: 1 });
  pending.resolve(stats());
  await flush();
  assert.doesNotMatch(view.text(), /失败|fixture diagnostic/);
  assert.equal(view.logs(), 0);
});

test("stats and task counts update independently of a slow disk read", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { stats: (n) => stats(n), disk: () => pending.promise });
  await flush();
  view.queue.runningTaskNum = 0;
  view.refresh();
  await flush();
  assert.equal(view.value("正在运行的任务"), "0");
  assert.equal(view.value("主播总数"), "2");
  assert.equal(view.calls.disk, 1);
  assert.match(view.text(), /磁盘空间加载中/);
  pending.resolve(disk(8));
  await flush();
  assert.equal(view.value("录制磁盘空间"), "剩余 8.00GB");
});

test("dashboard clock ticks neither reload readings nor scan unrelated response fields", async (t) => {
  let unused = 0;
  let reads = 0;
  const extra = { enumerable: true, get() { unused++; return null; } };
  const data = Object.defineProperty(stats(), "unused", extra);
  const space = Object.defineProperty(disk(), "unused", extra);
  Object.defineProperty(space, "free", { get() { reads++; return 4; } });
  const view = mount(t, { stats: () => Object.freeze(data), disk: () => Object.freeze(space) });
  await flush();
  for (let i = 0; i < 60; i++) await view.advance(1000);
  assert.equal(view.value("软件运行时长"), "1小时2分钟1秒");
  assert.equal(unused, 0);
  assert.equal(reads, 1);
  assert.deepEqual(view.calls, { stats: 1, disk: 1, streamers: 1, board: 1 });
  t.diagnostic("60 clock ticks, 1 disk value read, 0 unused field reads");
});

const taskLabel = "正在运行的任务";

test("task stream accepts zero and updates the shared count independently", async (t) => {
  const source = taskSource();
  const view = mount(t, { stream: () => source });
  await flush();
  source.send('{"num":0}');
  await Vue.nextTick();
  assert.equal(view.value(taskLabel), "0");
  source.send('{"num":12}');
  await Vue.nextTick();
  assert.equal(view.value(taskLabel), "12");
  assert.deepEqual(view.writes, [0, 12]);
  await view.activate(false);
  assert.equal(source.closes, 1);
});

test("task stream closes a late connection after deactivation", async (t) => {
  const pending = Promise.withResolvers();
  const source = taskSource();
  const view = mount(t, { stream: () => pending.promise });
  await view.activate(false);
  pending.resolve(source);
  await flush();
  assert.equal(source.closes, 1);
  source.send('{"num":32}');
  assert.deepEqual(view.writes, []);
});

test("task stream reverse completion cannot replace the newer subscription", async (t) => {
  const pending = Promise.withResolvers();
  const old = taskSource();
  const current = taskSource();
  const view = mount(t, { stream: (n) => n === 1 ? pending.promise : current });
  await view.activate(false);
  await view.activate(true);
  await flush();
  current.send('{"num":8}');
  pending.resolve(old);
  await flush();
  old.send('{"num":1}');
  await Vue.nextTick();
  assert.equal(view.value(taskLabel), "8");
  assert.equal(old.closes, 1);
  assert.equal(current.closes, 0);
  current.send('{"num":9}');
  assert.deepEqual(view.writes, [8, 9]);
  await view.activate(false);
  assert.equal(current.closes, 1);
});

test("task stream ignores queued callbacks even after the source was closed", async (t) => {
  const source = taskSource();
  const view = mount(t, { stream: () => source });
  await flush();
  const late = source.onmessage;
  await view.activate(false);
  late({ data: '{"num":19}' });
  assert.equal(view.queue.runningTaskNum, 3);
  assert.equal(source.onmessage, null);
});

test("task stream rejects invalid messages and recovers on the same connection", async (t) => {
  const source = taskSource();
  const view = mount(t, { stream: () => source });
  await flush();
  source.send('{"num":4}');
  for (const data of ["fixture diagnostic", "", "null", "{}", '{"num":-1}', '{"num":1.5}',
    '{"num":"7"}', '{"num":true}', '{"num":null}', '{"num":1e999}', '{"num":9007199254740992}']) {
    assert.doesNotThrow(() => source.send(data));
    await Vue.nextTick();
    assert.equal(view.value(taskLabel), "4");
    assert.match(textOf(view.card(taskLabel)), /异常/);
    assert.doesNotMatch(view.text(), /fixture diagnostic/);
  }
  source.send('{"num":0}');
  await Vue.nextTick();
  assert.doesNotMatch(textOf(view.card(taskLabel)), /异常/);
  assert.deepEqual(view.writes, [4, 0]);
  assert.equal(view.logs(), 0);
  assert.equal(view.connections(), 1);
});

test("task stream creation rejection is contained and other readings stay available", async (t) => {
  const view = mount(t, { stream: reject });
  await flush();
  assert.equal(view.value("主播总数"), "7");
  assert.equal(view.value("录制磁盘空间"), "剩余 4.00GB");
  assert.match(view.text(), /任务数.*连接失败/);
  assert.doesNotMatch(view.text(), /fixture diagnostic/);
  assert.ok(view.button("重新连接任务数"));
  assert.equal(view.logs(), 0);
});

const taskHint = (view) => find(view.card(taskLabel), byClass("task-status"));
const reconnect = (view) => view.button("重新连接任务数");

test("task stream repeated page refreshes reuse pending and healthy connections", async (t) => {
  const pending = Promise.withResolvers();
  const source = taskSource();
  const view = mount(t, { stream: () => pending.promise });
  view.refresh();
  view.refresh();
  await flush();
  assert.equal(view.connections(), 1);
  assert.match(textOf(taskHint(view)), /连接中.*未确认/);
  pending.resolve(source);
  await flush();
  assert.match(textOf(taskHint(view)), /等待.*更新/);
  view.refresh();
  await flush();
  source.send('{"num":8}');
  await Vue.nextTick();
  assert.equal(view.connections(), 1);
  assert.equal(view.value(taskLabel), "8");
  assert.equal(textOf(taskHint(view)), "");
  assert.equal(source.closes, 0);
});

test("task stream transient errors use native reconnect and wait for fresh data", async (t) => {
  const source = taskSource();
  const view = mount(t, { stream: () => source });
  await flush();
  source.send('{"num":7}');
  source.fail(0);
  await Vue.nextTick();
  const status = taskHint(view);
  assert.equal(status.props.role, "status");
  assert.equal(status.props["aria-atomic"], "true");
  assert.match(textOf(status), /自动重连.*未确认/);
  source.fail(0);
  source.send('{"num":23}');
  view.refresh();
  await flush();
  assert.ok(status === taskHint(view));
  assert.equal(view.value(taskLabel), "7");
  assert.equal(reconnect(view), undefined);
  assert.equal(source.closes, 0);
  assert.equal(view.connections(), 1);
  source.readyState = 1;
  source.onopen();
  await Vue.nextTick();
  assert.match(textOf(status), /等待.*更新/);
  source.send('{"num":0}');
  await Vue.nextTick();
  assert.equal(textOf(status), "");
  assert.deepEqual(view.writes, [7, 0]);
});

test("task stream terminal error offers an isolated keyboard retry with stable focus", async (t) => {
  const first = taskSource();
  const next = taskSource();
  const pending = Promise.withResolvers();
  const view = mount(t, { isWeb: false, stream: (n) => n === 1 ? first : pending.promise });
  await flush();
  first.send('{"num":8}');
  const oldMessage = first.onmessage;
  const oldError = first.onerror;
  first.fail(2);
  await Vue.nextTick();
  assert.equal(view.value(taskLabel), "8");
  assert.match(textOf(taskHint(view)), /连接失败.*未确认/);
  assert.equal(first.closes, 1);
  assert.ok(!first.onmessage && !first.onerror && !first.onopen);
  const button = reconnect(view);
  assert.equal(button.tag, "button");
  assert.equal(button.props.type, "button");
  button.props.onFocus();
  let stopped = 0;
  const click = () => button.props.onClick({ stopPropagation() { stopped++; } });
  const retry = click();
  await click();
  await Vue.nextTick();
  assert.equal(stopped, 2);
  assert.equal(button.props["aria-busy"], true);
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(view.connections(), 2);
  pending.resolve(next);
  await retry;
  next.send('{"num":2}');
  oldMessage({ data: '{"num":9}' });
  oldError({});
  await Vue.nextTick();
  assert.equal(view.value(taskLabel), "2");
  assert.ok(button === reconnect(view));
  assert.equal(button.props["aria-busy"], false);
  assert.match(textOf(taskHint(view)), /已更新/);
  await click();
  assert.equal(view.connections(), 2);
  assert.deepEqual(view.calls, { stats: 1, disk: 1, streamers: 1, board: 1 });
  button.props.onBlur();
  await Vue.nextTick();
  assert.equal(reconnect(view), undefined);
  assert.equal(textOf(taskHint(view)), "");
});

test("task stream retries a synchronous creation failure and a closed return value", async (t) => {
  const closed = taskSource();
  closed.readyState = 2;
  const current = taskSource();
  const view = mount(t, { stream(n) {
    if (n === 1) throw Error("fixture diagnostic");
    return n === 2 ? closed : current;
  } });
  await flush();
  assert.ok(reconnect(view));
  await reconnect(view).props.onClick({ stopPropagation() {} });
  await Vue.nextTick();
  assert.equal(closed.closes, 1);
  assert.ok(reconnect(view));
  assert.doesNotMatch(view.text(), /fixture diagnostic/);
  view.refresh();
  await flush();
  current.send('{"num":11}');
  await Vue.nextTick();
  assert.equal(view.value(taskLabel), "11");
  assert.equal(reconnect(view), undefined);
  assert.equal(view.connections(), 3);
  assert.equal(view.logs(), 0);
});

test("task stream old rejection cannot release a new in-flight connection", async (t) => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const view = mount(t, { stream: (n) => n === 1 ? first.promise : second.promise });
  await view.activate(false);
  await view.activate(true);
  first.reject(Error("fixture diagnostic"));
  await flush();
  view.refresh();
  await flush();
  assert.equal(view.connections(), 2);
  assert.match(textOf(taskHint(view)), /连接中/);
  assert.equal(reconnect(view), undefined);
  const current = taskSource();
  second.resolve(current);
  await flush();
  current.send('{"num":6}');
  await Vue.nextTick();
  assert.equal(view.value(taskLabel), "6");
});

test("task stream unmount releases an established source exactly once", async (t) => {
  const source = taskSource();
  const view = mount(t, { stream: () => source });
  await flush();
  const queued = source.onmessage;
  view.unmount();
  queued({ data: '{"num":2}' });
  assert.equal(source.closes, 1);
  assert.equal(source.onmessage, null);
  assert.equal(source.onerror, null);
  assert.equal(source.onopen, null);
  assert.deepEqual(view.writes, []);
});

test("task stream unmount during retry closes the late connection without attaching", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { stream: (n) => n === 1 ? reject() : pending.promise });
  await flush();
  const retry = reconnect(view).props.onClick({ stopPropagation() {} });
  view.unmount();
  const source = taskSource();
  pending.resolve(source);
  await retry;
  assert.equal(source.closes, 1);
  assert.equal(source.onmessage, null);
  assert.deepEqual(view.writes, []);
});

test("task stream repeated counts do not write again or reload other data", async (t) => {
  const source = taskSource();
  const view = mount(t, { stream: () => source });
  await flush();
  for (let i = 0; i < 60; i++) {
    source.send('{"num":10}');
    await view.advance(1000);
  }
  source.send('{"num":9007199254740991}');
  await Vue.nextTick();
  assert.deepEqual(view.writes, [10, Number.MAX_SAFE_INTEGER]);
  assert.equal(view.value(taskLabel), String(Number.MAX_SAFE_INTEGER));
  assert.equal(view.connections(), 1);
  assert.deepEqual(view.calls, { stats: 1, disk: 1, streamers: 1, board: 1 });
});

test("task stream ignores a queued event from an already closed transport", async (t) => {
  const source = taskSource();
  const view = mount(t, { stream: () => source });
  await flush();
  source.readyState = 2;
  source.send('{"num":17}');
  await Vue.nextTick();
  assert.deepEqual(view.writes, []);
  assert.ok(reconnect(view));
});

test("task stream refresh replaces a silently closed source and detaches its callbacks", async (t) => {
  const first = taskSource();
  const second = taskSource();
  const view = mount(t, { stream: (n) => n === 1 ? first : second });
  await flush();
  const queuedOpen = first.onopen;
  const queuedError = first.onerror;
  first.readyState = 2;
  view.refresh();
  view.refresh();
  await flush();
  second.send('{"num":6}');
  queuedOpen();
  queuedError();
  await Vue.nextTick();
  assert.equal(view.connections(), 2);
  assert.equal(first.closes, 1);
  assert.equal(first.onmessage, null);
  assert.equal(second.closes, 0);
  assert.equal(view.value(taskLabel), "6");
  assert.equal(textOf(taskHint(view)), "");
});
