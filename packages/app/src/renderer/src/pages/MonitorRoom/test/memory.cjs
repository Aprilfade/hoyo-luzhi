// From the workspace root: node --expose-gc <file> normal|blocked [hours] [shift]
// Use "paced" alone for two consecutive batches on the real monotonic clock (~105 s).
// Use "recycle [hours]" to refresh four players hourly while three reloads stay pending.
// Use "recovery" to replace four of nine ready players still waiting for playback, then leave.
// Use "destroy" to lose four instances while their wrappers stay mounted, then retry.
// Use "tiles" to repeat recovery with nine identical room names and track retired actions.
// Use "entry" to visit the drawer from each failed tile before recovering it.
// Use "focus" to remove each opener during recovery while the drawer remains open.
// Use "closing" to cancel repeated desktop close requests during one blocked save.
// Use "lookup" to leave with four live checks and four stream requests still pending.
// Use "saving" to reopen the same component while one layout write stays pending.
// Use "edits" or "title" to check queued audio or title-bar changes and release after leaving.
// Use "retries" to retire failed list and save actions, then leave both retries pending.
// Use "manager" to retire same-name drawer actions across list replacements.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { getHeapSpaceStatistics } = require("node:v8");
const ts = require("typescript");
const vue = require("vue");
const { compileScript, parse } = require("vue/compiler-sfc");
const { setImmediate: turn, setTimeout: delay } = require("node:timers/promises");

const mode = process.argv[2];
const paced = mode === "paced";
const recycle = mode === "recycle";
const focus = mode === "focus";
const entry = mode === "entry" || focus;
const tiles = mode === "tiles" || entry;
const selfDestroy = mode === "destroy";
const recovery = mode === "recovery" || tiles || selfDestroy;
const closing = mode === "closing";
const lookup = mode === "lookup";
const saving = mode === "saving";
const retries = mode === "retries";
const manager = mode === "manager";
const title = mode === "title";
const edits = mode === "edits" || title;
const trackSaves = saving || edits;
const checkLifecycle = recovery || closing || lookup || trackSaves || retries || manager;
const trackPlayers = recycle || checkLifecycle;
const hours = Number(process.argv[3] ?? 1);
const shift = process.argv[4] === "shift";
if (paced || checkLifecycle) assert.equal(process.argv.length, 3);
else assert(["normal", "blocked", "recycle"].includes(mode));
assert(Number.isInteger(hours) && hours >= 1 && hours <= 24);
assert(process.argv[4] === undefined || (shift && hours === 1 && !recycle));
assert.equal(typeof global.gc, "function", "run with --expose-gc");
const started = performance.now();
const epoch = Date.now();
let elapsed = 0;
let offset = 0;
// Change only the compiled fixture's clocks. Keep the runner's elapsed time independent.
const monotonic = { now: () => elapsed };
const wall = { now: () => (paced ? Date.now() : epoch + elapsed) + offset };
const read = (name) => fs.readFileSync(path.join(__dirname, "..", name), "utf8");
const rooms = Array.from({ length: 9 }, (_, index) => ({
  id: String(index), channelId: String(index), size: "1x1",
  remarks: tiles ? "同名" : undefined,
}));
const stats = rooms.map(() => ({
  buffer: [], peak: 0, emitted: 0, loads: 0, failures: 0, active: 0, maxActive: 0,
  expectedText: undefined,
}));
let blocked = false;
let resume;
const gate = new Promise((resolve) => {
  resume = resolve;
});
let errors = 0;
let wrongMessages = 0;
let players = 0;
const playerRefs = [];
const refresh = [];
const retryButtons = [];
const retiredRetries = [];
const drawerTriggers = [];
let drawerOpen = false;
const retryNames = [];
let failLookup = recovery;

// The mock keeps only the current batch. A successful reload clears it.
function plugin(index) {
  const s = stats[index];
  return {
    option: { visible: true },
    emit(item) {
      // A duplicate or an old message can hide a missing one in the totals.
      if (item.text !== s.expectedText) wrongMessages++;
      s.expectedText = undefined;
      s.emitted++;
      s.buffer.push(item);
      s.peak = Math.max(s.peak, s.buffer.length);
    },
    async load() {
      s.loads++;
      s.maxActive = Math.max(s.maxActive, ++s.active);
      try {
        if (paced && index === 0 && s.loads === 2) {
          s.retryMs = performance.now() - s.failedAt;
        }
        if ((blocked || recycle) && index < 3) await gate;
        if ((paced && index === 0 && s.loads === 1) || (blocked && index >= 3 && index < 6)) {
          if (paced) s.failedAt = performance.now();
          s.failures++;
          throw new Error("synthetic reload failure");
        }
        s.buffer.length = 0;
      } finally {
        s.active--;
      }
    },
  };
}

const player = {
  props: ["option"],
  emits: ["ready", "error"],
  setup(props, { emit }) {
    const index = Number(props.option.url);
    vue.onMounted(() => {
      players++;
      const instance = {
        controls: {
          update({ click }) {
            if (trackPlayers) refresh[index] = click;
          },
        },
        on(name, listener) {
          if (recovery || closing) this[name] = listener;
        },
        artplayerPluginDanmuku: plugin(index),
      };
      if (trackPlayers) playerRefs[index] = new WeakRef(instance);
      emit("ready", instance);
    });
    vue.onBeforeUnmount(() => {
      players--;
      if (trackPlayers) refresh[index] = undefined;
      stats[index].buffer.length = 0;
    });
    return () => null;
  },
};
const actions = new Map();
let writes = 0;
const savedMutes = [];
const savedTitles = [];
let completed = 0;
const cancellations = 24;
function captureButton(_, { attrs, slots }) {
  const label = attrs["aria-label"] ?? slots.default?.()[0]?.children?.trim?.();
  if (label && attrs.onClick) actions.set(label, attrs.onClick);
  return null;
}
const modules = {
  vue: {
    ...vue,
    resolveComponent: (name) =>
      (closing || trackSaves || retries || manager) && name === "n-button" ? captureButton : name,
  },
  "naive-ui": { useMessage: () => ({ info() {}, error() { errors++; } }) },
  "@vicons/ionicons5": {},
  "../Tools/pages/Recorder/data": { platformOptions: [] },
  "@renderer/components/Artplayer/Index.vue": { default: player },
  "@renderer/apis/monitorRoom": {
    getMonitorRoomLayout: async () => (entry ? { rooms, manageButtonVisible: false } : { rooms }),
    saveMonitorRoomLayout: async (layout) => {
      if (!closing && !trackSaves) errors++;
      else {
        writes++;
        if (trackSaves) savedMutes.push(layout.rooms[0].muted);
        if (title) savedTitles.push(layout.hideTitleBar);
        await gate;
      }
    },
  },
  "@renderer/apis": { recoderApi: {
    infoList: async () => ({ data: rooms, pagination: { total: rooms.length } }),
    getLiveInfo: async () => {
      if (failLookup) throw new Error("synthetic interruption");
      return [{ living: true }];
    },
    getStreamUrl: async (id) => ({ url: id }),
  } },
};

// A page proxy can disappear while an async setup closure still owns the room state.
const stateRefs = [];
const pendingLookups = [];
if (lookup || trackSaves || retries || manager || entry || selfDestroy) {
  for (const name of ["reactive", "shallowReactive"]) {
    modules.vue[name] = (target) => {
      stateRefs.push(new WeakRef(target));
      return vue[name](target);
    };
  }
}

// Track the page's pending saves without retaining the keys or their layouts in the fixture.
const saveRefs = [];
class SaveTrackingMap extends Map {
  set(key, value) {
    if (Array.isArray(key?.layout?.rooms) && !this.has(key)) saveRefs.push(new WeakRef(key));
    return super.set(key, value);
  }
}

function load(source, mapConstructor = Map) {
  const exports = {};
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  new Function("require", "exports", "performance", "Date", "Map", outputText)((name) => {
    assert(Object.hasOwn(modules, name), "unexpected import");
    return modules[name];
  }, exports, paced ? performance : monotonic, wall, mapConstructor);
  return exports;
}

// Compile once so every visit shares the real page module and its pending writes.
const { FakeSocket } = load(read("test/fakeSocket.ts"));
global.WebSocket = FakeSocket;
modules["@renderer/apis/common"] = {};
function loadPage() {
  for (const file of ["grid", "audio", "danmaSocket"]) {
    modules["./" + file] = load(read(file + ".ts"));
  }
  const { descriptor, errors: parseErrors } = parse(read("Index.vue"), { filename: "Index.vue" });
  assert.deepEqual(parseErrors, []);
  const script = compileScript(descriptor, { id: "monitor", inlineTemplate: true });
  return load(script.content, edits ? SaveTrackingMap : Map).default;
}
const pageComponent = loadPage();

// No DOM, call histories, or media. Vue still mounts the actual page and its children.
function mount() {
  const ws = new FakeSocket();
  modules["@renderer/apis/common"].getMonitorDanmaSocket = async () => ws;
  const renderer = vue.createRenderer({
    createElement: (tag) => (entry || title ? { tag } : {}),
    createText: () => ({}), createComment: () => ({}),
    setElementText() {}, setText() {}, insert() {}, remove() {},
    patchProp(el, key, _, value) {
      if (title && el.tag === "n-switch" && key === "onUpdate:value") actions.set("title", value);
      if ((retries || entry) && key === "onUpdate:show") actions.set("drawer", value);
      if (entry && el.tag === "n-drawer" && key === "show") drawerOpen = value;
      if (entry && el.tag === "button" && key === "onClick" && value) {
        drawerTriggers.push(new WeakRef(value));
      }
      if (!recovery) return;
      if (key === "aria-label" && value?.startsWith("重试播放 ")) {
        el.label = value;
        retryButtons.push(el);
      }
      if (key === "onClick") el.click = value;
    },
    parentNode: () => null, nextSibling: () => null,
  });
  const app = renderer.createApp(pageComponent);
  app.config.errorHandler = () => { errors++; };
  const page = app.mount({});
  return { ws, app, pageRef: trackPlayers && new WeakRef(page) };
}

const mib = (bytes) => +(bytes / 1048576).toFixed(2);
const sum = (key) => stats.reduce((total, s) => total + s[key], 0);
function checkErrors() {
  assert.equal(errors, 0, "unexpected page error or layout save");
  assert.equal(wrongMessages, 0, "unexpected room, stale or duplicate comment");
}

async function sample(point, retired = [], expectedTimeouts = 0, expectedInstances = players) {
  await turn();
  global.gc();
  global.gc();
  const { heapUsed, heapTotal, external, rss } = process.memoryUsage();
  const young = getHeapSpaceStatistics().find((space) => space.space_name === "new_space");
  const retained = retired.flatMap((ref, i) => (ref.deref() ? [i] : []));
  const timeouts = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
  console.log({
    ...(trackPlayers ? { retained, players, timeouts } : {}),
    ...(checkLifecycle ? { stage: point } : paced ? { tick: point } : { minutes: point }),
    elapsedMs: Math.round(performance.now() - started), offset,
    heapMiB: mib(heapUsed), rssMiB: mib(rss), emitted: sum("emitted"),
    heapTotalMiB: mib(heapTotal), externalMiB: mib(external),
    youngMiB: young && mib(young.space_size),
    buffered: stats.reduce((sum, s) => sum + s.buffer.length, 0),
    active: sum("active"), injectedFailures: sum("failures"), errors, wrongMessages,
  });
  checkErrors();
  assert.deepEqual(retained, [], "retired objects still reachable");
  if (trackPlayers) assert.equal(timeouts, expectedTimeouts);
  if (checkLifecycle) {
    const reachable = playerRefs.filter((ref) => ref.deref());
    assert.equal(reachable.length, expectedInstances, "unexpected live player count");
  }
}

function send(ws, tick) {
  for (const { id } of rooms) {
    const text = id + "-" + tick + "-" + "x".repeat(120);
    stats[id].expectedText = text;
    ws.receive({ type: "danma", id, message: { type: "comment", text } });
  }
}

async function runPaced(ws) {
  const lane = stats[0];
  await sample(0);
  for (let tick = 1; tick <= 401; tick++) {
    await delay(260); // Keep actual input just outside the 250 ms throttle.
    if (tick === 2) offset = -60_000;
    if (tick === 202) offset = 60_000;
    if (tick === 101 || tick === 301) offset = 0;
    send(ws, tick);
    await turn();
    checkErrors();
    assert(stats.every((s) => s.peak <= 200 && s.maxActive <= 1 && !s.active));
    assert(stats.slice(1).every((s) => s.emitted === tick));
    if (tick <= 200) assert.equal(lane.emitted, tick);
    else if (lane.retryMs === undefined) {
      assert.equal(lane.emitted, 200);
      assert(performance.now() - lane.failedAt < 51_000, "overdue retry");
    } else {
      assert(lane.retryMs >= 50_000 && lane.retryMs < 51_000, "retry outside 50–51 s");
      lane.resumedAt ??= tick;
      assert.equal(lane.emitted, 201 + tick - lane.resumedAt);
    }
    if (tick % 100 === 0 || tick === 401) await sample(tick);
  }
  assert.equal(lane.failures, 1);
  assert.equal(lane.loads, 2);
  assert(lane.emitted > 200);
  assert.equal(ws.sent.length, 1);
  console.log({ retryMs: lane.retryMs, resumedAt: lane.resumedAt, skipped: 401 * 9 - sum("emitted") });
}

async function runAccelerated(ws) {
  let measured = 0;
  let warmup = 0;
  const run = async (ticks, segment = 0) => {
    const start = stats.map((s) => s.emitted);
    for (let i = 0; i < ticks; i++) {
      elapsed += 250;
      // Jump just after a batch boundary, including the start of a failed reload's cooldown.
      if (shift && segment && i === 1) offset = segment % 2 ? -60_000 : 0;
      send(ws, elapsed);
      await Promise.resolve();
      await Promise.resolve();
      checkErrors();
      for (let lane = 0; lane < stats.length; lane++) {
        const expected = blocked && lane < 6 ? 0 : i + 1;
        assert.equal(stats[lane].emitted - start[lane], expected, "delivery count for room " + lane);
      }
      if (segment) {
        measured++;
        const expected = measured * (blocked ? 3 : 9);
        assert.equal(sum("emitted") - warmup, expected, "delivery count at tick " + measured);
        assert.equal(sum("failures"), blocked ? 3 * Math.ceil(measured / 200) : 0);
        assert.equal(sum("active"), blocked ? 3 : 0);
        assert(stats.every((s) => s.peak <= 200 && s.maxActive <= 1));
      }
      if ((i + 1) % 1800 === 0) {
        await turn();
        // Stop a regressed long run before the mock itself consumes excessive memory.
        assert(stats.every((s) => s.peak < 20000), "buffer safety limit");
      }
    }
  };
  await run(400);
  await sample(0);
  warmup = sum("emitted");
  assert.equal(warmup, 400 * rooms.length);
  blocked = mode === "blocked";
  const ticks = 14400 * hours;
  for (let i = 1; i <= 8; i++) {
    await run(ticks / 8, i);
    await sample((60 * hours * i) / 8);
  }
  const frames = ticks * rooms.length;
  const emitted = sum("emitted") - warmup;
  console.log({
    mode, shift, frames, emitted, skipped: frames - emitted,
    peakPerLane: Math.max(...stats.map((s) => s.peak)),
    maxConcurrentPerLane: Math.max(...stats.map((s) => s.maxActive)),
    errors,
  });
  assert.equal(sum("active"), blocked ? 3 : 0);
  assert.equal(sum("failures"), blocked ? (3 * ticks) / 200 : 0);
  const before = stats.map((s) => s.emitted);
  blocked = false;
  resume();
  await turn();
  const recoveryTicks = 401;
  await run(recoveryTicks);
  await turn();
  assert.equal(ws.sent.length, 1);
  for (const [index, s] of stats.entries()) {
    assert.equal(s.emitted - before[index], recoveryTicks, "incomplete recovery for room " + index);
    const healthy = mode === "normal" || index >= 6;
    assert.equal(before[index], healthy ? 400 + ticks : 400);
    assert.equal(s.active, 0);
    assert.equal(s.maxActive, 1);
    assert(s.peak <= 200, "batch grew beyond 200");
  }
  checkErrors();
  const recovered = sum("emitted") - warmup - emitted;
  console.log({ recoveryFrames: recoveryTicks * rooms.length, recovered });
}

async function runRecycle(ws) {
  await sample(0);
  for (let hour = 1; hour <= hours; hour++) {
    const start = (hour - 1) * 3_600_000;
    // Fill a batch with spaced pairs. Check both sides of the throttle at each pair.
    for (let pair = 0; pair < 100; pair++) {
      for (const delta of [0, 249, 250]) {
        elapsed = start + pair * 36_000 + delta;
        send(ws, elapsed);
        await turn();
        checkErrors();
        const accepted = pair * 2 + (delta === 250 ? 2 : 1);
        for (const [i, s] of stats.entries()) {
          assert.equal(s.emitted, (hour - 1) * (i < 3 ? 200 : 201) + accepted);
          assert(s.peak <= 200);
        }
      }
    }
    // The first message of the next hour is due exactly 250 ms after this one.
    elapsed = start + 3_599_750;
    send(ws, elapsed);
    await turn();
    // The mock itself is still waiting. Only the page can release its references.
    for (const [i, s] of stats.entries()) {
      assert.equal(s.active, i < 3 ? hour : 0);
      assert.equal(s.emitted, hour * (i < 3 ? 200 : 201));
      assert(s.peak <= 200);
    }
    const retired = playerRefs.slice(0, 4);
    for (let i = 0; i < 4; i++) refresh[i]();
    await turn();
    elapsed += 250;
    assert.equal(players, 9);
    checkErrors();
    assert(retired.every((ref, i) => ref !== playerRefs[i]));
    assert.equal(ws.sentFrames.at(-1).ids.length, 9);
    await sample(hour * 60, retired);
  }
}

async function runLookup() {
  const { recoderApi } = modules["@renderer/apis"];
  const hold = (stage) =>
    new Promise((resolve, reject) => {
      pendingLookups.push({ stage, resolve, reject });
    });
  recoderApi.getLiveInfo = ([id]) =>
    Number(id) < 4 ? hold("live") : Promise.resolve([{ living: true }]);
  recoderApi.getStreamUrl = () => hold("stream");
  refresh.slice(0, 8).forEach((click) => click());
  await turn();
  assert.deepEqual(pendingLookups.map((item) => item.stage), [
    "live", "live", "live", "live", "stream", "stream", "stream", "stream",
  ]);
  assert.equal(players, 1);
  await sample("pending lookups", playerRefs.slice(0, 8), 8);
  assert(stateRefs.some((ref) => ref.deref()?.[8]?.status === "playing"));
}

async function runEdits() {
  actions.get("管理")();
  await turn();
  for (let i = 0; i < 48; i++) {
    const muted = i % 2 === 0;
    if (title) actions.get("title")(muted);
    else actions.get(muted ? "开声 0" : "静音 0")();
    await turn();
    assert.equal(playerRefs[0].deref().muted, title || !muted);
    assert.equal(writes, 1);
  }
  assert.equal(players, 9);
  assert(stateRefs.some((ref) => ref.deref()?.[0]?.status === "playing"));
  await sample(title ? "48 title changes during a slow write" : "48 edits during a slow write");
  const live = saveRefs.filter((ref) => ref.deref()).length;
  console.log({ submitted: writes, live, queued: live - writes });
  assert.equal(live, 2, "expected one active and one queued save");
  assert.deepEqual(saveRefs.map((ref) => ref.deref()?.observers.size), [1, 1]);
}

// Keep weak references only. Each list changes the visible names but keeps all nine IDs.
const managerRecords = [];
const managerClicks = [];
async function runManager() {
  const rounds = 12;
  const labels = ["上移房间", "下移房间", "刷新", "开声", "移除"];
  let reads = 0;
  const { recoderApi } = modules["@renderer/apis"];
  recoderApi.infoList = async () => {
    const remarks = "同名" + ++reads;
    const data = rooms.map(({ id, channelId }) => ({ id, channelId, remarks, providerId: "fixture" }));
    for (const room of data) managerRecords.push(new WeakRef(room));
    return { data, pagination: { total: data.length } };
  };
  actions.get("管理")();
  await turn();
  const reload = actions.get("刷新列表");
  const original = playerRefs.slice();
  for (let i = 1; i <= rounds; i++) {
    actions.clear();
    await reload();
    await turn();
    for (const { id } of rooms) {
      for (const action of labels) {
        const click = actions.get(`${action} 同名${i}（fixture · ${id}）`);
        assert.equal(typeof click, "function");
        managerClicks.push(new WeakRef(click));
      }
    }
    assert.equal(reads, i);
    assert(original.every((ref, index) => ref === playerRefs[index]));
  }

  // One previous set of row objects may survive until the next render, but no old clicks.
  const count = rooms.length;
  const retired = managerClicks.slice(0, -count * labels.length);
  const previous = managerRecords.slice(-2 * count, -count);
  await sample("lists replaced", [...retired, ...managerRecords.slice(0, -2 * count)]);
  assert(managerRecords.slice(-count).every((ref) => ref.deref()));
  assert(managerClicks.slice(-count * labels.length).every((ref) => ref.deref()));
  const previousRows = previous.filter((ref) => ref.deref()).length;
  console.log({ reads, retiredActions: retired.length, previousRows });
  actions.get(`刷新 同名${rounds}（fixture · 0）`)();
  actions.clear();
  await turn();
  assert.notEqual(original[0], playerRefs[0]);
  assert(original.slice(1).every((ref, i) => ref === playerRefs[i + 1]));
  await sample("one room replaced", [original[0], ...managerRecords.slice(0, -count)]);
}

async function runRetries() {
  const rounds = 12;
  let reads = 0;
  const attempt = async (count) => {
    if (count <= rounds) throw new Error("synthetic interruption");
    await gate;
  };
  modules["@renderer/apis"].recoderApi.infoList = async () => {
    await attempt(++reads);
    return { data: rooms, pagination: { total: rooms.length } };
  };
  modules["@renderer/apis/monitorRoom"].saveMonitorRoomLayout = () => attempt(++writes);
  actions.get("管理")();
  await turn();
  actions.get("开声 0")();
  actions.get("刷新列表")();
  actions.get("drawer")(false);
  actions.clear();
  await turn();

  const retired = [];
  function retry(label) {
    const click = actions.get(label);
    retired.push(new WeakRef(click));
    click();
    click();
  }
  for (let i = 1; i <= rounds; i++) {
    assert.equal(reads, i);
    assert.equal(writes, i);
    retry("重试列表");
    retry("重试保存");
    // The renderer also records the hidden drawer's copy of the list callback.
    actions.clear();
    await turn();
  }
  assert.equal(reads, rounds + 1);
  assert.equal(writes, rounds + 1);
  assert(!actions.has("刷新列表") && !actions.has("重试列表") && !actions.has("重试保存"));
  assert.equal(players, 9);
  assert(stateRefs.some((ref) => ref.deref()?.[0]?.status === "playing"));
  await sample("both retries pending", retired, 1);
  console.log({ reads, writes, retiredActions: retired.length });
}

async function runClosing() {
  actions.get("管理")();
  await turn();
  actions.get("开声 0")();
  const retired = [];
  for (let i = 0; i <= cancellations; i++) {
    actions.get("关闭监控室窗口")().then(() => completed++);
    await turn();
    assert.equal(completed, i);
    const cancel = actions.get("取消关窗");
    assert.equal(typeof cancel, "function");
    if (i === cancellations) break; // Leave one active close for the unmount hook.
    retired.push(new WeakRef(cancel));
    actions.delete("取消关窗");
    cancel();
    await turn();
  }
  assert.equal(writes, 1);
  return retired;
}

const retiredOpeners = [];
function openFromTile(index) {
  const target = { isConnected: true, focus() { errors++; } };
  retiredOpeners.push(new WeakRef(target));
  drawerTriggers[index].deref()({ currentTarget: target });
}

async function recoverThroughDrawer() {
  for (let i = 0; i < rooms.length; i++) {
    assert.equal(drawerTriggers.length, i + 1);
    assert.equal(drawerOpen, false);
    if (focus) openFromTile(i);
    else drawerTriggers[i].deref()();
    await turn();
    assert.equal(drawerOpen, true);
    if (focus) {
      retiredOpeners[i].deref().isConnected = false;
      retryButtons.shift().click();
      await turn();
      assert.equal(drawerOpen, true);
      await sample("opener removed during recovery", retiredOpeners, i + 1);
    }
    actions.get("drawer")(false);
    await turn();
    assert.equal(drawerOpen, false);
    if (!focus) {
      retryButtons.shift().click();
      await turn();
    }
    assert.equal(players, i + 1);
  }
  assert.equal(drawerTriggers.length, rooms.length);
  actions.clear();
  await sample("all drawer triggers retired", drawerTriggers, rooms.length);
  console.log({ retiredTriggers: drawerTriggers.length });
}

// Drop the fixture's own strong reference to the Vue app before probing the page.
async function runMounted() {
  global.window = {
    isWeb: !closing && !title, addEventListener() {}, removeEventListener() {}, close() { errors++; },
  };
  const { ws, app, pageRef } = mount();
  try {
    await turn();
    if (recovery) {
      assert.equal(players, 0);
      assert.equal(retryButtons.length, 9);
      if (tiles) {
        retryButtons.forEach((button) => {
          retryNames.push(button.label);
          retiredRetries.push(new WeakRef(button.click));
        });
      }
      failLookup = false;
      if (entry) await recoverThroughDrawer();
      else retryButtons.splice(0).forEach((button) => button.click());
      await turn();
    }
    ws.open();
    assert.equal(players, 9);
    assert.equal(ws.sentFrames[0].ids.length, 9);
    if (closing) {
      const retired = await runClosing();
      await sample("save pending", retired);
      assert.equal(players, 9);
      assert.equal(completed, cancellations);
    } else if (recovery) {
      if (tiles) {
        assert.equal(new Set(retryNames).size, 9);
        retryNames.forEach((name, i) => {
          const row = Math.floor(i / 3) + 1;
          assert.equal(name, `重试播放 第 ${row} 行第 ${(i % 3) + 1} 列，同名`);
        });
      }
      await sample("before replacement", retiredRetries, 9);
      if (tiles) console.log({ retiredRetries: retiredRetries.length });
      const retired = playerRefs.slice(0, 4);
      if (selfDestroy) {
        retired.forEach((ref, index) => {
          ref.deref().destroy();
          refresh[index] = undefined; // Release the fixture's own control reference.
        });
        await turn();
        assert.equal(players, 9);
        assert.deepEqual(ws.sentFrames.at(-1).ids, ["4", "5", "6", "7", "8"]);
        assert.equal(retryButtons.length, 4);
        await sample("four destroyed, wrappers mounted", retired, 5, 5);
        retryButtons.splice(0).forEach((button) => {
          retiredRetries.push(new WeakRef(button.click));
          button.click();
        });
      } else {
        refresh.slice(0, 4).forEach((click) => click());
      }
      await turn();
      assert.equal(players, 9);
      assert(retired.every((ref, i) => ref !== playerRefs[i]));
      assert.equal(ws.sentFrames.at(-1).ids.length, 9);
      await sample("after replacement", [...retired, ...retiredRetries], 9);
      if (entry) {
        // Leave with a trigger still on screen and the other eight players waiting.
        failLookup = true;
        refresh[0]();
        await turn();
        assert.equal(players, 8);
        assert.equal(drawerTriggers.length, 10);
        assert.equal(typeof drawerTriggers.at(-1).deref(), "function");
        assert.equal(retryButtons.length, 1);
        retryButtons.length = 0;
        await sample("one failed tile at exit", drawerTriggers.slice(0, -1), 8);
      }
    } else if (edits) await runEdits();
    else if (manager) await runManager();
    else if (retries) await runRetries();
    else if (lookup) await runLookup();
    else if (recycle) await runRecycle(ws);
    else if (paced) await runPaced(ws);
    else await runAccelerated(ws);
  } finally {
    app.unmount();
    if (retries || edits || manager || entry) actions.clear();
    if (closing) {
      actions.clear();
      await turn();
      assert.equal(completed, cancellations + 1);
      resume();
      await turn();
      assert.equal(writes, 1);
      console.log({ cancelled: cancellations, completed, writes });
    }
    assert.equal(players, 0);
    assert.equal(ws.readyState, 3);
    assert.equal(ws.onopen, null);
    assert.equal(ws.onmessage, null);
    assert.equal(ws.onclose, null);
    assert(stats.every((s) => s.buffer.length === 0));
  }
  return pageRef;
}

async function visitDuringSave(edit, muted) {
  const firstRef = stateRefs.length;
  const { ws, app, pageRef } = mount();
  try {
    await turn();
    ws.open();
    assert.equal(players, 9);
    assert.equal(playerRefs[0].deref().muted, muted, "lost the pending layout");
    assert(stateRefs.slice(firstRef).some((ref) => ref.deref()?.[0]?.status === "playing"));
    if (edit) {
      actions.get("管理")();
      await turn();
      actions.get(muted ? "开声 0" : "静音 0")();
      await turn();
      assert.equal(playerRefs[0].deref().muted, !muted);
    }
    return [pageRef, ...playerRefs];
  } finally {
    app.unmount();
    actions.clear();
    assert.equal(ws.readyState, 3);
    assert.equal(players, 0);
  }
}

async function runSaving() {
  global.window = {
    isWeb: false, addEventListener() {}, removeEventListener() {}, close() { errors++; },
  };
  const retired = [];
  let muted = true;
  // Alternate edits with read-only visits that must still inherit the uncommitted layout.
  for (let i = 0; i < 8; i++) {
    const edit = i % 2 === 0;
    retired.push(...(await visitDuringSave(edit, muted)));
    if (edit) muted = !muted;
    assert.equal(writes, 1);
  }
  await sample("save still pending");
  const retained = stateRefs.filter((ref) => ref.deref()).length;
  const views = retired.filter((ref) => ref.deref()).length;
  console.log({ stores: stateRefs.length, retained, views, writes });
  resume();
  await turn();
  assert.deepEqual(savedMutes, [false, true]);
  await sample("save drained", [...stateRefs, ...retired]);
  assert.equal(views, 0);
  assert.equal(retained, 0, "room state retained while saving");
}

async function main() {
  if (saving) return runSaving();
  const pageRef = await runMounted();
  await sample("after unmount", trackPlayers ? playerRefs : []);
  if (trackPlayers) assert(!pageRef.deref(), "unmounted page still reachable");
  if (selfDestroy) {
    assert(stateRefs.length > 0);
    await sample("destroyed room state released", stateRefs);
    console.log({ stores: stateRefs.length, retiredActions: retiredRetries.length });
  }
  if (entry) {
    assert(stateRefs.length > 0);
    await sample("drawer and room state released", [...drawerTriggers, ...stateRefs, ...retiredOpeners]);
    console.log({ stores: stateRefs.length });
  }
  if (manager) {
    await sample("drawer released", [...managerRecords, ...managerClicks, ...stateRefs]);
    console.log({ records: managerRecords.length, clicks: managerClicks.length, stores: stateRefs.length });
  }
  if (edits) {
    await sample("edits pending after unmount", stateRefs);
    assert.deepEqual(saveRefs.map((ref) => ref.deref()?.observers.size), [0, 0]);
    assert.equal(writes, 1);
    resume();
    await sample("edits drained", [...saveRefs, ...stateRefs]);
    if (title) assert.deepEqual(savedTitles, [true, false]);
    assert.deepEqual(savedMutes, title ? [true, true] : [false, true]);
    console.log({ writes, stores: stateRefs.length });
  }
  if (retries) {
    await sample("both still pending after unmount", stateRefs);
    console.log({ stores: stateRefs.length, writes });
    resume();
    await sample("both retries drained", stateRefs);
  }
  if (lookup) {
    const retained = stateRefs.filter((ref) => ref.deref()).length;
    console.log({ pending: pendingLookups.length, stores: stateRefs.length, retained });
    assert.equal(pendingLookups.length, 8);
    assert.equal(retained, 0, "room state retained by pending lookups");
    pendingLookups.splice(0).forEach(({ stage, resolve, reject }, i) => {
      if (i % 2) reject(new Error("late failure"));
      else resolve(stage === "live" ? [{ living: true }] : { url: "old" });
    });
    await sample("late outcomes", stateRefs);
    assert.equal(pendingLookups.length, 0);
  }
  if (recycle) {
    resume();
    await turn();
    assert.equal(sum("active"), 0);
    assert.equal(sum("emitted"), hours * (3 * 200 + 6 * 201));
  }
  checkErrors();
  console.log("recovery and unmount OK", { players, errors, wrongMessages });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
