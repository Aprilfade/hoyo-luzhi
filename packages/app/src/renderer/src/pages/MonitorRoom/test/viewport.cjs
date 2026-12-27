// Standalone offline browser check. Run from the workspace root.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const { compileScript, compileStyle, parse } = require("vue/compiler-sfc");
const ts = require("typescript");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const compile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const filename = "Index.vue";
const id = "data-v-monitor";
const { descriptor, errors } = parse(read(filename), { filename });
assert.deepEqual(errors, []);
const style = compileStyle({ id, filename, source: descriptor.styles[0].content, scoped: true });
assert.deepEqual(style.errors, []);
const scripts = {
  grid: compile(read("grid.ts")),
  audio: compile(read("audio.ts")),
  page: compile(compileScript(descriptor, { id, inlineTemplate: true }).content),
  id,
};

async function mount(page, sizes, { allLive = false } = {}) {
  await page.setContent(`<!doctype html><style>
    body { margin: 0; font: 14px/1.5 sans-serif }
    button { flex: none; height: 34px; padding: 0 14px; font: inherit; white-space: nowrap }
    button[size=small] { height: 28px; padding: 0 10px }
    aside { position: fixed; inset: 0 0 0 auto; z-index: 10; background: white }
    ${style.code}
  </style><div id="app"></div>`);
  await page.addScriptTag({ path: require.resolve("vue/dist/vue.runtime.global.prod.js") });
  await page.evaluate(({ scripts, sizes, allLive }) => {
    window.isWeb = true;
    const rooms = sizes.map((size, i) => ({
      id: String(i + 1),
      size,
      channelId: i === 1 ? "离线测试房间名称较长用于核对文字换行" : "房间" + (i + 1),
    }));
    const calls = { checks: [], streams: [], saves: 0 };
    window.calls = calls;
    const modules = {
      vue: Vue,
      "naive-ui": { useMessage: () => ({ info() {} }) },
      "@vicons/ionicons5": {},
      "../Tools/pages/Recorder/data": { platformOptions: [] },
      "./danmaSocket": {
        createMonitorDanmaSocket: (handlers) => {
          window.notice = handlers;
          return { setRooms() {}, close() {} };
        },
      },
      "@renderer/components/Artplayer/Index.vue": { default: "mock-player" },
      "@renderer/apis/monitorRoom": {
        getMonitorRoomLayout: async () => ({ rooms }),
        saveMonitorRoomLayout: async () => {
          calls.saves++;
        },
      },
      "@renderer/apis": {
        recoderApi: {
          infoList: async () => ({ data: rooms, pagination: { total: rooms.length } }),
          getLiveInfo: async ([id]) => {
            calls.checks.push(id);
            if (window.checkLive) return window.checkLive(id);
            if (allLive) return [{ living: true }];
            if (id === "2") throw new Error("播放失败");
            return [{ living: id === "1" }];
          },
          getStreamUrl: async (id) => {
            calls.streams.push(id);
            return { url: "fixture" };
          },
        },
      },
    };
    if (allLive) {
      modules["@renderer/components/Artplayer/Index.vue"].default = {
        emits: ["ready"],
        mounted() {
          this.$el.player = {
            controls: { update() {} },
            on: (name, callback) => this.$el.addEventListener(name, callback),
          };
          this.$emit("ready", this.$el.player);
        },
        render: () => Vue.h("mock-player"),
      };
    }
    const load = (source) => {
      const exports = {};
      new Function("require", "exports", source)((name) => {
        if (!Object.hasOwn(modules, name)) throw new Error("Unexpected import: " + name);
        return modules[name];
      }, exports);
      return exports;
    };
    modules["./grid"] = load(scripts.grid);
    modules["./audio"] = load(scripts.audio);
    const app = Vue.createApp(Object.assign(load(scripts.page).default, { __scopeId: scripts.id }));
    app.component("n-button", (props, { slots }) => Vue.h("button", props, slots.default?.()));
    app.component("n-drawer", ({ show, width }) => {
      const style = { width: typeof width === "number" ? width + "px" : width };
      return show ? Vue.h("aside", { style }) : null;
    });
    app.mount("#app");
  }, { scripts, sizes, allLive });
  await page.waitForSelector(allLive ? "article[tabindex]" : "article button", { timeout: 2000 });
}

async function check(context) {
  const failures = [];
  let samples = 0;
  const full = await context.newPage();
  const mixed = await context.newPage();
  async function resize(page, width, height) {
    await page.setViewportSize({ width, height });
    const issues = await page.evaluate((nine) => {
      const issues = new Set();
      const rect = (node) => node.getBoundingClientRect();
      const cells = Array.from(document.querySelectorAll(".monitor-room__cell"), rect);
      const title = document.querySelector("header span");
      if (title && (title.offsetWidth > 0) !== (innerWidth > 600)) issues.add("count");
      // Fractional grid tracks can differ from the viewport edge by 1/64 CSS pixel.
      if (
        cells.length !== 9 ||
        Math.abs(cells[8].right - innerWidth + 4) > 0.1 ||
        Math.abs(cells[8].bottom - innerHeight + 4) > 0.1
      ) issues.add("board edges");

      const tiles = document.querySelectorAll("article");
      const occupied = nine ? cells.map((_, i) => [i, i]) : [[0, 4], [2, 2], [5, 5], [6, 8]];
      if (tiles.length !== occupied.length) issues.add("tile count");
      tiles.forEach((tile, index) => {
        const [start, end] = occupied[index];
        const r = rect(tile);
        if (
          r.left !== cells[start].left || r.top !== cells[start].top ||
          r.right !== cells[end].right || r.bottom !== cells[end].bottom
        ) issues.add("spans");
        const buttons = tile.querySelectorAll("button");
        if (!buttons.length) {
          if (index !== 0) issues.add("missing action");
          return;
        }
        const text = tile.querySelector("[role=status]");
        const s = rect(text);
        if (s.width < 28 || s.height < 21) issues.add("status collapsed");
        if (!text.contains(document.elementFromPoint(s.x + 4, s.y + 4))) issues.add("status covered");
        for (const button of buttons) {
          const b = rect(button);
          if (b.width < 24 || b.height < 24) issues.add("button target too small");
          if (b.left < r.left || b.top < r.top || b.right > r.right || b.bottom > r.bottom)
            issues.add("button clipped");
          if (!button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)))
            issues.add("button covered");
        }
      });
      return [...issues];
    }, page === full);
    samples++;
    if (issues.length) failures.push([width, height, ...issues]);
  }

  await mount(full, Array(9).fill("1x1"));
  await mount(mixed, ["2x2", "1x1", "1x1", "3x1"]);
  const player = await full.locator("mock-player").elementHandle({ timeout: 2000 });
  for (const [w, h] of [
    [1920, 1080], [1366, 768], [1024, 240], [320, 240], [320, 568], [390, 844], [568, 320],
    [599, 320], [600, 320], [601, 320], [600, 720], [601, 720], [640, 600],
    [601, 539], [601, 540], [601, 541], [480, 300],
  ]) await resize(full, w, h);
  const target = await full.locator('[data-room-id="3"] button').boundingBox();
  await full.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
  await resize(full, 1280, 720);

  await resize(mixed, 390, 844);
  await resize(mixed, 601, 541);
  await resize(mixed, 640, 600);
  await mixed.evaluate(() => window.notice.onRetryChange({ paused: false, retry() {} }));
  await resize(mixed, 320, 240);
  await resize(mixed, 320, 568);
  await resize(mixed, 960, 540);
  await resize(mixed, 600, 320);
  await mixed.evaluate(() => window.notice.onRetryChange(null));
  await mixed.keyboard.press("Control+m");
  await resize(mixed, 480, 300);

  // The hidden toolbar frees the entire compact viewport. The desktop stays unchanged.
  const board = (page) => page.locator(".monitor-room__board").boundingBox();
  assert.deepEqual(await board(mixed), { x: 0, y: 0, width: 480, height: 300 });
  assert.deepEqual(await board(full), { x: 0, y: 0, width: 1280, height: 720 });
  assert.ok(await full.locator("header span").isVisible());
  assert.ok(await player.evaluate((node) => node.isConnected));
  const calls = await full.evaluate(() => window.calls);
  assert.deepEqual(calls.streams, ["1"]);
  assert.equal(calls.saves, 0);
  if (calls.checks.length !== 10 || calls.checks.at(-1) !== "3") failures.push("wrong click");

  // Hidden toolbar: both actions must remain usable in one cell without displacing the board.
  await full.keyboard.press("Control+m");
  const entry = full.getByRole("button", { name: "管理房间", exact: true });
  await entry.waitFor({ state: "visible", timeout: 2000 });
  for (const [w, h] of [[1280, 720], [721, 541], [720, 540], [601, 541], [600, 320], [320, 240]]) {
    await resize(full, w, h);
    assert.deepEqual(await board(full), { x: 0, y: 0, width: w, height: h });
    assert.equal(await entry.count(), 1);
  }
  const before = await full.evaluate(() => window.calls);
  await full.locator('[data-room-id="2"] button').first().focus({ timeout: 2000 });
  await full.keyboard.press("Tab");
  assert.ok(await entry.evaluate((button) => document.activeElement === button));
  await entry.click({ timeout: 2000 });
  assert.ok(await full.locator("aside").isVisible());
  assert.deepEqual(await full.evaluate(() => window.calls), before);
  assert.ok(await player.evaluate((node) => node.isConnected));

  await mixed.keyboard.press("Control+m");
  await mixed.locator("header button").click({ timeout: 2000 });
  for (const width of [320, 390, 459, 460, 461, 1280]) {
    await mixed.setViewportSize({ width, height: 640 });
    const drawer = await mixed.locator("aside").boundingBox();
    if (drawer.x < 0 || drawer.width !== Math.min(width, 460))
      failures.push(["drawer", width, drawer.x]);
  }
  if (failures.length) console.table(failures);
  assert.equal(failures.length, 0);
  console.log(samples, "grid samples, retry target, independent toolbars and drawer OK");
}

async function runBrowser(checkPage) {
  const browser = await chromium.launch({
    headless: true,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND", "--disable-background-networking"],
  });
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    const errors = [];
    await context.route("**/*", (route) => {
      errors.push("Unexpected request");
      return route.abort();
    });
    context.on("page", (page) => page.on("pageerror", (error) => errors.push(error.message)));
    await checkPage(context);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

function run(checkPage) {
  runBrowser(checkPage).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { mount, run };
if (require.main === module) run(check);
