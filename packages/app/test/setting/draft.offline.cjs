// Run from the repository root with node --test --test-concurrency=1 packages/app/test/setting/draft.offline.cjs
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { setImmediate: flush } = require("node:timers/promises");
const Vue = require("vue");
const { cloneDeep, isEqual } = require("lodash-es");
const { parse, compileScript } = require("vue/compiler-sfc");
const ts = require("typescript");

function compile() {
  const filename = "setting/index.vue";
  const source = readFileSync(resolve(__dirname, "../../src/renderer/src/pages", filename), "utf8");
  const { descriptor, errors } = parse(source, { filename });
  assert.equal(errors.length, 0);
  const script = compileScript(descriptor, { id: "settings", inlineTemplate: true });
  const result = ts.transpileModule(script.content, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    reportDiagnostics: true,
  });
  assert.equal(result.diagnostics.length, 0);
  return new Function(
    "require", "exports", "window", "useNotification",
    "const { ref, shallowRef, computed, watch, onBeforeUnmount } = require('vue');\n" + result.outputText,
  );
}
const factory = compile();

// Vue Router resolves prevented navigations with a failure, but rejects unexpected errors.
const NavigationFailureType = { aborted: 4, cancelled: 8, duplicated: 16 };
const navigationFailure = (type) => Object.assign(Error("fixture detail"), { type });

// Keep Vue's rendering, event bindings and model updates. No browser or application boot.
function node(tag, text = "") {
  const element = { tag, text, props: {}, children: [] };
  if (tag === "input") {
    element.focus = () => { element.focused = true; };
    element.click = () => {
      let root = element;
      while (root.parent) root = root.parent;
      root.openPicker(element);
    };
  }
  return element;
}
function remove(child) {
  if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
  child.parent = undefined;
}
const renderer = Vue.createRenderer({
  createElement: (tag) => node(tag),
  createText: (text) => node("text", text),
  createComment: () => node("comment"),
  insert(child, parent, anchor) {
    remove(child);
    child.parent = parent;
    parent.children.splice(anchor ? parent.children.indexOf(anchor) : parent.children.length, 0, child);
  },
  remove,
  patchProp: (el, key, _, value) => (el.props[key] = value),
  setText: (el, text) => (el.text = text),
  setElementText(el, text) {
    el.text = text;
    el.children = [];
  },
  parentNode: (el) => el.parent,
  nextSibling: (el) => el.parent?.children[el.parent.children.indexOf(el) + 1],
});
function contents(el) {
  return (el.text + el.children.map(contents).join("")).trim();
}
function data(logLevel = "info") {
  return {
    logLevel, theme: "light", trash: true, cacheFolder: "initial", losslessCutPath: "initial",
    webhook: { open: false, rooms: {}, recoderFolder: "original" },
    sync: { syncConfigs: [{ name: "before" }] },
  };
}

function mount(t, options = {}) {
  const show = Vue.ref(false);
  const writes = [];
  const imports = [];
  const pickers = [];
  const effects = [];
  const notices = [];
  const notice = {};
  for (const level of ["warning", "error", "success"]) {
    notice[level] = ({ title, content }) => notices.push({ level, title, content });
  }
  const modules = {
    vue: Vue,
    "lodash-es": { cloneDeep, isEqual },
    "@renderer/utils": { deepRaw: cloneDeep },
    "@renderer/utils/fileSystem": { showDirectoryDialog: options.pickFolder },
    "@renderer/hooks": { useConfirm: () => ({ warning: options.confirm ?? (async () => [true]) }) },
    "@renderer/hooks/useBreakpoints": {
      useBreakpoints: () => ({ isMobile: Vue.ref(true), breakpoint: Vue.ref("mobile") }),
    },
    "@renderer/stores/theme": {
      useThemeStore: () => ({
        setTheme(value) {
          effects.push(value);
          return options.theme?.();
        },
      }),
    },
    "@renderer/stores": {
      useAppConfig: () => ({
        getAppConfig() {
          effects.push("refresh");
          return options.refresh?.();
        },
      }),
    },
    "@renderer/apis": {
      configApi: {
        get: options.get ?? (async () => data()),
        resetBin: options.reset,
        exportConfig: options.exportConfig,
        importConfig(file) {
          imports.push(file);
          return options.importConfig?.(file);
        },
        async save(draft) {
          writes.push([draft.logLevel, draft.sync.syncConfigs[0].name]);
          options.savedPath?.(draft.cacheFolder);
          await options.save?.();
        },
      },
      commonApi: { version: async () => "fixture" },
      videoPresetApi: { list: options.presets ?? (async () => []) },
      ffmpegPresetApi: { options: async () => [] },
    },
    "vue-router": {
      NavigationFailureType,
      isNavigationFailure: (result, type) =>
        result instanceof Error && (type === undefined || (result.type & type) !== 0),
      useRouter: () => ({
        push(target) {
          effects.push("navigate");
          return options.push ? options.push(target) : Promise.resolve();
        },
      }),
    },
    "@vicons/ionicons5": { FolderOpenOutline: () => null, Refresh: () => null },
    "file-saver": { saveAs: () => effects.push("export") },
  };
  function load(name) {
    if (name.endsWith(".vue")) {
      return { __esModule: true, default: { render: () => Vue.h(name) } };
    }
    assert.ok(Object.hasOwn(modules, name), "Unexpected module in settings fixture");
    return modules[name];
  }
  const desktop = {
    path: { join: () => "fixture" },
    api: {
      exits: options.check ?? (async () => true),
      openFile: options.pickFile,
      common: { setOpenAtLogin: () => effects.push("startup") },
    },
  };
  const output = {};
  factory(load, output, options.desktop ? desktop : { isWeb: true }, () => notice);
  const app = renderer.createApp({
    render: () => Vue.h(output.default, {
      modelValue: show.value,
      "onUpdate:modelValue": (value) => (show.value = value),
    }),
  });
  const tags = [
    "modal", "card", "tabs", "tab-pane", "form", "form-item", "switch", "select", "button",
    "input", "input-number", "icon",
  ];
  for (const name of tags) {
    const tag = "n-" + name;
    app.component(tag, {
      setup(_, { slots, attrs, expose }) {
        if (name === "button") expose({ focus: () => options.focus?.(attrs) });
        return () => {
          const hidden = (name === "modal" && !attrs.show) ||
            (name === "tab-pane" && !["common", "sync", "recorder", "webhook"].includes(attrs.name));
          return Vue.h(tag, hidden ? [] : [slots.default?.(), slots.footer?.()]);
        };
      },
    });
  }
  app.component("Tip", () => null);
  const root = node("root");
  root.openPicker = (input) => {
    options.openPicker?.();
    // Keep captured handlers callable even after unmount to exercise late events.
    const { onChange, onCancel } = input.props;
    pickers.push({
      input,
      change(files) {
        input.files = files;
        return onChange({ type: "change", currentTarget: input });
      },
      cancel: () => onCancel({ type: "cancel", currentTarget: input }),
    });
  };
  app.mount(root);
  const unmount = () => { if (root.children.length) app.unmount(); };
  t.after(unmount);
  function find(match, el = root) {
    if (match(el)) return el;
    for (const child of el.children) {
      const result = find(match, child);
      if (result) return result;
    }
  }
  const byTag = (tag) => find((el) => el.tag === tag);
  const button = (label) => find((el) => el.tag === "n-button" && contents(el) === label);
  return {
    show, writes, imports, pickers, effects, notices, byTag, button, find, unmount,
    path: (label) => find((el) => el.props["aria-label"] === label),
    cache: () => find((el) => el.props["aria-label"] === "选择缓存文件夹"),
    reset: () => find((el) => el.props["aria-label"] === "重置ffmpeg 文件"),
    input: (part) => find((el) => el.tag === "n-input" && el.props.placeholder?.includes(part)),
    discard: () => find((el) => el.tag === "button" && contents(el) === "放弃等待"),
    waiting: () => find((el) => el.props.role === "status" && contents(el).includes("路径操作")),
    alert: () => contents(find((el) => el.props.role === "alert") ?? node("none")),
    async open() {
      show.value = true;
      await Vue.nextTick();
      return byTag("n-modal").props["on-after-enter"]();
    },
    async edit(level = "warn") {
      byTag("n-select").props["onUpdate:value"](level);
      // Only model required-field presence. No stored or submitted input strings.
      const fillEmpty = (el) => {
        if (el.tag === "n-input" && el.props.value === undefined) el.props["onUpdate:value"](true);
        el.children.forEach(fillEmpty);
      };
      fillEmpty(root);
      await Vue.nextTick();
    },
    draft: () => byTag("./SyncSetting.vue").props.data,
    click: (label) => button(label).props.onClick(),
    login: (platform) => byTag("./RecordSetting.vue").props.onLogin(platform),
  };
}

const zip = Object.freeze({ name: "fixture.zip" });

test("import confirmation excludes duplicate requests and concurrent saves", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  const view = mount(t, { confirm: () => { prompts++; return pending.promise; } });
  await view.open();
  await view.edit();
  const requests = [view.click("导入配置"), view.click("导入配置"), view.click("保存")];
  await flush();
  pending.resolve([false]);
  await Promise.all(requests);
  t.diagnostic(`import approval: ${prompts} prompts, ${view.writes.length} saves`);
  assert.deepEqual([prompts, view.writes.length], [1, 0]);
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "warn");
  assert.equal(view.pickers.length, 0);
});

test("import selection from an earlier editor cannot write in a new editor", async (t) => {
  const view = mount(t);
  await view.open();
  await view.click("导入配置");
  const picker = view.pickers[0];
  view.show.value = false;
  await Vue.nextTick();
  await view.open();
  await view.edit("debug");
  picker.change([zip]);
  await flush();
  t.diagnostic(`import stale selection: ${view.imports.length} writes, visible=${view.show.value}`);
  assert.equal(view.imports.length, 0);
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "debug");
  assert.deepEqual(view.notices, []);
});

test("import write excludes duplicate file events, undo and both save routes", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  const view = mount(t, {
    confirm: async () => { prompts++; return [true]; },
    importConfig: () => pending.promise,
  });
  await view.open();
  await view.edit();
  await view.click("导入配置");
  const picker = view.pickers[0];
  picker.change([zip]);
  picker.change([zip]);
  const requests = [view.click("撤销更改"), view.click("保存"), view.login("douyu")];
  await flush();
  const counts = [view.imports.length, prompts, view.writes.length];
  t.diagnostic(`import writing: ${counts[0]} imports, ${counts[1]} prompts, ${counts[2]} saves`);
  pending.resolve();
  await Promise.all(requests);
  await flush();
  assert.deepEqual(counts, [1, 1, 0]);
  assert.equal(view.show.value, false);
  assert.deepEqual(view.effects, []);
});

test("import rejection keeps nested edits and gives safe recovery guidance", async (t) => {
  const view = mount(t, { importConfig: async () => { throw Error("fixture detail"); } });
  await view.open();
  await view.edit();
  view.draft().sync.syncConfigs[0].name = "edited";
  await view.click("导入配置");
  view.pickers[0].change([zip]);
  await flush();
  assert.equal(view.show.value, true);
  assert.equal(view.draft().sync.syncConfigs[0].name, "edited");
  assert.match(view.alert(), /导入.*保留.*核对/);
  assert.doesNotMatch(view.alert() + JSON.stringify(view.notices), /fixture detail|fixture\.zip/);
  assert.equal(view.button("保存").props.disabled, false);
  assert.equal(view.imports.length, 1);
});

test("import confirmation failure stays local and allows retry", async (t) => {
  let fail = true;
  const view = mount(t, {
    confirm: async () => {
      if (fail) throw Error("fixture detail");
      return [true];
    },
  });
  await view.open();
  await view.edit();
  await view.click("导入配置");
  assert.equal(view.pickers.length, 0);
  assert.match(view.alert(), /确认.*未导入/);
  assert.doesNotMatch(view.alert(), /fixture detail/);
  fail = false;
  await view.click("导入配置");
  assert.equal(view.pickers.length, 1);
  assert.equal(view.alert(), "");
});

test("import cannot start while a path choice is pending", async (t) => {
  let prompts = 0;
  const pending = Promise.withResolvers();
  const view = mount(t, {
    pickFolder: () => pending.promise,
    confirm: async () => { prompts++; return [true]; },
  });
  await view.open();
  const choosing = view.cache().props.onClick();
  await view.click("导入配置");
  const blocked = view.button("导入配置").props.disabled;
  pending.resolve("chosen");
  await choosing;
  await Vue.nextTick();
  assert.equal(prompts, 0);
  assert.equal(blocked, true);
  assert.equal(view.draft().cacheFolder, "chosen");
  assert.equal(view.button("导入配置").props.disabled, false);
});

test("import cannot start over a save even if the editor is externally reopened", async (t) => {
  let prompts = 0;
  const pending = Promise.withResolvers();
  const view = mount(t, {
    save: () => pending.promise,
    confirm: async () => { prompts++; return [true]; },
  });
  await view.open();
  await view.edit();
  const saving = view.click("保存");
  await flush();
  await view.click("导入配置");
  view.show.value = false;
  await Vue.nextTick();
  await view.open();
  await view.edit("debug");
  await view.click("导入配置");
  await view.click("保存");
  assert.equal(view.writes.length, 1);
  assert.match(contents(view.find((el) => el.props.role === "status")), /上次保存/);
  const blocked = view.button("导入配置").props.disabled;
  pending.resolve();
  await saving;
  await Vue.nextTick();
  assert.equal(prompts, 0);
  assert.equal(blocked, true);
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.button("导入配置").props.disabled, false);
});

test("import reopening while a write is pending waits to load and keeps the editor open", async (t) => {
  const pending = Promise.withResolvers();
  let loads = 0;
  const view = mount(t, {
    get: async () => data(++loads === 1 ? "info" : "debug"),
    importConfig: () => pending.promise,
  });
  await view.open();
  await view.click("导入配置");
  view.pickers[0].change([zip]);
  await flush();
  view.show.value = false;
  await Vue.nextTick();
  const reopened = view.open();
  await flush();
  const whileWaiting = [loads, Boolean(view.button("保存")), Boolean(view.button("导入配置"))];
  pending.resolve();
  await reopened;
  await flush();
  t.diagnostic(`import pending reopen: ${whileWaiting[0]} loads, visible=${view.show.value}`);
  assert.deepEqual(whileWaiting, [1, false, false]);
  assert.equal(loads, 2);
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.imports.length, 1);
});

test("import and backup cannot race in either direction", async (t) => {
  const exporting = Promise.withResolvers();
  let prompts = 0;
  let backups = 0;
  const view = mount(t, {
    exportConfig: () => { backups++; return exporting.promise; },
    confirm: async () => { prompts++; return [true]; },
  });
  await view.open();
  const backup = view.click("导出配置");
  await view.click("导入配置");
  const duringBackup = [prompts, view.button("导入配置").props.disabled];
  exporting.resolve();
  await backup;
  await Vue.nextTick();
  await view.click("导入配置");
  await view.click("导出配置");
  t.diagnostic(`import during backup: ${duringBackup[0]} prompts, total backups=${backups}`);
  assert.deepEqual(duringBackup, [0, true]);
  assert.equal(backups, 1);
  assert.equal(view.button("导出配置").props.disabled, true);
  assert.deepEqual(view.effects, ["export"]);
  await view.pickers[0].cancel();
  await Vue.nextTick();
  assert.equal(view.button("导出配置").props.disabled, false);
});

test("import phases expose progress and prevent modal dismissal and stale actions", async (t) => {
  const approval = Promise.withResolvers();
  const write = Promise.withResolvers();
  const prompts = [];
  let paths = 0;
  const view = mount(t, {
    desktop: true,
    confirm: (prompt) => { prompts.push(prompt); return approval.promise; },
    importConfig: () => write.promise,
    pickFolder: () => { paths++; },
  });
  await view.open();
  await view.edit();
  const tabs = view.byTag("n-tabs");
  const status = () => view.find((el) => el.props.role === "status");
  const assertLocked = async (message) => {
    await Vue.nextTick();
    assert.equal(view.byTag("n-tabs") === tabs, true);
    assert.equal(tabs.props.inert, true);
    assert.equal(tabs.props["aria-busy"], true);
    assert.equal(view.byTag("n-modal").props["close-on-esc"], false);
    assert.equal(view.button("导入配置").props["aria-busy"], true);
    assert.match(contents(status()), message);
    assert.equal(status().props["aria-atomic"], "true");
    for (const label of ["导入配置", "保存", "撤销更改", "取消"]) {
      assert.equal(view.button(label).props.disabled, true);
      await view.click(label);
    }
    await view.cache().props.onClick();
    view.byTag("n-modal").props["onUpdate:show"](false);
    await view.login("douyu");
    assert.equal(view.show.value, true);
    assert.equal(prompts.length, 1);
    assert.equal(paths, 0);
    assert.equal(view.writes.length, 0);
  };
  const importing = view.click("导入配置");
  await assertLocked(/等待确认.*导入/);
  assert.match(prompts[0].content, /替换全部配置.*未保存.*版本.*重启/);
  approval.resolve([true]);
  await importing;
  await assertLocked(/选择.*ZIP/);
  const picker = view.pickers[0];
  assert.equal(picker.input.props.accept, ".zip");
  assert.equal(picker.input.props.type, "file");
  assert.ok(!picker.input.props.multiple);
  const abandon = view.find((el) => el.tag === "button" && contents(el) === "放弃选择");
  assert.equal(abandon.props.type, "button");
  const submitted = picker.change([zip]);
  abandon.props.onClick();
  await picker.cancel();
  await assertLocked(/正在导入/);
  assert.equal(view.imports.length, 1);
  assert.ok(!view.byTag("input"));
  write.resolve();
  await submitted;
  await Vue.nextTick();
  assert.equal(view.show.value, false);
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].level, "success");
  assert.match(view.notices[0].content, /重启/);
  assert.deepEqual(view.effects, []);
});

test("import cancellation restores focus, preserves edits and discards late selections", async (t) => {
  let focused = 0;
  const view = mount(t, { focus: () => { focused++; } });
  await view.open();
  await view.edit();
  for (const reason of ["cancel", "empty", "absent", "abandon"]) {
    await view.click("导入配置");
    const picker = view.pickers.at(-1);
    if (reason === "cancel") await picker.cancel();
    if (reason === "empty") await picker.change([]);
    if (reason === "absent") await picker.change(null);
    if (reason === "abandon") {
      view.find((el) => el.tag === "button" && contents(el) === "放弃选择").props.onClick();
    }
    await flush();
    assert.ok(!view.byTag("input"));
    assert.equal(view.alert(), "");
    assert.equal(view.draft().logLevel, "warn");
    assert.equal(view.button("保存").props.disabled, false);
    assert.equal(view.byTag("n-modal").props["close-on-esc"], true);
    assert.equal(view.byTag("n-tabs").props.inert, undefined);
    assert.equal(focused, view.pickers.length);
  }
  await view.click("导入配置");
  const current = view.pickers.at(-1);
  for (const picker of view.pickers.slice(0, -1)) {
    assert.ok(picker.input !== current.input);
    await picker.change([zip]);
    await picker.cancel();
  }
  assert.equal(view.button("保存").props.disabled, true);
  assert.equal(view.imports.length, 0);
  assert.deepEqual(view.notices, []);
  await current.cancel();
  await view.click("保存");
  assert.deepEqual(view.writes, [["warn", "before"]]);
});

test("import ignores invalid selections and retries the same ZIP after a synchronous failure", async (t) => {
  let fail = true;
  const view = mount(t, {
    importConfig: () => { if (fail) throw Error("fixture detail"); },
  });
  await view.open();
  await view.edit();
  for (const files of [[zip, zip], [{ name: "fixture.zip.txt" }], [{}]]) {
    await view.click("导入配置");
    await view.pickers.at(-1).change(files);
    await Vue.nextTick();
    assert.match(view.alert(), /一个 ZIP.*未导入/);
    assert.doesNotMatch(view.alert(), /fixture/);
    assert.equal(view.imports.length, 0);
  }
  const file = Object.freeze({ name: "fixture.ZIP" });
  await view.click("导入配置");
  await view.pickers.at(-1).change([file]);
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "warn");
  assert.match(view.alert(), /核对/);
  assert.doesNotMatch(view.alert(), /fixture/);
  fail = false;
  await view.click("导入配置");
  assert.equal(view.alert(), "");
  await view.pickers.at(-1).change([file]);
  await Vue.nextTick();
  assert.equal(view.imports.length, 2);
  assert.ok(view.imports.every((item) => item === file));
  assert.equal(view.show.value, false);
  assert.deepEqual(view.notices.map((item) => item.level), ["success"]);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture/);
});

test("import keeps a keyboard file control available when the automatic picker does nothing", async (t) => {
  const view = mount(t);
  await view.open();
  await view.click("导入配置");
  const input = view.byTag("input");
  assert.ok(!Object.hasOwn(input.props, "hidden"));
  assert.match(input.props["aria-label"], /选择.*ZIP.*配置/);
  assert.equal(input.focused, true);
  assert.equal(view.imports.length, 0);
  input.click();
  await view.pickers[1].change([zip]);
  await view.pickers[0].change([zip]);
  assert.equal(view.imports.length, 1);
  assert.equal(view.show.value, false);
});

test("import picker exception and confirmation throw do not submit or prevent undo", async (t) => {
  let confirmations = 0;
  const view = mount(t, {
    confirm: () => {
      if (!confirmations++) throw Error("fixture detail");
      return Promise.resolve([true]);
    },
    openPicker: () => { throw Error("fixture detail"); },
  });
  await view.open();
  await view.edit();
  for (const warning of [/确认失败.*未导入/, /选择.*未导入/]) {
    await view.click("导入配置");
    await Vue.nextTick();
    assert.match(view.alert(), warning);
    assert.doesNotMatch(view.alert(), /fixture/);
    assert.equal(view.draft().logLevel, "warn");
    assert.equal(view.button("撤销更改").props.disabled, false);
    assert.equal(view.imports.length, 0);
  }
  await view.click("撤销更改");
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "info");
  assert.equal(view.alert(), "");
  assert.deepEqual(view.writes, []);
});

test("import stale approval and rejection cannot alter a newer choice", async (t) => {
  for (const accepted of [true, false]) {
    const old = Promise.withResolvers();
    let prompts = 0;
    const view = mount(t, { confirm: () => prompts++ ? Promise.resolve([true]) : old.promise });
    await view.open();
    const first = view.click("导入配置");
    view.show.value = false;
    await Vue.nextTick();
    await view.open();
    await view.edit("debug");
    await view.click("导入配置");
    if (accepted) old.resolve([true]);
    else old.reject(Error("fixture detail"));
    await first;
    await Vue.nextTick();
    assert.equal(view.pickers.length, 1);
    assert.equal(view.button("保存").props.disabled, true);
    assert.equal(view.draft().logLevel, "debug");
    assert.equal(view.alert(), "");
    await view.pickers[0].cancel();
    await Vue.nextTick();
    assert.equal(view.button("保存").props.disabled, false);
    assert.equal(view.imports.length, 0);
  }
});

test("import rejection after two reopens only resumes the last load and labels the previous attempt", async (t) => {
  const pending = Promise.withResolvers();
  let loads = 0;
  const view = mount(t, {
    get: async () => data(++loads === 1 ? "info" : "debug"),
    importConfig: () => pending.promise,
  });
  await view.open();
  await view.click("导入配置");
  const writing = view.pickers[0].change([zip]);
  view.show.value = false;
  await Vue.nextTick();
  const first = view.open();
  await flush();
  assert.match(contents(view.find((el) => el.props.role === "status")), /上次导入/);
  view.click("取消");
  await Vue.nextTick();
  assert.equal(view.show.value, false);
  const second = view.open();
  await flush();
  assert.equal(loads, 1);
  pending.reject(Error("fixture detail"));
  await Promise.all([writing, first, second]);
  await Vue.nextTick();
  assert.equal(loads, 2);
  assert.equal(view.show.value, true);
  assert.equal(view.alert(), "");
  assert.deepEqual(view.notices.map((item) => item.level), ["warning"]);
  assert.match(view.notices[0].title, /上次导入/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture/);
  await view.edit("warn");
  await view.click("撤销更改");
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.imports.length, 1);
});

test("import unmount invalidates a picker and suppresses late write feedback", async (t) => {
  for (const started of [false, true]) {
    const pending = Promise.withResolvers();
    const view = mount(t, { importConfig: () => pending.promise });
    await view.open();
    await view.click("导入配置");
    const picker = view.pickers[0];
    const submit = started && picker.change([zip]);
    view.unmount();
    pending.resolve();
    await submit;
    await picker.change([zip]);
    assert.equal(view.imports.length, Number(started));
    assert.equal(view.show.value, true);
    assert.deepEqual(view.notices, []);
  }
});

test("import cannot interrupt undo or navigation approval even before render", async (t) => {
  for (const action of ["undo", "navigate"]) {
    const pending = Promise.withResolvers();
    let prompts = 0;
    const view = mount(t, {
      confirm: () => { prompts++; return pending.promise; },
    });
    await view.open();
    await view.edit();
    const staleClick = view.button("导入配置").props.onClick;
    const deciding = action === "undo" ? view.click("撤销更改") : view.login("douyu");
    const duplicate = staleClick();
    await Vue.nextTick();
    assert.equal(view.button("导入配置").props.disabled, true);
    pending.resolve([false]);
    await Promise.all([deciding, duplicate]);
    assert.equal(prompts, 1);
    assert.equal(view.pickers.length, 0);
    assert.equal(view.draft().logLevel, "warn");
    assert.equal(view.button("导入配置").props.disabled, false);
    assert.deepEqual(view.effects, []);
  }
});

test("import failure leaves the opening snapshot intact for explicit undo", async (t) => {
  const original = data();
  const view = mount(t, {
    get: async () => original,
    importConfig: () => Promise.reject(Error("fixture detail")),
  });
  await view.open();
  await view.edit();
  view.draft().sync.syncConfigs[0].name = "edited";
  await view.click("导入配置");
  await view.pickers[0].change([zip]);
  await Vue.nextTick();
  assert.equal(view.draft().sync.syncConfigs[0].name, "edited");
  await view.click("撤销更改");
  await Vue.nextTick();
  assert.equal(view.draft().sync.syncConfigs[0].name, "before");
  assert.equal(view.draft().logLevel, "info");
  assert.equal(original.sync.syncConfigs[0].name, "before");
  assert.equal(view.alert(), "");
  assert.equal(view.imports.length, 1);
  assert.deepEqual(view.writes, []);
});

test("import repeated activations avoid extra work and never inspect file contents or diagnostics", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  let unused = 0;
  let names = 0;
  const file = Object.freeze({
    get name() { names++; return "fixture.zip"; },
    get size() { unused++; return 0; },
    arrayBuffer() { unused++; },
  });
  const view = mount(t, {
    confirm: async () => { prompts++; return [true]; },
    importConfig: () => pending.promise,
  });
  await view.open();
  Object.defineProperty(view.draft().sync.syncConfigs[0], "unused", {
    enumerable: true, get() { unused++; return 0; },
  });
  const click = view.button("导入配置").props.onClick;
  await Promise.all(Array.from({ length: 64 }, () => click()));
  assert.equal(view.pickers.length, 1);
  const events = Array.from({ length: 64 }, () => view.pickers[0].change([file]));
  await Vue.nextTick();
  pending.reject({ get message() { unused++; return "fixture detail"; } });
  await Promise.all(events);
  await Vue.nextTick();
  assert.deepEqual([prompts, view.imports.length, names, unused], [1, 1, 1, 0]);
  assert.equal(view.imports[0] === file, true);
  assert.match(view.alert(), /核对/);
  assert.doesNotMatch(view.alert(), /fixture/);
  t.diagnostic("64 import clicks and 64 selection events, 1 write, 1 name read, 0 unrelated reads");
});

// The second read is started before the first write finishes. Only subsequent
// reads can see the committed change in this in-memory configuration.
async function reopenDuringSave(t, options = {}) {
  const pending = Promise.withResolvers();
  let reads = 0;
  let saves = 0;
  const state = { pending, reads: () => reads };
  const view = mount(t, {
    ...options,
    get: async () => {
      reads++;
      if (reads === 1) return data();
      if (reads === 2) return options.earlyRead ? options.earlyRead() : data();
      if (options.latest) return options.latest();
      const latest = data();
      latest.sync.syncConfigs[0].name = "committed";
      return latest;
    },
    save: () => ++saves === 1 ? pending.promise : undefined,
  });
  await view.open();
  await view.edit("info");
  view.draft().sync.syncConfigs[0].name = "committed";
  const saving = options.fromLogin ? view.login("douyu") : view.click("保存");
  await flush();
  assert.deepEqual(view.writes, [["info", "committed"]]);
  view.show.value = false;
  await Vue.nextTick();
  const opening = view.open();
  await flush();
  return { view, saving, opening, ...state };
}

async function finishOverlap(t, options) {
  const state = await reopenDuringSave(t, options);
  await state.opening;
  await state.view.edit("debug");
  state.pending.resolve();
  await state.saving;
  await Vue.nextTick();
  return state;
}

test("reopen ordinary save cannot overwrite a committed nested value with an early read", async (t) => {
  const { view, reads } = await finishOverlap(t);
  await view.click("保存");
  t.diagnostic(`reopen ordinary: ${reads()} reads, ${view.writes.length} saves, stale=${view.writes[1]?.[1] === "before"}`);
  assert.equal(view.writes.length, 1);
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.button("保存").props.disabled, true);
});

test("reopen save-and-navigate cannot silently submit an old snapshot", async (t) => {
  let prompts = 0;
  const { view } = await finishOverlap(t, {
    confirm: async () => { prompts++; return [true]; },
  });
  await view.login("douyu");
  t.diagnostic(`reopen navigation: ${prompts} prompts, ${view.writes.length} saves, routed=${view.effects.includes("navigate")}`);
  assert.equal(view.writes.length, 1);
  assert.equal(prompts, 0);
  assert.deepEqual(view.effects, []);
  assert.equal(view.draft().logLevel, "debug");
});

test("reopen undo must not reset a newer edit to the early snapshot", async (t) => {
  const { view } = await finishOverlap(t);
  await view.click("撤销更改");
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.button("撤销更改").props.disabled, true);
  assert.ok(view.find((el) => el.props.role === "status" && contents(el).includes("核对")));
});

test("reopen early read returning after the write remains unsafe", async (t) => {
  const early = Promise.withResolvers();
  const { pending, saving, view, opening, reads } = await reopenDuringSave(t, {
    earlyRead: () => early.promise,
  });
  assert.equal(reads(), 2);
  pending.resolve();
  await saving;
  early.resolve(data());
  await opening;
  await view.edit("debug");
  await view.click("保存");
  assert.equal(view.writes.length, 1);
  assert.equal(view.show.value, true);
});

test("reopen reviewing the committed configuration keeps disjoint edits for the next save", async (t) => {
  const { view, reads } = await finishOverlap(t);
  assert.ok(view.button("核对最新设置"));
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(reads(), 3);
  assert.equal(view.writes.length, 1);
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.draft().sync.syncConfigs[0].name, "committed");
  await view.click("保存");
  assert.deepEqual(view.writes, [["info", "committed"], ["debug", "committed"]]);
  assert.equal(view.show.value, false);
});

test("reopen undo after review describes and restores the latest independent snapshot", async (t) => {
  const latest = data("info");
  latest.sync.syncConfigs[0].name = "committed";
  const prompts = [];
  const { view } = await finishOverlap(t, {
    latest: () => latest,
    confirm: async (prompt) => { prompts.push(prompt); return [true]; },
  });
  await view.click("核对最新设置");
  await Vue.nextTick();
  view.draft().sync.syncConfigs[0].name = "changed-again";
  assert.equal(latest.sync.syncConfigs[0].name, "committed");
  latest.sync.syncConfigs[0].name = "outside";
  await view.click("撤销更改");
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "info");
  assert.equal(view.draft().sync.syncConfigs[0].name, "committed");
  assert.equal(view.writes.length, 1);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].content, /最近.*读取|最新.*设置/);
});

test("reopen conflict decline keeps the whole draft and approval replaces only conflicting groups", async (t) => {
  const prompts = [];
  const { view, reads } = await finishOverlap(t, {
    confirm: async (prompt) => { prompts.push(prompt); return [prompts.length === 2]; },
  });
  const draft = view.draft();
  draft.sync.syncConfigs[0].name = "local-only";
  draft.sync.syncConfigs.push({ name: "second" });
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.ok(view.draft() === draft);
  assert.equal(view.draft().sync.syncConfigs.length, 2);
  assert.equal(view.button("保存").props.disabled, true);
  assert.equal(view.button("核对最新设置").props.disabled, false);
  assert.deepEqual(view.notices, []);
  assert.match(prompts[0].content, /1 组.*整组.*放弃/);
  assert.doesNotMatch(JSON.stringify(prompts), /local-only|committed|second/);
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(reads(), 4);
  assert.equal(view.draft().sync.syncConfigs.length, 1);
  assert.equal(view.draft().sync.syncConfigs[0].name, "committed");
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.writes.length, 1);
  assert.equal(view.button("保存").props.disabled, false);
});

test("reopen a change arriving while the user considers a conflict is never dropped", async (t) => {
  const choice = Promise.withResolvers();
  const { view } = await finishOverlap(t, { confirm: () => choice.promise });
  view.draft().sync.syncConfigs[0].name = "local";
  const review = view.click("核对最新设置");
  await flush();
  assert.match(contents(view.find((el) => el.props.role === "status")), /冲突/);
  view.draft().logLevel = "error";
  choice.resolve([true]);
  await review;
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "error");
  assert.equal(view.draft().sync.syncConfigs[0].name, "local");
  assert.equal(view.button("保存").props.disabled, true);
  assert.match(view.alert(), /变化.*重新核对/);
  assert.equal(view.writes.length, 1);
});

test("reopen conflict prompt names known groups without exposing dynamic keys or values", async (t) => {
  const latest = data("error");
  latest.sync.syncConfigs[0].name = "remote-edit";
  latest.fixtureExtra = "remote-extra";
  let message = "";
  const { view } = await finishOverlap(t, {
    latest: () => latest,
    confirm: async ({ content }) => { message = content; return [false]; },
  });
  view.draft().sync.syncConfigs[0].name = "local-edit";
  view.draft().fixtureExtra = "local-extra";
  await view.click("核对最新设置");
  assert.match(message, /3 组/);
  assert.match(message, /文件同步/);
  assert.match(message, /日志/);
  assert.match(message, /其他.*1 组/);
  assert.doesNotMatch(message, /fixture|remote|local|debug|error/);
});

test("reopen equivalent edits and untouched nested values cause no conflict or duplicate write", async (t) => {
  let prompts = 0;
  const { view } = await finishOverlap(t, {
    confirm: async () => { prompts++; return [false]; },
  });
  view.draft().sync.syncConfigs = [{ name: "committed" }];
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(prompts, 0);
  assert.equal(view.button("保存").props.disabled, false);
  assert.equal(view.draft().sync.syncConfigs[0].name, "committed");
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, []);
});

test("reopen additions, removals and explicit empty fields preserve ownership", async (t) => {
  let prompts = 0;
  const latest = data();
  delete latest.losslessCutPath;
  latest.newRemote = 0;
  const { view } = await finishOverlap(t, {
    latest: () => latest,
    confirm: async () => { prompts++; return [false]; },
  });
  delete view.draft().trash;
  view.draft().newLocal = false;
  view.draft().explicitEmpty = undefined;
  await view.click("核对最新设置");
  await Vue.nextTick();
  const draft = view.draft();
  assert.equal(prompts, 0);
  assert.equal(Object.hasOwn(draft, "trash"), false);
  assert.equal(Object.hasOwn(draft, "losslessCutPath"), false);
  assert.equal(Object.hasOwn(draft, "explicitEmpty"), true);
  assert.equal(draft.newLocal, false);
  assert.equal(draft.newRemote, 0);
  assert.equal(view.writes.length, 1);
});

test("reopen failed and malformed reviews keep edits and never replay a save", async (t) => {
  let attempts = 0;
  const { view } = await finishOverlap(t, {
    latest: () => {
      attempts++;
      if (attempts === 1) throw Error("fixture detail");
      if (attempts === 2) return Promise.reject(Error("fixture detail"));
      if (attempts === 3) return null;
      if (attempts === 4) return { webhook: {}, sync: {} };
      return data();
    },
  });
  const before = view.draft();
  for (let i = 0; i < 4; i++) {
    await view.click("核对最新设置");
    await Vue.nextTick();
    assert.ok(view.draft() === before);
    assert.match(view.alert(), /保留.*重新核对/);
    assert.doesNotMatch(view.alert() + JSON.stringify(view.notices), /fixture/);
    assert.equal(view.button("核对最新设置").props.disabled, false);
    await view.click("保存");
    await view.login("douyu");
    await view.click("撤销更改");
    assert.equal(view.writes.length, 1);
    assert.equal(view.draft().logLevel, "debug");
  }
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(view.alert(), "");
  assert.equal(view.button("保存").props.disabled, false);
  assert.deepEqual(view.effects, []);
});

test("reopen conflict dialog failure preserves the draft without disclosing the exception", async (t) => {
  const { view } = await finishOverlap(t, {
    confirm: async () => { throw Error("fixture detail"); },
  });
  view.draft().sync.syncConfigs[0].name = "edited";
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(view.draft().sync.syncConfigs[0].name, "edited");
  assert.match(view.alert(), /冲突确认失败.*保留/);
  assert.doesNotMatch(view.alert(), /fixture/);
  assert.equal(view.button("保存").props.disabled, true);
  assert.equal(view.writes.length, 1);
});

const stopReviewButton = (view) =>
  view.find((el) => el.tag === "button" && contents(el) === "停止等待");

test("reopen reviewing guards both UI and callbacks, then focuses the enabled save button", async (t) => {
  const pending = Promise.withResolvers();
  const focus = [];
  let prompts = 0;
  let folders = 0;
  const { view, reads } = await finishOverlap(t, {
    desktop: true,
    latest: () => pending.promise,
    focus: (attrs) => focus.push(attrs.onClick),
    confirm: async () => { prompts++; return [true]; },
    pickFolder: () => { folders++; },
  });
  const first = view.click("核对最新设置");
  const duplicate = view.click("核对最新设置");
  await view.click("导入配置");
  await view.cache().props.onClick();
  await view.login("douyu");
  await Vue.nextTick();
  assert.equal(view.button("核对最新设置").props["aria-busy"], true);
  assert.equal(view.byTag("n-tabs").props.inert, true);
  assert.equal(view.byTag("n-modal").props["close-on-esc"], false);
  assert.match(contents(view.find((el) => el.props.role === "status")), /正在核对.*不会自动保存/);
  for (const label of ["核对最新设置", "导入配置", "保存", "撤销更改", "取消"]) {
    assert.equal(view.button(label).props.disabled, true);
    await view.click(label);
  }
  view.byTag("n-modal").props["onUpdate:show"](false);
  assert.equal(view.show.value, true);
  assert.equal(stopReviewButton(view).props.type, "button");
  assert.deepEqual([reads(), prompts, folders, view.writes.length], [3, 0, 0, 1]);
  pending.resolve(data());
  await Promise.all([first, duplicate]);
  await flush();
  assert.equal(view.byTag("n-modal").props["close-on-esc"], true);
  assert.equal(view.byTag("n-tabs").props.inert, undefined);
  assert.equal(view.button("保存").props.disabled, false);
  assert.equal(focus.length, 1);
  assert.ok(focus[0] === view.button("保存").props.onClick);
  assert.equal(view.writes.length, 1);
});

test("reopen abandoning a read restores focus and a late result cannot complete the retry", async (t) => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  let calls = 0;
  let focused;
  const { view } = await finishOverlap(t, {
    latest: () => ++calls === 1 ? first.promise : second.promise,
    focus: (attrs) => { focused = attrs.onClick; },
  });
  const abandoned = view.click("核对最新设置");
  await Vue.nextTick();
  stopReviewButton(view).props.onClick();
  await flush();
  assert.equal(view.button("核对最新设置").props.disabled, false);
  assert.ok(focused === view.button("核对最新设置").props.onClick);
  assert.equal(view.button("保存").props.disabled, true);
  const retry = view.click("核对最新设置");
  first.resolve(data("error"));
  await abandoned;
  await Vue.nextTick();
  assert.equal(view.button("核对最新设置").props["aria-busy"], true);
  assert.equal(view.draft().logLevel, "debug");
  assert.deepEqual(view.notices, []);
  second.resolve(data());
  await retry;
  await Vue.nextTick();
  assert.equal(view.button("保存").props.disabled, false);
  assert.equal(view.notices.length, 1);
  assert.equal(calls, 2);
});

test("reopen a pending path prevents review and a completed choice survives it", async (t) => {
  const path = Promise.withResolvers();
  let submitted;
  const { view, reads } = await finishOverlap(t, {
    pickFolder: () => path.promise,
    savedPath: (value) => { submitted = value; },
  });
  const picking = view.cache().props.onClick();
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(reads(), 2);
  assert.equal(view.button("核对最新设置").props.disabled, true);
  assert.match(contents(view.waiting()), /核对设置/);
  path.resolve("chosen");
  await picking;
  await Vue.nextTick();
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(view.draft().cacheFolder, "chosen");
  await view.click("保存");
  assert.equal(submitted, "chosen");
  assert.deepEqual(view.writes[1], ["debug", "committed"]);
});

test("reopen a late read or decision cannot replace another editor or steal its focus", async (t) => {
  for (const outcome of ["resolved", "rejected", "approval"]) {
    const late = Promise.withResolvers();
    let reads = 0;
    let focus = 0;
    const { view } = await finishOverlap(t, {
      latest: () => {
        if (++reads > 1) return data("warn");
        if (outcome !== "approval") return late.promise;
        return data("error");
      },
      confirm: () => late.promise,
      focus: () => { focus++; },
    });
    const reviewing = view.click("核对最新设置");
    await flush();
    view.show.value = false;
    await Vue.nextTick();
    await view.open();
    await view.edit("warn");
    if (outcome === "rejected") late.reject(Error("fixture detail"));
    else late.resolve(outcome === "approval" ? [true] : data());
    await reviewing;
    await flush();
    assert.equal(view.draft().logLevel, "warn");
    assert.equal(view.alert(), "");
    assert.equal(view.show.value, true);
    assert.equal(view.button("保存").props.disabled, false);
    assert.equal(focus, 0);
    assert.deepEqual(view.notices, []);
  }
});

test("reopen even an uncertain previous write can be checked without leaking its failure", async (t) => {
  const { view, pending, saving, opening } = await reopenDuringSave(t, { latest: () => data() });
  await opening;
  await view.edit("debug");
  await view.click("撤销更改");
  await view.click("核对最新设置");
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.button("核对最新设置").props.disabled, true);
  pending.reject(Error("fixture detail"));
  await saving;
  await Vue.nextTick();
  assert.equal(view.alert(), "");
  assert.equal(view.button("保存").props.disabled, true);
  assert.equal(view.button("核对最新设置").props.disabled, false);
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.draft().sync.syncConfigs[0].name, "before");
  assert.equal(view.button("保存").props.disabled, false);
  assert.equal(view.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture/);
});

test("reopen an earlier navigation save stays closed to routing until a fresh explicit request", async (t) => {
  const { view } = await finishOverlap(t, { fromLogin: true });
  assert.deepEqual(view.effects, []);
  await view.click("核对最新设置");
  await Vue.nextTick();
  assert.equal(view.show.value, true);
  assert.deepEqual(view.effects, []);
  await view.login("bilibili");
  assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
  assert.deepEqual(view.writes[1], ["debug", "committed"]);
  assert.equal(view.show.value, false);
});

test("reopen cancelled import cannot bypass review and unmount invalidates the read", async (t) => {
  const late = Promise.withResolvers();
  let focus = 0;
  const { view } = await finishOverlap(t, {
    latest: () => late.promise,
    focus: () => { focus++; },
  });
  await view.click("导入配置");
  await view.pickers[0].cancel();
  await flush();
  assert.equal(view.button("保存").props.disabled, true);
  assert.equal(view.button("撤销更改").props.disabled, true);
  assert.equal(view.imports.length, 0);
  const before = focus;
  const review = view.click("核对最新设置");
  view.unmount();
  late.resolve(data());
  await review;
  await flush();
  assert.equal(focus, before);
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.notices, []);
});

test("reopen a fresh load after an early failure needs no extra review or read", async (t) => {
  const { pending, saving, opening, view, reads } = await reopenDuringSave(t, {
    earlyRead: () => Promise.reject(Error("fixture detail")),
  });
  await opening;
  assert.match(view.alert(), /加载失败/);
  pending.resolve();
  await saving;
  await view.click("重新加载");
  await Vue.nextTick();
  assert.ok(!view.button("核对最新设置"));
  assert.equal(view.draft().sync.syncConfigs[0].name, "committed");
  await view.edit("debug");
  await view.click("保存");
  assert.equal(reads(), 3);
  assert.deepEqual(view.writes[1], ["debug", "committed"]);
});

test("reopen comparison runs once on demand without a deep watcher or preset reload", async (t) => {
  let metadata = 0;
  let presetReads = 0;
  const { view, reads } = await finishOverlap(t, {
    presets: async () => { presetReads++; return []; },
  });
  const draft = view.draft();
  Object.defineProperty(draft.webhook, "unused", {
    enumerable: true, get() { metadata++; return 0; },
  });
  for (let i = 0; i < 64; i++) {
    draft.cacheFolder = String(i);
    await Vue.nextTick();
  }
  assert.deepEqual([metadata, reads(), presetReads], [0, 2, 2]);
  const click = view.button("核对最新设置").props.onClick;
  await Promise.all(Array.from({ length: 64 }, () => click()));
  await Vue.nextTick();
  assert.equal(view.draft().cacheFolder, "63");
  assert.equal(view.draft().sync.syncConfigs[0].name, "committed");
  assert.deepEqual([metadata, reads(), presetReads, view.writes.length], [1, 3, 2, 1]);
  t.diagnostic("64 edits, 0 unrelated reads before review, 64 clicks, 1 extra config read, 0 extra preset reads");
});

test("normal save applies the submitted draft once and closes", async (t) => {
  let prompts = 0;
  const view = mount(t, { confirm: async () => { prompts++; return [true]; } });
  await view.open();
  await view.edit();
  await view.button("保存").props.onClick({ type: "click" });
  assert.equal(prompts, 0);
  assert.deepEqual(view.writes, [["warn", "before"]]);
  assert.deepEqual(view.effects, ["light", "refresh"]);
  assert.equal(view.show.value, false);
});

test("failed write retains the draft, gives safe feedback and allows retry", async (t) => {
  let fail = true;
  const view = mount(t, { save: async () => { if (fail) throw Error("fixture detail"); } });
  await view.open();
  await view.edit();
  await view.click("保存");
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "warn");
  assert.deepEqual(view.effects, []);
  assert.match(view.alert(), /保存失败/);
  assert.doesNotMatch(view.alert() + JSON.stringify(view.notices), /fixture detail/);
  fail = false;
  await view.click("保存");
  assert.equal(view.writes.length, 2);
  assert.equal(view.show.value, false);
});

test("loading prevents saving a partial form", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { get: () => pending.promise });
  const opening = view.open();
  await flush();
  assert.ok(!view.button("保存") || view.button("保存").props.disabled);
  assert.equal(Boolean(view.byTag("n-select")), false);
  pending.resolve(data());
  await opening;
  assert.equal(view.draft().logLevel, "info");
});

test("duplicate clicks and cancel cannot close an in-flight write", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { save: () => pending.promise });
  await view.open();
  await view.edit();
  const first = view.click("保存");
  const duplicate = view.click("保存");
  await flush();
  assert.equal(view.writes.length, 1);
  assert.equal(view.byTag("n-modal").props["close-on-esc"], false);
  assert.equal(view.button("取消").props.disabled, true);
  view.click("取消");
  assert.equal(view.show.value, true);
  pending.resolve();
  await Promise.all([first, duplicate]);
  assert.equal(view.show.value, false);
});

test("undo restores nested edits without mutating the loaded object or saving", async (t) => {
  const original = data();
  const view = mount(t, { get: async () => original });
  await view.open();
  await view.edit();
  view.draft().sync.syncConfigs[0].name = "changed";
  assert.equal(original.logLevel, "info");
  assert.equal(original.sync.syncConfigs[0].name, "before");
  await view.click("撤销更改");
  assert.equal(view.draft().logLevel, "info");
  assert.equal(view.draft().sync.syncConfigs[0].name, "before");
  assert.equal(view.show.value, true);
  assert.equal(view.writes.length, 0);
});

test("late load after cancel cannot replace a newer draft", async (t) => {
  const pending = Promise.withResolvers();
  let first = true;
  const view = mount(t, { get: () => first ? pending.promise : data("debug") });
  const opening = view.open();
  await flush();
  view.click("取消");
  await Vue.nextTick();
  first = false;
  await view.open();
  await view.edit();
  pending.resolve(data());
  await opening;
  await Vue.nextTick();
  assert.equal(view.draft().logLevel, "warn");
});

test("load rejection offers retry without exposing diagnostics or editing stale data", async (t) => {
  let attempts = 0;
  const view = mount(t, {
    get: async () => {
      if (++attempts === 1) throw Error("fixture detail");
      return data("debug");
    },
  });
  await view.open();
  assert.match(view.alert(), /加载失败/);
  assert.doesNotMatch(view.alert(), /fixture detail/);
  assert.equal(Boolean(view.byTag("n-select")), false);
  await view.click("重新加载");
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.alert(), "");
  assert.equal(view.writes.length, 0);
});

test("a local apply failure after commit is not reported as a failed write", async (t) => {
  const view = mount(t, { theme: () => { throw Error("fixture detail"); } });
  await view.open();
  await view.edit();
  await view.click("保存");
  await flush();
  assert.equal(view.writes.length, 1);
  assert.equal(view.show.value, false);
  assert.deepEqual(view.effects, ["light", "refresh"]);
  assert.equal(view.notices[0]?.level, "warning");
  assert.match(view.notices[0].title, /已保存/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture detail/);
});

test("declining desktop directory confirmation keeps the draft and permits another save", async (t) => {
  let accept = false;
  const view = mount(t, {
    desktop: true,
    check: async () => false,
    confirm: async () => [accept],
  });
  await view.open();
  await view.edit();
  view.draft().webhook.recoderFolder = "edited";
  await view.click("保存");
  assert.equal(view.show.value, true);
  assert.equal(view.writes.length, 0);
  assert.equal(view.alert(), "");
  accept = true;
  await view.click("保存");
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, ["light", "startup", "refresh"]);
});

test("declining undo keeps edits, while cancel and reopen fetch a clean draft", async (t) => {
  const original = data();
  let reads = 0;
  const view = mount(t, {
    get: () => { reads++; return original; },
    confirm: async () => [false],
  });
  await view.open();
  await view.edit();
  await view.click("撤销更改");
  assert.equal(view.draft().logLevel, "warn");
  view.click("取消");
  await Vue.nextTick();
  await view.open();
  assert.equal(view.draft().logLevel, "info");
  assert.equal(reads, 2);
  assert.equal(view.writes.length, 0);
});

test("late file and directory selections cannot reapply a change after undo", async (t) => {
  const folder = Promise.withResolvers();
  const file = Promise.withResolvers();
  const view = mount(t, {
    desktop: true,
    pickFolder: () => folder.promise,
    pickFile: () => file.promise,
  });
  await view.open();
  const pendingFolder = view.cache().props.onClick();
  const pendingFile = view.path("选择lossless-cut 文件").props.onClick();
  await view.click("撤销更改");
  folder.resolve("late");
  file.resolve(["late"]);
  await Promise.all([pendingFolder, pendingFile]);
  assert.equal(view.draft().cacheFolder, "initial");
  assert.equal(view.draft().losslessCutPath, "initial");
});

test("path uses the current directory as the default and treats cancellation as a no-op", async (t) => {
  const defaults = [];
  const view = mount(t, {
    pickFolder: async ({ defaultPath }) => {
      defaults.push(defaultPath);
      return defaults.length === 1 ? "chosen" : undefined;
    },
  });
  await view.open();
  await view.cache().props.onClick();
  await view.cache().props.onClick();
  assert.deepEqual(defaults, ["initial", "chosen"]);
  assert.equal(view.draft().cacheFolder, "chosen");
  assert.equal(view.alert(), "");
  assert.equal(view.notices.length, 0);
  assert.equal(view.writes.length, 0);
});

test("path a delayed directory choice cannot overwrite the value that is eventually saved", async (t) => {
  const pending = Promise.withResolvers();
  const saved = [];
  const view = mount(t, { pickFolder: () => pending.promise, savedPath: (value) => saved.push(value) });
  await view.open();
  await view.edit();
  const picking = view.cache().props.onClick();
  view.input("缓存文件夹").props["onUpdate:value"]("typed");
  pending.resolve("old-choice");
  await picking;
  await view.click("保存");
  assert.deepEqual(saved, ["typed"]);
  assert.equal(view.writes.length, 1);
});

test("path a delayed reset does not override manual input even after typing the original value", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, {
    get: async () => ({ ...data(), customExecPath: true, ffmpegPath: "original" }),
    reset: () => pending.promise,
  });
  await view.open();
  const resetting = view.reset().props.onClick();
  const input = view.input("ffmpeg可执行");
  input.props["onUpdate:value"]("edited");
  input.props["onUpdate:value"]("original");
  pending.resolve("old-default");
  await resetting;
  assert.equal(view.draft().ffmpegPath, "original");
  assert.equal(view.alert(), "");
});

test("path a directory failure is safe, recoverable and distinct from a save failure", async (t) => {
  let calls = 0;
  const view = mount(t, {
    pickFolder: async () => {
      if (++calls === 1) throw Error("fixture detail");
      return "recovered";
    },
  });
  await view.open();
  const button = view.cache();
  await button.props.onClick();
  await Vue.nextTick();
  assert.equal(view.draft().cacheFolder, "initial");
  assert.match(view.alert(), /缓存文件夹.*失败.*重试/);
  assert.doesNotMatch(view.alert() + JSON.stringify(view.notices), /fixture detail|initial|保存失败/);
  assert.ok(button === view.cache());
  await button.props.onClick();
  await Vue.nextTick();
  assert.equal(view.draft().cacheFolder, "recovered");
  assert.equal(view.alert(), "");
  assert.deepEqual(view.writes, []);
});

test("path a pending selection prevents both save routes from persisting an old value", async (t) => {
  const pending = Promise.withResolvers();
  const saved = [];
  let approvals = 0;
  const view = mount(t, {
    pickFolder: () => pending.promise,
    savedPath: (value) => saved.push(value),
    confirm: async () => { approvals++; return [true]; },
  });
  await view.open();
  await view.edit();
  const picking = view.cache().props.onClick();
  await Promise.all([view.click("保存"), view.login("douyu")]);
  assert.deepEqual(saved, []);
  assert.equal(approvals, 0);
  assert.equal(view.button("保存").props.disabled, true);
  assert.equal(view.button("撤销更改").props.disabled, false);
  assert.equal(view.button("取消").props.disabled, false);
  pending.resolve("chosen");
  await picking;
  await Vue.nextTick();
  await view.click("保存");
  assert.deepEqual(saved, ["chosen"]);
});

test("path repeated clicks do not open additional dialogs for the same field", async (t) => {
  let calls = 0;
  const pending = Promise.withResolvers();
  const view = mount(t, { pickFolder: () => { calls++; return pending.promise; } });
  await view.open();
  const button = view.cache();
  const picks = Array.from({ length: 12 }, () => button.props.onClick());
  await Vue.nextTick();
  const busy = button.props["aria-busy"];
  pending.resolve("chosen");
  await Promise.all(picks);
  assert.equal(calls, 1);
  assert.equal(button.tag, "button");
  assert.equal(button.props.type, "button");
  assert.equal(busy, true);
  assert.equal(button.props["aria-busy"], false);
  assert.equal(button.props["aria-disabled"], false);
});

const pathFields = [
  ["ffmpegPath", "ffmpeg 文件", "ffmpeg"],
  ["ffprobePath", "ffprobe 文件", "ffprobe"],
  ["danmuFactoryPath", "danmakuFactory 文件", "danmakuFactory"],
  ["mesioPath", "mesio 文件"],
  ["bililiveRecorderPath", "录播姬命令行文件"],
  ["audiowaveformPath", "audiowaveform 文件"],
  ["losslessCutPath", "lossless-cut 文件"],
];

function pathData() {
  const config = data();
  config.customExecPath = true;
  config.webhook.open = true;
  for (const [field] of pathFields) config[field] = "before-" + field;
  return config;
}

test("path desktop file buttons target all seven fields and cancel without changing them", async (t) => {
  let cancel = false;
  const calls = [];
  const original = pathData();
  const view = mount(t, {
    desktop: true,
    get: async () => original,
    pickFile: async ({ multi, defaultPath }) => {
      calls.push([multi, defaultPath]);
      return cancel ? [] : ["chosen-" + defaultPath, "unused"];
    },
  });
  await view.open();
  for (const [field, label] of pathFields) {
    const button = view.path("选择" + label);
    assert.equal(button.tag, "button");
    assert.equal(button.props.type, "button");
    assert.equal(button.props["aria-disabled"], false);
    cancel = false;
    await button.props.onClick();
    assert.deepEqual(calls.at(-1), [false, original[field]]);
    cancel = true;
    await button.props.onClick();
    assert.equal(view.draft()[field], "chosen-" + original[field]);
    assert.ok(button === view.path("选择" + label));
  }
  assert.equal(calls.length, 14);
  assert.equal(view.alert(), "");
  assert.equal(view.writes.length, 0);
  await view.click("撤销更改");
  for (const [field] of pathFields) assert.equal(view.draft()[field], "before-" + field);
});

test("path web hides desktop file pickers but supports all three resets and both directories", async (t) => {
  const calls = [];
  const view = mount(t, {
    get: async () => pathData(),
    reset: async (kind) => { calls.push(kind); return "reset-" + kind; },
    pickFolder: async ({ defaultPath }) => "folder-" + defaultPath,
  });
  await view.open();
  for (const [field, label, kind] of pathFields) {
    assert.ok(!view.path("选择" + label));
    const button = view.path("重置" + label);
    if (!kind) {
      assert.ok(!button);
      continue;
    }
    await button.props.onClick();
    assert.equal(view.draft()[field], "reset-" + kind);
  }
  assert.deepEqual(calls, ["ffmpeg", "ffprobe", "danmakuFactory"]);
  await view.cache().props.onClick();
  await view.path("选择录播姬工作目录").props.onClick();
  assert.equal(view.draft().cacheFolder, "folder-initial");
  assert.equal(view.draft().webhook.recoderFolder, "folder-original");
  assert.equal(view.writes.length, 0);
});

test("path pending reset locks only its own file controls and handles concurrent outcomes", async (t) => {
  const resetting = Promise.withResolvers();
  const selecting = Promise.withResolvers();
  let files = 0;
  let resets = 0;
  const view = mount(t, {
    desktop: true,
    get: async () => pathData(),
    reset: () => { resets++; return resetting.promise; },
    pickFile: () => { files++; return selecting.promise; },
  });
  await view.open();
  const first = view.reset().props.onClick();
  const sameField = view.path("选择ffmpeg 文件");
  sameField.props.onClick();
  view.reset().props.onClick();
  const second = view.path("选择ffprobe 文件").props.onClick();
  await Vue.nextTick();
  assert.equal(sameField.props["aria-disabled"], true);
  assert.equal(sameField.props["aria-busy"], false);
  assert.equal(view.reset().props["aria-busy"], true);
  assert.match(contents(view.waiting()), /2 项/);
  assert.equal(view.waiting().props["aria-atomic"], "true");
  selecting.resolve(["updated"]);
  await second;
  await Vue.nextTick();
  assert.match(contents(view.waiting()), /1 项/);
  assert.equal(view.button("保存").props.disabled, true);
  resetting.reject(Error("fixture detail"));
  await first;
  await Vue.nextTick();
  assert.deepEqual([files, resets], [1, 1]);
  assert.equal(view.draft().ffprobePath, "updated");
  assert.equal(view.draft().ffmpegPath, "before-ffmpegPath");
  assert.match(view.alert(), /重置ffmpeg.*失败/);
  assert.doesNotMatch(view.alert(), /fixture detail|before-|updated/);
  assert.ok(!view.waiting() && !view.discard());
  assert.equal(view.button("保存").props.disabled, false);
});

test("path abandoning a hung dialog permits a new choice and ignores the old rejection", async (t) => {
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  let calls = 0;
  const view = mount(t, { pickFolder: () => (++calls === 1 ? old : next).promise });
  await view.open();
  const button = view.cache();
  const first = button.props.onClick();
  await Vue.nextTick();
  const discard = view.discard();
  assert.equal(discard.props.type, "button");
  discard.props.onClick();
  await Vue.nextTick();
  assert.equal(view.button("保存").props.disabled, false);
  assert.equal(view.draft().cacheFolder, "initial");
  const second = button.props.onClick();
  old.reject(Error("fixture detail"));
  await first;
  await Vue.nextTick();
  assert.equal(view.alert(), "");
  assert.equal(button.props["aria-busy"], true);
  assert.equal(view.button("保存").props.disabled, true);
  next.resolve("new");
  await second;
  assert.equal(view.draft().cacheFolder, "new");
  assert.equal(calls, 2);
});

test("path stale file success cannot overwrite a new choice after manual editing", async (t) => {
  const old = Promise.withResolvers();
  let calls = 0;
  const view = mount(t, {
    desktop: true,
    pickFile: () => ++calls === 1 ? old.promise : ["fresh"],
  });
  await view.open();
  const button = view.path("选择lossless-cut 文件");
  const first = button.props.onClick();
  view.input("lossless-cut").props["onUpdate:value"]("typed");
  await button.props.onClick();
  old.resolve(["stale"]);
  await first;
  assert.equal(view.draft().losslessCutPath, "fresh");
  assert.equal(view.alert(), "");
});

test("path hidden fields invalidate in-flight work even if immediately shown again", async (t) => {
  const reset = Promise.withResolvers();
  const folder = Promise.withResolvers();
  const view = mount(t, {
    get: async () => pathData(),
    reset: () => reset.promise,
    pickFolder: () => folder.promise,
  });
  await view.open();
  const first = view.reset().props.onClick();
  const second = view.path("选择录播姬工作目录").props.onClick();
  view.draft().customExecPath = false;
  view.draft().customExecPath = true;
  view.draft().webhook.open = false;
  view.draft().webhook.open = true;
  await Vue.nextTick();
  assert.ok(!view.waiting());
  reset.resolve("stale");
  folder.reject(Error("fixture detail"));
  await Promise.all([first, second]);
  assert.equal(view.alert(), "");
  assert.equal(view.draft().ffmpegPath, "before-ffmpegPath");
  assert.equal(view.draft().webhook.recoderFolder, "original");
});

test("path rejection after reopening cannot clear a newer picker or report an obsolete failure", async (t) => {
  const old = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  let calls = 0;
  const view = mount(t, { pickFolder: () => (++calls === 1 ? old : fresh).promise });
  await view.open();
  const first = view.cache().props.onClick();
  view.click("取消");
  await Vue.nextTick();
  await view.open();
  const second = view.cache().props.onClick();
  old.reject(Error("fixture detail"));
  await first;
  await Vue.nextTick();
  assert.equal(view.alert(), "");
  assert.equal(view.cache().props["aria-busy"], true);
  fresh.resolve("current");
  await second;
  assert.equal(view.draft().cacheFolder, "current");
  assert.equal(view.notices.length, 0);
});

test("path synchronous file failures and invalid resets retain their own feedback until corrected", async (t) => {
  const view = mount(t, {
    desktop: true,
    get: async () => pathData(),
    pickFile: () => { throw Error("fixture detail"); },
    reset: async () => "   ",
  });
  await view.open();
  await view.path("选择lossless-cut 文件").props.onClick();
  await view.reset().props.onClick();
  await Vue.nextTick();
  assert.match(view.alert(), /lossless-cut.*失败.*ffmpeg.*失败/);
  assert.doesNotMatch(view.alert(), /fixture detail|before-/);
  assert.equal(view.draft().ffmpegPath, "before-ffmpegPath");
  view.input("ffmpeg可执行").props["onUpdate:value"]("typed");
  await Vue.nextTick();
  assert.match(view.alert(), /lossless-cut/);
  assert.doesNotMatch(view.alert(), /ffmpeg/);
  await view.click("撤销更改");
  await Vue.nextTick();
  assert.equal(view.alert(), "");
  assert.equal(view.draft().ffmpegPath, "before-ffmpegPath");
});

test("path a save in progress rejects late clicks from path controls", async (t) => {
  const write = Promise.withResolvers();
  let picks = 0;
  const view = mount(t, {
    pickFolder: () => { picks++; return "new"; },
    save: () => write.promise,
  });
  await view.open();
  await view.edit();
  const button = view.cache();
  const saving = view.click("保存");
  await button.props.onClick();
  await Vue.nextTick();
  assert.equal(button.props["aria-disabled"], true);
  assert.equal(picks, 0);
  write.resolve();
  await saving;
  assert.equal(view.writes.length, 1);
});

for (const decision of ["declined", "confirmed", "failed"]) {
  test("path a selection completed during undo respects a " + decision + " confirmation", async (t) => {
    const dialog = Promise.withResolvers();
    const choice = Promise.withResolvers();
    const view = mount(t, { confirm: () => dialog.promise, pickFolder: () => choice.promise });
    await view.open();
    const pick = view.cache().props.onClick();
    const undo = view.click("撤销更改");
    choice.resolve("chosen");
    await flush();
    const whileWaiting = view.draft().cacheFolder;
    if (decision === "failed") dialog.reject(Error("fixture detail"));
    else dialog.resolve([decision === "confirmed"]);
    await Promise.all([undo, pick]);
    await Vue.nextTick();
    assert.equal(whileWaiting, "initial");
    assert.equal(view.draft().cacheFolder, decision === "confirmed" ? "initial" : "chosen");
    assert.equal(view.writes.length, 0);
    assert.equal(view.notices.length, decision === "failed" ? 1 : 0);
    assert.equal(view.button("保存").props.disabled, false);
    assert.equal(view.alert(), "");
  });
}

test("path unrelated edits never rescan nested metadata or invalidate a pending choice", async (t) => {
  let unused = 0;
  let calls = 0;
  const pending = Promise.withResolvers();
  const view = mount(t, { pickFolder: () => { calls++; return pending.promise; } });
  await view.open();
  const draft = view.draft();
  Object.defineProperty(draft.sync.syncConfigs[0], "unused", {
    enumerable: true, get() { unused++; return 0; },
  });
  const picking = view.cache().props.onClick();
  for (let i = 0; i < 64; i++) draft.sync.syncConfigs[0].name = String(i);
  await Vue.nextTick();
  assert.ok(view.waiting());
  pending.resolve("chosen");
  await picking;
  assert.equal(view.draft().cacheFolder, "chosen");
  assert.deepEqual([calls, unused], [1, 0]);
  t.diagnostic("64 nested edits, 1 picker call, 0 unrelated field reads");
});

test("commit closes immediately even if refresh stalls and later rejects", async (t) => {
  const refresh = Promise.withResolvers();
  const view = mount(t, { refresh: () => refresh.promise });
  await view.open();
  await view.edit();
  const saving = view.click("保存");
  await flush();
  const visibleDuringRefresh = view.show.value;
  refresh.reject(Error("fixture detail"));
  await saving;
  await flush();
  assert.equal(visibleDuringRefresh, false);
  assert.equal(view.notices[0]?.level, "warning");
  assert.equal(view.writes.length, 1);
});

test("late desktop preflight after external close must not prompt or write", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  const view = mount(t, {
    desktop: true,
    check: () => pending.promise,
    confirm: async () => { prompts++; return [true]; },
  });
  await view.open();
  await view.edit();
  view.draft().webhook.recoderFolder = "edited";
  const saving = view.click("保存");
  view.show.value = false;
  await flush();
  await view.open();
  pending.resolve(false);
  await saving;
  assert.equal(prompts, 0);
  assert.equal(view.writes.length, 0);
  assert.equal(view.show.value, true);
});

test("missing configuration is recoverable without exposing a partial form", async (t) => {
  const view = mount(t, { get: async () => null });
  await view.open();
  assert.match(view.alert(), /加载失败/);
  assert.equal(Boolean(view.button("保存")), false);
  assert.equal(Boolean(view.button("重新加载")), true);
});

test("a rejected undo confirmation leaves the editor usable and hides diagnostics", async (t) => {
  const view = mount(t, { confirm: async () => { throw Error("fixture detail"); } });
  await view.open();
  await view.edit();
  await view.click("撤销更改");
  assert.equal(view.draft().logLevel, "warn");
  assert.equal(view.notices[0]?.level, "error");
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture detail/);
  assert.equal(view.button("保存").props.disabled, false);
});

test("existing required input validation still stops a write and releases the controls", async (t) => {
  const view = mount(t);
  await view.open();
  await view.click("保存");
  assert.equal(view.writes.length, 0);
  assert.equal(view.notices[0]?.level, "error");
  assert.equal(view.show.value, true);
  assert.equal(view.button("保存").props.disabled, false);
});

test("modal dismissal discards idle edits but does not dismiss a busy form", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { save: () => pending.promise });
  await view.open();
  assert.equal(view.byTag("n-card").props["aria-label"], "设置");
  assert.equal(view.byTag("n-modal").props["close-on-esc"], true);
  await view.edit();
  view.byTag("n-modal").props["onUpdate:show"](false);
  await Vue.nextTick();
  assert.equal(view.show.value, false);
  await view.open();
  assert.equal(view.draft().logLevel, "info");
  await view.edit();
  const saving = view.click("保存");
  await Vue.nextTick();
  assert.equal(view.byTag("n-tabs").props.inert, true);
  assert.equal(view.button("撤销更改").props.disabled, true);
  assert.ok(view.find((el) => el.props.role === "status" && contents(el).includes("保存")));
  view.byTag("n-modal").props["onUpdate:show"](false);
  assert.equal(view.show.value, true);
  pending.resolve();
  await saving;
});

test("save-and-navigate uses the same guarded save and only routes on success", async (t) => {
  let fail = true;
  const view = mount(t, {
    save: async () => {
      if (fail) throw Error("fixture detail");
    },
  });
  await view.open();
  await view.edit();
  const request = () => view.login("douyu");
  await request();
  assert.deepEqual(view.effects, []);
  assert.match(view.alert(), /保存失败/);
  assert.doesNotMatch(JSON.stringify(view.notices), /fixture detail/);
  fail = false;
  await request();
  assert.equal(view.effects.filter((effect) => effect === "navigate").length, 1);
  assert.equal(view.writes.length, 2);
  assert.equal(view.show.value, false);
});

test("an older rejected save cannot set an error in a reopened editor", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { save: () => pending.promise });
  await view.open();
  await view.edit();
  const saving = view.click("保存");
  await flush();
  view.show.value = false;
  await Vue.nextTick();
  await view.open();
  await view.edit("debug");
  pending.reject(Error("fixture detail"));
  await saving;
  assert.equal(view.alert(), "");
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.writes.length, 1);
});

test("navigation approval submits once and preserves the chosen destination", async (t) => {
  const targets = [];
  const view = mount(t, { push: async (target) => { targets.push(target); } });
  for (const platform of ["bilibili", "douyu"]) {
    await view.open();
    await view.edit();
    await view.login(platform);
    assert.equal(view.show.value, false);
  }
  assert.deepEqual(targets, [
    { name: "User", query: { tab: "bilibili" } },
    { name: "User", query: { tab: "douyu" } },
  ]);
  assert.equal(view.writes.length, 2);
  assert.deepEqual(view.notices, []);
});

test("navigation decline leaves nested edits available for undo", async (t) => {
  let accept = false;
  const view = mount(t, { confirm: async () => [accept] });
  await view.open();
  await view.edit();
  view.draft().sync.syncConfigs[0].name = "edited";
  await view.login("douyu");
  assert.equal(view.show.value, true);
  assert.equal(view.draft().sync.syncConfigs[0].name, "edited");
  assert.equal(view.alert(), "");
  accept = true;
  await view.click("撤销更改");
  assert.equal(view.draft().sync.syncConfigs[0].name, "before");
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.effects, []);
  assert.deepEqual(view.notices, []);
});

test("navigation confirmation rejection reports no save and permits retry", async (t) => {
  let fail = true;
  const view = mount(t, {
    confirm: async () => {
      if (fail) throw Error("fixture detail");
      return [true];
    },
  });
  await view.open();
  await view.edit();
  await assert.doesNotReject(view.login("bilibili"));
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "warn");
  assert.equal(view.button("保存").props.disabled, false);
  assert.match(view.alert(), /确认.*失败.*未保存.*保留/);
  assert.doesNotMatch(view.alert() + JSON.stringify(view.notices), /fixture detail/);
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.effects, []);
  fail = false;
  await view.login("bilibili");
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
});

test("navigation pending approval excludes duplicate prompts, undo and ordinary save", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  const view = mount(t, { confirm: () => { prompts++; return pending.promise; } });
  await view.open();
  await view.edit();
  const requests = [
    view.login("bilibili"), view.login("douyu"), view.click("保存"), view.click("撤销更改"),
  ];
  await flush();
  const writesBeforeApproval = view.writes.length;
  pending.resolve([true]);
  await Promise.all(requests);
  assert.equal(writesBeforeApproval, 0);
  assert.equal(prompts, 1);
  assert.deepEqual(view.writes, [["warn", "before"]]);
  assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
});

test("navigation repeated requests cannot stack confirmation or undo dialogs", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  const view = mount(t, { confirm: () => { prompts++; return pending.promise; } });
  await view.open();
  await view.edit();
  const requests = [view.login("douyu"), view.login("bilibili"), view.click("撤销更改")];
  pending.resolve([false]);
  await Promise.all(requests);
  assert.equal(prompts, 1);
  assert.equal(view.draft().logLevel, "warn");
  assert.equal(view.button("保存").props.disabled, false);
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.effects, []);
});

test("navigation awaiting a decision guards the underlying dialog until decline", async (t) => {
  const pending = Promise.withResolvers();
  const view = mount(t, { confirm: () => pending.promise });
  await view.open();
  await view.edit();
  const request = view.login("douyu");
  await Vue.nextTick();
  const tabs = view.byTag("n-tabs");
  assert.equal(view.byTag("n-modal").props["close-on-esc"], false);
  assert.equal(tabs.props.inert, true);
  assert.equal(tabs.props["aria-busy"], true);
  for (const label of ["保存", "撤销更改", "取消"]) {
    assert.equal(view.button(label).props.disabled, true);
  }
  assert.equal(view.button("保存").props.loading, false);
  assert.ok(view.find((el) => el.props.role === "status" && contents(el).includes("等待确认")));
  view.click("取消");
  view.byTag("n-modal").props["onUpdate:show"](false);
  assert.equal(view.show.value, true);
  pending.resolve([false]);
  await request;
  await Vue.nextTick();
  assert.ok(view.byTag("n-tabs") === tabs);
  assert.equal(tabs.props.inert, undefined);
  assert.equal(tabs.props["aria-busy"], false);
  assert.equal(view.byTag("n-modal").props["close-on-esc"], true);
  assert.equal(view.button("取消").props.disabled, false);
  assert.ok(!view.find((el) => el.props.role === "status"));
  assert.equal(view.writes.length, 0);
});

function checkNavigationWarning(view) {
  assert.equal(view.show.value, false);
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
  assert.equal(view.notices.length, 1);
  const [notice] = view.notices;
  assert.equal(notice.level, "warning");
  assert.match(notice.title, /已保存.*跳转/);
  assert.match(notice.content, /用户页.*斗鱼/);
  assert.match(notice.content, /无需重复保存/);
  assert.doesNotMatch(JSON.stringify(view.notices), /保存失败|fixture detail/);
}

for (const [reason, push] of [
  ["rejected", async () => { throw Error("fixture detail"); }],
  ["thrown synchronously", () => { throw Error("fixture detail"); }],
  ["aborted", async () => navigationFailure(NavigationFailureType.aborted)],
  ["cancelled", async () => navigationFailure(NavigationFailureType.cancelled)],
]) {
  test(`navigation ${reason} after commit warns without requesting another save`, async (t) => {
    const view = mount(t, { push });
    await view.open();
    await view.edit();
    await assert.doesNotReject(view.login("douyu"));
    checkNavigationWarning(view);
  });
}

test("navigation to the already active target does not report a failure", async (t) => {
  const view = mount(t, { push: async () => navigationFailure(NavigationFailureType.duplicated) });
  await view.open();
  await view.edit();
  await view.login("bilibili");
  assert.equal(view.show.value, false);
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
  assert.deepEqual(view.notices, []);
});

test("navigation confirmation throwing synchronously keeps edits and allows undo", async (t) => {
  let fail = true;
  const view = mount(t, {
    confirm() {
      if (fail) throw Error("fixture detail");
      return [true];
    },
  });
  await view.open();
  await view.edit();
  await view.login("bilibili");
  assert.match(view.alert(), /确认.*失败.*未保存/);
  assert.doesNotMatch(view.alert(), /fixture detail/);
  assert.equal(view.draft().logLevel, "warn");
  fail = false;
  await view.click("撤销更改");
  assert.equal(view.alert(), "");
  assert.equal(view.draft().logLevel, "info");
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.effects, []);
});

for (const result of ["approval", "rejection"]) {
  test(`navigation late ${result} cannot release a reopened editor's pending confirmation`, async (t) => {
    const older = Promise.withResolvers();
    const newer = Promise.withResolvers();
    let prompts = 0;
    const view = mount(t, { confirm: () => (++prompts === 1 ? older : newer).promise });
    await view.open();
    await view.edit();
    const first = view.login("bilibili");
    view.show.value = false;
    await Vue.nextTick();
    await view.open();
    await view.edit("debug");
    const second = view.login("douyu");
    if (result === "approval") older.resolve([true]);
    else older.reject(Error("fixture detail"));
    await first;
    assert.equal(view.button("保存").props.disabled, true);
    assert.equal(view.draft().logLevel, "debug");
    assert.equal(view.alert(), "");
    assert.deepEqual(view.notices, []);
    assert.deepEqual(view.writes, []);
    newer.resolve([true]);
    await second;
    assert.equal(prompts, 2);
    assert.deepEqual(view.writes, [["debug", "before"]]);
    assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
  });
}

test("navigation delayed failure still warns when the editor has stayed closed", async (t) => {
  const route = Promise.withResolvers();
  const view = mount(t, { push: () => route.promise });
  await view.open();
  await view.edit();
  const first = view.login("douyu");
  await flush();
  assert.equal(view.show.value, false);
  assert.deepEqual(view.notices, []);
  route.resolve(navigationFailure(NavigationFailureType.aborted));
  await first;
  checkNavigationWarning(view);
});

test("navigation slow route cannot claim a reopened draft has been saved", async (t) => {
  const route = Promise.withResolvers();
  const view = mount(t, { push: () => route.promise });
  await view.open();
  await view.edit();
  const first = view.login("douyu");
  await flush();
  assert.equal(view.show.value, false);
  assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
  await view.open();
  await view.edit("debug");
  route.reject(Error("fixture detail"));
  await first;
  assert.equal(view.show.value, true);
  assert.equal(view.draft().logLevel, "debug");
  assert.equal(view.alert(), "");
  assert.deepEqual(view.writes, [["warn", "before"]]);
  assert.equal(view.notices.length, 0);
});

test("navigation approval never bypasses required input validation", async (t) => {
  const view = mount(t);
  await view.open();
  await view.login("bilibili");
  assert.equal(view.notices.length, 1);
  assert.equal(view.notices[0].level, "error");
  assert.equal(view.show.value, true);
  assert.equal(view.button("保存").props.disabled, false);
  assert.equal(view.alert(), "");
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.effects, []);
});

test("navigation approval still respects a declined desktop directory check", async (t) => {
  const decisions = [true, false, true, true];
  const view = mount(t, {
    desktop: true,
    check: async () => false,
    confirm: async () => [decisions.shift()],
  });
  await view.open();
  await view.edit();
  view.draft().webhook.recoderFolder = "edited";
  await view.login("douyu");
  assert.equal(view.show.value, true);
  assert.equal(view.draft().webhook.recoderFolder, "edited");
  assert.equal(view.button("保存").props.disabled, false);
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.effects, []);
  await view.login("douyu");
  assert.equal(decisions.length, 0);
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, ["light", "startup", "refresh", "navigate"]);
  assert.deepEqual(view.notices, []);
});

test("navigation stays guarded from approval through a slow write", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  const view = mount(t, {
    confirm: async () => { prompts++; return [true]; },
    save: () => pending.promise,
  });
  await view.open();
  await view.edit();
  const request = view.login("bilibili");
  await flush();
  assert.equal(view.button("保存").props.loading, true);
  assert.ok(view.find((el) => el.props.role === "status" && contents(el).includes("正在保存")));
  const duplicates = Array.from({ length: 20 }, () => view.login("douyu"));
  const save = view.click("保存");
  const undo = view.click("撤销更改");
  view.click("取消");
  await flush();
  assert.equal(view.show.value, true);
  assert.equal(prompts, 1);
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, []);
  pending.resolve();
  await Promise.all([request, save, undo, ...duplicates]);
  assert.equal(view.show.value, false);
  assert.equal(view.writes.length, 1);
  assert.deepEqual(view.effects, ["light", "refresh", "navigate"]);
});

test("navigation during undo cannot submit the draft being discarded", async (t) => {
  const pending = Promise.withResolvers();
  let prompts = 0;
  const view = mount(t, { confirm: () => { prompts++; return pending.promise; } });
  await view.open();
  await view.edit();
  const undo = view.click("撤销更改");
  const request = view.login("douyu");
  pending.resolve([true]);
  await Promise.all([undo, request]);
  assert.equal(prompts, 1);
  assert.equal(view.draft().logLevel, "info");
  assert.deepEqual(view.writes, []);
  assert.deepEqual(view.effects, []);
});
