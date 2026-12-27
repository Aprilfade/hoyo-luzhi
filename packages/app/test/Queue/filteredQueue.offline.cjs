// From the workspace root, run with node --test --test-concurrency=1 packages/app/test/Queue/filteredQueue.offline.cjs
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { setImmediate: flush } = require("node:timers/promises");
const ts = require("typescript");
const Vue = require("vue");
const { parse, compileScript } = require("vue/compiler-sfc");

// Compile the actual SFCs once. Only the explicit in-memory modules below are available to them.
function compile(filename) {
  const path = resolve(__dirname, "../../src/renderer/src/pages/Queue", filename);
  const source = readFileSync(path, "utf8");
  const { descriptor, errors } = parse(source, { filename });
  assert.equal(errors.length, 0);
  const script = compileScript(descriptor, { id: "queue", inlineTemplate: true });
  const result = ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: true,
  });
  assert.equal(result.diagnostics.length, 0);
  const factory = new Function(
    "require",
    "exports",
    "window",
    "useNotification",
    "setInterval",
    "clearInterval",
    "const { ref, computed, watch, onActivated, onDeactivated } = require('vue');\n" + result.outputText,
  );
  return (modules, notice, isWeb, clock = {}) => {
    const output = {};
    function load(id) {
      assert.ok(Object.hasOwn(modules, id), "Unexpected module in queue fixture");
      return modules[id];
    }
    factory(load, output, { isWeb }, () => notice, clock.start, clock.stop);
    return output.default;
  };
}

const loadItem = compile("components/item.vue");
const loadQueue = compile("index.vue");

// Vue drives real component updates and keyed moves. No browser, timers or network are needed.
function element(tag, text = "") {
  return { tag, text, props: {}, children: [] };
}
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
function findAll(node, match) {
  return [...(match(node) ? [node] : []), ...node.children.flatMap((child) => findAll(child, match))];
}

function mountQueue(t, tasks, options = {}) {
  const { type = "", isWeb = true, restart, refresh, cancel, confirm } = options;
  const store = Vue.reactive({
    queue: tasks,
    params: { type },
    getQuenu: refresh ?? (async () => {}),
  });
  const notices = [];
  const notice = {};
  for (const level of ["error", "warning", "success"]) {
    notice[level] = (message) => notices.push({ level, message });
  }
  const modules = {
    vue: Vue,
    "@renderer/stores": { useQueueStore: () => store },
    "@renderer/hooks": { useConfirm: () => ({ warning: confirm }) },
    "@renderer/apis": {
      taskApi: {
        start: options.start,
        resume: options.resume,
        restart,
        cancel,
        pause: options.pause,
        interrupt: options.interrupt,
        removeFile: options.removeFile,
        removeRecord: options.removeRecord,
        removeBatch: options.removeBatch,
      },
    },
    // Keep the old grouping path runnable against the same synthetic JSON tasks.
    "@renderer/utils": {
      deepRaw: (tasks) => JSON.parse(JSON.stringify(tasks)),
      formatSeconds: (seconds) => String(seconds),
    },
    "@renderer/utils/fileSystem": {},
    "@renderer/components/showInput": {},
    "@vicons/ionicons5": new Proxy({}, { get: () => () => null }),
    "@vicons/material": {
      FolderOpenOutlined: () => null,
      FileOpenOutlined: () => null,
      LiveTvOutlined: () => null,
    },
    "@biliLive-tools/shared/enum.js": {
      TaskType: { bili: "bili", biliUpload: "part", ffmpeg: "ffmpeg" },
    },
  };
  modules["./components/item.vue"] = { __esModule: true, default: loadItem(modules, notice, isWeb) };
  // Opt in to a real KeepAlive lifecycle, with callbacks driven only by the test.
  const active = Vue.ref(true);
  const intervals = new Map();
  let serial = 0;
  const page = loadQueue(modules, notice, isWeb, {
    start(callback, ms) {
      intervals.set(++serial, { callback, ms });
      return serial;
    },
    stop(id) {
      intervals.delete(id);
    },
  });
  const cachedPage = {
    setup: () => () =>
      Vue.h(Vue.KeepAlive, null, {
        default: () => (active.value ? Vue.h(page) : null),
      }),
  };
  const app = renderer.createApp(options.live ? cachedPage : page);
  for (const tag of ["select", "checkbox-group", "checkbox", "button", "icon", "progress", "empty"]) {
    app.component("n-" + tag, {
      setup: (_, { slots }) => () => Vue.h("n-" + tag, slots.default?.()),
    });
  }
  const root = element("root");
  app.mount(root);
  t.after(() => {
    app.unmount();
    assert.equal(intervals.size, 0);
  });
  const all = (match) => findAll(root, match);
  return {
    store,
    notices,
    all,
    intervals: () => Array.from(intervals.values(), (item) => item.ms),
    async tick() {
      for (const { callback } of intervals.values()) callback();
      await flush();
    },
    async activate(enabled) {
      active.value = enabled;
      await Vue.nextTick();
    },
    liveStatus: () => all((n) => n.props.class === "queue-read-status")[0],
    names: () => all((n) => n.props.class === "name").map((n) => n.text),
    empty: () => all((n) => n.tag === "n-empty")[0]?.props.description,
    retry: (index = 0) => all((n) => n.props.class === "retry-button")[index],
    launch: (index = 0) => all((n) => n.props.class === "start-button")[index],
    launchStatus: () => all((n) => n.props.class === "start-status")[0],
    killStatus: () => all((n) => n.props.class === "kill-status")[0],
    retryStatus: () => all((n) => n.props.class === "retry-status")[0],
    pause: () => all((n) => n.tag === "n-button" && n.props.type === "primary")[0],
    cancel: () => all((n) => n.tag === "n-button" && n.props.type === "error")[0],
    feedback: () => all((n) => n.props.class === "batch-status")[0],
    refresh: () => all((n) => n.tag === "button" && n.text.trim() === "刷新队列")[0],
    clear: () => all((n) => n.tag === "n-button" && n.props.type === "warning")[0],
    itemPause: (index = 0) =>
      all((n) => n.tag === "button" && n.props["aria-label"]?.includes("\u6682\u505c"))[index],
    kill: (index = 0) =>
      all((n) => n.tag === "button" && n.props["aria-label"]?.includes("中止"))[index],
    removeFile: (index = 0) => all((n) => n.props.class === "remove-file")[index],
    record: (index = 0) => all((n) => n.props.title === "删除记录")[index],
    recordStatus: () => all((n) => n.props.class === "record-status")[0],
    async filter(...statuses) {
      all((n) => n.tag === "n-checkbox-group")[0].props["onUpdate:value"](statuses);
      await Vue.nextTick();
    },
  };
}

test("individual pause rejection is contained and reported", async (t) => {
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["pause"] }], {
    pause: async () => {
      throw Error("fixture diagnostic");
    },
  });
  const control = view.itemPause();
  assert.ok(control, "running task should expose a pause control");
  control.props.onClick();
  await flush();
  await Vue.nextTick();
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].level, "error");
  assert.equal(control.props.disabled, false);
  assert.match(view.notices[0].message.title, /暂停/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic/);
});

test("individual pause is a keyboard control and waits for one refresh", async (t) => {
  const refresh = Promise.withResolvers();
  let pauses = 0;
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["pause"] }], {
    pause: async () => pauses++,
    refresh: () => refresh.promise,
  });
  const control = view.itemPause();
  assert.equal(control.props.type, "button");
  assert.match(control.props["aria-label"], /暂停.*active/);
  assert.equal(control.props.disabled, false);

  control.props.onClick();
  await flush();
  assert.equal(pauses, 1);
  assert.equal(control.props["aria-busy"], true);
  assert.equal(control.props.disabled, true);
  await control.props.onClick();
  assert.equal(pauses, 1);

  refresh.reject(Error("fixture diagnostic"));
  await flush();
  await Vue.nextTick();
  assert.equal(control.props["aria-busy"], false);
  assert.equal(control.props.disabled, true);
  assert.match(control.props.title, /等待刷新/);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|active/);
});

test("individual pause clears its receipt when the task reads back paused", async (t) => {
  const refresh = Promise.withResolvers();
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["pause"] }], {
    pause: async () => {},
    refresh: () => refresh.promise,
  });
  const first = view.itemPause();
  first.props.onClick();
  await flush();
  view.store.queue = [{ ...task("active", "paused"), action: ["pause"] }];
  await Vue.nextTick();
  refresh.resolve();
  await flush();
  await Vue.nextTick();
  assert.equal(view.itemPause(), undefined);
  assert.equal(view.notices.length, 0);
});

test("individual pause guard survives filtering the row out and back in", async (t) => {
  const refresh = Promise.withResolvers();
  let pauses = 0;
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["pause"] }], {
    pause: async () => pauses++,
    refresh: () => refresh.promise,
  });
  view.itemPause().props.onClick();
  await flush();
  await view.filter("paused");
  assert.equal(view.itemPause(), undefined);
  await view.filter("running");
  const restored = view.itemPause();
  assert.equal(restored.props.disabled, true);
  assert.equal(pauses, 1);
  refresh.reject(Error("fixture diagnostic"));
  await flush();
  await Vue.nextTick();
  assert.equal(restored.props.disabled, true);
  assert.match(restored.props.title, /等待刷新/);
});

test("individual pause keeps its receipt when refresh still shows running", async (t) => {
  let pauses = 0;
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["pause"] }], {
    pause: async () => pauses++,
    refresh: async () => {
      view.store.queue = [{ ...task("active", "running"), action: ["pause"] }];
    },
  });
  view.itemPause().props.onClick();
  await flush();
  await Vue.nextTick();
  assert.equal(pauses, 1);
  const control = view.itemPause();
  assert.equal(control.props.disabled, true);
  assert.match(control.props.title, /等待刷新/);
  control.props.onClick();
  assert.equal(pauses, 1);
});

test("individual cancellation rejection is contained and reported", async (t) => {
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["kill"] }], {
    confirm: async () => [true],
    cancel: async () => {
      throw Error("fixture diagnostic");
    },
  });
  const control = view.all((n) => n.tag === "button" && n.props.title === "中止")[0];
  assert.ok(control, "running task should expose a keyboard cancellation control");
  assert.equal(typeof control.props.onClick, "function");
  assert.doesNotThrow(() => control.props.onClick());
  await flush();
  assert.deepEqual(view.notices.map((entry) => entry.level), ["error"]);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|active/);
  assert.equal(control.props.disabled, false);
});

test("individual cancellation keeps the confirmation cancellable and unlocks", async (t) => {
  const confirmation = Promise.withResolvers();
  let calls = 0;
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["kill"] }], {
    confirm: () => confirmation.promise,
    cancel: async () => calls++,
  });
  const control = view.kill();
  control.props.onClick();
  await flush();
  assert.equal(control.props.disabled, true);
  control.props.onClick();
  confirmation.resolve([false]);
  await flush();
  await Vue.nextTick();
  assert.equal(calls, 0);
  assert.equal(control.props.disabled, false);
  assert.equal(view.notices.length, 0);
});

test("individual cancellation guard survives filtering and prevents a second submission", async (t) => {
  const confirmation = Promise.withResolvers();
  let calls = 0;
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["kill"] }], {
    confirm: () => confirmation.promise,
    cancel: async () => calls++,
  });
  view.kill().props.onClick();
  await flush();
  await view.filter("paused");
  assert.equal(view.kill(), undefined);
  await view.filter("running");
  const restored = view.kill();
  assert.equal(restored.props.disabled, true);
  restored.props.onClick();
  confirmation.resolve([true]);
  await flush();
  await Vue.nextTick();
  assert.equal(calls, 1);
});

test("accepted cancellation reports refresh failure without allowing replay", async (t) => {
  let calls = 0;
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["kill"] }], {
    confirm: async () => [true],
    cancel: async () => calls++,
    refresh: async () => {
      throw Error("fixture diagnostic");
    },
  });
  const control = view.kill();
  control.props.onClick();
  await flush();
  await Vue.nextTick();
  assert.equal(calls, 1);
  assert.equal(control.props.disabled, true);
  assert.match(control.props.title, /等待刷新/);
  assert.match(view.killStatus()?.text ?? "", /.+/);
  assert.ok(view.refresh(), "accepted cancellation should offer a read-only refresh");
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|active/);
  control.props.onClick();
  assert.equal(calls, 1);
});

test("confirmed cancellation clears the row guard when the task reads back canceled", async (t) => {
  let calls = 0;
  const view = mountQueue(t, [{ ...task("active", "running"), action: ["kill"] }], {
    confirm: async () => [true],
    cancel: async () => calls++,
    refresh: async () => {
      view.store.queue = [{ ...task("active", "canceled"), action: ["kill"] }];
    },
  });
  view.kill().props.onClick();
  await flush();
  await Vue.nextTick();
  assert.equal(calls, 1);
  assert.equal(view.kill(), undefined);
  assert.equal(view.notices.length, 0);
});

test("FFmpeg cancellation awaits the selected interrupt path", async (t) => {
  const calls = [];
  const view = mountQueue(t, [{ ...task("encode", "running"), type: "ffmpeg", action: ["kill"] }], {
    confirm: async () => [true, false],
    cancel: async () => calls.push("cancel"),
    interrupt: async () => calls.push("interrupt"),
    refresh: async () => {
      view.store.queue = [{ ...task("encode", "canceled"), type: "ffmpeg", action: ["kill"] }];
    },
  });
  view.kill().props.onClick();
  await flush();
  await Vue.nextTick();
  assert.deepEqual(calls, ["interrupt"]);
  assert.equal(view.kill(), undefined);
  assert.equal(view.notices.length, 0);
});

for (const [reason, change] of [
  ["removed row", (store) => { store.queue = []; }],
  ["new run under the same ID", (store) => { store.queue[0].startTime = 20; }],
  ["changed parent", (store) => { store.queue[0].pid = "another-parent"; }],
  ["changed type", (store) => { store.queue = [{ ...store.queue[0], type: "ffmpeg" }]; }],
  ["finished task", (store) => { store.queue[0].status = "completed"; }],
  ["revoked action", (store) => { store.queue[0].action.splice(0, 1); }],
  ["changed type filter", (store) => { store.params.type = "ffmpeg"; }],
]) {
  test("single kill refuses stale approval after " + reason, async (t) => {
    const decision = Promise.withResolvers();
    const calls = [];
    const view = mountQueue(t, [{ ...actionable("target"), startTime: 10, duration: 1000 }], {
      confirm: () => decision.promise,
      cancel: async () => calls.push("cancel"),
      interrupt: async () => calls.push("interrupt"),
      refresh: async () => calls.push("refresh"),
    });
    view.kill().props.onClick();
    change(view.store);
    await Vue.nextTick();
    decision.resolve([true]);
    await flush();
    assert.deepEqual(calls, []);
    assert.equal(view.killStatus(), undefined);
    assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
    assert.match(view.notices[0].message.title, /未提交中止/);
    assert.match(view.notices[0].message.content, /核对/);
    assert.doesNotMatch(JSON.stringify(view.notices), /target|another-parent/);
    if (view.kill() && !view.store.params.type) assert.equal(view.kill().props.disabled, false);
  });
}

test("single kill rechecks FFmpeg before dispatch even ahead of the next render", async (t) => {
  for (const discard of [false, true]) {
    const decision = Promise.withResolvers();
    const calls = [];
    const view = mountQueue(t, [{ ...actionable("target"), type: "ffmpeg" }], {
      confirm: () => decision.promise,
      cancel: async () => calls.push("cancel"),
      interrupt: async () => calls.push("interrupt"),
    });
    view.kill().props.onClick();
    await Vue.nextTick();
    decision.resolve([true, discard]);
    view.store.queue[0] = actionable("target");
    await flush();
    assert.deepEqual(calls, []);
    assert.equal(view.notices[0]?.level, "warning");
    assert.equal(view.kill().props.disabled, false);
  }
});

test("single kill preserves approval across reorder, progress and an eligible pause", async (t) => {
  const decision = Promise.withResolvers();
  const calls = [];
  const first = { ...actionable("one"), name: "same" };
  const second = { ...actionable("two"), name: "same" };
  const view = mountQueue(t, [first, second], {
    confirm: () => decision.promise,
    cancel: async (id) => calls.push(id),
    refresh: async () => calls.push("refresh"),
  });
  const button = view.kill();
  button.props.onClick();
  view.store.queue = [second, { ...first, progress: 30, status: "paused" }];
  await Vue.nextTick();
  assert.ok(view.kill(1) === button);
  assert.equal(view.kill().props.disabled, false);
  decision.resolve([true]);
  await flush();
  assert.deepEqual(calls, ["one", "refresh"]);
  assert.equal(view.notices.length, 0);
});

test("single kill cannot reuse approval after disappearance or release a newer prompt", async (t) => {
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  let prompts = 0;
  let writes = 0;
  const view = mountQueue(t, [actionable("one")], {
    confirm: () => (++prompts === 1 ? old.promise : next.promise),
    cancel: async () => writes++,
  });
  view.kill().props.onClick();
  view.store.queue = [];
  await Vue.nextTick();
  view.store.queue = [actionable("one")];
  await Vue.nextTick();
  view.kill().props.onClick();
  old.resolve([true]);
  await flush();
  assert.equal(writes, 0);
  assert.equal(view.notices[0]?.level, "warning");
  assert.equal(view.kill().props.disabled, true);
  view.kill().props.onClick();
  next.resolve([true]);
  await flush();
  assert.equal(prompts, 2);
  assert.equal(writes, 1);
});

test("single kill ignores the previous activation's approval and rejection", async (t) => {
  for (const reject of [false, true]) {
    const old = Promise.withResolvers();
    const next = Promise.withResolvers();
    let prompts = 0;
    let writes = 0;
    const view = mountQueue(t, [actionable("one")], {
      live: true,
      confirm: () => (++prompts === 1 ? old.promise : next.promise),
      cancel: async () => writes++,
    });
    await flush();
    view.kill().props.onClick();
    await view.activate(false);
    await view.activate(true);
    await flush();
    view.kill().props.onClick();
    if (reject) old.reject(Error("fixture diagnostic"));
    else old.resolve([true]);
    await flush();
    assert.equal(writes, 0);
    assert.equal(view.notices.length, 0);
    assert.equal(prompts, 2);
    assert.equal(view.kill().props["aria-busy"], true);
    next.resolve([true]);
    await flush();
    assert.equal(writes, 1);
  }
});

test("single kill retires approval on a failed poll even after recovery", async (t) => {
  const decision = Promise.withResolvers();
  let prompts = 0;
  let writes = 0;
  let reads = 0;
  const view = mountQueue(t, [actionable("one")], {
    live: true,
    confirm: () => (++prompts === 1 ? decision.promise : [true]),
    cancel: async () => writes++,
    refresh: async () => {
      if (++reads === 2) throw Error("fixture diagnostic");
      if (reads > 2) view.store.queue = [actionable("one")];
    },
  });
  await flush();
  view.kill().props.onClick();
  await view.tick();
  const stale = view.kill();
  assert.match(stale.props["aria-label"], /先刷新.*中止/);
  assert.equal(stale.props.disabled, true);
  assert.equal(stale.props["aria-disabled"], true);
  assert.equal(stale.props["aria-busy"], false);
  stale.props.onClick();
  assert.equal(prompts, 1);
  await view.refresh().props.onClick();
  decision.resolve([true]);
  await flush();
  assert.equal(writes, 0);
  assert.equal(reads, 3);
  assert.equal(view.notices[0]?.level, "warning");
  assert.equal(view.kill().props.disabled, false);
  view.kill().props.onClick();
  await flush();
  assert.equal(prompts, 2);
  assert.equal(writes, 1);
});

test("single kill distinguishes a failed confirmation from a failed submission", async (t) => {
  const prompts = [];
  let writes = 0;
  const view = mountQueue(t, [actionable("target")], {
    confirm: (options) => {
      prompts.push(options);
      if (prompts.length === 1) throw Error("fixture diagnostic");
      if (prompts.length === 2) return Promise.reject(Error("fixture diagnostic"));
      return [true];
    },
    cancel: async () => {
      writes++;
      throw Error("fixture diagnostic");
    },
  });
  for (let i = 0; i < 3; i++) {
    view.kill().props.onClick();
    await flush();
    assert.equal(view.kill().props.disabled, false);
    assert.equal(view.notices[i]?.level, "error");
    if (i < 2) {
      assert.match(view.notices[i].message.title, /确认失败/);
      assert.match(view.notices[i].message.content, /未提交/);
    }
  }
  assert.equal(writes, 1);
  assert.equal(prompts[0].showCheckbox, false);
  assert.match(view.notices[2].message.title, /中止任务失败/);
  assert.doesNotMatch(JSON.stringify([view.notices, prompts]), /target|fixture diagnostic/);
});

test("single kill reports each FFmpeg stage on desktop and web without replay", async (t) => {
  for (const discard of [false, true]) {
    const decision = Promise.withResolvers();
    const write = Promise.withResolvers();
    const read = Promise.withResolvers();
    const prompts = [];
    const calls = [];
    const view = mountQueue(t, [{ ...actionable("encode"), type: "ffmpeg" }], {
      isWeb: !discard,
      confirm: (options) => {
        prompts.push(options);
        return decision.promise;
      },
      cancel: () => { calls.push("cancel"); return write.promise; },
      interrupt: () => { calls.push("interrupt"); return write.promise; },
      refresh: () => read.promise,
    });
    const button = view.kill();
    assert.equal(button.props.type, "button");
    const assertStage = (label, busy) => {
      assert.match(button.props["aria-label"], label);
      assert.equal(button.props["aria-busy"], busy);
      assert.equal(button.props["aria-disabled"], true);
      assert.equal(button.props.disabled, true);
      button.props.onClick();
    };
    button.props.onClick();
    await Vue.nextTick();
    assertStage(/等待确认中止/, true);
    assert.equal(prompts[0].showCheckbox, true);
    assert.match(prompts[0].checkboxText, /不保存进度/);
    assert.deepEqual(calls, []);
    decision.resolve([true, discard]);
    await flush();
    assertStage(/正在提交中止/, true);
    write.resolve();
    await flush();
    assertStage(/已提交.*正在刷新/, true);
    read.resolve();
    await flush();
    assertStage(/已提交.*等待刷新/, false);
    assert.equal(prompts.length, 1);
    assert.deepEqual(calls, [discard ? "cancel" : "interrupt"]);
    assert.equal(view.killStatus().props.role, "status");
  }
});

test("single kill does not transfer an in-flight write or its receipt to a new run", async (t) => {
  const pending = Promise.withResolvers();
  const first = { ...actionable("one"), startTime: 10, duration: 1000 };
  let writes = 0;
  const view = mountQueue(t, [first], {
    confirm: async () => [true],
    cancel: () => { writes++; return pending.promise; },
  });
  view.kill().props.onClick();
  await flush();
  view.store.queue = [];
  await Vue.nextTick();
  view.store.queue = [{ ...first, startTime: 20 }];
  await Vue.nextTick();
  assert.match(view.kill().props.title, /上一次中止/);
  assert.equal(view.kill().props.disabled, true);
  assert.equal(view.kill().props["aria-busy"], true);
  view.kill().props.onClick();
  await flush();
  assert.equal(writes, 1);
  pending.resolve();
  await flush();
  assert.equal(view.killStatus(), undefined);
  assert.equal(view.kill().props.disabled, false);
  view.kill().props.onClick();
  await flush();
  assert.equal(writes, 2);
  assert.equal(view.kill().props.disabled, true);
  view.store.queue[0].startTime = 30;
  await Vue.nextTick();
  assert.equal(view.killStatus(), undefined);
  assert.equal(view.kill().props.disabled, false);
});

test("single kill waits for the requested type and rejects obsolete button callbacks", async (t) => {
  let prompts = 0;
  const view = mountQueue(t, [actionable("one")], {
    type: "bili",
    confirm: async () => {
      prompts++;
      return [false];
    },
  });
  const old = view.kill();
  view.store.params.type = "ffmpeg";
  old.props.onClick();
  await flush();
  assert.equal(prompts, 0);
  assert.match(view.kill().props["aria-label"], /类型.*中止/);
  assert.equal(view.kill().props.disabled, true);
  assert.equal(view.kill().props["aria-busy"], false);
  view.store.queue = [{ ...actionable("one"), type: "ffmpeg" }];
  old.props.onClick();
  await Vue.nextTick();
  assert.equal(prompts, 0);
  assert.equal(view.kill().props.disabled, false);
  view.kill().props.onClick();
  await flush();
  assert.equal(prompts, 1);
  assert.equal(view.notices.length, 0);
});

test("single kill rejects stale data after a failed batch refresh until a fresh read", async (t) => {
  const decision = Promise.withResolvers();
  let reads = 0;
  let prompts = 0;
  let writes = 0;
  const view = mountQueue(t, [actionable("one")], {
    confirm: () => (++prompts === 1 ? decision.promise : [true]),
    cancel: async () => writes++,
    pause: async () => {},
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = [actionable("one", "paused")];
    },
  });
  view.kill().props.onClick();
  await view.pause().props.onClick();
  await Vue.nextTick();
  assert.match(view.feedback().text, /刷新失败.*中止/);
  assert.equal(view.kill().props.disabled, true);
  view.kill().props.onClick();
  assert.equal(prompts, 1);
  decision.resolve([true]);
  await flush();
  assert.equal(writes, 0);
  assert.match(view.notices.at(-1).message.title, /未提交中止/);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.equal(view.kill().props.disabled, false);
  view.kill().props.onClick();
  await flush();
  assert.equal(writes, 1);
});

test("single kill checks many approvals on reorder without scanning unrelated data", async (t) => {
  const decision = Promise.withResolvers();
  let idReads = 0;
  let unused = 0;
  let prompts = 0;
  const rows = Array.from({ length: 64 }, (_, index) => Object.freeze({
    ...actionable(String(index)),
    get taskId() { idReads++; return String(index); },
    get unused() { return unused++; },
  }));
  const view = mountQueue(t, Object.freeze(rows), {
    confirm: () => { prompts++; return decision.promise; },
  });
  const buttons = view.all((n) => n.tag === "button" && n.props.title === "中止");
  for (const button of buttons) button.props.onClick();
  await Vue.nextTick();
  assert.equal(prompts, rows.length);
  idReads = 0;
  view.store.queue = Object.freeze([...rows].reverse());
  await Vue.nextTick();
  t.diagnostic(`${rows.length} kill rows, ${idReads} ID reads on reorder, ${unused} unused field reads`);
  assert.ok(idReads < rows.length * 24);
  assert.equal(unused, 0);
  decision.resolve([false]);
  await flush();
  assert.ok(buttons.every((button) => !button.props.disabled));
});

function task(taskId, status, pid) {
  return {
    taskId,
    name: taskId,
    pid,
    type: pid ? "part" : "bili",
    status,
    progress: 0,
    action: status === "error" ? ["restart"] : [],
  };
}

function outputTask(overrides = {}) {
  return {
    ...task("encode", "completed"),
    type: "ffmpeg",
    name: "转码任务",
    output: "mock-folder/result.mp4",
    ...overrides,
  };
}

test("output deletion refuses a changed output under the same task ID", async (t) => {
  const decision = Promise.withResolvers();
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    confirm: () => decision.promise,
    removeFile: async () => writes++,
  });
  view.removeFile().props.onClick();
  view.store.queue = [outputTask({ output: "replacement.mp4" })];
  await Vue.nextTick();
  decision.resolve([true]);
  await flush();
  assert.equal(writes, 0);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.match(view.notices[0].message.title, /未删除/);
});

test("output deletion shares a single confirmation across rapid clicks and remounts", async (t) => {
  const decision = Promise.withResolvers();
  let confirmations = 0;
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    confirm: () => {
      confirmations++;
      return decision.promise;
    },
    removeFile: async () => writes++,
  });
  const button = view.removeFile();
  button.props.onClick();
  button.props.onClick();
  await view.filter("error");
  assert.equal(view.removeFile(), undefined);
  await view.filter("completed");
  view.removeFile().props.onClick();
  decision.resolve([true]);
  await flush();
  assert.equal(confirmations, 1);
  assert.equal(writes, 1);
});

test("output deletion offers a named keyboard button on desktop and web", (t) => {
  for (const isWeb of [false, true]) {
    const view = mountQueue(t, [outputTask()], { isWeb });
    const button = view.removeFile();
    assert.equal(button.tag, "button");
    assert.equal(button.props.type, "button");
    assert.match(button.props["aria-label"], /删除输出文件.*转码任务/);
    assert.equal(button.props["aria-disabled"], false);
    assert.equal(button.props["aria-busy"], false);
  }
});

test("output deletion contains a rejected request and releases the control", async (t) => {
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    confirm: async () => [true],
    removeFile: async () => {
      if (++writes === 1) throw Error("fixture diagnostic");
    },
  });
  await assert.doesNotReject(async () => view.removeFile().props.onClick());
  await flush();
  assert.deepEqual(view.notices.map((entry) => entry.level), ["error"]);
  assert.match(view.notices[0].message.title, /删除输出文件失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|encode|转码任务|mock-folder|mp4/);
  assert.equal(view.removeFile().props["aria-disabled"], false);
  view.removeFile().props.onClick();
  await flush();
  assert.equal(writes, 2);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["error", "success"]);
});

test("output deletion only applies to finished or failed FFmpeg jobs with a path", (t) => {
  const rows = [
    outputTask({ name: "已完成任务" }),
    outputTask({ name: "失败任务", status: "error" }),
    ...["pending", "running", "paused", "canceled"].map((status) => outputTask({ status })),
    outputTask({ type: "bili" }),
    ...[undefined, null, "", "  "].map((output) => outputTask({ output })),
  ].map((row, index) => ({ ...row, taskId: String(index) }));
  const view = mountQueue(t, rows);
  assert.match(view.removeFile().props["aria-label"], /已完成任务/);
  assert.match(view.removeFile(1).props["aria-label"], /失败任务/);
  assert.equal(view.removeFile(2), undefined);
});

test("output deletion distinguishes a decline from confirmation failure without writing", async (t) => {
  const prompts = [];
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    confirm: (options) => {
      prompts.push(options);
      if (prompts.length === 1) return [false];
      if (prompts.length === 2) throw Error("fixture diagnostic");
      return Promise.reject(Error("fixture diagnostic"));
    },
    removeFile: async () => writes++,
  });
  const button = view.removeFile();
  for (let i = 0; i < 3; i++) {
    button.props.onClick();
    await flush();
    assert.equal(view.notices.length, i);
    assert.ok(view.removeFile() === button);
    assert.equal(button.props["aria-disabled"], false);
    assert.equal(button.props["aria-busy"], false);
  }
  assert.equal(writes, 0);
  assert.equal(prompts.length, 3);
  assert.equal(prompts[0].showCheckbox, false);
  assert.equal(prompts[0].positiveText, "删除输出文件");
  assert.equal(prompts[0].negativeText, "保留文件");
  assert.match(prompts[0].content, /任务记录将保留/);
  for (const entry of view.notices) {
    assert.equal(entry.level, "error");
    assert.match(entry.message.title, /确认失败/);
    assert.match(entry.message.content, /未提交/);
  }
  assert.doesNotMatch(JSON.stringify([prompts, view.notices]), /fixture diagnostic|encode|mock-folder/);
});

test("output deletion follows the original ID across a same-name reorder and a stale poll", async (t) => {
  const first = Object.freeze(outputTask());
  const other = Object.freeze(outputTask({ taskId: "other", output: "other.mp4" }));
  const decision = Promise.withResolvers();
  const removal = Promise.withResolvers();
  const writes = [];
  let reads = 0;
  const view = mountQueue(t, [first, other], {
    confirm: () => decision.promise,
    removeFile: (id) => {
      writes.push(id);
      return removal.promise;
    },
    refresh: async () => reads++,
  });
  const button = view.removeFile();
  button.props.onClick();
  view.store.queue = [other, { ...first, progress: 100 }];
  await Vue.nextTick();
  assert.ok(view.removeFile(1) === button);
  assert.match(button.props["aria-label"], /等待确认/);
  assert.equal(button.props["aria-busy"], true);
  assert.equal(view.removeFile().props["aria-disabled"], false);
  decision.resolve([true]);
  await flush();
  assert.match(button.props["aria-label"], /正在删除/);
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(view.notices.length, 0);
  button.props.onClick();
  await view.filter("running");
  await view.filter("completed");
  view.removeFile(1).props.onClick();
  removal.resolve();
  await flush();
  view.store.queue = [{ ...first }, other];
  await Vue.nextTick();
  assert.equal(view.removeFile().props["aria-disabled"], true);
  assert.equal(view.removeFile().props["aria-busy"], false);
  assert.match(view.removeFile().props["aria-label"], /已提交/);
  view.removeFile().props.onClick();
  await flush();
  assert.deepEqual(writes, [first.taskId]);
  assert.equal(reads, 0);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["success"]);
  assert.doesNotMatch(JSON.stringify(view.notices), /转码任务|encode|mp4|mock-folder/);
  view.store.queue = [outputTask({ output: "new.mp4" })];
  await Vue.nextTick();
  assert.equal(view.removeFile().props["aria-disabled"], false);
});

test("output deletion invalidates old confirmations on replacement, restart or disappearance", async (t) => {
  for (const next of [
    [],
    [outputTask({ status: "error" })],
    [outputTask({ type: "bili" })],
    [outputTask({ startTime: 10, duration: 1000 })],
    [outputTask({ output: undefined })],
  ]) {
    const decision = Promise.withResolvers();
    let writes = 0;
    const view = mountQueue(t, [outputTask()], {
      confirm: () => decision.promise,
      removeFile: async () => writes++,
    });
    view.removeFile().props.onClick();
    view.store.queue = next;
    await Vue.nextTick();
    view.store.queue = [outputTask()];
    await Vue.nextTick();
    decision.resolve([true]);
    await flush();
    assert.equal(writes, 0);
    assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
    assert.equal(view.removeFile().props["aria-disabled"], false);
  }
});

test("output deletion rechecks in-place edits and rejects clicks from replaced rows", async (t) => {
  let confirmations = 0;
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    confirm: async () => {
      confirmations++;
      return [true];
    },
    removeFile: async () => writes++,
  });
  const old = view.removeFile();
  view.store.queue = [outputTask()];
  old.props.onClick();
  await Vue.nextTick();
  assert.equal(confirmations, 0);
  view.removeFile().props.onClick();
  view.store.queue[0].output = "new.mp4";
  await flush();
  assert.equal(confirmations, 1);
  assert.equal(writes, 0);
  assert.equal(view.notices[0]?.level, "warning");
});

test("output deletion stops after a failed poll and resumes only after a fresh read", async (t) => {
  const decision = Promise.withResolvers();
  let reads = 0;
  let confirmations = 0;
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    live: true,
    confirm: () => {
      confirmations++;
      return decision.promise;
    },
    removeFile: async () => writes++,
    refresh: async () => {
      if (++reads === 2) throw Error("fixture diagnostic");
      if (reads > 2) view.store.queue = [outputTask()];
    },
  });
  await flush();
  view.removeFile().props.onClick();
  await view.tick();
  decision.resolve([true]);
  await flush();
  assert.equal(writes, 0);
  assert.equal(view.notices[0]?.level, "warning");
  assert.match(view.removeFile().props["aria-label"], /先刷新/);
  view.removeFile().props.onClick();
  assert.equal(confirmations, 1);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.equal(reads, 3);
  assert.equal(view.removeFile().props["aria-disabled"], false);
  assert.equal(writes, 0);
});

test("output deletion ignores a cached page's decision without unlocking its successor", async (t) => {
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  let confirmations = 0;
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    live: true,
    confirm: () => (++confirmations === 1 ? old.promise : next.promise),
    removeFile: async () => writes++,
  });
  await flush();
  view.removeFile().props.onClick();
  await view.activate(false);
  await view.activate(true);
  await flush();
  view.removeFile().props.onClick();
  old.resolve([true]);
  await flush();
  assert.equal(writes, 0);
  assert.equal(view.notices.length, 0);
  assert.equal(view.removeFile().props["aria-busy"], true);
  next.resolve([true]);
  await flush();
  assert.equal(writes, 1);
  assert.equal(confirmations, 2);
});

test("output deletion and retry cannot start over one another for the same failed job", async (t) => {
  const decision = Promise.withResolvers();
  const retry = Promise.withResolvers();
  let confirmations = 0;
  let restarts = 0;
  const view = mountQueue(t, [outputTask({ status: "error", action: ["restart"] })], {
    confirm: () => {
      confirmations++;
      return decision.promise;
    },
    restart: () => {
      restarts++;
      return retry.promise;
    },
  });
  view.removeFile().props.onClick();
  view.retry().props.onClick();
  await Vue.nextTick();
  assert.equal(view.retry().props["aria-disabled"], true);
  assert.equal(restarts, 0);
  decision.resolve([false]);
  await flush();
  view.retry().props.onClick();
  view.removeFile().props.onClick();
  await Vue.nextTick();
  assert.equal(view.removeFile().props["aria-disabled"], true);
  assert.equal(confirmations, 1);
  assert.equal(restarts, 1);
  retry.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(view.removeFile().props["aria-disabled"], false);
});

test("output deletion never attributes a late completion to a replacement output", async (t) => {
  const removal = Promise.withResolvers();
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    confirm: async () => [true],
    removeFile: () => {
      writes++;
      return removal.promise;
    },
  });
  view.removeFile().props.onClick();
  await flush();
  view.store.queue = [outputTask({ output: "second.mp4" })];
  await Vue.nextTick();
  view.removeFile().props.onClick();
  removal.resolve();
  await flush();
  assert.equal(writes, 1);
  assert.equal(view.removeFile().props["aria-disabled"], false);
  assert.doesNotMatch(view.removeFile().props["aria-label"], /已提交/);
  assert.equal(view.notices.length, 0);
});

test("output deletion retires an accepted result on an in-place run change", async (t) => {
  const view = mountQueue(t, [outputTask()], {
    confirm: async () => [true],
    removeFile: async () => {},
  });
  view.removeFile().props.onClick();
  await flush();
  assert.equal(view.removeFile().props["aria-disabled"], true);
  Object.assign(view.store.queue[0], { startTime: 20, duration: 1000 });
  await Vue.nextTick();
  assert.equal(view.removeFile().props["aria-disabled"], false);
});

test("output deletion cannot start while its batch clear is pending or awaiting refresh", async (t) => {
  const clear = Promise.withResolvers();
  let confirmations = 0;
  const view = mountQueue(t, [outputTask()], {
    confirm: () => {
      confirmations++;
      return [false];
    },
    removeBatch: () => clear.promise,
    refresh: async () => {
      throw Error("fixture diagnostic");
    },
  });
  const pending = view.clear().props.onClick();
  view.removeFile().props.onClick();
  await Vue.nextTick();
  assert.equal(view.removeFile().props["aria-disabled"], true);
  clear.resolve();
  await pending;
  await Vue.nextTick();
  assert.equal(view.removeFile().props["aria-disabled"], true);
  view.removeFile().props.onClick();
  assert.equal(confirmations, 0);
});

test("output deletion keeps its record during submission without clearing a partial batch", async (t) => {
  const removal = Promise.withResolvers();
  const clears = [];
  const view = mountQueue(t, [outputTask(), task("second", "completed")], {
    confirm: async () => [true],
    removeFile: () => removal.promise,
    removeBatch: async (ids) => clears.push(ids),
    removeRecord: async (id) => clears.push([id]),
  });
  view.removeFile().props.onClick();
  await view.clear().props.onClick();
  await flush();
  const blocked = view.clear().props.disabled;
  const record = view.all((n) => n.props.title === "删除记录")[0];
  const recordBlocked = record.props["aria-disabled"];
  await record.props.onClick();
  await view.clear().props.onClick();
  removal.resolve();
  await flush();
  assert.equal(clears.length, 0);
  assert.equal(blocked, true);
  assert.equal(recordBlocked, true);
  assert.equal(record.props["aria-disabled"], false);
  assert.equal(view.clear().props.disabled, false);
  await view.clear().props.onClick();
  assert.deepEqual(clears, [["encode", "second"]]);
});

test("output deletion indexes one poll for many pending decisions without scanning metadata", async (t) => {
  const decision = Promise.withResolvers();
  let idReads = 0;
  let unused = 0;
  let confirmations = 0;
  const rows = Array.from({ length: 96 }, (_, index) => Object.freeze({
    ...outputTask({ output: "result-" + index + ".mp4" }),
    get taskId() { idReads++; return String(index); },
    get unused() { return unused++; },
  }));
  const view = mountQueue(t, Object.freeze(rows), {
    confirm: () => {
      confirmations++;
      return decision.promise;
    },
  });
  const buttons = view.all((n) => n.props.class === "remove-file");
  for (const button of buttons.slice(0, 32)) button.props.onClick();
  await Vue.nextTick();
  idReads = 0;
  view.store.queue = Object.freeze([...rows].reverse());
  await Vue.nextTick();
  const reads = idReads;
  assert.ok(view.removeFile(95) === buttons[0]);
  assert.equal(view.removeFile(95).props["aria-busy"], true);
  decision.resolve([false]);
  await flush();
  assert.equal(confirmations, 32);
  assert.equal(unused, 0);
  assert.ok(reads < rows.length * 24);
  t.diagnostic(`${rows.length} output rows, ${reads} ID reads on reorder, ${unused} unused field reads`);
});

test("record removal contains rejection and allows a deliberate retry without leaking errors", async (t) => {
  let writes = 0;
  let reads = 0;
  const view = mountQueue(t, [outputTask()], {
    removeRecord: async () => {
      if (++writes === 1) throw Error("fixture diagnostic");
    },
    refresh: async () => {
      reads++;
      view.store.queue = [];
    },
  });
  const button = view.record();
  await assert.doesNotReject(async () => button.props.onClick());
  await flush();
  assert.equal(reads, 0);
  assert.equal(view.notices[0]?.level, "error");
  assert.match(view.notices[0].message.title, /删除.*记录失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|encode|转码任务|mock-folder|mp4/);
  assert.equal(button.props["aria-disabled"], false);
  button.props.onClick();
  await flush();
  assert.equal(writes, 2);
  assert.equal(reads, 1);
  assert.equal(view.record(), undefined);
});

test("record removal locks the row across double clicks, filters and a bulk clear", async (t) => {
  const removal = Promise.withResolvers();
  let writes = 0;
  let clears = 0;
  let reads = 0;
  const view = mountQueue(t, [outputTask(), task("other", "completed")], {
    removeRecord: () => {
      writes++;
      return removal.promise;
    },
    removeBatch: async () => clears++,
    refresh: async () => reads++,
  });
  const button = view.record();
  button.props.onClick();
  button.props.onClick();
  await view.clear().props.onClick();
  await view.filter("running");
  await view.filter("completed");
  view.record().props.onClick();
  const before = [writes, clears, reads];
  removal.resolve();
  await flush();
  assert.deepEqual(before, [1, 0, 0]);
  assert.equal(reads, 1);
});

test("record removal blocks output deletion before the next render and until readback", async (t) => {
  const removal = Promise.withResolvers();
  let prompts = 0;
  const view = mountQueue(t, [outputTask()], {
    removeRecord: () => removal.promise,
    confirm: async () => {
      prompts++;
      return [false];
    },
  });
  view.record().props.onClick();
  view.removeFile().props.onClick();
  await flush();
  removal.resolve();
  await flush();
  view.removeFile().props.onClick();
  assert.equal(prompts, 0);
  assert.equal(view.removeFile().props["aria-disabled"], true);
});

test("record removal distinguishes accepted writes from failed refresh and recovers read-only", async (t) => {
  let writes = 0;
  let reads = 0;
  const failed = Promise.reject(Error("fixture diagnostic"));
  failed.catch(() => {});
  const view = mountQueue(t, [outputTask()], {
    removeRecord: async () => writes++,
    refresh: () => {
      if (++reads === 1) return failed;
      view.store.queue = [];
    },
  });
  view.record().props.onClick();
  await flush();
  assert.deepEqual(view.notices.map((n) => n.level), ["warning"]);
  assert.match(view.notices[0].message.title, /已提交.*刷新失败/);
  assert.match(view.recordStatus().text, /1 项.*已提交/);
  assert.equal(view.recordStatus().props.role, "status");
  assert.equal(view.record().props["aria-busy"], false);
  assert.equal(view.record().props["aria-disabled"], true);
  view.record().props.onClick();
  await view.filter("error");
  assert.ok(view.refresh());
  await view.refresh().props.onClick();
  await flush();
  assert.deepEqual([writes, reads], [1, 2]);
  assert.equal(view.recordStatus(), undefined);
  assert.equal(view.refresh(), undefined);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|encode|转码任务|mock-folder|mp4/);
});

test("record removal offers a named native control on desktop and web", (t) => {
  for (const isWeb of [false, true]) {
    const view = mountQueue(t, [outputTask()], { isWeb });
    const button = view.record();
    assert.equal(button.tag, "button");
    assert.equal(button.props.type, "button");
    assert.match(button.props["aria-label"], /删除记录.*转码任务/);
    assert.equal(button.props["aria-disabled"], false);
  }
});

test("record removal preserves eligibility and rejects a detached row before render", async (t) => {
  let writes = 0;
  const statuses = ["pending", "running", "paused", "completed", "error", "canceled"];
  const view = mountQueue(t, statuses.map((s) => task(s, s)), {
    removeRecord: async () => writes++,
  });
  assert.deepEqual(
    view.all((n) => n.props.class === "remove-record").map((n) => n.props["aria-label"]),
    ["pending", "completed", "error", "canceled"].map((name) => "删除记录，" + name),
  );
  const old = view.record();
  view.store.queue = [task("pending", "running")];
  old.props.onClick();
  await flush();
  assert.equal(writes, 0);
  assert.equal(view.record(), undefined);
});

test("record removal keeps one control through refresh, stale data and manual retry", async (t) => {
  const removal = Promise.withResolvers();
  const reading = Promise.withResolvers();
  let writes = 0;
  let reads = 0;
  const view = mountQueue(t, [outputTask()], {
    removeRecord: () => {
      writes++;
      return removal.promise;
    },
    refresh: async () => {
      if (++reads === 1) {
        await reading.promise;
        view.store.queue = [outputTask()];
      } else if (reads === 2) {
        throw Error("fixture diagnostic");
      } else {
        view.store.queue = [];
      }
    },
  });
  const button = view.record();
  button.props.onClick();
  await Vue.nextTick();
  assert.equal(button.props["aria-busy"], true);
  assert.match(button.text, /正在删除/);
  assert.equal(reads, 0);
  removal.resolve();
  await flush();
  assert.match(button.text, /已提交.*刷新中/);
  assert.equal(view.clear().props.disabled, true);
  assert.equal(view.notices.length, 0);
  reading.resolve();
  await flush();
  assert.ok(view.record() === button);
  assert.match(button.text, /待刷新/);
  assert.equal(button.props["aria-busy"], false);
  assert.equal(view.clear().props.disabled, true);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.equal(view.record().props["aria-disabled"], true);
  view.record().props.onClick();
  await view.refresh().props.onClick();
  await flush();
  assert.deepEqual([writes, reads], [1, 3]);
  assert.equal(view.recordStatus(), undefined);
});

test("record removal guards against stale cached data after a failed live read", async (t) => {
  let writes = 0;
  let reads = 0;
  const view = mountQueue(t, [outputTask()], {
    live: true,
    removeRecord: async () => writes++,
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = [outputTask()];
    },
  });
  await flush();
  assert.match(view.record().text, /先刷新/);
  assert.equal(view.record().props["aria-disabled"], true);
  view.record().props.onClick();
  await view.tick();
  assert.equal(writes, 0);
  assert.equal(view.record().props["aria-disabled"], false);
});

test("record removal isolates same-name jobs and survives reordered mixed results", async (t) => {
  const first = outputTask();
  const second = outputTask({ taskId: "other" });
  const pending = Promise.withResolvers();
  const writes = [];
  const view = mountQueue(t, [first, second], {
    removeRecord: (id) => {
      writes.push(id);
      if (id === first.taskId) return pending.promise;
      throw Error("fixture diagnostic");
    },
    refresh: async () => {
      view.store.queue = [second];
    },
  });
  const button = view.record();
  button.props.onClick();
  view.store.queue = [second, first];
  await Vue.nextTick();
  assert.ok(view.record(1) === button);
  assert.equal(view.record().props["aria-disabled"], false);
  view.record().props.onClick();
  await flush();
  assert.equal(view.record().props["aria-disabled"], false);
  assert.equal(button.props["aria-busy"], true);
  pending.resolve();
  await flush();
  assert.deepEqual(writes, [first.taskId, second.taskId]);
  assert.equal(view.record(1), undefined);
  assert.equal(view.recordStatus(), undefined);
  assert.equal(view.notices[0]?.level, "error");
});

test("record removal interlocks with pending start, batch cancellation and failed-job retry", async (t) => {
  for (const status of ["pending", "error"]) {
    const removal = Promise.withResolvers();
    const action = Promise.withResolvers();
    const calls = [];
    const run = () => {
      calls.push("run");
      return action.promise;
    };
    const view = mountQueue(t, [{ ...task("one", status), action: ["kill", "restart"] }], {
      removeRecord: () => {
        calls.push("remove");
        return removal.promise;
      },
      confirm: async () => {
        calls.push("confirm");
        return [false];
      },
      start: run,
      restart: run,
    });
    const button = status === "pending" ? view.launch() : view.retry();
    view.record().props.onClick();
    button.props.onClick();
    await view.cancel().props.onClick();
    await Vue.nextTick();
    assert.equal(button.props["aria-disabled"], true);
    assert.deepEqual(calls, ["remove"]);
    removal.reject(Error("fixture diagnostic"));
    await flush();
    button.props.onClick();
    view.record().props.onClick();
    await Vue.nextTick();
    assert.equal(view.record().props["aria-disabled"], true);
    action.reject(Error("fixture diagnostic"));
    await flush();
    assert.deepEqual(calls, ["remove", "run"]);
    assert.equal(view.record().props["aria-disabled"], false);
  }
});

test("record removal cannot repeat a batch clear awaiting its own result or readback", async (t) => {
  const clear = Promise.withResolvers();
  let writes = 0;
  const view = mountQueue(t, [outputTask()], {
    removeBatch: () => clear.promise,
    removeRecord: async () => writes++,
    refresh: async () => { throw Error("fixture diagnostic"); },
  });
  const pending = view.clear().props.onClick();
  view.record().props.onClick();
  clear.resolve();
  await pending;
  await Vue.nextTick();
  assert.equal(view.record().props["aria-disabled"], true);
  view.record().props.onClick();
  assert.equal(writes, 0);
});

test("record removal rejects an old poll that republishes the original array", async (t) => {
  const original = [outputTask()];
  const poll = Promise.withResolvers();
  let writes = 0;
  let reads = 0;
  const view = mountQueue(t, original, {
    live: true,
    removeRecord: async () => writes++,
    refresh: async () => {
      if (++reads === 1) {
        await poll.promise;
        view.store.queue = original;
      } else {
        view.store.queue = [];
      }
    },
  });
  await flush();
  view.record().props.onClick();
  await flush();
  assert.equal(view.record(), undefined);
  poll.resolve();
  await flush();
  assert.equal(view.record().props["aria-disabled"], true);
  view.record().props.onClick();
  assert.equal(writes, 1);
  await view.refresh().props.onClick();
  await flush();
  assert.equal(view.recordStatus(), undefined);
});

test("record removal ignores an absence from a different task type even after switching back", async (t) => {
  const filtered = Promise.withResolvers();
  let reads = 0;
  const view = mountQueue(t, [outputTask()], {
    live: true,
    removeRecord: async () => {},
    refresh: async () => {
      if (++reads === 3) {
        await filtered.promise;
        view.store.queue = [];
      }
    },
  });
  await flush();
  view.record().props.onClick();
  await flush();
  assert.ok(view.recordStatus());
  view.store.params.type = "bili";
  view.store.queue = [];
  await Vue.nextTick();
  assert.equal(view.recordStatus(), undefined);
  await view.tick();
  view.store.params.type = "ffmpeg";
  filtered.resolve();
  await flush();
  view.store.queue = [outputTask()];
  await Vue.nextTick();
  assert.equal(view.record().props["aria-disabled"], true);
  assert.ok(view.recordStatus());
});

test("record removal ignores a late refresh failure after another read confirmed absence", async (t) => {
  const slow = Promise.withResolvers();
  let reads = 0;
  const view = mountQueue(t, [outputTask()], {
    live: true,
    removeRecord: async () => {},
    refresh: async () => {
      if (++reads === 2) await slow.promise;
      if (reads === 3) view.store.queue = [];
    },
  });
  await flush();
  view.record().props.onClick();
  await flush();
  await view.tick();
  slow.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(view.record(), undefined);
  assert.equal(view.recordStatus(), undefined);
  assert.equal(view.notices.length, 0);
});

test("record removal avoids scanning the list once per accepted deletion", async (t) => {
  let reads = 0;
  let unused = 0;
  let writes = 0;
  const rows = Array.from({ length: 96 }, (_, index) => Object.freeze({
    ...task(String(index), "completed"),
    get taskId() { reads++; return String(index); },
    get unused() { return unused++; },
  }));
  const view = mountQueue(t, Object.freeze(rows), { removeRecord: async () => writes++ });
  const buttons = view.all((n) => n.props.class === "remove-record");
  for (const button of buttons.slice(0, 32)) button.props.onClick();
  await flush();
  assert.equal(writes, 32);
  assert.match(view.recordStatus().text, /32 项/);
  reads = 0;
  view.store.queue = Object.freeze([...rows].reverse());
  await Vue.nextTick();
  assert.ok(buttons[0] === view.record(95));
  assert.equal(view.record(95).props["aria-disabled"], true);
  assert.equal(view.record().props["aria-disabled"], false);
  assert.equal(unused, 0);
  assert.ok(reads < rows.length * 24);
  t.diagnostic(`${rows.length} record rows, ${reads} ID reads on reorder, ${unused} unused field reads`);
  view.store.queue = rows.slice(32);
  await Vue.nextTick();
  assert.equal(view.recordStatus(), undefined);
  assert.equal(view.clear().props.disabled, false);
});

test("record removal moves focus to the queue only when the removed button still had focus", async (t) => {
  for (const movedAway of [false, true]) {
    const removal = Promise.withResolvers();
    const view = mountQueue(t, [outputTask()], {
      removeRecord: () => removal.promise,
      refresh: async () => {
        view.store.queue = [];
      },
    });
    const button = view.record();
    const region = view.all((n) => n.props.role === "region" && n.props["aria-label"] === "任务队列")[0];
    assert.ok(region);
    assert.equal(String(region.props.tabindex), "-1");
    let focused = 0;
    region.focus = () => focused++;
    button.props.onFocus();
    button.props.onClick();
    await Vue.nextTick();
    assert.ok(view.record() === button);
    if (movedAway) button.props.onBlur();
    removal.resolve();
    await flush();
    assert.equal(view.record(), undefined);
    assert.equal(focused, movedAway ? 0 : 1);
  }
});

test("record removal refuses a previous type's rows while switching the queue filter", async (t) => {
  const writes = [];
  const view = mountQueue(t, [outputTask()], {
    removeRecord: async (id) => writes.push(id),
  });
  view.store.params.type = "bili";
  view.record().props.onClick();
  await Vue.nextTick();
  assert.equal(view.record().props["aria-disabled"], true);
  view.store.queue = [task("visible", "completed")];
  await Vue.nextTick();
  view.record().props.onClick();
  await flush();
  assert.deepEqual(writes, ["visible"]);
});

test("record removal remains locked across a cached switch until a matching poll confirms it", async (t) => {
  const removal = Promise.withResolvers();
  let writes = 0;
  let reads = 0;
  const view = mountQueue(t, [outputTask()], {
    live: true,
    removeRecord: () => {
      writes++;
      return removal.promise;
    },
    refresh: async () => {
      if (++reads === 4) view.store.queue = [];
    },
  });
  await flush();
  const button = view.record();
  button.props.onFocus();
  button.props.onClick();
  await view.activate(false);
  removal.resolve();
  await flush();
  await view.activate(true);
  await flush();
  const region = view.all((n) => n.props.role === "region")[0];
  let focused = 0;
  region.focus = () => focused++;
  assert.equal(view.record().props["aria-disabled"], true);
  view.record().props.onClick();
  await view.tick();
  assert.equal(writes, 1);
  assert.equal(view.record(), undefined);
  assert.equal(view.recordStatus(), undefined);
  assert.equal(focused, 0);
});

test("live activation and deactivation keep one existing interval on both platforms", async (t) => {
  for (const isWeb of [true, false]) {
    let calls = 0;
    const view = mountQueue(t, [], { live: true, isWeb, refresh: async () => calls++ });
    await flush();
    assert.equal(calls, 1);
    assert.deepEqual(view.intervals(), [isWeb ? 2000 : 1000]);
    assert.match(view.empty(), /^暂无任务/);
    await view.tick();
    assert.equal(calls, 2);
    await view.activate(false);
    await view.tick();
    assert.equal(calls, 2);
    assert.deepEqual(view.intervals(), []);
    await view.activate(true);
    await flush();
    assert.equal(calls, 3);
    assert.equal(view.intervals().length, 1);
  }
});

test("live first read does not imply an empty queue before the response", async (t) => {
  const pending = Promise.withResolvers();
  const view = mountQueue(t, [], { live: true, refresh: () => pending.promise });
  await Vue.nextTick();
  const before = view.empty();
  const loading = view.liveStatus()?.text;
  pending.resolve();
  await flush();
  assert.equal(before, undefined);
  assert.match(loading, /正在加载队列/);
  assert.match(view.empty(), /^暂无任务/);
});

test("live activation rejection offers recovery without a misleading empty state", async (t) => {
  const view = mountQueue(t, [], {
    live: true,
    type: "part",
    refresh: async () => {
      throw Error("fixture diagnostic");
    },
  });
  await flush();
  assert.equal(view.empty(), undefined);
  assert.match(view.liveStatus().text, /队列加载失败.*自动重试/);
  assert.doesNotMatch(view.liveStatus().text, /fixture diagnostic/);
  assert.equal(view.liveStatus().props.role, "status");
  assert.equal(view.liveStatus().props["aria-atomic"], "true");
  assert.equal(view.refresh().props.type, "button");
  assert.equal(view.notices.length, 0);
});

test("live slow reads do not overlap across ticks", async (t) => {
  let calls = 0;
  const pending = Promise.withResolvers();
  const view = mountQueue(t, [task("cached", "running")], {
    live: true,
    refresh: () => {
      calls++;
      return pending.promise;
    },
  });
  for (let i = 0; i < 5; i++) await view.tick();
  const before = calls;
  pending.resolve();
  await flush();
  assert.equal(before, 1);
  assert.deepEqual(view.names(), ["cached"]);
  await view.tick();
  assert.equal(calls, 2);
});

test("live periodic failures mark cached rows and recover without notification spam", async (t) => {
  let calls = 0;
  const view = mountQueue(t, [task("cached", "running")], {
    live: true,
    refresh: async () => {
      calls++;
      if (calls > 1 && calls < 5) throw Error("fixture diagnostic");
      if (calls === 5) view.store.queue = [task("new", "completed")];
    },
  });
  await flush();
  await view.tick();
  const status = view.liveStatus();
  assert.match(status?.text ?? "", /队列刷新失败.*上次.*自动重试/);
  const first = status.text;
  await view.tick();
  await view.tick();
  assert.ok(status === view.liveStatus());
  assert.equal(status.text, first);
  assert.doesNotMatch(first, /fixture diagnostic|cached/);
  assert.deepEqual(view.names(), ["cached"]);
  await view.tick();
  assert.deepEqual(view.names(), ["new"]);
  assert.doesNotMatch(view.liveStatus()?.text ?? "", /失败|上次/);
  assert.equal(view.notices.length, 0);
});

test("live retry reads only the queue, shares pending work and preserves keyboard focus", async (t) => {
  const pending = Promise.withResolvers();
  let reads = 0;
  const view = mountQueue(t, [], {
    live: true,
    type: "part",
    isWeb: false,
    refresh: async () => {
      reads++;
      if (reads === 1) throw Error("fixture diagnostic");
      await pending.promise;
      view.store.queue = [];
    },
  });
  await flush();
  const button = view.refresh();
  button.props.onFocus();
  const retry = button.props.onClick();
  await button.props.onClick();
  await view.tick();
  assert.equal(reads, 2);
  assert.equal(button.props["aria-busy"], true);
  assert.equal(button.props["aria-disabled"], true);
  assert.match(view.liveStatus().text, /正在刷新队列/);
  assert.equal(view.empty(), undefined);
  pending.resolve();
  await retry;
  await Vue.nextTick();
  assert.equal(view.empty(), "没有符合筛选条件的任务");
  assert.ok(button === view.refresh());
  assert.equal(button.props["aria-busy"], false);
  assert.equal(button.props["aria-disabled"], false);
  assert.equal(view.liveStatus().text, "队列已更新。");
  button.props.onBlur();
  await Vue.nextTick();
  assert.equal(view.refresh(), undefined);
  assert.equal(view.notices.length, 0);
});

test("live sync failures and a rejected retry preserve filtered rows and guard bulk actions", async (t) => {
  const writes = [];
  let reads = 0;
  const view = mountQueue(t, [actionable("active"), task("done", "completed")], {
    live: true,
    refresh: () => {
      reads++;
      if (reads === 1) throw Error("fixture diagnostic");
      if (reads === 2) return Promise.reject(Error("fixture diagnostic"));
      view.store.queue = [actionable("next"), task("new", "completed")];
    },
    confirm: async () => {
      writes.push("confirm");
      return [true];
    },
    cancel: async () => writes.push("cancel"),
    pause: async () => writes.push("pause"),
    removeBatch: async () => writes.push("clear"),
  });
  await view.filter("completed");
  assert.deepEqual(view.names(), ["done"]);
  assert.match(view.liveStatus().text, /上次.*批量操作暂不可用/);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.equal(view.refresh().props["aria-disabled"], false);
  for (const button of [view.pause(), view.cancel(), view.clear()]) {
    assert.equal(button.props.disabled, true);
    await button.props.onClick();
  }
  assert.deepEqual(writes, []);
  assert.equal(reads, 2);
  await view.filter("error");
  assert.equal(view.empty(), undefined);
  assert.match(view.liveStatus().text, /刷新失败/);
  await view.tick();
  assert.equal(view.empty(), "没有符合筛选条件的任务");
  assert.equal(view.pause().props.disabled, false);
  assert.equal(view.cancel().props.disabled, false);
  assert.equal(view.clear().props.disabled, false);
  assert.equal(view.notices.length, 0);
});

test("live late failure cannot mark a replaced list stale", async (t) => {
  const pending = Promise.withResolvers();
  const view = mountQueue(t, [], { live: true, refresh: () => pending.promise });
  view.store.queue = [actionable("fresh")];
  await Vue.nextTick();
  pending.reject(Error("fixture diagnostic"));
  await flush();
  assert.deepEqual(view.names(), ["fresh"]);
  assert.equal(view.liveStatus().text, "");
  assert.equal(view.cancel().props.disabled, false);
  assert.equal(view.refresh(), undefined);
});

test("live rejected read from an earlier activation cannot release a newer read", async (t) => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let calls = 0;
  const view = mountQueue(t, [], {
    live: true,
    refresh: () => (++calls === 1 ? first.promise : second.promise),
  });
  await view.activate(false);
  await view.activate(true);
  first.reject(Error("fixture diagnostic"));
  await flush();
  assert.match(view.liveStatus().text, /正在加载队列/);
  assert.equal(view.refresh(), undefined);
  await view.tick();
  assert.equal(calls, 2);
  second.resolve();
  await flush();
  assert.match(view.empty(), /^暂无任务/);
  assert.equal(view.notices.length, 0);
});

test("live failure while cancellation awaits confirmation prevents the stale submission", async (t) => {
  const decision = Promise.withResolvers();
  let reads = 0;
  let writes = 0;
  const view = mountQueue(t, [actionable("active")], {
    live: true,
    confirm: () => decision.promise,
    cancel: async () => writes++,
    refresh: async () => {
      if (++reads === 2) throw Error("fixture diagnostic");
    },
  });
  await flush();
  const canceling = view.cancel().props.onClick();
  await view.tick();
  decision.resolve([true]);
  await canceling;
  await Vue.nextTick();
  assert.equal(writes, 0);
  assert.equal(reads, 2);
  assert.match(view.liveStatus().text, /刷新失败/);
  assert.equal(view.refresh().props["aria-disabled"], false);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.match(view.notices[0].message.title, /未提交.*取消/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|active/);
  await view.tick();
  assert.equal(view.cancel().props.disabled, false);
});

test("live failure after a batch reuses one refresh button and retains the batch receipt", async (t) => {
  let reads = 0;
  let writes = 0;
  const view = mountQueue(t, [actionable("active")], {
    live: true,
    pause: async () => writes++,
    refresh: async () => {
      reads++;
      if (reads === 2 || reads === 3) throw Error("fixture diagnostic");
      if (reads === 4) view.store.queue = [actionable("active", "paused")];
    },
  });
  await flush();
  await view.pause().props.onClick();
  await Vue.nextTick();
  const button = view.refresh();
  assert.match(view.feedback().text, /刷新失败/);
  await view.tick();
  assert.ok(button === view.refresh());
  assert.equal(view.all((n) => n.props.class === "batch-refresh").length, 1);
  assert.match(view.liveStatus().text, /刷新失败/);
  assert.match(view.feedback().text, /暂停请求已提交 1 项/);
  assert.doesNotMatch(view.feedback().text, /刷新失败/);
  await button.props.onClick();
  await Vue.nextTick();
  assert.equal(view.liveStatus().text, "");
  assert.doesNotMatch(view.feedback().text, /刷新失败/);
  assert.equal(writes, 1);
  assert.equal(reads, 4);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
});

test("live pending automatic retry retains a stable warning until a successful read", async (t) => {
  const waiting = Promise.withResolvers();
  let reads = 0;
  const view = mountQueue(t, [task("cached", "running")], {
    live: true,
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      await waiting.promise;
      view.store.queue = [];
    },
  });
  await flush();
  const warning = view.liveStatus();
  const before = warning.text;
  const button = view.refresh();
  button.props.onFocus();
  await view.tick();
  assert.equal(button.props["aria-busy"], true);
  assert.equal(button.props["aria-disabled"], true);
  await button.props.onClick();
  for (let i = 0; i < 20; i++) await view.tick();
  assert.equal(reads, 2);
  assert.ok(warning === view.liveStatus());
  assert.equal(warning.text, before);
  assert.equal(view.notices.length, 0);
  waiting.resolve();
  await flush();
  assert.match(view.empty(), /^暂无任务/);
  assert.ok(button === view.refresh());
  assert.equal(button.props["aria-disabled"], false);
  assert.match(view.liveStatus().text, /已更新/);
  t.diagnostic("20 additional ticks during recovery, 2 reads total, 0 notifications");
});

test("unfiltered queue groups parts under the parent even when parts arrive first", (t) => {
  const view = mountQueue(t, [
    task("first", "error", "parent"),
    task("second", "completed", "parent"),
    task("other", "completed"),
    task("parent", "running"),
  ]);
  assert.deepEqual(view.names(), ["other", "parent", "first", "second"]);
  assert.equal(view.all((n) => n.tag === "n-progress").length, 3);
});

test("error filter retains failed part when the parent is running", async (t) => {
  const view = mountQueue(t, [task("parent", "running"), task("part", "error", "parent")]);
  await view.filter("error");
  assert.deepEqual(view.names(), ["part"]);
  assert.equal(view.empty(), undefined);
  assert.equal(view.all((n) => n.props.role === "status")[0].text, "显示 1 / 2 项");
  assert.equal(view.all((n) => n.props.class === "part-label").length, 1);
});

test("part-only response renders without the parent", (t) => {
  const view = mountQueue(t, [task("part", "error", "absent")], { type: "part", isWeb: false });
  assert.deepEqual(view.names(), ["part"]);
  assert.equal(view.retry().tag, "button");
});

test("empty queue and filters with no matches have different messages", async (t) => {
  const view = mountQueue(t, [task("part", "completed", "absent")]);
  await view.filter("error");
  assert.equal(view.empty(), "没有符合筛选条件的任务");
  await view.filter();
  assert.equal(view.empty(), "没有符合筛选条件的任务");
  view.store.queue = [];
  await Vue.nextTick();
  assert.match(view.empty(), /^暂无任务/);
  view.store.params.type = "part";
  await Vue.nextTick();
  assert.equal(view.empty(), "没有符合筛选条件的任务");
});

test("mixed filters keep sibling order, avoid duplicates and never mutate tasks", async (t) => {
  const tasks = [
    task("a1", "error", "A"),
    task("b1", "error", "B"),
    task("B", "error"),
    task("a2", "error", "A"),
    task("A", "running"),
    task("a3", "completed", "A"),
  ].map(Object.freeze);
  const view = mountQueue(t, tasks);
  const expected = ["B", "b1", "A", "a1", "a2", "a3"];
  assert.deepEqual(view.names(), expected);
  await view.filter("error");
  assert.deepEqual(view.names(), ["a1", "B", "b1", "a2"]);
  assert.equal(view.all((n) => n.props.class === "part-label").length, 2);
  await view.filter("running");
  assert.deepEqual(view.names(), ["A"]);
  assert.equal(view.all((n) => n.tag === "n-progress").length, 1);
  await view.filter("running", "completed", "error");
  assert.deepEqual(view.names(), expected);
  assert.ok(tasks.every((item) => !Object.hasOwn(item, "children")));
});

test("only failed tasks that allow restart expose the retry control", (t) => {
  const view = mountQueue(t, [
    { ...task("unsupported", "error", "parent"), action: [] },
    { ...task("done", "completed"), action: ["restart"] },
  ]);
  assert.deepEqual(view.names(), ["unsupported", "done"]);
  assert.equal(view.retry(), undefined);
});

test("task errors expose a keyboard-readable disclosure instead of an icon-only tooltip", (t) => {
  const detail = "fixture failure details with a long path-like value that must wrap safely";
  const view = mountQueue(t, [{ ...task("failed", "error"), error: detail }]);
  const disclosure = view.all((n) => n.tag === "summary" && /任务错误/.test(n.text))[0];
  assert.ok(disclosure, "failed task should expose a native disclosure summary");
  assert.equal(disclosure.props.tabindex, undefined);
  const message = view.all((n) => n.props.class === "task-error-text")[0];
  assert.ok(message, "expanded error details should be present in the accessible tree");
  assert.equal(message.props.role, "alert");
  assert.equal(message.text, detail);
  assert.equal(view.all((n) => n.tag === "n-icon" && n.props.title === detail).length, 0);
});

test("task error disclosure is absent for healthy rows and updates in place", async (t) => {
  const view = mountQueue(t, [task("healthy", "completed"), { ...task("failed", "error"), error: "first" }]);
  assert.equal(view.all((n) => n.props.class === "task-error").length, 1);
  assert.equal(view.all((n) => n.props.class === "task-error-text")[0].text, "first");
  view.store.queue[1].error = "second\nwith a new line";
  await Vue.nextTick();
  assert.equal(view.all((n) => n.props.class === "task-error-text")[0].text, "second\nwith a new line");
  view.store.queue = [task("healthy", "completed")];
  await Vue.nextTick();
  assert.equal(view.all((n) => n.props.class === "task-error").length, 0);
  assert.equal(view.all((n) => n.props.role === "alert").length, 0);
});

test("multiple task errors remain associated with their own rows", (t) => {
  const view = mountQueue(t, [
    { ...task("one", "error"), name: "第一项", error: "first detail" },
    { ...task("two", "error"), name: "第二项", error: "second detail" },
  ]);
  const summaries = view.all((n) => n.tag === "summary");
  const messages = view.all((n) => n.props.class === "task-error-text");
  assert.equal(summaries.length, 2);
  assert.deepEqual(messages.map((node) => node.text), ["first detail", "second detail"]);
  assert.ok(messages.every((node) => node.props.role === "alert"));
});

test("task error disclosure keeps long and multiline details within the row", (t) => {
  const source = readFileSync(resolve(__dirname, "../../src/renderer/src/pages/Queue/components/item.vue"), "utf8");
  assert.match(source, /\.name-container[\s\S]*flex-wrap:\s*wrap/);
  assert.match(source, /\.task-error[\s\S]*overflow-wrap:\s*anywhere/);
  assert.match(source, /\.task-error-text[\s\S]*max-height:\s*12rem[\s\S]*white-space:\s*pre-wrap[\s\S]*overflow:\s*auto/);
  assert.match(source, /summary[\s\S]*:focus-visible[\s\S]*outline:\s*2px/);
});

test("secondary queue actions use native keyboard buttons", (t) => {
  const source = readFileSync(
    resolve(__dirname, "../../src/renderer/src/pages/Queue/components/item.vue"),
    "utf8",
  );
  const activeSource = source.replace(/<!--[\s\S]*?-->/g, "");
  assert.doesNotMatch(activeSource, /class="btn pointer"/);
  for (const label of ["添加视频", "编辑名称", "打开文件夹", "打开文件", "下载", "打开稿件"]) {
    assert.match(source, new RegExp(`aria-label=\\"[^\\n]*${label}`));
  }

  const view = mountQueue(t, [
    { ...task("running-bili", "running"), type: "bili" },
    { ...task("running-part", "running"), type: "part" },
    { ...task("completed-bili", "completed"), type: "bili", output: "123" },
    outputTask(),
  ], { isWeb: false });
  const buttons = view.all((node) => node.tag === "button" && node.props.class === "icon-button");
  assert.ok(buttons.length >= 5, "secondary actions should be focusable buttons");
  assert.ok(buttons.every((button) => button.props.type === "button"));
  assert.ok(buttons.every((button) => typeof button.props["aria-label"] === "string"));
  assert.equal(view.all((node) => node.tag === "n-icon" && node.props.class === "btn pointer").length, 0);

  const webView = mountQueue(t, [outputTask()], { isWeb: true });
  const download = webView.all(
    (node) => node.tag === "button" && node.props["aria-label"]?.includes("下载"),
  )[0];
  assert.ok(download, "web output should expose a keyboard download button");
  assert.equal(download.props.type, "button");
});

test("all 64 status selections display every match exactly once", async (t) => {
  const statuses = ["pending", "running", "paused", "completed", "error", "canceled"];
  const tasks = [
    ...statuses.map((status) => task(status, status, "parent")),
    task("parent", "running"),
    task("other", "paused", "absent"),
  ];
  const view = mountQueue(t, tasks);
  for (let mask = 0; mask < 2 ** statuses.length; mask++) {
    const selected = statuses.filter((_, index) => mask & (1 << index));
    await view.filter(...selected);
    const matches = tasks.filter((item) => selected.includes(item.status));
    assert.deepEqual(view.names().sort(), matches.map((item) => item.name).sort());
  }
});

test("parent-last list avoids quadratic ID scans and reading unused metadata", (t) => {
  let idReads = 0;
  let metadataReads = 0;
  const tasks = Array.from({ length: 128 }, (_, index) => task(String(index), "error", "parent"));
  tasks.push(task("parent", "running"));
  for (const item of tasks) {
    const id = item.taskId;
    Object.defineProperty(item, "taskId", {
      get() {
        idReads++;
        return id;
      },
    });
    Object.defineProperty(item, "unused", { enumerable: true, get: () => metadataReads++ });
  }
  const view = mountQueue(t, tasks);
  assert.equal(view.names().length, tasks.length);
  assert.equal(metadataReads, 0);
  assert.ok(idReads < tasks.length * 10);
  t.diagnostic(`${tasks.length} rows, ${idReads} ID reads, ${metadataReads} unused field reads`);
});

test("filtered summary warns that bulk cancellation still targets the parent once", async (t) => {
  const calls = [];
  const tasks = [
    { ...task("parent", "running"), action: ["kill"] },
    { ...task("part", "pending", "parent"), action: ["kill"] },
  ];
  const view = mountQueue(t, tasks, {
    confirm: async () => [true],
    cancel: async (id) => calls.push(id),
  });
  await view.filter("pending");
  assert.deepEqual(view.names(), ["part"]);
  assert.equal(view.all((n) => n.text.includes("批量操作可能影响")).length, 1);
  await view.all((n) => n.tag === "n-button" && n.props.type === "error")[0].props.onClick();
  assert.deepEqual(calls, ["parent"]);
});

test("rejected retry gives safe feedback and allows another attempt", async (t) => {
  const calls = [];
  const view = mountQueue(t, [task("failed", "error")], {
    restart: async (id) => {
      calls.push(id);
      throw Error("fixture diagnostic");
    },
  });
  await view.retry().props.onClick();
  await flush();
  assert.equal(view.notices[0]?.level, "error");
  assert.match(view.notices[0].message.title, /重试失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic/);
  view.retry().props.onClick();
  await flush();
  assert.deepEqual(calls, ["failed", "failed"]);
});

test("the same named native retry button is reused for the standalone row", async (t) => {
  const view = mountQueue(t, [task("parent", "running"), task("part", "error", "parent")]);
  const button = view.retry();
  await view.filter("error");
  assert.ok(button === view.retry(), "the rendered button should be reused");
  assert.equal(button.tag, "button");
  assert.equal(button.props.type, "button");
  assert.match(button.props["aria-label"], /重试.*part/);
});

test("in-flight retry is locked by task even across filtering out and back in", async (t) => {
  const calls = [];
  const pending = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  const view = mountQueue(t, [task("parent", "running"), task("part", "error", "parent")], {
    restart: (id) => {
      calls.push(id);
      return pending.promise;
    },
    refresh: () => refresh.promise,
  });
  await view.filter("error");
  view.retry().props.onClick();
  view.retry().props.onClick();
  await view.filter("running");
  await view.filter("error");
  view.retry().props.onClick();
  assert.deepEqual(calls, ["part"]);
  assert.equal(view.retry().props["aria-busy"], true);
  pending.resolve();
  await flush();
  view.retry().props.onClick();
  assert.deepEqual(calls, ["part"]);
  refresh.resolve();
  await flush();
  assert.equal(view.retry().props["aria-busy"], false);
});

test("retry refresh removes only the recovered part from the filtered view", async (t) => {
  const calls = [];
  const view = mountQueue(t, [task("one", "error", "A"), task("two", "error", "B")], {
    restart: async (id) => calls.push(id),
    refresh: async () => {
      calls.push("refresh");
      view.store.queue = [task("two", "error", "B"), task("one", "running", "A")];
    },
  });
  await view.filter("error");
  view.retry().props.onClick();
  await flush();
  assert.deepEqual(calls, ["one", "refresh"]);
  assert.deepEqual(view.names(), ["two"]);
  assert.equal(view.notices.length, 0);
});

test("pending retry does not block another task with the same display name", async (t) => {
  const pending = Promise.withResolvers();
  const calls = [];
  const tasks = ["one", "two"].map((id) => ({ ...task(id, "error", "parent"), name: "part" }));
  const view = mountQueue(t, tasks, {
    restart: async (id) => {
      calls.push(id);
      if (id === "one") await pending.promise;
    },
  });
  view.retry(0).props.onClick();
  await Vue.nextTick();
  assert.equal(view.retry(0).props["aria-disabled"], true);
  assert.equal(view.retry(1).props["aria-disabled"], false);
  view.retry(1).props.onClick();
  pending.resolve();
  await flush();
  assert.deepEqual(calls, ["one", "two"]);
});

test("refresh failure after accepted retry does not suggest resubmitting", async (t) => {
  const calls = [];
  const view = mountQueue(t, [task("part", "error", "parent")], {
    restart: async (id) => calls.push(id),
    refresh: async () => {
      throw Error("fixture diagnostic");
    },
  });
  await view.retry().props.onClick();
  await flush();
  assert.deepEqual(calls, ["part"]);
  assert.equal(view.notices[0]?.level, "warning");
  assert.match(view.notices[0].message.title, /已提交.*刷新失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic/);
});

test("receipt prevents resubmitting a stale part through clicks and status filters", async (t) => {
  let submits = 0;
  let reads = 0;
  const view = mountQueue(t, [task("parent", "running"), task("part", "error", "parent")], {
    restart: async () => submits++,
    refresh: async () => { reads++; throw Error("fixture diagnostic"); },
  });
  view.retry().props.onClick();
  await flush();
  view.retry().props.onClick();
  await flush();
  await view.filter("running");
  assert.ok(!view.retry());
  await view.filter("error");
  view.retry().props.onClick();
  await flush();
  assert.equal(submits, 1);
  assert.equal(reads, 1);
  assert.equal(view.notices.length, 1);
  assert.equal(view.retry().props["aria-disabled"], true);
});

test("receipt explains the accepted retry and offers a read-only way to recover", async (t) => {
  let reads = 0;
  let submits = 0;
  const view = mountQueue(t, [{ ...task("internal-id", "error"), name: "任务甲" }], {
    restart: async () => submits++,
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = [task("internal-id", "running")];
    },
  });
  const button = view.retry();
  button.props.onClick();
  await flush();
  assert.ok(button === view.retry());
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(button.props["aria-busy"], false);
  assert.match(button.props["aria-label"], /重试已提交.*任务甲/);
  assert.match(view.all((n) => n.text.includes("待刷新"))[0]?.text ?? "", /待刷新/);
  const status = view.retryStatus();
  assert.equal(status.props.role, "status");
  assert.equal(status.props["aria-atomic"], "true");
  assert.match(status.text, /1 项.*重试已提交.*刷新/);
  assert.doesNotMatch(status.text + JSON.stringify(view.notices), /fixture diagnostic|internal-id|任务甲/);
  const refresh = view.refresh();
  assert.equal(refresh.props.type, "button");
  await refresh.props.onClick();
  await Vue.nextTick();
  assert.equal(reads, 2);
  assert.equal(submits, 1);
  assert.ok(!view.retryStatus() && !view.retry() && !view.refresh());
});

test("receipt is unnecessary when the submitted retry itself was rejected", async (t) => {
  let submits = 0;
  const view = mountQueue(t, [task("one", "error")], {
    restart: async () => { submits++; throw Error("fixture diagnostic"); },
  });
  for (let i = 0; i < 2; i++) {
    view.retry().props.onClick();
    await flush();
    assert.equal(view.retry().props["aria-disabled"], false);
    assert.ok(!view.retryStatus() && !view.refresh());
  }
  assert.equal(submits, 2);
  assert.deepEqual(view.notices.map((n) => n.level), ["error", "error"]);
});

test("receipt ignores late refresh errors once another read replaced the list", async (t) => {
  const pending = Promise.withResolvers();
  const view = mountQueue(t, [task("one", "error")], {
    restart: async () => {},
    refresh: () => pending.promise,
  });
  view.retry().props.onClick();
  await flush();
  view.store.queue = [task("one", "running")];
  await Vue.nextTick();
  pending.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(view.notices.length, 0);
  assert.ok(!view.retry() && !view.refresh() && !view.retryStatus());
});

test("receipt allows another deliberate attempt after a fresh failure for the same ID", async (t) => {
  let submits = 0;
  const view = mountQueue(t, [task("one", "error")], {
    restart: async () => submits++,
    refresh: async () => { throw Error("fixture diagnostic"); },
  });
  view.retry().props.onClick();
  await flush();
  view.store.queue = [task("one", "error")];
  await Vue.nextTick();
  assert.equal(view.retry().props["aria-disabled"], false);
  assert.ok(!view.retryStatus());
  view.retry().props.onClick();
  await flush();
  assert.equal(submits, 2);
});

test("receipt distinguishes identical names and keeps other retries usable", async (t) => {
  const calls = [];
  const parts = ["first", "second"].map((id) => ({ ...task(id, "error", "main"), name: "同名" }));
  const view = mountQueue(t, parts, {
    restart: async (id) => calls.push(id),
    refresh: () => { throw Error("fixture diagnostic"); },
  });
  view.retry().props.onClick();
  await flush();
  assert.equal(view.retry(0).props["aria-disabled"], true);
  assert.equal(view.retry(1).props["aria-disabled"], false);
  view.retry(1).props.onClick();
  await flush();
  assert.deepEqual(calls, ["first", "second"]);
  assert.match(view.retryStatus().text, /2 项/);
  await view.filter("running");
  assert.match(view.retryStatus().text, /2 项/);
  assert.equal(view.all((n) => n.props.class === "batch-refresh").length, 1);
  await view.filter("error");
  assert.equal(view.retry(1).props["aria-disabled"], true);
  assert.doesNotMatch(JSON.stringify(view.notices) + view.retryStatus().text, /同名|first|second|diagnostic/);
});

test("receipt survives manual failure and poll overlap until a focused refresh succeeds", async (t) => {
  const pending = Promise.withResolvers();
  let submits = 0;
  let reads = 0;
  const view = mountQueue(t, [task("one", "error")], {
    live: true,
    isWeb: false,
    restart: async () => submits++,
    refresh: async () => {
      if (++reads === 1) return;
      if (reads < 4) throw Error("fixture diagnostic");
      await pending.promise;
      view.store.queue = [task("one", "error")];
    },
  });
  await flush();
  const retry = view.retry();
  retry.props.onClick();
  await flush();
  const button = view.refresh();
  button.props.onFocus();
  await button.props.onClick();
  await Vue.nextTick();
  assert.match(view.liveStatus().text, /刷新失败/);
  assert.match(view.retryStatus().text, /1 项/);
  const reading = button.props.onClick();
  await Vue.nextTick();
  assert.equal(button.props["aria-busy"], true);
  await button.props.onClick();
  await view.tick();
  retry.props.onClick();
  await flush();
  assert.equal(reads, 4);
  assert.equal(submits, 1);
  assert.equal(view.notices.length, 1);
  pending.resolve();
  await reading;
  await Vue.nextTick();
  assert.ok(button === view.refresh() && retry === view.retry());
  assert.ok(!view.retryStatus());
  assert.match(view.liveStatus().text, /已更新/);
  assert.equal(retry.props["aria-disabled"], false);
  button.props.onBlur();
  await Vue.nextTick();
  assert.ok(!view.refresh());
});

test("receipt and a batch result share recovery without replaying either action", async (t) => {
  const calls = [];
  let reads = 0;
  const view = mountQueue(t, [task("one", "error"), actionable("two")], {
    pause: async (id) => calls.push(id),
    restart: async (id) => calls.push(id),
    refresh: async () => {
      if (++reads < 3) throw Error("fixture diagnostic");
      view.store.queue = [task("two", "paused"), task("one", "running")];
    },
  });
  view.retry().props.onClick();
  await flush();
  await view.pause().props.onClick();
  await Vue.nextTick();
  assert.match(view.feedback().text, /暂停.*刷新失败/);
  assert.match(view.retryStatus().text, /1 项/);
  assert.equal(view.all((n) => n.props.class === "batch-refresh").length, 1);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.ok(!view.retryStatus() && !view.retry());
  assert.match(view.feedback().text, /暂停请求已提交 1 项/);
  assert.doesNotMatch(view.feedback().text, /刷新失败/);
  assert.deepEqual(calls, ["one", "two"]);
  assert.equal(reads, 3);
});

test("receipt survives a poll started before submission that returns the old failed row", async (t) => {
  const oldRead = Promise.withResolvers();
  let submits = 0;
  let reads = 0;
  const view = mountQueue(t, [task("one", "error")], {
    live: true,
    restart: async () => submits++,
    refresh: async () => {
      reads++;
      if (reads === 1) await oldRead.promise;
      else if (reads === 2) throw Error("fixture diagnostic");
      view.store.queue = [task("one", "error")];
    },
  });
  view.retry().props.onClick();
  await flush();
  assert.equal(view.retry().props["aria-disabled"], true);
  oldRead.resolve();
  await flush();
  view.retry().props.onClick();
  await flush();
  assert.equal(submits, 1);
  assert.match(view.retryStatus().text, /1 项/);
  await view.tick();
  assert.equal(reads, 3);
  assert.equal(view.retry().props["aria-disabled"], false);
  assert.ok(!view.retryStatus());
});

test("receipt uses the list at acceptance, not the one at the original click", async (t) => {
  const accepted = Promise.withResolvers();
  const view = mountQueue(t, [task("one", "error")], {
    restart: () => accepted.promise,
    refresh: async () => { throw Error("fixture diagnostic"); },
  });
  view.retry().props.onClick();
  view.store.queue = [task("one", "error")];
  await Vue.nextTick();
  accepted.resolve();
  await flush();
  assert.equal(view.retry().props["aria-disabled"], true);
  assert.match(view.retryStatus().text, /1 项/);
  view.store.queue = [];
  await Vue.nextTick();
  assert.ok(!view.retryStatus() && !view.refresh());
  assert.match(view.empty(), /暂无任务/);
});

test("receipt rejects old evidence even when the poll finishes before the retry read fails", async (t) => {
  const poll = Promise.withResolvers();
  const after = Promise.withResolvers();
  let reads = 0;
  const view = mountQueue(t, [task("one", "error")], {
    live: true,
    restart: async () => {},
    refresh: async () => {
      const read = ++reads;
      if (read === 1) await poll.promise;
      if (read === 2) return after.promise;
      view.store.queue = [task("one", "error")];
    },
  });
  view.retry().props.onClick();
  await flush();
  poll.resolve();
  await flush();
  after.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(view.retry().props["aria-disabled"], true);
  assert.match(view.retryStatus().text, /1 项/);
  await view.tick();
  assert.equal(view.retry().props["aria-disabled"], false);
});

test("receipt releases only retries accepted before the successful read began", async (t) => {
  const read = Promise.withResolvers();
  let reads = 0;
  const rows = () => [task("one", "error"), task("two", "error")];
  const view = mountQueue(t, rows(), {
    restart: async () => {},
    refresh: async () => {
      if (++reads === 2) await read.promise;
      else if (reads < 4) throw Error("fixture diagnostic");
      view.store.queue = rows();
    },
  });
  view.retry().props.onClick();
  await flush();
  const manual = view.refresh().props.onClick();
  view.retry(1).props.onClick();
  await flush();
  assert.match(view.retryStatus().text, /2 项/);
  read.resolve();
  await manual;
  await Vue.nextTick();
  assert.equal(view.retry(0).props["aria-disabled"], false);
  assert.equal(view.retry(1).props["aria-disabled"], true);
  assert.match(view.retryStatus().text, /1 项/);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.equal(view.retry(1).props["aria-disabled"], false);
  assert.ok(!view.retryStatus());
});

test("receipt persists across cached page switches and repeated poll failures", async (t) => {
  let reads = 0;
  let submits = 0;
  const view = mountQueue(t, [task("one", "error")], {
    live: true,
    restart: async () => submits++,
    refresh: async () => {
      if (++reads === 1) return;
      if (reads < 6) throw Error("fixture diagnostic");
      view.store.queue = [task("one", "running")];
    },
  });
  await flush();
  view.retry().props.onClick();
  await flush();
  await view.activate(false);
  assert.deepEqual(view.intervals(), []);
  await view.activate(true);
  await flush();
  const status = view.retryStatus();
  assert.match(status.text, /1 项/);
  assert.deepEqual(view.intervals(), [2000]);
  await view.tick();
  await view.tick();
  view.retry().props.onClick();
  await flush();
  assert.equal(submits, 1);
  assert.equal(view.notices.length, 1);
  assert.ok(status === view.retryStatus());
  await view.tick();
  assert.equal(reads, 6);
  assert.ok(!view.retry() && !view.retryStatus() && !view.refresh());
  assert.equal(view.liveStatus().text, "");
});

test("receipt clears on a newer successful read even with an earlier read pending", async (t) => {
  const earlier = Promise.withResolvers();
  let reads = 0;
  const view = mountQueue(t, [task("one", "error")], {
    live: true,
    restart: async () => {},
    refresh: async () => {
      if (++reads === 1) return earlier.promise;
      if (reads === 2) throw Error("fixture diagnostic");
      view.store.queue = [task("one", "error")];
    },
  });
  view.retry().props.onClick();
  await flush();
  assert.equal(view.retry().props["aria-disabled"], true);
  await view.activate(false);
  await view.activate(true);
  await flush();
  assert.equal(view.retry().props["aria-disabled"], false);
  assert.ok(!view.retryStatus());
  earlier.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(view.notices.length, 1);
  assert.equal(view.liveStatus().text, "");
  assert.ok(!view.retryStatus() && !view.refresh());
});

test("receipt preserves row identity and avoids copying unrelated fields during recovery", async (t) => {
  let idReads = 0;
  let unused = 0;
  const rows = Array.from({ length: 64 }, (_, index) => Object.freeze({
    ...task(String(index), "error"),
    get taskId() { idReads++; return String(index); },
    get unused() { return unused++; },
  }));
  let reads = 0;
  const view = mountQueue(t, Object.freeze(rows), {
    restart: async () => {},
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = Object.freeze([...rows].reverse());
    },
  });
  const first = view.retry();
  idReads = 0;
  first.props.onClick();
  await flush();
  assert.ok(first === view.retry());
  assert.equal(first.props["aria-disabled"], true);
  idReads = 0;
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.ok(first === view.retry(rows.length - 1));
  assert.equal(first.props["aria-disabled"], false);
  assert.equal(unused, 0);
  assert.ok(idReads < rows.length * 24);
  t.diagnostic(`${rows.length} reordered rows, ${idReads} ID reads during recovery, ${unused} unused field reads`);
});

test("receipt keeps stale rows guarded if a recovery read publishes no replacement", async (t) => {
  let reads = 0;
  let submits = 0;
  const view = mountQueue(t, [task("one", "error")], {
    restart: async () => submits++,
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      if (reads === 3) view.store.queue = [task("one", "error")];
    },
  });
  view.retry().props.onClick();
  await flush();
  const button = view.refresh();
  button.props.onFocus();
  await button.props.onClick();
  await Vue.nextTick();
  assert.equal(view.retry().props["aria-disabled"], true);
  assert.doesNotMatch(view.liveStatus().text, /已更新/);
  assert.match(view.retryStatus().text, /待|刷新/);
  await button.props.onClick();
  await Vue.nextTick();
  assert.equal(view.retry().props["aria-disabled"], false);
  assert.equal(submits, 1);
  assert.equal(reads, 3);
});

test("launch routes waiting and paused tasks to different operations on both platforms", async (t) => {
  for (const isWeb of [true, false]) {
    const calls = [];
    const view = mountQueue(t, [task("first", "pending"), task("second", "paused")], {
      isWeb,
      start: async (id) => calls.push(["start", id]),
      resume: async (id) => calls.push(["resume", id]),
      refresh: async () => {
        calls.push(["read"]);
        view.store.queue = view.store.queue.slice(1);
      },
    });
    view.launch().props.onClick();
    await flush();
    view.launch().props.onClick();
    await flush();
    assert.deepEqual(calls, [["start", "first"], ["read"], ["resume", "second"], ["read"]]);
    assert.equal(view.notices.length, 0);
    assert.ok(!view.launch() && !view.refresh());
  }
});

test("launch waits for start acceptance before requesting updated rows", async (t) => {
  const pending = Promise.withResolvers();
  let accepted = false;
  const reads = [];
  const view = mountQueue(t, [task("one", "pending")], {
    start: async () => {
      await pending.promise;
      accepted = true;
    },
    refresh: async () => {
      reads.push(accepted);
      view.store.queue = [task("one", accepted ? "running" : "pending")];
    },
  });
  view.launch().props.onClick();
  await flush();
  const earlyReads = reads.length;
  pending.resolve();
  await flush();
  assert.equal(earlyReads, 0);
  assert.deepEqual(reads, [true]);
  assert.equal(view.launch(), undefined);
  assert.equal(view.all((n) => n.props.class === "status")[0].text, "运行中");
});

test("launch blocks rapid resume and resubmission across hidden parts", async (t) => {
  const pending = Promise.withResolvers();
  let accepted = false;
  let submits = 0;
  let reads = 0;
  const view = mountQueue(t, [task("parent", "running"), task("part", "paused", "parent")], {
    resume: async () => {
      submits++;
      await pending.promise;
      accepted = true;
    },
    refresh: async () => {
      reads++;
      view.store.queue = [task("part", accepted ? "running" : "paused", "parent")];
    },
  });
  view.launch().props.onClick();
  view.launch().props.onClick();
  await view.filter("running");
  assert.ok(!view.launch());
  await view.filter("paused");
  view.launch().props.onClick();
  const before = [submits, reads];
  pending.resolve();
  await flush();
  assert.deepEqual(before, [1, 0]);
  assert.deepEqual([submits, reads], [1, 1]);
  assert.match(view.empty(), /筛选/);
});

test("launch reports synchronous start errors and retains the original control", async (t) => {
  let reads = 0;
  const view = mountQueue(t, [task("one", "pending")], {
    start: () => { throw Error("fixture diagnostic"); },
    refresh: async () => reads++,
  });
  const button = view.launch();
  button.props.onClick();
  await flush();
  assert.equal(reads, 0);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["error"]);
  assert.match(view.notices[0].message.title, /开始失败/);
  assert.equal(button.props["aria-busy"], false);
  assert.equal(button.props["aria-disabled"], false);
  assert.ok(button === view.launch() && !view.launchStatus());
});

test("launch handles a refused resume without reading and allows a deliberate retry", async (t) => {
  let submits = 0;
  let reads = 0;
  const view = mountQueue(t, [{ ...task("internal-id", "paused"), name: "任务甲" }], {
    resume: async () => {
      if (++submits === 1) throw Error("fixture diagnostic");
    },
    refresh: async () => { reads++; view.store.queue = [task("internal-id", "running")]; },
  });
  const button = view.launch();
  button.props.onClick();
  await flush();
  assert.equal(reads, 0);
  assert.equal(view.notices[0]?.level, "error");
  assert.match(view.notices[0].message.title, /恢复失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic|internal-id|任务甲/);
  assert.ok(view.launch() === button && !view.refresh());
  assert.equal(button.props["aria-disabled"], false);
  button.props.onClick();
  await flush();
  assert.deepEqual([submits, reads, view.notices.length], [2, 1, 1]);
});

test("launch distinguishes accepted start from a failed refresh and never repeats the start", async (t) => {
  let submits = 0;
  let reads = 0;
  const view = mountQueue(t, [{ ...task("internal-id", "pending"), name: "任务甲" }], {
    start: async () => submits++,
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = [task("internal-id", "running")];
    },
  });
  const button = view.launch();
  button.props.onClick();
  await flush();
  button.props.onClick();
  await flush();
  assert.deepEqual([submits, reads], [1, 1]);
  assert.ok(button === view.launch());
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(button.props["aria-busy"], false);
  assert.match(button.props["aria-label"], /开始请求已提交.*待刷新.*任务甲/);
  assert.equal(view.notices[0]?.level, "warning");
  assert.match(view.notices[0].message.title, /开始请求已提交.*刷新失败/);
  const status = view.launchStatus();
  assert.equal(status.props.role, "status");
  assert.equal(status.props["aria-atomic"], "true");
  assert.match(status.text, /1 项开始请求已提交.*刷新/);
  assert.doesNotMatch(status.text + JSON.stringify(view.notices), /internal-id|任务甲|diagnostic/);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.deepEqual([submits, reads, view.notices.length], [1, 2, 1]);
  assert.ok(!view.launchStatus() && !view.launch() && !view.refresh());
});

test("launch uses named native buttons for keyboard users and exposes pending state", async (t) => {
  const pending = Promise.withResolvers();
  const view = mountQueue(t, [task("甲", "pending"), task("乙", "paused"), task("丙", "running")], {
    resume: () => pending.promise,
    refresh: async () => { view.store.queue = []; },
  });
  const button = view.launch(1);
  assert.equal(button.tag, "button");
  assert.equal(button.props.type, "button");
  assert.match(view.launch().props["aria-label"], /开始.*甲/);
  assert.match(button.props["aria-label"], /恢复.*乙/);
  assert.ok(!view.launch(2));
  button.props.onClick();
  await Vue.nextTick();
  assert.equal(button.props["aria-busy"], true);
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(button.props.disabled, true);
  assert.match(button.props["aria-label"], /恢复中.*乙/);
  assert.equal(view.launch().props["aria-disabled"], false);
  pending.resolve();
  await flush();
});

test("launch retains the accepted operation while a delayed read is pending", async (t) => {
  const reading = Promise.withResolvers();
  let submits = 0;
  const view = mountQueue(t, [task("first", "paused"), task("second", "running")], {
    resume: async () => submits++,
    refresh: () => reading.promise,
  });
  const button = view.launch();
  button.props.onClick();
  await flush();
  assert.ok(button === view.launch());
  assert.match(button.props["aria-label"], /恢复请求已提交.*刷新中/);
  assert.equal(button.props["aria-busy"], true);
  assert.equal(button.props["aria-disabled"], true);
  button.props.onClick();
  await view.filter("running");
  reading.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(view.notices[0]?.level, "warning");
  assert.match(view.launchStatus().text, /1 项恢复请求已提交/);
  await view.filter("paused");
  assert.equal(view.launch().props.disabled, false);
  view.launch().props.onClick();
  await flush();
  assert.equal(submits, 1);
  assert.equal(view.launch().props["aria-busy"], false);
  assert.equal(view.launch().props["aria-disabled"], true);
});

test("launch separates identical names and combines start, resume and retry recovery", async (t) => {
  const pending = Promise.withResolvers();
  const calls = [];
  let reads = 0;
  const rows = ["pending", "paused", "error"].map((status, i) => ({
    ...task("item-" + i, status, "parent"),
    name: "同名",
  }));
  const view = mountQueue(t, rows, {
    start: (id) => { calls.push(["start", id]); return pending.promise; },
    resume: async (id) => calls.push(["resume", id]),
    restart: async (id) => calls.push(["retry", id]),
    refresh: () => {
      if (++reads <= 3) throw Error("fixture diagnostic");
      view.store.queue = [];
    },
  });
  view.launch().props.onClick();
  view.launch(1).props.onClick();
  view.retry().props.onClick();
  await flush();
  assert.match(view.launchStatus().text, /^1 项恢复请求已提交/);
  assert.match(view.retryStatus().text, /1 项任务的重试已提交/);
  assert.equal(view.launch().props["aria-busy"], true);
  pending.resolve();
  await flush();
  await view.filter("completed");
  const status = view.launchStatus().text;
  assert.match(status, /1 项开始请求已提交.*1 项恢复请求已提交/);
  assert.doesNotMatch(status + JSON.stringify(view.notices), /同名|item-|fixture diagnostic/);
  assert.deepEqual(view.notices.map((n) => n.level), ["warning", "warning", "warning"]);
  assert.equal(view.all((n) => n.tag === "button").length, 1);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.equal(reads, 4);
  assert.deepEqual(calls, [["start", "item-0"], ["resume", "item-1"], ["retry", "item-2"]]);
  assert.ok(!view.refresh() && !view.retryStatus() && !view.launchStatus());
});

test("launch keeps the original operation when a poll changes the available action", async (t) => {
  const submitted = Promise.withResolvers();
  const calls = [];
  let reads = 0;
  const view = mountQueue(t, [task("one", "pending")], {
    start: () => { calls.push("start"); return submitted.promise; },
    resume: async () => calls.push("resume"),
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = [task("one", reads === 2 ? "paused" : "running")];
    },
  });
  const button = view.launch();
  button.props.onClick();
  view.store.queue = [task("one", "paused")];
  await Vue.nextTick();
  button.props.onClick();
  assert.match(button.props["aria-label"], /正在提交开始请求/);
  submitted.resolve();
  await flush();
  assert.match(view.launchStatus().text, /开始请求已提交/);
  assert.match(view.notices[0].message.title, /开始请求已提交/);
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.ok(button === view.launch());
  assert.match(button.props["aria-label"], /恢复任务/);
  button.props.onClick();
  await flush();
  assert.deepEqual(calls, ["start", "resume"]);
  assert.equal(reads, 3);
  assert.ok(!view.launch());
});

test("launch rejects a click on a row already replaced before the render tick", async (t) => {
  const calls = [];
  const view = mountQueue(t, [task("old", "pending")], {
    start: async (id) => calls.push(id),
    refresh: async () => { view.store.queue = []; },
  });
  const oldButton = view.launch();
  view.store.queue = [task("new", "pending")];
  oldButton.props.onClick();
  await Vue.nextTick();
  view.launch().props.onClick();
  await flush();
  assert.deepEqual(calls, ["new"]);
});

test("launch supports desktop manual recovery without losing refresh focus or replaying", async (t) => {
  const recovery = Promise.withResolvers();
  let reads = 0;
  let submits = 0;
  const view = mountQueue(t, [task("one", "pending")], {
    live: true,
    isWeb: false,
    start: async () => submits++,
    refresh: async () => {
      if (++reads === 1) return;
      if (reads < 4) throw Error("fixture diagnostic");
      await recovery.promise;
      view.store.queue = [task("one", "running")];
    },
  });
  await flush();
  view.launch().props.onClick();
  await flush();
  const button = view.refresh();
  button.props.onFocus();
  await button.props.onClick();
  await Vue.nextTick();
  assert.match(view.liveStatus().text, /刷新失败/);
  assert.ok(view.launchStatus());
  const pending = button.props.onClick();
  button.props.onClick();
  await view.tick();
  assert.equal(button.props["aria-busy"], true);
  assert.equal(button.props["aria-disabled"], true);
  assert.deepEqual(view.intervals(), [1000]);
  recovery.resolve();
  await pending;
  await Vue.nextTick();
  assert.ok(view.refresh() === button);
  assert.match(view.liveStatus().text, /已更新/);
  assert.ok(!view.launchStatus());
  button.props.onBlur();
  await Vue.nextTick();
  assert.ok(!view.refresh());
  assert.deepEqual([submits, reads, view.notices.length], [1, 4, 1]);
});

test("launch ignores a delayed read failure after a poll has already confirmed the request", async (t) => {
  const delayed = Promise.withResolvers();
  let reads = 0;
  const view = mountQueue(t, [task("one", "paused")], {
    live: true,
    resume: async () => {},
    refresh: async () => {
      if (++reads === 1) return;
      if (reads === 2) return delayed.promise;
      view.store.queue = [task("one", "running")];
    },
  });
  await flush();
  view.launch().props.onClick();
  await flush();
  await view.tick();
  assert.ok(!view.launch() && !view.launchStatus());
  delayed.reject(Error("fixture diagnostic"));
  await flush();
  assert.equal(reads, 3);
  assert.equal(view.notices.length, 0);
  assert.ok(!view.launchStatus() && !view.refresh());
});

for (const refreshed of [false, true]) {
  test("launch guards a late pre-submit poll after refresh " + (refreshed ? "success" : "failure"), async (t) => {
    const old = Promise.withResolvers();
    let submits = 0;
    let reads = 0;
    const view = mountQueue(t, [task("one", "pending")], {
      live: true,
      start: async () => submits++,
      refresh: async () => {
        const read = ++reads;
        if (read === 1) await old.promise;
        if (read === 2 && !refreshed) throw Error("fixture diagnostic");
        view.store.queue = [task("one", read === 2 ? "running" : "pending")];
      },
    });
    view.launch().props.onClick();
    await flush();
    if (refreshed) assert.ok(!view.launch() && !view.launchStatus());
    old.resolve();
    await flush();
    view.launch().props.onClick();
    await flush();
    assert.equal(submits, 1);
    assert.equal(reads, 2);
    assert.match(view.launchStatus().text, /1 项开始请求已提交/);
    assert.equal(view.launch().props["aria-disabled"], true);
    assert.equal(view.notices.length, refreshed ? 0 : 1);
    await view.tick();
    assert.equal(reads, 3);
    assert.equal(view.launch().props["aria-disabled"], false);
    assert.ok(!view.launchStatus());
  });
}

test("launch leaves a fresh action available after a much older poll rejects", async (t) => {
  const old = Promise.withResolvers();
  const calls = [];
  let reads = 0;
  const view = mountQueue(t, [task("one", "pending")], {
    live: true,
    start: async () => calls.push("start"),
    resume: async () => calls.push("resume"),
    refresh: async () => {
      if (++reads === 1) return old.promise;
      view.store.queue = [task("one", reads === 2 ? "paused" : "running")];
    },
  });
  view.launch().props.onClick();
  await flush();
  assert.match(view.launch().props["aria-label"], /恢复任务/);
  assert.equal(view.launch().props["aria-disabled"], false);
  old.reject(Error("fixture diagnostic"));
  await flush();
  assert.ok(!view.launchStatus());
  view.launch().props.onClick();
  await flush();
  assert.deepEqual(calls, ["start", "resume"]);
  assert.ok(!view.launch() && !view.refresh());
});

test("launch preserves keyboard focus on a surviving row until blur", async (t) => {
  let submits = 0;
  const view = mountQueue(t, [task("甲", "paused")], {
    resume: async () => submits++,
    refresh: async () => { view.store.queue = [task("甲", "running")]; },
  });
  const button = view.launch();
  button.props.onFocus();
  button.props.onClick();
  await flush();
  assert.ok(button === view.launch(), "retain the focused button as status changes");
  assert.match(button.props["aria-label"], /运行中.*甲/);
  assert.equal(button.props["aria-busy"], false);
  assert.equal(button.props["aria-disabled"], true);
  button.props.onClick();
  await flush();
  assert.equal(submits, 1);
  button.props.onBlur();
  await Vue.nextTick();
  assert.ok(!view.launch());
});

test("launch guards only affected actionable rows when an old page publishes after reactivation", async (t) => {
  const old = Promise.withResolvers();
  const calls = [];
  let reads = 0;
  const rows = () => [task("one", "paused"), task("two", "pending"), task("three", "running")];
  const view = mountQueue(t, rows(), {
    live: true,
    resume: async (id) => calls.push(id),
    start: async (id) => calls.push(id),
    refresh: async () => {
      const read = ++reads;
      if (read === 1) await old.promise;
      view.store.queue = read === 1 ? rows() : [task("two", "pending"), task("one", "running")];
    },
  });
  view.launch().props.onClick();
  await flush();
  await view.activate(false);
  assert.deepEqual(view.intervals(), []);
  await view.activate(true);
  await flush();
  assert.deepEqual(view.intervals(), [2000]);
  old.resolve();
  await flush();
  assert.equal(view.launch().props["aria-disabled"], true);
  assert.equal(view.launch(1).props["aria-disabled"], false);
  assert.ok(!view.launch(2));
  assert.match(view.launchStatus().text, /1 项恢复请求已提交/);
  view.launch(1).props.onClick();
  await flush();
  assert.deepEqual(calls, ["one", "two"]);
  assert.equal(reads, 4);
  assert.ok(!view.launchStatus() && !view.refresh());
});

test("launch does not replace a newer in-flight action with an earlier receipt", async (t) => {
  const old = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let reads = 0;
  const calls = [];
  const view = mountQueue(t, [task("one", "pending")], {
    live: true,
    start: async () => calls.push("start"),
    resume: () => { calls.push("resume"); return resume.promise; },
    refresh: async () => {
      const read = ++reads;
      if (read === 1) await old.promise;
      view.store.queue = [task("one", ["pending", "paused", "running"][read - 1])];
    },
  });
  view.launch().props.onClick();
  await flush();
  view.launch().props.onClick();
  old.resolve();
  await flush();
  assert.match(view.launch().props["aria-label"], /恢复中/);
  assert.equal(view.launch().props["aria-busy"], true);
  assert.ok(!view.launchStatus());
  view.launch().props.onClick();
  resume.resolve();
  await flush();
  assert.deepEqual(calls, ["start", "resume"]);
  assert.ok(!view.launch() && !view.refresh());
});

test("launch reorders frozen tasks without scanning unrelated metadata or losing the control", async (t) => {
  let ids = 0;
  let unused = 0;
  let reads = 0;
  const tasks = Array.from({ length: 64 }, (_, index) => Object.freeze({
    ...task(String(index), index % 2 ? "paused" : "pending"),
    get taskId() { ids++; return String(index); },
    get unused() { return unused++; },
  }));
  const view = mountQueue(t, Object.freeze(tasks), {
    resume: async () => {},
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = Object.freeze([...tasks].reverse());
    },
  });
  const button = view.launch(63);
  button.props.onClick();
  await flush();
  assert.equal(button.props["aria-disabled"], true);
  ids = 0;
  await view.refresh().props.onClick();
  await Vue.nextTick();
  assert.ok(view.launch() === button);
  assert.equal(button.props["aria-disabled"], false);
  assert.equal(unused, 0);
  assert.ok(ids < tasks.length * 24);
  t.diagnostic(`${tasks.length} launch rows, ${ids} ID reads on recovery, ${unused} unused field reads`);
});

test("clear keeps the original scope, order and active parent protection", async (t) => {
  const calls = [];
  const tasks = [
    task("child", "completed", "active"),
    task("donePart", "canceled", "done"),
    task("active", "running"),
    task("failed", "error"),
    task("done", "completed"),
    task("orphan", "completed", "absent"),
    task("waiting", "pending"),
    task("paused", "paused"),
  ];
  const view = mountQueue(t, tasks, {
    removeBatch: async (ids) => calls.push(ids),
    refresh: async () => calls.push("refresh"),
  });
  await view.filter("error");
  await view.clear().props.onClick();
  assert.deepEqual(calls, [["donePart", "done", "orphan"], "refresh"]);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["success"]);
});

test("clear skips empty submissions including parts of a failed parent", async (t) => {
  let calls = 0;
  const view = mountQueue(t, [task("p", "error"), task("part", "completed", "p")], {
    removeBatch: async () => calls++,
    refresh: async () => calls++,
  });
  await view.clear().props.onClick();
  assert.equal(calls, 0);
  assert.equal(view.clear().props.disabled, true);
  assert.equal(view.notices.length, 0);
});

test("clear rejection reports failure without refreshing and permits deliberate retry", async (t) => {
  let attempts = 0;
  let refreshes = 0;
  const view = mountQueue(t, [task("done", "completed")], {
    removeBatch: async () => {
      if (++attempts === 1) throw Error("fixture diagnostic");
    },
    refresh: async () => refreshes++,
  });
  await view.clear().props.onClick();
  assert.equal(refreshes, 0);
  assert.equal(view.notices[0]?.level, "error");
  assert.match(view.notices[0].message.title, /清除.*失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic/);
  assert.equal(view.clear().props.disabled, false);
  await view.clear().props.onClick();
  assert.equal(attempts, 2);
  assert.equal(refreshes, 1);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["error", "success"]);
});

test("clear accepted then refresh rejected warns once and never resends stale IDs", async (t) => {
  const calls = [];
  const failedRefresh = Promise.reject(Error("fixture diagnostic"));
  // The original page did not await this promise. Keep the baseline failure local to this test.
  failedRefresh.catch(() => {});
  const view = mountQueue(t, [task("done", "completed")], {
    removeBatch: async (ids) => calls.push(ids),
    refresh: () => failedRefresh,
  });
  await view.clear().props.onClick();
  await view.clear().props.onClick();
  assert.deepEqual(calls, [["done"]]);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.match(view.notices[0].message.title, /已清除.*刷新失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic/);
  assert.equal(view.clear().props.disabled, true);
  view.store.queue = [task("done", "completed"), task("new", "canceled")];
  await Vue.nextTick();
  await view.clear().props.onClick();
  assert.deepEqual(calls, [["done"], ["new"]]);
});

test("clear refresh failure blocks bulk actions against the stale queue", async (t) => {
  let reads = 0;
  const view = mountQueue(t, [task("done", "completed"), actionable("active")], {
    removeBatch: async () => {},
    refresh: async () => {
      if (++reads === 1) throw Error("fixture diagnostic");
      view.store.queue = [actionable("active")];
    },
  });
  await view.clear().props.onClick();
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.equal(view.cancel().props.disabled, true);
  assert.equal(view.pause().props.disabled, true);
  await view.refresh().props.onClick();
  assert.equal(view.cancel().props.disabled, false);
  assert.equal(view.pause().props.disabled, false);
});

test("clear blocks a second submission during both removal and refresh", async (t) => {
  const removal = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  let count = 0;
  const view = mountQueue(t, [task("done", "completed")], {
    removeBatch: () => {
      count++;
      return removal.promise;
    },
    refresh: () => refresh.promise,
  });
  const first = view.clear().props.onClick();
  const second = view.clear().props.onClick();
  await Vue.nextTick();
  assert.equal(count, 1);
  assert.equal(view.clear().props.loading, true);
  assert.equal(view.clear().props.disabled, true);
  removal.resolve();
  await flush();
  assert.equal(view.notices.length, 0);
  assert.equal(view.clear().props["aria-busy"], true);
  await view.clear().props.onClick();
  assert.equal(count, 1);
  view.store.queue = [task("next", "completed")];
  refresh.resolve();
  await Promise.all([first, second]);
  assert.equal(view.clear().props.loading, false);
  assert.equal(view.clear().props.disabled, false);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["success"]);
});

test("clear waits for refresh before issuing one accurate notification", async (t) => {
  const refresh = Promise.withResolvers();
  refresh.promise.catch(() => {});
  const view = mountQueue(t, [task("done", "completed")], {
    removeBatch: async () => {},
    refresh: () => refresh.promise,
  });
  const clearing = view.clear().props.onClick();
  await flush();
  const before = view.notices.length;
  refresh.reject(Error("fixture diagnostic"));
  await clearing;
  assert.equal(before, 0);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.match(view.notices[0].message.title, /已清除.*刷新失败/);
});

test("clear respects an outstanding batch confirmation and unlocks when declined", async (t) => {
  const confirmation = Promise.withResolvers();
  const tasks = [
    task("old", "completed"),
    { ...task("live", "running"), action: ["kill"] },
  ];
  let calls = 0;
  const view = mountQueue(t, tasks, {
    confirm: () => confirmation.promise,
    removeBatch: async () => calls++,
  });
  const cancel = view.all((n) => n.tag === "n-button" && n.props.type === "error")[0];
  const confirming = cancel.props.onClick();
  await Vue.nextTick();
  await view.clear().props.onClick();
  confirmation.resolve([false]);
  await confirming;
  assert.equal(calls, 0);
  assert.equal(view.clear().props.disabled, false);
  await view.clear().props.onClick();
  assert.equal(calls, 1);
});

function actionable(id, status = "running", pid) {
  return { ...task(id, status, pid), action: ["kill", "pause"] };
}

test("batch cancellation keeps pending first, interrupts FFmpeg and skips covered parts", async (t) => {
  const calls = [];
  const view = mountQueue(t, [
    actionable("parent"),
    actionable("part", "pending", "parent"),
    { ...actionable("encode", "paused"), type: "ffmpeg" },
    actionable("later", "pending"),
    actionable("ended", "completed"),
    task("unsupported", "running"),
  ], {
    confirm: async () => [true],
    cancel: async (id) => calls.push("cancel " + id),
    interrupt: async (id) => calls.push("interrupt " + id),
    refresh: async () => calls.push("refresh"),
  });
  await view.filter("completed");
  await view.cancel().props.onClick();
  assert.deepEqual(calls, ["cancel later", "cancel parent", "interrupt encode", "refresh"]);
});

test("batch pause waits for refresh before reporting submitted requests", async (t) => {
  const refresh = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("active"), actionable("idle", "pending")], {
    pause: async (id) => calls.push(id),
    refresh: () => refresh.promise,
  });
  const pausing = view.pause().props.onClick();
  await flush();
  const before = view.notices.length;
  await view.pause().props.onClick();
  refresh.resolve();
  await pausing;
  assert.deepEqual(calls, ["active"]);
  assert.equal(before, 0);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["success"]);
  assert.match(view.notices[0].message.title, /暂停.*已提交 1 项/);
});

test("batch cancellation aggregates partial failure and a rejected refresh once", async (t) => {
  const calls = [];
  const view = mountQueue(t, [
    actionable("one"),
    { ...actionable("two"), type: "ffmpeg" },
    actionable("three"),
  ], {
    confirm: async () => [true],
    cancel: async (id) => calls.push(id),
    interrupt: async (id) => {
      calls.push(id);
      throw Error("fixture diagnostic");
    },
    refresh: async () => {
      calls.push("refresh");
      throw Error("fixture diagnostic");
    },
  });
  await view.cancel().props.onClick();
  assert.deepEqual(calls, ["one", "two", "three", "refresh"]);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  const message = JSON.stringify(view.notices);
  assert.match(message, /取消.*已提交 2 项.*失败 1 项.*刷新失败/);
  assert.doesNotMatch(message, /fixture diagnostic|one|two|three/);
});

test("batch pause distinguishes all rejected requests from a failed refresh", async (t) => {
  let refreshes = 0;
  const view = mountQueue(t, [actionable("a"), actionable("b")], {
    pause: () => {
      throw Error("fixture diagnostic");
    },
    refresh: async () => refreshes++,
  });
  await view.pause().props.onClick();
  assert.equal(refreshes, 1);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["error"]);
  const message = JSON.stringify(view.notices);
  assert.match(message, /暂停.*已提交 0 项.*失败 2 项/);
  assert.doesNotMatch(message, /刷新失败|fixture diagnostic/);
  assert.equal(view.pause().props.disabled, false);
});

test("batch confirmation rejection submits nothing and allows a later confirmation", async (t) => {
  let confirmations = 0;
  const calls = [];
  const view = mountQueue(t, [actionable("active")], {
    confirm: async () => {
      if (++confirmations === 1) throw Error("fixture diagnostic");
      return [true];
    },
    cancel: async (id) => calls.push(id),
    refresh: async () => calls.push("refresh"),
  });
  await view.cancel().props.onClick();
  assert.deepEqual(calls, []);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["error"]);
  assert.match(view.notices[0].message.title, /确认.*失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic/);
  assert.equal(view.cancel().props.disabled, false);
  await view.cancel().props.onClick();
  assert.deepEqual(calls, ["active", "refresh"]);
});

test("batch pause cannot resend the stale list after refresh fails", async (t) => {
  const calls = [];
  let rejected = 0;
  const view = mountQueue(t, [actionable("active")], {
    pause: async (id) => calls.push(id),
    refresh: async () => {
      throw Error("fixture diagnostic");
    },
  });
  for (let click = 0; click < 2; click++) {
    await view.pause().props.onClick().catch(() => rejected++);
  }
  assert.deepEqual(calls, ["active"]);
  assert.equal(rejected, 0);
  assert.equal(view.pause().props.disabled, true);
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.match(JSON.stringify(view.notices), /暂停.*已提交 1 项.*刷新失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture diagnostic/);
  await view.filter("paused");
  await view.pause().props.onClick();
  assert.deepEqual(calls, ["active"]);
  view.store.queue = [actionable("active", "paused"), actionable("next")];
  await Vue.nextTick();
  assert.equal(view.pause().props.disabled, false);
  await view.pause().props.onClick();
  assert.deepEqual(calls, ["active", "next"]);
});

test("batch controls signal when no task can be paused or canceled", async (t) => {
  const calls = [];
  const view = mountQueue(t, [task("unsupported", "running"), actionable("done", "completed")], {
    confirm: async () => calls.push("confirm"),
    refresh: async () => calls.push("refresh"),
  });
  await view.pause().props.onClick();
  await view.cancel().props.onClick();
  assert.deepEqual(calls, []);
  assert.equal(view.pause().props.disabled, true);
  assert.equal(view.cancel().props.disabled, true);
  assert.equal(view.clear().props.disabled, false);
  view.store.queue = [actionable("paused", "paused")];
  await Vue.nextTick();
  assert.equal(view.pause().props.disabled, true);
  assert.equal(view.cancel().props.disabled, false);
});

test("batch progress covers confirmation, submission and refresh even if the list empties", async (t) => {
  const confirmation = Promise.withResolvers();
  const submission = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("live"), task("old", "completed")], {
    confirm: (options) => {
      calls.push(options);
      return confirmation.promise;
    },
    cancel: (id) => {
      calls.push(id);
      return submission.promise;
    },
    refresh: () => refresh.promise,
  });
  await view.filter("completed");
  const control = view.cancel();
  const progress = view.feedback();
  const canceling = control.props.onClick();
  await Vue.nextTick();
  assert.match(calls[0].content, /1 项.*状态筛选.*分 P/);
  assert.equal(calls[0].positiveText, "确认取消任务");
  assert.equal(calls[0].negativeText, "保留任务");
  assert.equal(progress?.props.role, "status");
  assert.equal(progress.props["aria-atomic"], "true");
  assert.match(progress.text, /等待确认.*取消/);
  assert.equal(control.props["aria-busy"], true);
  assert.equal(view.pause().props.disabled, true);
  assert.equal(view.clear().props.disabled, true);
  confirmation.resolve([true]);
  await flush();
  assert.match(progress.text, /正在提交.*取消/);
  await control.props.onClick();
  assert.equal(calls.length, 2);
  submission.resolve();
  await flush();
  assert.match(progress.text, /正在刷新队列/);
  assert.equal(view.notices.length, 0);
  view.store.queue = [];
  refresh.resolve();
  await canceling;
  await Vue.nextTick();
  assert.ok(progress === view.feedback());
  assert.match(progress.text, /取消.*已提交 1 项.*失败 0 项/);
  assert.equal(view.notices.length, 1);
});

test("batch manual refresh retries only the read, with a single keyboard control", async (t) => {
  const pending = Promise.withResolvers();
  let reads = 0;
  const calls = [];
  const view = mountQueue(t, [actionable("visible"), actionable("other")], {
    isWeb: false,
    pause: async (id) => {
      calls.push(id);
      if (id === "other") throw Error("fixture diagnostic");
    },
    refresh: async () => {
      reads++;
      if (reads === 1) throw Error("fixture diagnostic");
      if (reads === 2) return pending.promise;
      view.store.queue = [actionable("visible", "paused"), actionable("other")];
    },
  });
  await view.pause().props.onClick();
  assert.match(view.feedback()?.text ?? "", /暂停.*已提交 1 项.*失败 1 项.*刷新失败/);
  const button = view.refresh();
  assert.equal(button.props.type, "button");
  const retry = button.props.onClick();
  await button.props.onClick();
  await Vue.nextTick();
  assert.equal(button.props["aria-busy"], true);
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(button.props.disabled, true);
  assert.match(view.feedback().text, /正在刷新队列/);
  await view.pause().props.onClick();
  assert.equal(reads, 2);
  pending.reject(Error("fixture diagnostic"));
  await retry;
  await Vue.nextTick();
  assert.equal(view.pause().props.disabled, true);
  assert.equal(button.props["aria-disabled"], false);
  assert.equal(button.props.disabled, false);
  assert.match(view.feedback().text, /刷新失败/);
  assert.doesNotMatch(
    view.feedback().text + JSON.stringify(view.notices),
    /fixture diagnostic|visible|other/,
  );
  await button.props.onClick();
  await Vue.nextTick();
  assert.ok(button === view.refresh(), "retain the same button for keyboard focus");
  assert.equal(button.props["aria-busy"], false);
  assert.equal(view.pause().props.disabled, false);
  assert.match(view.feedback().text, /已提交 1 项.*失败 1 项/);
  assert.doesNotMatch(view.feedback().text, /刷新失败/);
  assert.equal(reads, 3);
  assert.deepEqual(calls, ["visible", "other"]);
});

test("batch late refresh rejection cannot lock a newly replaced queue", async (t) => {
  const pending = Promise.withResolvers();
  const view = mountQueue(t, [actionable("first")], {
    pause: async () => {},
    refresh: () => pending.promise,
  });
  const pausing = view.pause().props.onClick();
  await flush();
  view.store.queue = [actionable("fresh")];
  await Vue.nextTick();
  pending.reject(Error("fixture diagnostic"));
  await pausing;
  await Vue.nextTick();
  assert.deepEqual(view.notices.map((entry) => entry.level), ["warning"]);
  assert.equal(view.pause().props.disabled, false);
  assert.doesNotMatch(view.feedback().text, /刷新失败/);
});

for (const action of ["pause", "cancel"]) {
  test("batch " + action + " handles every submission and refresh outcome", async (t) => {
    const label = action === "pause" ? "暂停" : "取消";
    for (const failures of [0, 1, 2]) {
      for (const refreshFails of [false, true]) {
        const calls = [];
        const view = mountQueue(t, [actionable("first"), actionable("second")], {
          confirm: async () => [true],
          [action]: async (id) => {
            calls.push(id);
            if (calls.length <= failures) throw Error("fixture diagnostic");
          },
          refresh: () => {
            calls.push("refresh");
            if (refreshFails) throw Error("fixture diagnostic");
          },
        });
        await view[action]().props.onClick();
        await Vue.nextTick();
        assert.deepEqual(calls, ["first", "second", "refresh"]);
        const level = failures === 2 ? "error" : failures || refreshFails ? "warning" : "success";
        assert.deepEqual(view.notices.map((entry) => entry.level), [level]);
        const summary = label + "请求已提交 " + (2 - failures) + " 项，失败 " + failures + " 项";
        for (const text of [view.feedback().text, view.notices[0].message.title]) {
          assert.ok(text.includes(summary));
          assert.equal(text.includes("刷新失败"), refreshFails);
          assert.doesNotMatch(text, /fixture diagnostic|first|second/);
        }
        assert.equal(view.cancel().props.disabled, refreshFails);
        assert.equal(view.pause().props.disabled, refreshFails);
        assert.equal(view[action]().props["aria-busy"], false);
      }
    }
  });
}

test("batch failure identifies only the affected row after reordering and filtering", async (t) => {
  const first = { ...actionable("first"), name: "same" };
  const second = { ...actionable("second"), name: "same" };
  const view = mountQueue(t, [first, second], {
    pause: async (id) => {
      if (id === "second") throw Error("fixture diagnostic");
    },
    cancel: async () => {},
    confirm: async () => [true],
    refresh: async () => {
      view.store.queue = [second, first];
    },
  });
  const marks = () => view.all((n) => n.props.class === "batch-failure");
  await view.filter("error");
  await view.pause().props.onClick();
  assert.equal(marks().length, 0);
  await view.filter("running");
  assert.deepEqual(view.names(), ["same", "same"]);
  assert.equal(marks().length, 1);
  assert.match(marks()[0].text, /上次批量暂停请求失败/);
  assert.doesNotMatch(marks()[0].text, /fixture diagnostic|first|second/);
  const rows = () => view.all((n) => n.props.class === "item");
  assert.ok(marks()[0].parent === rows()[0]);
  view.store.queue = [first, second];
  await Vue.nextTick();
  assert.ok(marks()[0].parent === rows()[1]);
  await view.cancel().props.onClick();
  assert.equal(marks().length, 0);
});

test("batch failure markers retire when tasks recover or leave the queue", async (t) => {
  const tasks = [actionable("recovered"), actionable("removed"), actionable("remaining")];
  const view = mountQueue(t, tasks, {
    pause: async () => {
      throw Error("fixture diagnostic");
    },
    refresh: async () => {
      view.store.queue = [actionable("recovered", "paused"), tasks[2]];
    },
  });
  const marks = () => view.all((n) => n.props.class === "batch-failure");
  await view.pause().props.onClick();
  await Vue.nextTick();
  assert.equal(marks().length, 1);
  assert.match(view.feedback().text, /失败 3 项/);
  view.store.queue = tasks;
  await Vue.nextTick();
  assert.equal(marks().length, 1);
  view.store.queue = [actionable("remaining", "completed")];
  await Vue.nextTick();
  assert.equal(marks().length, 0);
  assert.match(view.feedback().text, /失败 3 项/);
});

test("batch confirmation excludes later arrivals and declining preserves feedback", async (t) => {
  const confirmation = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("original")], {
    confirm: () => (calls.length ? [false] : confirmation.promise),
    cancel: async (id) => calls.push(id),
    refresh: async () => calls.push("refresh"),
  });
  const canceling = view.cancel().props.onClick();
  view.store.queue = [actionable("later"), actionable("original")];
  await Vue.nextTick();
  confirmation.resolve([true]);
  await canceling;
  await Vue.nextTick();
  const before = view.feedback().text;
  await view.cancel().props.onClick();
  await Vue.nextTick();
  assert.equal(view.feedback().text, before);
  assert.deepEqual(calls, ["original", "refresh"]);
  assert.equal(view.notices.length, 1);
});

test("batch cancellation refuses an original target that leaves the queue during confirmation", async (t) => {
  const confirmation = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("original")], {
    confirm: () => confirmation.promise,
    cancel: async (id) => calls.push(id),
    refresh: async () => {},
  });
  const canceling = view.cancel().props.onClick();
  await flush();
  view.store.queue = [actionable("replacement")];
  await Vue.nextTick();
  confirmation.resolve([true]);
  await canceling;
  await Vue.nextTick();
  assert.deepEqual(calls, []);
  assert.equal(view.notices.length, 1);
  assert.match(view.notices[0].message.title, /未提交批量取消/);
  assert.match(view.notices[0].message.content, /确认期间.*变化/);
});

test("batch cancellation refuses an original target with changed eligibility or identity", async (t) => {
  const replacements = [
    { ...task("target", "completed"), action: ["kill"] },
    { ...actionable("target"), type: "ffmpeg" },
    { ...actionable("target"), pid: "new-parent" },
  ];
  for (const replacement of replacements) {
    const confirmation = Promise.withResolvers();
    const calls = [];
    const view = mountQueue(t, [actionable("target")], {
      confirm: () => confirmation.promise,
      cancel: async (id) => calls.push(id),
      refresh: async () => {},
    });
    const canceling = view.cancel().props.onClick();
    await flush();
    view.store.queue = [replacement];
    await Vue.nextTick();
    confirmation.resolve([true]);
    await canceling;
    assert.deepEqual(calls, []);
    assert.equal(view.notices.length, 1);
    assert.match(view.notices[0].message.title, /未提交批量取消/);
  }
});

test("batch cancellation allows reorder and an eligible status update", async (t) => {
  const confirmation = Promise.withResolvers();
  const calls = [];
  const first = actionable("first");
  const second = actionable("second");
  const view = mountQueue(t, [first, second], {
    confirm: () => confirmation.promise,
    cancel: async (id) => calls.push(id),
    refresh: async () => calls.push("refresh"),
  });
  const canceling = view.cancel().props.onClick();
  await flush();
  view.store.queue = [{ ...second, status: "pending" }, first];
  await Vue.nextTick();
  confirmation.resolve([true]);
  await canceling;
  assert.deepEqual(calls, ["first", "second", "refresh"]);
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].level, "success");
});

test("batch cancellation refuses a task type scope switched during confirmation", async (t) => {
  const confirmation = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("target")], {
    type: "bili",
    confirm: () => confirmation.promise,
    cancel: async (id) => calls.push(id),
    refresh: async () => {},
  });
  const canceling = view.cancel().props.onClick();
  await flush();
  view.store.params.type = "ffmpeg";
  confirmation.resolve([true]);
  await canceling;
  assert.deepEqual(calls, []);
  assert.equal(view.notices.length, 1);
  assert.match(view.notices[0].message.title, /未提交批量取消/);
});

test("batch pause refuses a target replaced while an earlier request is pending", async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("first"), actionable("second")], {
    pause: async (id) => {
      calls.push(id);
      if (id === "first") {
        started.resolve();
        await release.promise;
      }
    },
    refresh: async () => {},
  });
  const pausing = view.pause().props.onClick();
  await started.promise;
  view.store.queue = [actionable("first", "paused"), actionable("replacement")];
  await Vue.nextTick();
  release.resolve();
  await pausing;
  assert.deepEqual(calls, ["first"]);
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].level, "warning");
  assert.match(view.notices[0].message.title, /未提交 1 项/);
  assert.match(view.notices[0].message.title, /未提交/);
  assert.match(view.notices[0].message.content, /提交期间.*变化/);
});

test("batch pause refuses a task that becomes non-pausable during submission", async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("first"), actionable("second")], {
    pause: async (id) => {
      calls.push(id);
      if (id === "first") {
        started.resolve();
        await release.promise;
      }
    },
    refresh: async () => {},
  });
  const pausing = view.pause().props.onClick();
  await started.promise;
  view.store.queue[1] = actionable("second", "paused");
  await Vue.nextTick();
  release.resolve();
  await pausing;
  assert.deepEqual(calls, ["first"]);
  assert.match(view.notices[0].message.title, /未提交 1 项/);
  assert.match(view.notices[0].message.content, /提交期间.*变化/);
});

test("batch pause keeps original order after a queue reorder during submission", async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("first"), actionable("second")], {
    pause: async (id) => {
      calls.push(id);
      if (id === "first") {
        started.resolve();
        await release.promise;
      }
    },
    refresh: async () => {},
  });
  const pausing = view.pause().props.onClick();
  await started.promise;
  view.store.queue.splice(0, 2, actionable("second"), actionable("first"));
  await Vue.nextTick();
  release.resolve();
  await pausing;
  assert.deepEqual(calls, ["first", "second"]);
  assert.equal(view.notices[0].level, "success");
});

test("batch cancellation stops after a target changes during submission", async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const view = mountQueue(t, [actionable("first"), actionable("second")], {
    confirm: async () => [true],
    cancel: async (id) => {
      calls.push(id);
      if (id === "first") {
        started.resolve();
        await release.promise;
      }
    },
    refresh: async () => {},
  });
  const canceling = view.cancel().props.onClick();
  await started.promise;
  view.store.queue = [actionable("first"), actionable("replacement")];
  await Vue.nextTick();
  release.resolve();
  await canceling;
  assert.deepEqual(calls, ["first"]);
  assert.match(view.notices[0].message.title, /未提交 1 项/);
  assert.match(view.notices[0].message.content, /提交期间.*变化/);
});

test("batch processing keeps the request order and updates failure markers once per batch", async (t) => {
  let reads = 0;
  let unused = 0;
  const calls = [];
  const items = Array.from({ length: 32 }, (_, i) => ({
    ...actionable(String(i)),
    get taskId() {
      reads++;
      return String(i);
    },
    get unused() {
      return unused++;
    },
  }));
  const view = mountQueue(t, items, {
    pause: async (id) => {
      calls.push(id);
      throw Error("fixture diagnostic");
    },
  });
  reads = 0;
  await view.pause().props.onClick();
  await Vue.nextTick();
  assert.deepEqual(calls, Array.from({ length: items.length }, (_, i) => String(i)));
  assert.equal(view.notices.length, 1);
  assert.equal(view.all((n) => n.props.class === "batch-failure").length, items.length);
  assert.equal(unused, 0);
  assert.ok(reads < items.length * 20);
  t.diagnostic(`${items.length} failures, ${reads} ID reads after mount, ${unused} unused field reads`);
});
