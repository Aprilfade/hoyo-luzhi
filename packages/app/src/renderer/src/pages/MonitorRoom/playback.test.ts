import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vue from "vue";
import { compileScript, parse } from "vue/compiler-sfc";
import ts from "typescript";
import { getMonitorDanmaSocket } from "@renderer/apis/common";
import source from "./Index.vue?raw";
import * as audio from "./audio";
import { createMonitorDanmaSocket } from "./danmaSocket";
import * as grid from "./grid";
import { deferred } from "./test/deferred";
import { FakeSocket } from "./test/fakeSocket";

vi.mock("@renderer/apis/common", () => ({ getMonitorDanmaSocket: vi.fn() }));

// Root Vitest has no SFC plugin or DOM. Compile the real template and setup together,
// and render into memory so Vue still owns updates, keyed nodes and unmount hooks.
const { descriptor, errors } = parse(source, { filename: "Index.vue" });
if (errors.length) throw errors[0];
const script = compileScript(descriptor, { id: "monitor", inlineTemplate: true });
const { outputText } = ts.transpileModule(script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

class Element {
  parent: Element | null = null;
  children: Element[] = [];
  props: Record<string, any> = {};
  moves = 0;
  focusCalls = 0;
  focused = false;
  isConnected = true;
  constructor(
    readonly tag: string,
    public text = "",
  ) {}

  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
    this.isConnected = false;
  }
  all(tag: string): Element[] {
    return this.children.flatMap((child) => (child.tag === tag ? [child] : child.all(tag)));
  }
  content(): string {
    return this.text + this.children.map((child) => child.content()).join("");
  }
  closest(selector: string): Element | null {
    const matches = selector.split(", ").some(
      (part) => part === this.tag || part === "." + this.props.class,
    );
    return matches ? this : (this.parent?.closest(selector) ?? null);
  }
  getAttribute(name: string) {
    return this.props[name] ?? null;
  }
  focus() {
    this.focusCalls++;
    this.focused = true;
  }
}

const renderer = vue.createRenderer<Element, Element>({
  createElement: (tag) => new Element(tag),
  createText: (text) => new Element("#text", text),
  createComment: () => new Element("#comment"),
  setText: (node, text) => (node.text = text),
  setElementText: (node, text) => {
    node.children = [];
    node.text = text;
  },
  patchProp: (node, key, _, value) => (node.props[key] = value),
  parentNode: (node) => node.parent,
  nextSibling: (node) => {
    const siblings = node.parent?.children;
    return siblings?.[siblings.indexOf(node) + 1] ?? null;
  },
  insert(node, parent, anchor) {
    if (node.parent) node.moves++;
    node.remove();
    node.parent = parent;
    node.isConnected = true;
    const index = anchor ? parent.children.indexOf(anchor) : parent.children.length;
    parent.children.splice(index, 0, node);
  },
  remove: (node) => node.remove(),
});

const rooms = ["a", "b"].map((id) => ({ id, channelId: id, providerId: "fixture" }));
const layout = { rooms: [{ id: "a", size: "1x1" }] };
const list = { data: rooms, pagination: { total: rooms.length } };
const live = [{ living: true }];
const api = {
  infoList: vi.fn(async () => list),
  getLiveInfo: vi.fn(async (_ids: string[], _force: boolean) => live),
  getStreamUrl: vi.fn(async (id: string): Promise<{ url?: string }> => ({ url: id + "-1" })),
};
const getLayout = vi.fn(async (): Promise<typeof layout | undefined> => layout);
const saveLayout = vi.fn();
const socket = { setRooms: vi.fn(), close: vi.fn() };
const createSocket = vi.fn<typeof createMonitorDanmaSocket>(() => socket);
const message = { info: vi.fn(), error: vi.fn() };
const flush = () => vi.advanceTimersByTimeAsync(0);
const playerModule: { default: string | vue.Component } = { default: "player" };

const modules: Record<string, unknown> = {
  vue: { ...vue, resolveComponent: (name: string) => name },
  "./grid": grid,
  "./audio": audio,
  "./danmaSocket": { createMonitorDanmaSocket: createSocket },
  "@renderer/apis": { recoderApi: api },
  "@renderer/apis/monitorRoom": {
    getMonitorRoomLayout: getLayout,
    saveMonitorRoomLayout: saveLayout,
  },
  "@renderer/components/Artplayer/Index.vue": playerModule,
  "../Tools/pages/Recorder/data": { platformOptions: [] },
  "@vicons/ionicons5": { ArrowUpOutline: "up", ArrowDownOutline: "down" },
  "naive-ui": { useMessage: () => message },
};
function loadPage(mapConstructor = Map) {
  const page: { default?: vue.Component } = {};
  const resolve = (id: string) => {
    if (!Object.hasOwn(modules, id)) throw new Error("Unexpected import: " + id);
    return modules[id];
  };
  new Function("require", "exports", "Map", outputText)(resolve, page, mapConstructor);
  return page.default!;
}
const page = loadPage();

let unmount: () => void;
async function mount(
  player: string | vue.Component = "player",
  component = page,
  onError?: vue.AppConfig["errorHandler"],
) {
  playerModule.default = player;
  const app = renderer.createApp(component);
  if (onError) app.config.errorHandler = onError;
  const root = new Element("root");
  app.mount(root);
  unmount = () => {
    app.unmount();
    unmount = () => {};
  };
  await flush();
  const buttons = (label: string) =>
    root.all("n-button").filter((node) => node.content().trim() === label);
  return {
    player: (index = 0) => root.all("player")[index]?.props,
    tile: (index = 0) => root.all("article")[index]?.content(),
    article: (id: string) => root.all("article").find((node) => node.props["aria-label"] === id)!,
    board: () =>
      root.all("div")[0].children.find((node) => node.props.class === "monitor-room__board")!,
    managerOpen: () => root.all("n-drawer")[0].props.show,
    managerDisabled: () => buttons("管理")[0].props.disabled,
    manager: () => root.all("n-drawer")[0],
    managerTrigger: (index = 0) =>
      root.all("n-button").filter((node) => node.props["aria-haspopup"] === "dialog")[index],
    loadError: () =>
      root.all("div")[0].children.find((node) => node.props.class === "monitor-room__load-error"),
    resize: (index: number, size: grid.GridSize) =>
      root.all("n-select")[index].props["onUpdate:value"](size),
    move: (index: number, title: "上移" | "下移") =>
      root.all("n-button").filter((node) => node.props.title === title)[index].props.onClick(),
    closeManager: (afterLeave = true) => {
      const drawer = root.all("n-drawer")[0];
      drawer.props["onUpdate:show"](false);
      if (afterLeave) drawer.props["on-after-leave"]?.();
    },
    hideTitleBar: () => root.all("n-switch")[0].props["onUpdate:value"](true),
    hasButton: (label: string) => buttons(label).length > 0,
    click: (label: string, index = 0) => buttons(label)[index].props.onClick(),
  };
}

// Model the shared live control's original click and Artplayer's named control update.
function fakePlayer() {
  const reuseUrl = vi.fn();
  const controls = {
    refreshStream: { click: reuseUrl as () => void },
    update(option: { name: string; click: () => void }) {
      if (option.name === "refreshStream") this.refreshStream.click = option.click;
    },
  };
  const events = new Map<string, () => void>();
  return {
    reuseUrl,
    controls,
    volume: 0,
    muted: false,
    isDestroy: false,
    on: vi.fn((name: string, fn: () => void) => events.set(name, fn)),
    emit: (name: string) => events.get(name)?.(),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("window", { isWeb: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
});

afterEach(() => {
  unmount?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("mute shortcut and room focus", () => {
  async function mountPair() {
    vi.stubGlobal("HTMLElement", Element);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { isWeb: true }));
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const a = fakePlayer();
    const b = fakePlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    return { room, a, b, tileA: room.article("a"), tileB: room.article("b") };
  }

  function pressM(target: Element, options: Partial<KeyboardEvent> = {}) {
    const event = Object.assign(new Event("keydown", { cancelable: true }), { key: "m" }, options);
    Object.defineProperty(event, "target", { value: target });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  it("keeps web playback and save retries independent while coalescing queued layout edits", async () => {
    const { room, b, tileB } = await mountPair();
    const neighbor = tileB.all("player")[0];
    const first = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("internal detail"));
    try {
      room.click("管理");
      await flush();
      room.resize(0, "2x2");
      await flush();
      api.infoList.mockRejectedValueOnce(new Error("list failed"));
      await room.click("刷新列表");
      room.closeManager();
      room.player().onError();
      await flush();
      expect(pressM(tileB, { ctrlKey: true })).toBe(true);
      expect(pressM(tileB)).toBe(true);
      expect(b.muted).toBe(false);
      b.volume = 0.4;
      b.emit("video:volumechange");
      await vi.advanceTimersByTimeAsync(250);
      expect(room.hasButton("管理")).toBe(false);
      expect(room.article("a").all("n-button")[0].props["aria-label"]).toBe("重试播放 a");
      room.click("重试播放");
      await flush();
      const next = fakePlayer();
      room.player().onReady(next);
      next.emit("video:playing");
      await flush();
      expect(saveLayout).toHaveBeenCalledOnce();
      first.resolve();
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.calls[1][0]).toMatchObject({
        manageButtonVisible: false,
        rooms: [{ id: "a", size: "2x2" }, { id: "b", volume: 0.4, muted: false }],
      });
      const notice = room.loadError()!;
      expect(notice.props.role).toBe("status");
      expect(notice.content()).not.toContain("internal detail");
      const [list, save] = notice.all("n-button");
      expect([list.content().trim(), save.content().trim()]).toEqual(["重试列表", "重试保存"]);
      save.props.onClick();
      save.props.onClick();
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(3);
      expect(saveLayout.mock.calls[2][0]).toEqual(saveLayout.mock.calls[1][0]);
      expect(room.loadError()!.all("n-button")).toHaveLength(1);
      expect(room.loadError()!.all("n-button")[0]).toBe(list);
      expect(api.infoList).toHaveBeenCalledTimes(2);
      expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
      expect(tileB.all("player")[0]).toBe(neighbor);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      first.resolve();
      await flush();
    }
  });

  it("targets the newly focused player instead of unmuting the previously hovered room", async () => {
    const { a, b, tileA, tileB } = await mountPair();
    tileA.props.onPointerenter();
    tileB.props.onFocusin();
    const control = tileB.all("player")[0];
    expect(pressM(control)).toBe(true);
    await flush();
    expect.soft([a.muted, b.muted]).toEqual([true, false]);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "a", muted: true },
      { id: "b", muted: false },
    ]);
  });

  it("allows keyboard-only muting without a pointer visit", async () => {
    const { a, b, tileB } = await mountPair();
    expect.soft(String(tileB.props.tabindex)).toBe("0");
    tileB.props.onFocusin();
    expect.soft(pressM(tileB)).toBe(true);
    await flush();
    expect([a.muted, b.muted]).toEqual([true, false]);
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(pressM(tileB)).toBe(true);
    await flush();
    expect([a.muted, b.muted]).toEqual([true, true]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "a", muted: true, volume: 0.7 },
      { id: "b", muted: true, volume: 0.7 },
    ]);
  });

  it("keeps the existing hover shortcut when no tile has focus", async () => {
    const { a, b, tileA } = await mountPair();
    const body = new Element("body");
    tileA.props.onPointerenter();
    expect(pressM(body)).toBe(true);
    tileA.props.onPointerleave();
    expect(pressM(body)).toBe(false);
    await flush();
    expect([a.muted, b.muted]).toEqual([false, true]);
    expect(saveLayout).toHaveBeenCalledOnce();
  });

  it("follows a later pointer entry and falls back to the still focused tile on leave", async () => {
    const { a, b, tileA, tileB } = await mountPair();
    tileB.props.onFocusin();
    tileA.props.onPointerenter();
    expect(pressM(tileB)).toBe(true);
    expect([a.muted, b.muted]).toEqual([false, true]);
    tileA.props.onPointerleave();
    expect(pressM(tileB)).toBe(true);
    await flush();
    expect([a.muted, b.muted]).toEqual([false, false]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
  });

  it("saves both pending volumes when focus moves and only B is unmuted", async () => {
    const { a, b, tileA, tileB } = await mountPair();
    tileA.props.onPointerenter();
    a.volume = 0.2;
    a.emit("video:volumechange");
    b.volume = 0.45;
    b.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(249);
    expect(saveLayout).not.toHaveBeenCalled();
    tileB.props.onFocusin();
    pressM(tileB);
    await vi.advanceTimersByTimeAsync(250);
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "a", muted: true, volume: 0.2 },
      { id: "b", muted: false, volume: 0.45 },
    ]);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
  });

  it("leaves editing, key repeats, composition and the open manager alone", async () => {
    const { room, tileA, tileB } = await mountPair();
    const input = new Element("input");
    input.parent = tileB;
    tileA.props.onPointerenter();
    expect(pressM(input)).toBe(false);
    expect(pressM(tileB, { repeat: true })).toBe(false);
    expect(pressM(tileB, { isComposing: true })).toBe(false);
    expect(pressM(tileB, { altKey: true })).toBe(false);
    expect(pressM(tileB, { metaKey: true })).toBe(false);
    room.click("管理");
    await flush();
    expect(pressM(tileB)).toBe(false);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("does not take letter navigation away from a focused select", async () => {
    const { a, b, tileB } = await mountPair();
    const select = new Element("select");
    select.parent = tileB;
    tileB.props.onFocusin();
    expect.soft(pressM(select)).toBe(false);
    await flush();
    expect([a.muted, b.muted]).toEqual([true, true]);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("routes Ctrl+M to the toolbar and M to the focused room after a reorder", async () => {
    const { room, a, b, tileB } = await mountPair();
    room.click("管理");
    await flush();
    room.move(1, "上移");
    room.closeManager();
    await flush();
    tileB.props.onFocusin();
    expect(pressM(tileB, { ctrlKey: true })).toBe(true);
    await flush();
    expect(room.hasButton("管理")).toBe(false);
    expect([a.muted, b.muted]).toEqual([true, true]);
    expect(pressM(tileB)).toBe(true);
    await flush();
    expect([a.muted, b.muted]).toEqual([true, false]);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "b", muted: false },
      { id: "a", muted: true },
    ]);
  });

  it("leaves M alone when the focused player is already destroyed", async () => {
    const { a, b, tileB } = await mountPair();
    b.isDestroy = true;
    expect.soft(pressM(tileB)).toBe(false);
    await flush();
    expect([a.muted, b.muted]).toEqual([true, true]);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("does not mute another room while the focus target is refreshing or awaiting ready", async () => {
    const { room, a, tileA, tileB } = await mountPair();
    tileA.props.onPointerenter();
    tileB.props.onFocusin();
    const pending = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(pending.promise);
    room.click("刷新", 1);
    await flush();
    expect(tileB.props.tabindex).toBeUndefined();
    expect(pressM(tileB)).toBe(false);
    pending.resolve(live);
    await flush();
    expect(pressM(tileB)).toBe(false);
    expect(pressM(new Element("body"))).toBe(false);
    expect(a.muted).toBe(true);
    expect(saveLayout).not.toHaveBeenCalled();
  });
});

describe("manager sound readiness", () => {
  async function openPair() {
    const saved = {
      rooms: [
        { id: "a", size: "1x1", muted: true, volume: 0.25 },
        { id: "b", size: "1x1", muted: false, volume: 0.4 },
      ],
    };
    getLayout.mockResolvedValueOnce(saved);
    const room = await mount();
    const a = fakePlayer();
    room.player().onReady(a);
    room.click("管理");
    await flush();
    const sound = (index: number) =>
      room
        .manager()
        .all("n-button")
        .filter((node) => ["开声", "静音"].includes(node.content().trim()))[index];
    return { room, a, sound };
  }

  it("keeps A usable and explains why B cannot mute until its player is ready", async () => {
    const { room, a, sound } = await openPair();
    expect(room.managerOpen()).toBe(true);
    expect(room.player(1).option).toMatchObject({ url: "b-1", muted: false });
    expect(sound(0).props.disabled).toBe(false);
    const pending = sound(1);
    // Even a direct callback must not queue a mute for a future player.
    pending.props.onClick();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(pending.content().trim()).toBe("静音");
    expect.soft(pending.props.disabled).toBe(true);
    expect.soft(pending.props.loading).toBe(true);
    expect.soft(pending.props["aria-label"]).toBe("静音 b，等待播放器就绪");
    sound(0).props.onClick();
    await flush();
    expect(a.muted).toBe(false);
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(saveLayout.mock.lastCall?.[0].rooms[1]).toMatchObject({ id: "b", muted: false });

    const b = fakePlayer();
    room.player(1).onReady(b);
    await flush();
    expect(b).toMatchObject({ muted: false, volume: 0.4 });
    expect(sound(1).props).toMatchObject({
      disabled: false,
      loading: false,
      "aria-label": "静音 b",
    });
    sound(1).props.onClick();
    await flush();
    expect([a.muted, b.muted]).toEqual([false, true]);
    expect(sound(1).props["aria-label"]).toBe("开声 b");
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "a", muted: false, volume: 0.25 },
      { id: "b", muted: true, volume: 0.4 },
    ]);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["refresh", "re-add"])("rejects the old sound action after same-URL %s", async (action) => {
    const { room, a, sound } = await openPair();
    const old = room.player(1);
    const b = fakePlayer();
    old.onReady(b);
    await flush();
    const click = sound(1).props.onClick;
    if (action === "refresh") room.click("刷新", 1);
    else {
      room.click("移除", 1);
      await flush();
      room.click("添加");
    }
    await flush();
    expect(room.player(1).option.url).toBe("b-1");
    const writes = saveLayout.mock.calls.length;
    const stale = fakePlayer();
    old.onReady(stale);
    old.onError();
    room.player(1).onReady({ ...fakePlayer(), isDestroy: true });
    click();
    await flush();
    expect(stale.on).not.toHaveBeenCalled();
    expect.soft(sound(1).props.disabled).toBe(true);
    const actionLabel = action === "refresh" ? "静音" : "开声";
    expect(sound(1).props["aria-label"]).toBe(`${actionLabel} b，等待播放器就绪`);
    const replacement = fakePlayer();
    room.player(1).onReady(replacement);
    await flush();
    expect(sound(1).props.disabled).toBe(false);
    const muted = replacement.muted;
    click();
    await flush();
    expect.soft(replacement.muted).toBe(muted);
    expect.soft(saveLayout).toHaveBeenCalledTimes(writes);
    sound(1).props.onClick();
    await flush();
    expect([a.muted, b.muted, replacement.muted]).toEqual([true, false, !muted]);
    expect(saveLayout).toHaveBeenCalledTimes(writes + 1);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["b"]]);
  });

  it("distinguishes lookup and offline from waiting for ready after a reorder", async () => {
    const { room, a, sound } = await openPair();
    const liveCheck = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(liveCheck.promise);
    room.click("刷新", 1);
    room.move(1, "上移");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(room.article("b").content()).toContain("请求较慢");
    expect(sound(0).props).toMatchObject({ disabled: true, loading: false });
    liveCheck.resolve([{ living: false }]);
    await flush();
    expect(room.article("b").content()).toContain("未开播");
    expect(sound(0).props).toMatchObject({ disabled: true, loading: false });
    room.click("刷新", 0);
    await flush();
    expect(sound(0).props).toMatchObject({ disabled: true, loading: true });
    const b = fakePlayer();
    room.article("b").all("player")[0].props.onReady(b);
    await flush();
    expect(sound(0).props["aria-label"]).toBe("静音 b");
    expect(sound(1).props["aria-label"]).toBe("开声 a");
    sound(0).props.onClick();
    await flush();
    expect([a.muted, b.muted]).toEqual([true, true]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["b"]]);
  });

  it("ignores retained controls and late ready after unmount with B still waiting", async () => {
    const { room, a, sound } = await openPair();
    const clickA = sound(0).props.onClick;
    const clickB = sound(1).props.onClick;
    const ready = room.player(1).onReady;
    const b = fakePlayer();
    unmount();
    ready(b);
    clickA();
    clickB();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.on).not.toHaveBeenCalled();
    expect(a.muted).toBe(true);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not change or save audio on a destroyed instance", async () => {
    const { a, sound } = await openPair();
    a.isDestroy = true;
    sound(0).props.onClick();
    await flush();
    expect.soft(a.muted).toBe(true);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("disables sound controls when the current player destroys itself", async () => {
    const { room, a, sound } = await openPair();
    const current = a;
    current.emit("destroy");
    await flush();
    expect(sound(0).props).toMatchObject({
      disabled: true,
      loading: true,
    });
    sound(0).props.onClick();
    await flush();
    expect(saveLayout).not.toHaveBeenCalled();

    const replacement = fakePlayer();
    room.player().onReady(replacement);
    await flush();
    expect(sound(0).props.disabled).toBe(false);
    current.emit("destroy");
    await flush();
    expect(sound(0).props.disabled).toBe(false);
    sound(0).props.onClick();
    await flush();
    expect(replacement.muted).toBe(false);
    expect(saveLayout).toHaveBeenCalledOnce();
  });

  it("ends the wait on failure and only enables sound after a successful retry", async () => {
    const { room, a, sound } = await openPair();
    const failed = room.player(1);
    failed.onError();
    await flush();
    expect(sound(1).props.disabled).toBe(true);
    expect(sound(1).props.loading).toBeFalsy();
    expect(room.tile(1)).toContain("播放失败");
    room.click("刷新", 1);
    await flush();
    failed.onReady(fakePlayer());
    await flush();
    expect.soft(sound(1).props.disabled).toBe(true);
    const b = fakePlayer();
    room.player(1).onReady(b);
    await flush();
    expect(sound(1).props.disabled).toBe(false);
    b.emit("video:ended");
    await flush();
    expect(sound(1).props.disabled).toBe(true);
    expect(sound(1).props.loading).toBeFalsy();
    expect(sound(0).props.disabled).toBe(false);
    expect(a.muted).toBe(true);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
  });
});

describe("manager focus lifetime", () => {
  async function openHeader() {
    const room = await mount();
    const trigger = room.managerTrigger();
    const open = () => trigger.props.onClick({ currentTarget: trigger });
    open();
    await flush();
    return { room, trigger, open };
  }

  it("cancels a pending focus return when the same entry reopens the drawer", async () => {
    const { room, trigger, open } = await openHeader();
    const focus = vi.spyOn(trigger, "focus");
    room.closeManager(false);
    await vue.nextTick();
    open();
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect.soft(focus).not.toHaveBeenCalled();
    room.closeManager();
    await flush();
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("does not transfer a previous entry to a targetless reopening", async () => {
    const { room, trigger } = await openHeader();
    room.closeManager(false);
    room.click("管理");
    await flush();
    expect(room.managerOpen()).toBe(true);
    room.closeManager();
    await flush();
    expect(trigger.focusCalls).toBe(0);
  });

  it("restores only the latest entry after two closes within the pending tick", async () => {
    getLayout.mockResolvedValueOnce({ rooms: [] });
    const room = await mount();
    room.closeManager();
    await flush();
    const header = room.managerTrigger();
    const empty = room.managerTrigger(1);
    header.props.onClick({ currentTarget: header });
    await flush();
    room.closeManager(false);
    await vue.nextTick();
    empty.props.onClick({ currentTarget: empty });
    room.closeManager(false);
    await flush();
    expect(header.focusCalls).toBe(0);
    expect(empty.focusCalls).toBe(0); // The second drawer never rendered.
    empty.props.onClick({ currentTarget: empty });
    await flush();
    room.closeManager();
    await flush();
    expect(empty.focusCalls).toBe(1);
    expect(api.getStreamUrl).not.toHaveBeenCalled();
  });

  it("does not replace the opener with an action behind an open drawer", async () => {
    const { room, trigger } = await openHeader();
    const other = new Element("button");
    trigger.props.onClick({ currentTarget: other });
    room.closeManager();
    await flush();
    expect([trigger.focusCalls, other.focusCalls]).toEqual([1, 0]);
  });

  it("cancels focus after unmount even if the host still reports a connected button", async () => {
    const { room, trigger, open } = await openHeader();
    const drawer = room.manager();
    room.closeManager(false);
    await vue.nextTick();
    unmount();
    open();
    drawer.props["on-after-leave"]?.();
    await flush();
    expect(trigger.isConnected).toBe(true);
    expect(trigger.focusCalls).toBe(0);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns focus once after 24 interrupted closes without extra playback or saves", async () => {
    const { room, trigger, open } = await openHeader();
    const node = room.article("a").all("player")[0];
    room.player().onReady(fakePlayer());
    await flush();
    for (let i = 0; i < 24; i++) {
      room.closeManager(false);
      await vue.nextTick();
      open();
      await flush();
      expect(trigger.focusCalls).toBe(0);
      expect(trigger.props["aria-expanded"]).toBe(true);
    }
    room.closeManager();
    await flush();
    expect(trigger.focusCalls).toBe(1);
    expect(trigger.props["aria-expanded"]).toBe(false);
    expect(room.article("a").all("player")[0]).toBe(node);
    expect(api.getLiveInfo).toHaveBeenCalledOnce();
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honors the new empty-board opener after a same-tick handover", async () => {
    getLayout.mockResolvedValueOnce({ rooms: [] });
    const room = await mount();
    const header = room.managerTrigger();
    const empty = room.managerTrigger(1);
    expect(room.managerOpen()).toBe(true);
    room.closeManager();
    await flush();
    expect([header.focusCalls, empty.focusCalls]).toEqual([0, 0]);
    header.props.onClick({ currentTarget: header });
    await flush();
    room.closeManager(false);
    empty.props.onClick({ currentTarget: empty });
    await flush();
    expect(room.managerOpen()).toBe(true);
    room.closeManager();
    await flush();
    expect([header.focusCalls, empty.focusCalls]).toEqual([0, 1]);
    expect(api.getLiveInfo).not.toHaveBeenCalled();
  });

  it("keeps a connected opener through list failure and independent retry", async () => {
    const { room, trigger } = await openHeader();
    const node = room.article("a").all("player")[0];
    room.player().onReady(fakePlayer());
    api.infoList.mockRejectedValueOnce(new Error("模拟内部诊断"));
    await room.click("刷新列表");
    await flush();
    expect(room.manager().content()).toContain("加载房间列表失败");
    expect(room.manager().content()).not.toContain("模拟内部诊断");
    room.click("刷新列表");
    await flush();
    expect(trigger.focusCalls).toBe(0);
    expect(room.manager().content()).not.toContain("加载房间列表失败");
    room.closeManager();
    await flush();
    expect(trigger.focusCalls).toBe(1);
    expect(room.article("a").all("player")[0]).toBe(node);
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forgets a removed recovery entry even if it reconnects before close", async () => {
    const saved = {
      manageButtonVisible: false,
      rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
    };
    getLayout.mockResolvedValueOnce(saved);
    const room = await mount();
    const a = fakePlayer();
    const b = fakePlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    const neighbor = room.article("b").all("player")[0];
    a.emit("destroy");
    await flush();
    const entry = room.article("a").all("button")[0];
    entry.props.onClick({ currentTarget: entry });
    await flush();
    entry.isConnected = false;
    room.player().onReady({ ...fakePlayer(), playing: true });
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(room.board().all("button")).toHaveLength(0);
    entry.isConnected = true;
    room.closeManager();
    await flush();
    expect(entry.focusCalls).toBe(0);
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"]]);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("manager focus restoration", () => {
  it("waits for the drawer transition before restoring focus", async () => {
    const room = await mount();
    const trigger = room.managerTrigger();
    trigger.props.onClick({ currentTarget: trigger });
    await flush();
    room.closeManager(false);
    await flush();
    expect(trigger.focusCalls).toBe(0);
    expect(typeof room.manager().props["on-after-leave"]).toBe("function");
    room.manager().props["on-after-leave"]?.();
    await vue.nextTick();
    await flush();
    expect(trigger.focusCalls).toBe(1);
  });

  it("returns focus to the header entry after closing the drawer", async () => {
    const room = await mount();
    const trigger = room.managerTrigger();
    trigger.props.onClick({ currentTarget: trigger });
    await flush();
    room.closeManager();
    await flush();
    expect(trigger.focusCalls).toBe(1);
    expect(trigger.focused).toBe(true);
    expect(trigger.props["aria-expanded"]).toBe(false);
  });

  it("does not focus a detached entry after the drawer closes", async () => {
    const room = await mount();
    const trigger = room.managerTrigger();
    trigger.props.onClick({ currentTarget: trigger });
    await flush();
    trigger.isConnected = false;
    room.closeManager();
    await flush();
    expect(trigger.focusCalls).toBe(0);
  });
});

const danmakuPlayer = (visible = true) => ({
  ...fakePlayer(),
  artplayerPluginDanmuku: { option: { visible }, emit: vi.fn(), load: vi.fn(async () => {}) },
  artplayerPluginSC: { emit: vi.fn() },
});

describe("player self-destruction", () => {
  async function openBoard(toolbar = false) {
    const saved = {
      manageButtonVisible: toolbar,
      rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
    };
    getLayout.mockResolvedValueOnce(saved);
    const room = await mount();
    const a = danmakuPlayer();
    const b = danmakuPlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    if (toolbar) room.click("管理");
    await flush();
    const tile = room.article("a");
    const sound = () =>
      room
        .manager()
        .all("n-button")
        .find((button) => /^(开声|静音) a(，|$)/.test(button.props["aria-label"]))!;
    return { room, a, b, tile, sound };
  }

  it("offers a local retry and management without a toolbar or a replacement", async () => {
    const { room, a, tile } = await openBoard();
    const neighbor = room.article("b").all("player")[0];
    a.isDestroy = true;
    a.emit("destroy");
    await flush();
    expect.soft(tile.content()).toContain("播放器已停止");
    expect(socket.setRooms).toHaveBeenLastCalledWith(["b"]);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(tile.all("n-button").map((button) => button.props["aria-label"])).toEqual([
      "重试播放 a",
    ]);
    expect(tile.all("span")[0].props.role).toBe("status");
    const entry = tile.all("button")[0];
    expect(entry.props["aria-label"]).toBe("管理房间");
    entry.props.onClick({ currentTarget: entry });
    await flush();
    expect(room.managerOpen()).toBe(true);
    room.closeManager();
    await flush();
    expect(entry.focusCalls).toBe(1);
    const retry = tile.all("n-button")[0].props.onClick;
    retry();
    retry();
    await flush();
    const next = danmakuPlayer();
    room.player().onReady(next);
    next.emit("video:playing");
    next.emit("video:playing");
    await flush();
    expect(tile.all("n-button")).toHaveLength(0);
    expect(room.board().all("button")).toHaveLength(0);
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
    expect(message.info).toHaveBeenCalledTimes(2);
    expect(message.info).toHaveBeenLastCalledWith("a：播放已恢复");
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes a stopped tile from the keyboard order while keeping its retry action", async () => {
    const { room, a, tile } = await openBoard();
    expect(tile.props.tabindex).toBe(0);
    a.emit("destroy");
    await flush();
    expect(tile.props.tabindex).toBeUndefined();
    expect(room.article("b").props.tabindex).toBe(0);
    expect(tile.all("n-button").map((button) => button.props["aria-label"])).toEqual([
      "重试播放 a",
    ]);
    const replacement = danmakuPlayer();
    room.player().onReady(replacement);
    await flush();
    expect(tile.props.tabindex).toBe(0);
    expect(room.article("b").props.tabindex).toBe(0);
    expect(tile.all("n-button")).toHaveLength(0);
  });

  it.each(["ready", "waiting"])(
    "retires a %s sound action across same-request replacement",
    async (phase) => {
      const { room, a, b, sound } = await openBoard(true);
      const oldClick = sound().props.onClick;
      a.emit("destroy");
      await flush();
      expect(sound().props).toMatchObject({
        disabled: true,
        "aria-label": "开声 a，播放器已停止，请刷新",
        title: "播放器已停止，请刷新",
      });
      const click = phase === "ready" ? oldClick : sound().props.onClick;
      const next = danmakuPlayer();
      room.player().onReady(next);
      await flush();
      click();
      await flush();
      expect.soft([a.muted, next.muted, b.muted]).toEqual([true, true, true]);
      expect(saveLayout).not.toHaveBeenCalled();
      expect(sound().props).toMatchObject({ disabled: false, "aria-label": "开声 a" });
      sound().props.onClick();
      await flush();
      expect([next.muted, b.muted]).toEqual([false, true]);
      expect(saveLayout).toHaveBeenCalledOnce();
    },
  );

  it("ignores duplicate ready before the retired player's flag changes", async () => {
    const { room, a, sound } = await openBoard();
    const ready = room.player().onReady;
    const listeners = a.on.mock.calls.length;
    a.emit("destroy");
    ready(a);
    await flush();
    expect.soft(a.on).toHaveBeenCalledTimes(listeners);
    expect.soft(sound().props.disabled).toBe(true);
    expect(socket.setRooms).toHaveBeenLastCalledWith(["b"]);
    const next = danmakuPlayer();
    ready(next);
    await flush();
    expect(sound().props.disabled).toBe(false);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
  });

  it("does not resubscribe when controls trigger destruction during ready", async () => {
    const room = await mount();
    const a = danmakuPlayer();
    a.controls.update = () => a.emit("destroy");
    room.player().onReady(a);
    await flush();
    expect.soft(socket.setRooms.mock.calls.flatMap(([ids]) => ids)).not.toContain("a");
    expect.soft(a.volume).toBe(0);
    expect(room.hasButton("重试播放")).toBe(true);
  });

  it("retires both kinds of hint and gives each replacement a fresh playback wait", async () => {
    const { room, a, tile } = await openBoard();
    const ready = room.player().onReady;
    const wrapper = tile.all("player")[0];
    a.emit("destroy");
    await flush();
    const retry = tile.all("n-button")[0].props.onClick;
    const manage = tile.all("button")[0].props.onClick;
    const next = danmakuPlayer();
    ready(next);
    await vi.advanceTimersByTimeAsync(29_999);
    retry();
    manage();
    expect(room.managerOpen()).toBe(false);
    expect(tile.all("n-button")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(tile.content()).toContain("播放恢复较慢");
    const slow = tile.all("n-button")[0].props.onClick;
    next.emit("destroy");
    slow();
    next.emit("video:playing");
    next.emit("video:pause");
    next.emit("video:ended");
    next.controls.refreshStream.click();
    await flush();
    expect(tile.content()).toContain("播放器已停止");
    expect(vi.getTimerCount()).toBe(0);
    const last = danmakuPlayer();
    ready(last);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(tile.all("n-button")).toHaveLength(0);
    last.emit("video:playing");
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(tile.all("player")[0]).toBe(wrapper);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(message.info).toHaveBeenCalledTimes(2); // Hidden toolbar and final recovery.
    expect(message.info).toHaveBeenLastCalledWith("a：播放已恢复");
  });

  it("keeps B's sound usable across a synchronous, already playing replacement of A", async () => {
    const { room, a, b, sound } = await openBoard(true);
    const clickA = sound().props.onClick;
    const clickB = room
      .manager()
      .all("n-button")
      .find((button) => button.props["aria-label"] === "开声 b")!.props.onClick;
    const next = { ...danmakuPlayer(), playing: true };
    a.emit("destroy");
    room.player().onReady(next);
    clickA();
    clickB();
    a.emit("destroy");
    next.emit("video:playing");
    await flush();
    expect([a.muted, next.muted, b.muted]).toEqual([true, true, false]);
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(room.board().content()).not.toContain("播放器已停止");
    expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
    expect(message.info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires stopped actions on error without showing internal details", async () => {
    const { room, a, tile } = await openBoard();
    const { onError, onReady } = room.player();
    a.emit("destroy");
    await flush();
    const retry = tile.all("n-button")[0].props.onClick;
    onError(new Error("模拟播放器内部详情"));
    const late = danmakuPlayer();
    onReady(late);
    retry();
    await flush();
    expect(tile.content()).toContain("播放失败");
    expect(tile.content()).not.toContain("模拟播放器内部详情");
    expect(tile.all("player")).toHaveLength(0);
    expect(late.on).not.toHaveBeenCalled();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    room.click("重试播放");
    await flush();
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
  });

  it.each(["re-add", "unmount"])("invalidates stopped tile callbacks on %s", async (action) => {
    const { room, a, tile } = await openBoard();
    const { onReady, onError } = room.player();
    a.emit("destroy");
    await flush();
    const retry = tile.all("n-button")[0].props.onClick;
    const manage = tile.all("button")[0].props.onClick;
    if (action === "unmount") unmount();
    else {
      room.click("移除");
      await flush();
      room.click("添加");
      await flush();
      room.player(1).onReady(danmakuPlayer());
      await flush();
    }
    const writes = saveLayout.mock.calls.length;
    const late = danmakuPlayer();
    retry();
    manage();
    onReady(late);
    onError();
    a.emit("destroy");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(late.on).not.toHaveBeenCalled();
    expect(saveLayout).toHaveBeenCalledTimes(writes);
    expect(vi.getTimerCount()).toBe(0);
    if (action === "unmount") {
      expect(socket.close).toHaveBeenCalledOnce();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    } else {
      expect(room.managerOpen()).toBe(false);
      expect(room.article("a").all("player")).toHaveLength(1);
      expect(socket.setRooms).toHaveBeenLastCalledWith(["b", "a"]);
      expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    }
  });

  it("skips focus when the stopped tile loses its management entry during close", async () => {
    const { room, a, tile } = await openBoard();
    a.emit("destroy");
    await flush();
    const entry = tile.all("button")[0];
    entry.props.onClick({ currentTarget: entry });
    await flush();
    room.closeManager(false);
    await vue.nextTick();
    expect(entry.focusCalls).toBe(0);
    room.player().onReady({ ...danmakuPlayer(), playing: true });
    // The renderer removes the whole placeholder, not its individual descendants.
    entry.isConnected = false;
    room.manager().props["on-after-leave"]?.();
    await flush();
    expect(tile.all("button")).toHaveLength(0);
    expect(entry.focusCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retires the previous recovery deadline on destroy", async () => {
    const { room, tile } = await openBoard();
    room.player().onError();
    await flush();
    room.click("重试播放");
    await flush();
    const current = danmakuPlayer();
    room.player().onReady(current);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    current.emit("destroy");
    expect.soft(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(tile.content()).toContain("播放器已停止");
    expect(tile.content()).not.toContain("启动较慢");
  });
});

describe("danmaku subscriptions", () => {
  async function mountPair(visibleB = true) {
    vi.stubGlobal("WebSocket", FakeSocket);
    createSocket.mockImplementationOnce(createMonitorDanmaSocket);
    const first = new FakeSocket();
    const sockets = [first];
    let socketCalls = 0;
    const connect = vi
      .mocked(getMonitorDanmaSocket)
      .mockImplementation(async () => {
        if (socketCalls++ === 0) return first as unknown as WebSocket;
        const replacement = new FakeSocket();
        replacement.open();
        sockets.push(replacement);
        return replacement as unknown as WebSocket;
      });
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const a = danmakuPlayer();
    const b = danmakuPlayer(visibleB);
    room.player().onReady(a);
    room.player(1).onReady(b);
    room.click("管理");
    await flush();
    first.open();
    return { room, a, b, first, sockets, connect };
  }

  it("room error privacy keeps the danmaku retry instructions without the server detail", async () => {
    const { room, a, b, first, sockets } = await mountPair();
    const neighbor = room.article("b").all("player")[0];
    first.receive({ type: "error", id: "a", message: "内部弹幕诊断信息" });
    await flush();
    expect(message.error).toHaveBeenCalledExactlyOnceWith(
      "a：弹幕连接失败。可关闭并重新开启播放器弹幕重试",
    );
    expect(first.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["b"] });
    first.receive({ type: "error", id: "a", message: "迟到的异常" });
    first.receive({ type: "danma", id: "b", message: { type: "comment", text: "ok" } });
    expect(b.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
    expect(message.error).toHaveBeenCalledOnce();
    a.artplayerPluginDanmuku.option.visible = false;
    a.emit("artplayerPluginDanmuku:hide");
    a.artplayerPluginDanmuku.option.visible = true;
    a.emit("artplayerPluginDanmuku:show");
    await flush();
    const current = sockets.at(-1)!;
    expect(current).not.toBe(first);
    expect(current.sentFrames).toEqual([{ type: "set_rooms", ids: ["a", "b"] }]);
    current.receive({ type: "danma", id: "a", message: { type: "comment", text: "ok" } });
    expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    unmount();
    expect(sockets.every((socket) => socket.readyState === 3 && socket.onmessage === null)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("deduplicates repeated room errors before the subscription update flushes", async () => {
    const { a, first, sockets } = await mountPair();
    first.receive({ type: "error", id: "a", message: "first" });
    first.receive({ type: "error", id: "a", message: "duplicate" });
    first.receive({ type: "error", id: "b", message: "neighbor" });
    expect(message.error).toHaveBeenCalledTimes(2);
    await flush();
    a.artplayerPluginDanmuku.option.visible = false;
    a.emit("artplayerPluginDanmuku:hide");
    a.artplayerPluginDanmuku.option.visible = true;
    a.emit("artplayerPluginDanmuku:show");
    expect(message.error).toHaveBeenCalledTimes(2);
    await flush();
    expect(first.readyState).toBe(3);
    expect(first.onmessage).toBeNull();
    const current = sockets.at(-1)!;
    current.receive({ type: "error", id: "a", message: "retry" });
    expect(message.error).toHaveBeenCalledTimes(3);
  });

  it("marks a room error before a synchronous notification reenters the handler", async () => {
    const { first } = await mountPair();
    message.error.mockImplementationOnce(() => {
      first.receive({ type: "error", id: "a", message: "reentrant" });
    });

    first.receive({ type: "error", id: "a", message: "initial" });

    expect(message.error).toHaveBeenCalledExactlyOnceWith(
      "a：弹幕连接失败。可关闭并重新开启播放器弹幕重试",
    );
  });

  describe("long-running danmaku", () => {
    function send(ws: FakeSocket, count = 1) {
      for (let i = 0; i < count; i++) {
        vi.advanceTimersByTime(250);
        ws.receive({ type: "danma", id: "a", message: { type: "comment", text: "sample" } });
      }
    }

    it("keeps the first comment of the next batch and the 250 ms limit", async () => {
      const { a, first } = await mountPair();
      const plugin = a.artplayerPluginDanmuku;
      send(first, 200);
      expect(plugin.load).not.toHaveBeenCalled();
      send(first);
      await flush();
      expect(plugin.load).toHaveBeenCalledOnce();
      expect(plugin.emit).toHaveBeenCalledTimes(201);
      const frame = { type: "danma", id: "a", message: { type: "comment", text: "next" } };
      vi.advanceTimersByTime(249);
      first.receive(frame);
      expect(plugin.emit).toHaveBeenCalledTimes(201);
      vi.advanceTimersByTime(1);
      first.receive(frame);
      expect(plugin.emit).toHaveBeenCalledTimes(202);
    });

    it("keeps delivering every 250 ms after a wall clock rollback", async () => {
      const { a, first } = await mountPair();
      send(first);
      vi.setSystemTime(Date.now() - 60_000);
      send(first, 120);
      expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledTimes(121);
    });

    it("does not admit an early comment after a wall clock advance", async () => {
      const { a, first } = await mountPair();
      const frame = { type: "danma", id: "a", message: { type: "comment", text: "next" } };
      send(first);
      vi.advanceTimersByTime(249);
      vi.setSystemTime(Date.now() + 60_000);
      first.receive(frame);
      expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1);
      first.receive(frame);
      expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledTimes(2);
    });

    it("bounds a stalled reload without blocking another lane or super chats", async () => {
      const { a, b, first, connect } = await mountPair();
      const plugin = a.artplayerPluginDanmuku;
      const held = deferred<void>();
      plugin.load.mockReturnValue(held.promise);
      send(first, 801);
      first.receive({ type: "danma", id: "b", message: { type: "comment", text: "ok" } });
      first.receive({ type: "danma", id: "a", message: { type: "super_chat", text: "ok" } });
      expect(b.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
      expect(a.artplayerPluginSC.emit).toHaveBeenCalledOnce();
      expect.soft(plugin.load).toHaveBeenCalledOnce();
      expect.soft(plugin.emit).toHaveBeenCalledTimes(200);
      held.resolve();
      await flush();
      expect(plugin.emit).toHaveBeenCalledTimes(200);
      send(first);
      expect(plugin.emit).toHaveBeenCalledTimes(201);
      expect(connect).toHaveBeenCalledOnce();
      expect(first.sent).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([0, 60_000, -60_000])("keeps cooldown with %i ms wall clock shift", async (shift) => {
      const { a, first } = await mountPair();
      const plugin = a.artplayerPluginDanmuku;
      plugin.load.mockRejectedValueOnce(new Error("mock reload failed"));
      send(first, 201);
      await flush();
      if (shift) vi.setSystemTime(Date.now() + shift);
      send(first, 199);
      expect(plugin.load).toHaveBeenCalledOnce();
      expect(plugin.emit).toHaveBeenCalledTimes(200);
      expect(vi.getTimerCount()).toBe(0);
      send(first);
      await flush();
      expect(plugin.load).toHaveBeenCalledTimes(2);
      expect(plugin.emit).toHaveBeenCalledTimes(201);
    });

    it.each([
      [249, 0],
      [250, 0],
      [249, 60_000],
      [250, -60_000],
    ])("checks freshness after %i ms and a %i ms wall clock shift", async (delay, shift) => {
      const { a, first } = await mountPair();
      const held = deferred<void>();
      const plugin = a.artplayerPluginDanmuku;
      plugin.load.mockReturnValueOnce(held.promise);
      send(first, 201);
      vi.advanceTimersByTime(delay);
      if (shift) vi.setSystemTime(Date.now() + shift);
      held.resolve();
      await flush();
      const expected = delay < 250 ? 201 : 200;
      expect(plugin.emit).toHaveBeenCalledTimes(expected);
      send(first);
      expect(plugin.emit).toHaveBeenCalledTimes(expected + 1);
      expect(plugin.load).toHaveBeenCalledOnce();
    });

    it.each(["refresh", "ended", "error", "destroy", "remove", "prune", "unmount"])(
      "stops waiting for a stalled reload on %s",
      async (action) => {
        const { room, a, b, first } = await mountPair();
        const held = deferred<void>();
        a.artplayerPluginDanmuku.load.mockReturnValueOnce(held.promise);
        send(first, 200);
        vi.advanceTimersByTime(250);
        // Observe the page handler's lifetime independently of the plugin's promise.
        const { onMessage } = createSocket.mock.calls[0][0];
        const finished = vi.fn();
        const pending = onMessage("a", { type: "comment", text: "old" });
        Promise.resolve(pending).then(finished);
        await flush();
        expect(a.artplayerPluginDanmuku.load).toHaveBeenCalledOnce();
        expect(finished).not.toHaveBeenCalled();

        if (action === "refresh") room.click("刷新");
        if (action === "ended") a.emit("video:ended");
        if (action === "error") room.player().onError();
        if (action === "destroy") a.emit("destroy");
        if (action === "remove") room.click("移除");
        if (action === "prune") {
          api.infoList.mockResolvedValueOnce({ data: [rooms[1]], pagination: { total: 1 } });
          await room.click("刷新列表");
        }
        if (action === "unmount") unmount();
        await flush();
        expect.soft(finished).toHaveBeenCalledOnce();
        if (action === "refresh") room.player().onReady(fakePlayer());
        expect(vi.getTimerCount()).toBe(0);
        if (action !== "unmount") {
          first.receive({ type: "danma", id: "b", message: { type: "comment", text: "ok" } });
          expect(b.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
        }
        held.reject(new Error("late cleanup failure"));
        await flush();
        expect(finished).toHaveBeenCalledOnce();
        expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledTimes(200);
        expect(message.error).not.toHaveBeenCalled();
      },
    );

    it("keeps the neighbor's reload pending when replacing a stalled player", async () => {
      const { room, a, b, first, sockets } = await mountPair();
      const old = deferred<void>();
      const neighbor = deferred<void>();
      a.artplayerPluginDanmuku.load.mockReturnValueOnce(old.promise);
      b.artplayerPluginDanmuku.load.mockReturnValueOnce(neighbor.promise);
      for (let i = 0; i < 201; i++) {
        send(first);
        first.receive({ type: "danma", id: "b", message: { type: "comment", text: "b" } });
      }
      room.click("刷新");
      await flush();
      const replacement = danmakuPlayer();
      room.player().onReady(replacement);
      await flush();
      old.resolve();
      await flush();
      expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledTimes(200);
      expect(replacement.artplayerPluginDanmuku.emit).not.toHaveBeenCalled();
      expect(b.artplayerPluginDanmuku.emit).toHaveBeenCalledTimes(200);
      vi.advanceTimersByTime(249);
      neighbor.resolve();
      await flush();
      expect(b.artplayerPluginDanmuku.emit).toHaveBeenCalledTimes(201);
      send(sockets.at(-1)!);
      expect(replacement.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
    });

    const retired = ["refresh", "hide", "unmount", "room error", "refusal"];
    it.each(retired)("drops a reload result after %s", async (action) => {
      const { room, a, first } = await mountPair();
      const held = deferred<void>();
      const plugin = a.artplayerPluginDanmuku;
      plugin.load.mockReturnValueOnce(held.promise);
      send(first, 201);
      if (action === "refresh") room.click("刷新");
      if (action === "hide") {
        plugin.option.visible = false;
        a.emit("artplayerPluginDanmuku:hide");
      }
      if (action === "unmount") unmount();
      if (action === "room error") first.receive({ type: "error", id: "a", message: "failed" });
      if (action === "refusal") first.close(1008);
      held.resolve();
      await flush();
      expect(plugin.emit).toHaveBeenCalledTimes(200);
    });
  });

  it("does not resubscribe A while refreshing B with its danmaku hidden", async () => {
    const { room, a, first, connect } = await mountPair(false);
    expect(first.sent).toHaveLength(1);
    await room.click("刷新", 1);
    await flush();
    room.player(1).onReady(danmakuPlayer(false));
    await flush();
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["b"]]);
    expect(connect).toHaveBeenCalledOnce();
    first.receive({ type: "danma", id: "a", message: { type: "comment", text: "hello" } });
    expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
    expect(first.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
  });

  it("keeps subscriptions on reorder and sends the latest order once on reconnect", async () => {
    const { room, a, b, first, connect } = await mountPair();
    room.move(0, "下移");
    await flush();
    expect.soft(first.sentFrames).toEqual([{ type: "set_rooms", ids: ["a", "b"] }]);
    const second = new FakeSocket();
    connect.mockResolvedValueOnce(second as unknown as WebSocket);
    const oldClose = first.onclose!;
    const oldMessage = first.onmessage!;
    first.close(1006);
    await vi.advanceTimersByTimeAsync(1000);
    second.open();
    expect(connect).toHaveBeenCalledTimes(2);
    expect(second.sentFrames).toEqual([{ type: "set_rooms", ids: ["b", "a"] }]);
    const frame = { type: "danma", id: "b", message: { type: "super_chat", text: "hello" } };
    oldClose({ code: 1008 });
    oldMessage({ data: JSON.stringify(frame) });
    expect(message.error).not.toHaveBeenCalled();
    expect(b.artplayerPluginSC.emit).not.toHaveBeenCalled();
    second.receive(frame);
    expect(a.artplayerPluginSC.emit).not.toHaveBeenCalled();
    expect(b.artplayerPluginSC.emit).toHaveBeenCalledOnce();
    second.receive(frame);
    expect(b.artplayerPluginSC.emit).toHaveBeenCalledTimes(2);
    unmount();
    expect(second.readyState).toBe(3);
    expect([second.onopen, second.onmessage, second.onclose]).toEqual([null, null, null]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops a destroyed player's danmaku subscription without affecting its neighbor", async () => {
    const { a, b, first } = await mountPair();
    expect(first.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["a", "b"] });
    a.emit("destroy");
    await flush();
    expect(first.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["b"] });
    first.receive({ type: "danma", id: "a", message: { type: "comment", text: "stale" } });
    first.receive({ type: "danma", id: "b", message: { type: "comment", text: "live" } });
    expect(a.artplayerPluginDanmuku.emit).not.toHaveBeenCalled();
    expect(b.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
  });

  it("ignores a room error that arrives after the room is removed", async () => {
    const { room, first } = await mountPair();
    room.click("移除");
    first.receive({ type: "error", id: "a", message: "late removed room" });
    expect(message.error).not.toHaveBeenCalled();
    await flush();
    expect(first.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["b"] });
  });

  it.each(["destroy", "hide"])(
    "ignores a room error after the current player stops accepting danmaku (%s)",
    async (action) => {
      const { a, first } = await mountPair();
      if (action === "destroy") a.emit("destroy");
      else {
        a.artplayerPluginDanmuku.option.visible = false;
        a.emit("artplayerPluginDanmuku:hide");
      }
      first.receive({ type: "error", id: "a", message: "late inactive room" });
      expect(message.error).not.toHaveBeenCalled();
      await flush();
      expect(first.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["b"] });
    },
  );

  it("keeps one listener per event and retries a failed room when shown again", async () => {
    const { room, a, first, sockets, connect } = await mountPair();
    room.player().onReady(a);
    const plugin = "artplayerPluginDanmuku";
    for (const event of ["show", "hide", "config"]) {
      expect(a.on.mock.calls.filter(([name]) => name === `${plugin}:${event}`)).toHaveLength(1);
    }
    first.receive({ type: "error", id: "a", message: "unavailable" });
    await flush();
    first.receive({ type: "error", id: "a", message: "late" });
    expect(message.error).toHaveBeenCalledOnce();
    a.artplayerPluginDanmuku.option.visible = false;
    a.emit(`${plugin}:hide`);
    await flush();
    a.artplayerPluginDanmuku.option.visible = true;
    a.emit(`${plugin}:show`);
    a.emit(`${plugin}:config`);
    await flush();
    const current = sockets.at(-1)!;
    expect(connect).toHaveBeenCalledTimes(2);
    expect(first.sentFrames).toEqual([
      { type: "set_rooms", ids: ["a", "b"] },
      { type: "set_rooms", ids: ["b"] },
    ]);
    expect(current.sentFrames).toEqual([{ type: "set_rooms", ids: ["a", "b"] }]);
    current.receive({ type: "danma", id: "a", message: { type: "comment", text: "back" } });
    expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
  });
});

describe("danmaku retry limit and manual priority", () => {
  async function mountDisconnected(manageButtonVisible = false) {
    vi.stubGlobal("WebSocket", FakeSocket);
    createSocket.mockImplementationOnce(createMonitorDanmaSocket);
    const connect = vi.mocked(getMonitorDanmaSocket).mockRejectedValue(new Error("unavailable"));
    const saved = {
      manageButtonVisible,
      rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
    };
    getLayout.mockResolvedValueOnce(saved);
    const room = await mount();
    const a = danmakuPlayer();
    const b = danmakuPlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    await flush();
    return { room, a, b, connect };
  }

  it("stops after the seven existing delays and waits for an explicit retry", async () => {
    const { room, a, b, connect } = await mountDisconnected();
    await vi.advanceTimersByTimeAsync(90_999);
    expect(connect).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(8);
    expect.soft(vi.getTimerCount()).toBe(0);
    b.artplayerPluginDanmuku.option.visible = false;
    b.emit("artplayerPluginDanmuku:hide");
    await vi.advanceTimersByTimeAsync(120_000);
    expect.soft(connect).toHaveBeenCalledTimes(8);
    expect(room.loadError()?.content()).toContain("弹幕自动重连已暂停");
    const next = new FakeSocket();
    connect.mockResolvedValueOnce(next as unknown as WebSocket);
    room.click("重试弹幕");
    await flush();
    next.open();
    expect(connect).toHaveBeenCalledTimes(9);
    expect(next.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
    next.receive({ type: "danma", id: "a", message: { type: "comment", text: "hello" } });
    expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
    expect(room.hasButton("重试弹幕")).toBe(false);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"]]);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("lets a manual retry replace the pending 30 second wait without refreshing video", async () => {
    const { room, connect } = await mountDisconnected();
    const players = [room.player(), room.player(1)];
    await vi.advanceTimersByTimeAsync(60_999);
    expect(connect).toHaveBeenCalledTimes(6);
    expect(room.hasButton("管理")).toBe(false);
    expect(room.hasButton("重试弹幕")).toBe(true);
    const pending = deferred<WebSocket>();
    connect.mockReturnValueOnce(pending.promise);
    const retry = room.loadError()!.all("n-button")[0].props.onClick;
    retry();
    retry();
    expect(connect).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(room.hasButton("重试弹幕")).toBe(false);
    const next = new FakeSocket();
    pending.resolve(next as unknown as WebSocket);
    await flush();
    next.open();
    expect(next.sentFrames).toEqual([{ type: "set_rooms", ids: ["a", "b"] }]);
    expect(room.player()).toBe(players[0]);
    expect(room.player(1)).toBe(players[1]);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledTimes(7);
  });

  it("ignores old clicks after a timer fires, a manual failure and unmount", async () => {
    const { room, connect } = await mountDisconnected();
    const first = room.loadError()!.all("n-button")[0].props.onClick;
    await vi.advanceTimersByTimeAsync(1000);
    first();
    expect(connect).toHaveBeenCalledTimes(2);
    const second = room.loadError()!.all("n-button")[0].props.onClick;
    second();
    await flush();
    second();
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(4);
    const last = room.loadError()!.all("n-button")[0].props.onClick;
    unmount();
    last();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connect).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps list retry independent and removes the reconnect action on refusal", async () => {
    const { room, connect } = await mountDisconnected(true);
    const retry = room.loadError()!.all("n-button")[0].props.onClick;
    api.infoList.mockRejectedValueOnce(new Error("list failed"));
    room.click("管理");
    await flush();
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    expect(room.loadError()?.content()).toContain("加载房间列表失败");
    const next = new FakeSocket();
    connect.mockResolvedValueOnce(next as unknown as WebSocket);
    room.click("重试弹幕");
    await flush();
    next.open();
    next.close(1008);
    await flush();
    expect(message.error).toHaveBeenCalledExactlyOnceWith("弹幕连接被拒绝，请检查连接权限");
    expect(room.hasButton("重试弹幕")).toBe(false);
    expect(api.infoList).toHaveBeenCalledTimes(2);
    room.click("重试列表");
    retry();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(room.loadError()?.content()).toContain(message.error.mock.calls[0][0]);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps permission refusal visible after the transient toast", async () => {
    const { room, connect } = await mountDisconnected(true);
    const next = new FakeSocket();
    connect.mockResolvedValueOnce(next as unknown as WebSocket);
    room.loadError()!.all("n-button")[0].props.onClick();
    await flush();
    next.open();
    next.close(1008);
    await flush();
    expect(room.loadError()?.content()).toContain(message.error.mock.calls[0][0]);
    expect(room.loadError()?.props.role).toBe("status");
  });

  it("hides the permission notice after the last room is removed", async () => {
    const { room, connect } = await mountDisconnected(true);
    const next = new FakeSocket();
    connect.mockResolvedValueOnce(next as unknown as WebSocket);
    room.loadError()!.all("n-button")[0].props.onClick();
    await flush();
    next.open();
    next.close(1008);
    await flush();
    room.managerTrigger().props.onClick();
    await flush();
    const remove = () =>
      room.manager().all("n-button").find((button) => button.props.type === "error")!.props.onClick();
    remove();
    await flush();
    remove();
    await flush();
    expect(room.loadError()).toBeUndefined();
  });

  it("drops a paused retry when the last subscription leaves and starts fresh on show", async () => {
    const { room, a, b, connect } = await mountDisconnected();
    await vi.advanceTimersByTimeAsync(91_000);
    const retry = room.loadError()!.all("n-button")[0].props.onClick;
    for (const player of [a, b]) {
      player.artplayerPluginDanmuku.option.visible = false;
      player.emit("artplayerPluginDanmuku:hide");
    }
    await flush();
    expect(room.hasButton("重试弹幕")).toBe(false);
    retry();
    expect(connect).toHaveBeenCalledTimes(8);
    a.artplayerPluginDanmuku.option.visible = true;
    a.emit("artplayerPluginDanmuku:show");
    await flush();
    retry();
    await vi.advanceTimersByTimeAsync(999);
    expect(connect).toHaveBeenCalledTimes(9);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(10);
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe("player reuse on layout changes", () => {
  async function mountBoard(data = rooms, makePlayer = fakePlayer) {
    api.infoList.mockResolvedValueOnce({ data, pagination: { total: data.length } });
    getLayout.mockResolvedValueOnce({ rooms: data.map(({ id }) => ({ id, size: "1x1" })) });
    const mounted = vi.fn();
    const updated = vi.fn();
    const destroyed = vi.fn();
    const player = vue.defineComponent({
      props: ["option", "plugins", "isLive"],
      emits: ["ready", "error"],
      setup(props, { emit }) {
        const instance = makePlayer();
        vue.onMounted(() => {
          mounted(instance);
          emit("ready", instance);
        });
        vue.onUpdated(() => updated(instance));
        vue.onBeforeUnmount(() => {
          instance.isDestroy = true;
          destroyed(instance);
        });
        return () => vue.h("player", { instance, option: props.option });
      },
    });
    const room = await mount(player);
    room.click("管理");
    await flush();
    updated.mockClear();
    const playerFor = (id: string): ReturnType<typeof fakePlayer> =>
      room.article(id).all("player")[0].props.instance;
    return { ...room, playerFor, mounted, updated, destroyed };
  }

  describe("manager room action names", () => {
    type Board = Awaited<ReturnType<typeof mount>>;
    const named = (room: Board, name: string, tag = "n-button") => {
      const matches = room.manager().all(tag).filter((node) => node.props["aria-label"] === name);
      expect(matches, name).toHaveLength(1);
      return matches[0];
    };
    const names = (row: Element) =>
      row.all("n-button").map((button) => button.props["aria-label"] ?? button.content().trim());
    const rows = (room: Board) =>
      room
        .manager()
        .all("n-drawer-content")[0]
        .children.filter((node) => node.props.class === "monitor-room__managed-room");
    const actions = (name: string) => [
      `上移房间 ${name}`,
      `下移房间 ${name}`,
      `刷新 ${name}`,
      `开声 ${name}`,
      `移除 ${name}`,
    ];

    it("names every action and size selector for the room shown in its row", async () => {
      const data = [
        { ...rooms[0], remarks: "甲房", liveInfo: { owner: "未显示的主播" } },
        { ...rooms[1], liveInfo: { owner: "乙房" } },
      ];
      const room = await mountBoard(data);
      expect(room.managerOpen()).toBe(true);
      const managed = rows(room);
      expect(managed).toHaveLength(2);
      for (const [index, name] of ["甲房", "乙房"].entries()) {
        expect.soft(managed[index].props).toMatchObject({
          role: "group",
          "aria-label": `房间 ${name}`,
        });
        expect.soft(names(managed[index])).toEqual(actions(name));
        expect.soft(managed[index].all("n-select")[0].props["aria-label"]).toBe(`画面尺寸 ${name}`);
      }
      expect(saveLayout).not.toHaveBeenCalled();
    });

    it("distinguishes two rooms with the same remark using only visible row details", async () => {
      const data = rooms.map((room, index) => ({
        ...room,
        remarks: "同名",
        channelId: String(index + 10),
        liveInfo: { owner: "未显示的主播" },
      }));
      const room = await mountBoard(data);
      const managed = rows(room);
      expect(managed).toHaveLength(2);
      expect.soft(managed.map(names)).toEqual([
        actions("同名（fixture · 10）"),
        actions("同名（fixture · 11）"),
      ]);
      expect(new Set(managed.flatMap(names)).size).toBe(10);
    });

    it("keeps an add action identifiable when search hides the other matching name", async () => {
      const data = ["10", "11", "12"].map((channelId) => ({
        id: `internal-${channelId}`,
        channelId,
        providerId: "fixture",
        remarks: "同名",
      }));
      api.infoList.mockResolvedValueOnce({ data, pagination: { total: data.length } });
      getLayout.mockResolvedValueOnce({ rooms: [] });
      const room = await mount();
      expect(room.managerOpen()).toBe(true);
      const add = (id: string) => `添加 同名（fixture · ${id}）`;
      const picker = room.manager().all("n-button").filter((b) => b.content().trim() === "添加");
      expect.soft(picker.map((b) => b.props["aria-label"])).toEqual(["10", "11", "12"].map(add));
      room.manager().all("n-input")[0].props["onUpdate:value"]("11");
      await flush();
      const filtered = room.manager().all("n-button").filter((b) => b.content().trim() === "添加");
      expect(filtered).toHaveLength(1);
      expect(filtered[0]).toBe(picker[1]);
      expect(filtered[0].props["aria-label"]).toBe(add("11"));
      filtered[0].props.onClick();
      await flush();
      expect(api.getLiveInfo).toHaveBeenCalledExactlyOnceWith(["internal-11"], true);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "internal-11" }]);
      expect(room.hasButton("添加")).toBe(false);
      expect(names(rows(room)[0])).toContain("移除 同名（fixture · 11）");
    });

    it("distinguishes identical details without internal ids", async () => {
      const data = ["甲  房", "甲\n房", " 甲 房 ", "   "].map((remarks, i) => ({
        id: `internal-${i}`,
        channelId: i === 3 ? "88" : "77",
        providerId: i === 1 ? "other" : "fixture",
        remarks,
      }));
      const room = await mountBoard(data);
      expect(rows(room).map(names)).toEqual([
        actions("甲 房（fixture · 77）"),
        actions("甲 房（other · 77）"),
        actions("甲 房（fixture · 77），第 2 项"),
        actions("88"),
      ]);
    });

    it("reserves a literal remark even if it looks like another room's qualified name", async () => {
      const data = ["同名", "同名", "同名（fixture · 10）", "同名（fixture · 10），第 2 项"].map(
        (remarks, i) => ({ ...rooms[0], id: String(i), remarks, channelId: String(i + 10) }),
      );
      const room = await mountBoard(data);
      expect(rows(room).map(names)).toEqual([
        actions("同名（fixture · 10），第 3 项"),
        actions("同名（fixture · 11）"),
        actions("同名（fixture · 10）"),
        actions("同名（fixture · 10），第 2 项"),
      ]);
    });

    it("orders, resizes and unmutes the named room without replacing players", async () => {
      const room = await mountBoard();
      const a = room.playerFor("a");
      const b = room.playerFor("b");
      const up = named(room, "上移房间 b");
      expect(up.props.title).toBe("上移");
      expect(up.props.disabled).toBe(false);
      expect(named(room, "下移房间 b").props.disabled).toBe(true);
      up.props.onClick();
      await flush();
      expect(rows(room).map(names)).toEqual([actions("b"), actions("a")]);
      expect(named(room, "上移房间 b")).toBe(up);
      expect(up.props.disabled).toBe(true);
      expect(named(room, "下移房间 b").props.disabled).toBe(false);
      named(room, "画面尺寸 b", "n-select").props["onUpdate:value"]("2x2");
      await flush();
      expect(room.article("b").props.style.gridColumn).toBe("1 / span 2");
      expect(room.updated).not.toHaveBeenCalled();
      named(room, "开声 b").props.onClick();
      await flush();
      expect(named(room, "静音 b").content().trim()).toBe("静音");
      expect([a.muted, b.muted]).toEqual([true, false]);
      expect(saveLayout).toHaveBeenCalledTimes(3);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
        { id: "b", size: "2x2", muted: false },
        { id: "a", size: "1x1", muted: true },
      ]);
      expect(room.updated).toHaveBeenCalledExactlyOnceWith(b);
      expect(room.destroyed).not.toHaveBeenCalled();
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    });

    it("refreshes one namesake while the other can still change sound", async () => {
      const data = rooms.map((room) => ({ ...room, remarks: "同名" }));
      const room = await mountBoard(data);
      const [a, b] = room.mounted.mock.calls.map(([player]) => player);
      const held = deferred<{ url: string }>();
      api.getStreamUrl.mockReturnValueOnce(held.promise);
      const refreshB = named(room, "刷新 同名（fixture · b）");
      expect(refreshB.content().trim()).toBe("刷新");
      refreshB.props.onClick();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(b);
      expect(refreshB.props.loading).toBe(true);
      expect(named(room, "开声 同名（fixture · b）").props.disabled).toBe(true);
      named(room, "开声 同名（fixture · a）").props.onClick();
      await vi.advanceTimersByTimeAsync(1);
      expect(a.muted).toBe(false);
      expect(named(room, "刷新 同名（fixture · b）")).toBe(refreshB);
      expect(refreshB.props.loading).toBe(false);
      held.reject(new Error("synthetic failure"));
      await flush();
      expect(room.tile(1)).toContain("无法获取直播流");
      expect(room.manager().content()).not.toContain("synthetic failure");
      refreshB.props.onClick();
      await flush();
      expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["b"], ["b"]]);
      expect(named(room, "开声 同名（fixture · b）").props.disabled).toBe(false);
      expect(named(room, "静音 同名（fixture · a）").props.disabled).toBe(false);
      expect(room.player().instance).toBe(a);
      expect(room.player(1).instance).not.toBe(b);
      expect(saveLayout).toHaveBeenCalledOnce();
      room.player(1).instance.emit("video:playing");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps add and remove targets distinct on a full board and after re-adding", async () => {
      const data = Array.from("abcdefghi", (id) => ({ ...rooms[0], id, channelId: id }));
      const room = await mountBoard(data);
      const players = data.map(({ id }) => room.playerFor(id));
      const extra = { ...rooms[0], id: "j", channelId: "j" };
      api.infoList.mockResolvedValueOnce({ data: [...data, extra], pagination: { total: 10 } });
      await room.click("刷新列表");
      await flush();
      const add = named(room, "添加 j");
      expect(add.props.disabled).toBe(true);
      add.props.onClick();
      expect(saveLayout).not.toHaveBeenCalled();
      for (let index = 8; index > 0; index--) {
        named(room, "上移房间 i").props.onClick();
        await flush();
        expect(names(rows(room)[index - 1])).toEqual(actions("i"));
        expect(new Set(rows(room).flatMap(names)).size).toBe(45);
      }
      expect(named(room, "上移房间 i").props.disabled).toBe(true);
      expect(room.updated).not.toHaveBeenCalled();
      expect(room.destroyed).not.toHaveBeenCalled();
      const oldSound = named(room, "开声 i").props.onClick;
      named(room, "移除 i").props.onClick();
      await flush();
      expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(players[8]);
      expect(named(room, "添加 j").props.disabled).toBe(false);
      named(room, "添加 i").props.onClick();
      await flush();
      oldSound();
      await flush();
      expect(room.playerFor("i")).not.toBe(players[8]);
      expect(room.playerFor("i").muted).toBe(true);
      expect(named(room, "添加 j").props.disabled).toBe(true);
      expect(saveLayout).toHaveBeenCalledTimes(10);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(10);
      expect(api.getStreamUrl).toHaveBeenLastCalledWith("i");
      data.slice(0, 8).forEach(({ id }, i) => expect(room.playerFor(id)).toBe(players[i]));
      unmount();
      expect(room.destroyed).toHaveBeenCalledTimes(10);
      expect(socket.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps sound readiness tied to the matching room on reorder and late ready", async () => {
      const data = rooms.map((room) => ({ ...room, remarks: "同名" }));
      api.infoList.mockResolvedValueOnce({ ...list, data });
      getLayout.mockResolvedValueOnce({ rooms: data.map(({ id }) => ({ id, size: "1x1" })) });
      const room = await mount();
      const a = fakePlayer();
      const b = fakePlayer();
      room.player().onReady(a);
      room.click("管理");
      await flush();
      const label = "开声 同名（fixture · b）";
      const waiting = named(room, label + "，等待播放器就绪");
      expect(waiting.props).toMatchObject({ disabled: true, loading: true });
      waiting.props.onClick();
      named(room, "下移房间 同名（fixture · a）").props.onClick();
      await flush();
      expect(named(room, label + "，等待播放器就绪")).toBe(waiting);
      expect(saveLayout).toHaveBeenCalledOnce();
      room.player(1).onReady(b);
      await flush();
      expect(named(room, label)).toBe(waiting);
      expect(waiting.props).toMatchObject({ disabled: false, loading: false });
      waiting.props.onClick();
      await flush();
      expect([a.muted, b.muted]).toEqual([true, false]);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
        { id: "b", muted: false },
        { id: "a", muted: true },
      ]);
      const refresh = named(room, "刷新 同名（fixture · a）").props.onClick;
      const mute = named(room, "静音 同名（fixture · b）").props.onClick;
      unmount();
      refresh();
      mute();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(b.muted).toBe(false);
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("updates names only after a complete list and keeps the save retry independent", async () => {
      vi.stubGlobal("window", { ...window, isWeb: false });
      const room = await mountBoard();
      const a = room.playerFor("a");
      const b = room.playerFor("b");
      const removeB = named(room, "移除 b");
      const same = rooms.map((room) => ({ ...room, remarks: "同名" }));
      api.infoList
        .mockResolvedValueOnce({ ...list, data: [same[0], same[0]] })
        .mockResolvedValueOnce({ ...list, data: [...same].reverse() })
        .mockResolvedValueOnce({ data: [same[1]], pagination: { total: 1 } });
      saveLayout.mockRejectedValueOnce(new Error("synthetic write failure"));
      named(room, "画面尺寸 b", "n-select").props["onUpdate:value"]("2x2");
      await room.click("刷新列表");
      await flush();
      expect(room.manager().content()).toContain("房间列表不完整");
      expect(named(room, "移除 b")).toBe(removeB);
      const retry = room.manager().all("n-button").find((b) => b.content().trim() === "重试保存")!;
      expect(retry.closest("div")?.props.role).toBe("status");
      await room.click("刷新列表");
      await flush();
      expect(room.manager().content()).not.toContain("房间列表不完整");
      expect(named(room, "移除 同名（fixture · b）")).toBe(removeB);
      expect(rows(room).map(names)).toEqual([
        actions("同名（fixture · a）"),
        actions("同名（fixture · b）"),
      ]);
      expect(room.manager().all("n-button")).toContain(retry);
      retry.props.onClick();
      retry.props.onClick();
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.calls[1]).toEqual(saveLayout.mock.calls[0]);
      expect(room.hasButton("重试保存")).toBe(false);
      await room.click("刷新列表");
      await flush();
      expect(named(room, "移除 同名")).toBe(removeB);
      expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(a);
      expect(room.player().instance).toBe(b);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "b", size: "2x2" }]);
      expect(api.infoList).toHaveBeenCalledTimes(4);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("normalizes the visible details before testing for duplicate action names", async () => {
      const data = [" 10   号 ", "10 号"].map((channelId, i) => ({
        ...rooms[i],
        remarks: "同名",
        channelId,
      }));
      const room = await mountBoard(data);
      const labels = rows(room)
        .flatMap(names)
        .map((name) => name.replace(/\s+/g, " "));
      expect(new Set(labels).size).toBe(10);
    });
  });

  describe("multi-room interactions", () => {
    const data = [...rooms, { ...rooms[0], id: "c", channelId: "c" }];
    const firstPage = {
      data: [
        ...data.slice(1),
        ...Array.from({ length: 98 }, (_, i) => ({
          ...rooms[1],
          id: `extra-${i}`,
          channelId: `extra-${i}`,
        })),
      ],
      pagination: { total: 101 },
    };

    it("keeps live tiles and pending audio when pages overlap during a neighbor refresh", async () => {
      vi.stubGlobal("WebSocket", FakeSocket);
      createSocket.mockImplementationOnce(createMonitorDanmaSocket);
      const ws = new FakeSocket();
      const sockets = [ws];
      let socketCalls = 0;
      const connect = vi.mocked(getMonitorDanmaSocket).mockImplementation(async () => {
        if (socketCalls++ === 0) return ws as unknown as WebSocket;
        const replacement = new FakeSocket();
        replacement.open();
        sockets.push(replacement);
        return replacement as unknown as WebSocket;
      });
      const room = await mountBoard(data, danmakuPlayer);
      ws.open();
      const a = room.playerFor("a") as ReturnType<typeof danmakuPlayer>;
      const b = room.playerFor("b");
      const c = room.playerFor("c");
      const lastPage = deferred<typeof list>();
      api.infoList.mockResolvedValueOnce(firstPage).mockReturnValueOnce(lastPage.promise);
      room.click("刷新列表");
      await flush();
      expect(api.infoList).toHaveBeenLastCalledWith({ page: 2, pageSize: 100 });

      room.resize(0, "2x2");
      await flush();
      room.move(1, "上移");
      await flush();
      room.click("开声", 2);
      const stream = deferred<{ url: string }>();
      api.getStreamUrl.mockReturnValueOnce(stream.promise);
      room.click("刷新", 0);
      room.closeManager();
      await flush();
      expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(b);
      expect(saveLayout).toHaveBeenCalledTimes(3);
      a.volume = 0.36;
      a.emit("video:volumechange");

      // 101 rows but just 100 distinct IDs. A has not been confirmed removed.
      lastPage.resolve({ data: [{ ...firstPage.data[99] }], pagination: { total: 101 } });
      await vi.advanceTimersByTimeAsync(249);
      expect.soft(a.isDestroy).toBe(false);
      expect.soft(ws.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["a", "c"] });
      expect.soft(saveLayout).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect.soft(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
        { id: "b" },
        { id: "a", size: "2x2", volume: 0.36 },
        { id: "c", muted: false },
      ]);
      expect(room.loadError()?.content() ?? "").toContain("房间列表不完整");
      ws.receive({ type: "danma", id: "a", message: { type: "comment", text: "on A" } });
      expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();

      api.infoList.mockResolvedValueOnce(firstPage).mockResolvedValueOnce({
        data: [data[0]],
        pagination: { total: 101 },
      });
      room.click("重试列表");
      await flush();
      expect(room.loadError()).toBeUndefined();
      stream.resolve({ url: "b-new" });
      await flush();
      expect(room.playerFor("a")).toBe(a);
      expect(room.playerFor("c")).toBe(c);
      expect(c.muted).toBe(false);
      expect(room.playerFor("b")).not.toBe(b);
      expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(b);
      expect(api.getLiveInfo.mock.calls.map(([[id]]) => id)).toEqual(["a", "b", "c", "b"]);
      expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["c"], ["b"]]);
      expect(saveLayout).toHaveBeenCalledTimes(4);
      const current = sockets.at(-1)!;
      expect(connect).toHaveBeenCalledTimes(2);
      expect(current).not.toBe(ws);
      expect(current.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["b", "a", "c"] });
    });

    const tail = { ...rooms[1], id: "tail" };

    it("keeps a manual removal from a full board across a growing list and retry", async () => {
      const nine = [data[0], ...firstPage.data.slice(0, 8)];
      const room = await mountBoard(nine);
      const players = nine.map(({ id }) => room.playerFor(id));
      const lastPage = deferred<typeof list>();
      api.infoList.mockResolvedValueOnce(firstPage).mockReturnValueOnce(lastPage.promise);
      room.click("刷新列表");
      await flush();
      room.click("移除", 8);
      room.closeManager();
      await flush();
      lastPage.resolve({ data: [tail, { ...tail, id: "new" }], pagination: { total: 102 } });
      await flush();
      expect.soft(room.destroyed).toHaveBeenCalledExactlyOnceWith(players[8]);
      expect.soft(saveLayout).toHaveBeenCalledOnce();
      expect(room.loadError()?.content() ?? "").toContain("房间列表不完整");

      api.infoList.mockResolvedValueOnce({ data: nine, pagination: { total: 9 } });
      room.click("重试列表");
      await flush();
      expect(room.loadError()).toBeUndefined();
      nine.slice(0, 8).forEach(({ id }, index) => expect(room.playerFor(id)).toBe(players[index]));
      expect(room.board().all("article")).toHaveLength(8);
      expect(room.mounted).toHaveBeenCalledTimes(9);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(9);
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject(
        nine.slice(0, 8).map(({ id }) => ({ id })),
      );
    });

    it.each([
      {
        reason: "duplicate IDs on one page",
        pages: [{ data: [data[1], data[2], { ...data[1] }], pagination: { total: 3 } }],
      },
      {
        reason: "more rows than reported",
        pages: [{ data: data.slice(1), pagination: { total: 1 } }],
      },
      {
        // A can shift from row 101 to 100 if an earlier room disappears between reads.
        reason: "a shrinking list with distinct IDs",
        pages: [
          { ...firstPage, pagination: { total: 102 } },
          { data: [tail], pagination: { total: 101 } },
        ],
      },
    ])("preserves the saved board on startup with $reason", async ({ pages }) => {
      getLayout.mockResolvedValueOnce({ rooms: data.map(({ id }) => ({ id, size: "1x1" })) });
      for (const page of pages) api.infoList.mockResolvedValueOnce(page);
      const room = await mount();
      expect.soft(saveLayout).not.toHaveBeenCalled();
      expect.soft(api.getLiveInfo).not.toHaveBeenCalled();
      expect(room.loadError()?.content() ?? "").toContain("房间列表不完整");
      api.infoList.mockResolvedValueOnce({ data, pagination: { total: 3 } });
      room.click("重试列表");
      await flush();
      expect(room.loadError()).toBeUndefined();
      expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["c"]]);
      expect(saveLayout).not.toHaveBeenCalled();
    });

    it("still retires only A when a complete list confirms its removal", async () => {
      const room = await mountBoard(data);
      const a = room.playerFor("a");
      const b = room.playerFor("b");
      const c = room.playerFor("c");
      api.infoList.mockResolvedValueOnce(firstPage).mockResolvedValueOnce({
        data: [tail],
        pagination: { total: 101 },
      });
      await room.click("刷新列表");
      await flush();
      expect(room.loadError()).toBeUndefined();
      expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(a);
      expect(room.playerFor("b")).toBe(b);
      expect(room.playerFor("c")).toBe(c);
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "b" }, { id: "c" }]);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
    });
  });

  it("releases each player, volume timer and subscription during room churn", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    createSocket.mockImplementationOnce(createMonitorDanmaSocket);
    const ws = new FakeSocket();
    const sockets = [ws];
    let socketCalls = 0;
    const connect = vi.mocked(getMonitorDanmaSocket).mockImplementation(async () => {
      if (socketCalls++ === 0) return ws as unknown as WebSocket;
      const replacement = new FakeSocket();
      replacement.open();
      sockets.push(replacement);
      return replacement as unknown as WebSocket;
    });
    const room = await mountBoard(rooms, danmakuPlayer);
    ws.open();
    const a = room.playerFor("a");
    for (let i = 0; i < 12; i++) {
      if (i) {
        room.click("添加");
        await flush();
      }
      const b = room.playerFor("b");
      expect(b.volume).toBe(0.7);
      b.volume = 0.2;
      b.emit("video:volumechange");
      expect(vi.getTimerCount()).toBe(1);
      room.click("移除", 1);
      await flush();
      expect(room.destroyed).toHaveBeenNthCalledWith(i + 1, b);
      expect(room.playerFor("a")).toBe(a);
      expect(vi.getTimerCount()).toBe(0);
      expect(sockets.at(-1)!.sentFrames.slice(-2)).toEqual([
        { type: "set_rooms", ids: ["a", "b"] },
        { type: "set_rooms", ids: ["a"] },
      ]);
    }
    room.click("移除");
    await vi.advanceTimersByTimeAsync(250);
    expect(room.mounted).toHaveBeenCalledTimes(13);
    expect(room.destroyed).toHaveBeenCalledTimes(13);
    expect(room.destroyed).toHaveBeenLastCalledWith(a);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(13);
    expect(connect).toHaveBeenCalledTimes(12);
    expect(sockets).toHaveLength(12);
    expect(sockets.every((socket) => socket.readyState === 3)).toBe(true);
    expect(
      sockets.every((socket) =>
        [socket.onopen, socket.onmessage, socket.onclose].every((handler) => handler === null),
      ),
    ).toBe(true);
    expect(saveLayout.mock.lastCall?.[0].rooms).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resizes the grid without updating either live player", async () => {
    const room = await mountBoard();
    const a = room.playerFor("a");
    const b = room.playerFor("b");
    room.resize(0, "2x2");
    await flush();
    expect(room.article("a").props.style).toMatchObject({
      gridColumn: "1 / span 2",
      gridRow: "1 / span 2",
    });
    expect(room.article("b").props.style.gridColumn).toBe("3 / span 1");
    room.resize(1, "2x2");
    await flush();
    expect(saveLayout).toHaveBeenCalledOnce();
    room.resize(1, "1x3");
    await flush();
    expect(room.article("b").props.style.gridRow).toBe("1 / span 3");
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(room.playerFor("a")).toBe(a);
    expect(room.playerFor("b")).toBe(b);
    expect(room.mounted).toHaveBeenCalledTimes(2);
    expect(room.destroyed).not.toHaveBeenCalled();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(room.updated.mock.calls.length).toBe(0);
  });

  it("changes grid order without reinserting live tiles or updating their players", async () => {
    const room = await mountBoard();
    const a = room.playerFor("a");
    const b = room.playerFor("b");
    room.move(0, "下移");
    await flush();
    expect(room.article("b").props.style.gridColumn).toBe("1 / span 1");
    expect(room.article("a").props.style.gridColumn).toBe("2 / span 1");
    expect(room.playerFor("a")).toBe(a);
    expect(room.playerFor("b")).toBe(b);
    expect(room.mounted).toHaveBeenCalledTimes(2);
    expect(room.destroyed).not.toHaveBeenCalled();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect.soft([room.article("a").moves, room.article("b").moves]).toEqual([0, 0]);
    expect(room.updated.mock.calls.length).toBe(0);
  });

  it("moves the last of nine rooms to the front without disturbing any live tile", async () => {
    const data = Array.from("abcdefghi", (id) => ({ id, channelId: id, providerId: "fixture" }));
    const room = await mountBoard(data);
    const players = data.map(({ id }) => room.playerFor(id));
    for (let index = 8; index > 0; index--) {
      room.move(index, "上移");
      await flush();
    }
    expect(room.article("i").props.style).toMatchObject({
      gridColumn: "1 / span 1",
      gridRow: "1 / span 1",
    });
    expect(saveLayout.mock.lastCall?.[0].rooms.map(({ id }: { id: string }) => id)).toEqual(
      Array.from("iabcdefgh"),
    );
    data.forEach(({ id }, index) => expect(room.playerFor(id)).toBe(players[index]));
    expect(api.getLiveInfo).toHaveBeenCalledTimes(9);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(9);
    expect(room.mounted).toHaveBeenCalledTimes(9);
    expect(room.destroyed).not.toHaveBeenCalled();
    expect.soft(data.reduce((n, { id }) => n + room.article(id).moves, 0)).toBe(0);
    expect.soft(room.updated.mock.calls.length).toBe(0);
    unmount();
    expect(room.destroyed).toHaveBeenCalledTimes(9);
  });

  it("keeps sound and explicit refresh bound to the moved room", async () => {
    const room = await mountBoard();
    const a = room.playerFor("a");
    const b = room.playerFor("b");
    room.move(1, "上移");
    await flush();
    room.click("开声", 0);
    await flush();
    expect(b.muted).toBe(false);
    expect(a.muted).toBe(true);
    expect(room.updated).toHaveBeenCalledExactlyOnceWith(b);
    expect(room.article("b").all("player")[0].props.option.muted).toBe(false);
    b.volume = 0.25;
    b.emit("video:volumechange");
    await flush();
    expect(room.article("b").all("player")[0].props.option.volume).toBe(0.25);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "b", muted: false },
      { id: "a", muted: true },
    ]);
    api.getStreamUrl.mockResolvedValueOnce({ url: "b-new" });
    b.controls.refreshStream.click();
    await flush();
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["b"]]);
    expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(b);
    expect(room.playerFor("a")).toBe(a);
    expect(room.playerFor("b")).not.toBe(b);
    expect(room.playerFor("b").muted).toBe(false);
    expect(room.playerFor("b").volume).toBe(0.25);
    expect(room.article("b").all("player")[0].props.option.url).toBe("b-new");
  });

  it("keeps the remaining player stable from a split to a full grid and back", async () => {
    const room = await mountBoard();
    const a = room.playerFor("a");
    const b = room.playerFor("b");
    room.click("移除", 0);
    await flush();
    room.resize(0, "3x3");
    await flush();
    expect(room.article("b").props.style).toMatchObject({
      gridColumn: "1 / span 3",
      gridRow: "1 / span 3",
    });
    expect(room.destroyed).toHaveBeenCalledExactlyOnceWith(a);
    expect(room.playerFor("b")).toBe(b);
    room.resize(0, "2x2");
    await flush();
    const pending = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(pending.promise);
    room.click("添加");
    await flush();
    room.move(1, "上移");
    await flush();
    expect(room.article("a").content()).toContain("正在检查");
    pending.resolve({ url: "a-return" });
    await flush();
    expect(room.article("a").all("player")[0].props.option.url).toBe("a-return");
    expect(room.playerFor("a")).not.toBe(a);
    expect(room.playerFor("b")).toBe(b);
    expect(room.article("b").props.style.gridColumn).toBe("2 / span 2");
    expect(room.article("b").moves).toBe(0);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    expect(room.mounted).toHaveBeenCalledTimes(3);
    expect(room.updated.mock.calls.length).toBe(0);
  });
});

describe("same-name tile recovery", () => {
  const pair = rooms.map((room, index) => ({
    ...room,
    remarks: "同名",
    channelId: `隐藏房号${index}`,
    liveInfo: { owner: "隐藏主播" },
  }));
  async function open(data = pair, count = data.length, toolbar = false) {
    const saved = {
      manageButtonVisible: toolbar,
      rooms: data.slice(0, count).map(({ id }) => ({ id, size: "1x1" })),
    };
    getLayout.mockResolvedValueOnce(saved);
    api.infoList.mockResolvedValueOnce({ data, pagination: { total: data.length } });
    const room = await mount();
    expect(room.hasButton("管理")).toBe(toolbar);
    const articles = () => room.board().all("article");
    const tile = (id: string) => articles().find((el) => el.props["data-room-id"] === id)!;
    const action = (name: string) => {
      const buttons = articles().flatMap((el) => el.all("n-button"));
      const matches = buttons.filter((el) => el.props["aria-label"] === name);
      expect(matches, name).toHaveLength(1);
      return matches[0];
    };
    return { ...room, articles, tileById: tile, action };
  }

  const first = "第 1 行第 1 列，同名";
  const second = "第 1 行第 2 列，同名";

  it.each(["重试播放", "刷新状态"])("identifies both targets for %s with no toolbar", async (label) => {
    for (let i = 0; i < pair.length; i++) {
      if (label === "重试播放") api.getLiveInfo.mockRejectedValueOnce(new Error("合成诊断"));
      else api.getLiveInfo.mockResolvedValueOnce([{ living: false }]);
    }
    const room = await open();
    expect(room.articles()).toHaveLength(2);
    for (const [i, name] of [first, second].entries()) {
      const tile = room.articles()[i];
      const status = tile.all("span").find((node) => node.props.role === "status")!;
      expect.soft(tile.props["aria-label"]).toBe(name);
      expect.soft(status.props.title).toBe(name);
      expect.soft(status.content()).toContain(name);
      expect.soft(tile.all("n-button")[0].props["aria-label"]).toBe(`${label} ${name}`);
      expect(tile.content()).not.toMatch(/隐藏房号|隐藏主播|fixture|合成诊断/);
    }
    expect(api.getStreamUrl).not.toHaveBeenCalled();
    const a = room.action(`${label} ${first}`);
    const clickB = room.action(`${label} ${second}`).props.onClick;
    clickB();
    clickB();
    await flush();
    expect(room.action(`${label} ${first}`)).toBe(a);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl).toHaveBeenCalledExactlyOnceWith("b");
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("leaves a single tile alone when the other namesake is only in the drawer", async () => {
    api.getLiveInfo.mockRejectedValueOnce(new Error());
    const room = await open(pair, 1);
    expect(room.article("同名")).toBe(room.tileById("a"));
    expect(room.action("重试播放 同名").content().trim()).toBe("重试播放");
    expect(room.board().content()).not.toContain("隐藏房号");
  });

  it("handles whitespace, blank remarks and literal position collisions", async () => {
    const data = ["同\n名", " 同   名 ", "第 1 行第 1 列，同 名", "   ", "\t"].map(
      (remarks, i) => ({ ...pair[0], id: `record-${i}`, remarks }),
    );
    api.getLiveInfo.mockRejectedValue(new Error("内部诊断"));
    const room = await open(data);
    const names = room.articles().map((tile) => tile.props["aria-label"]);
    expect(names).toEqual([
      "第 1 行第 1 列，同 名",
      "第 1 行第 2 列，同 名",
      "第 1 行第 3 列，第 1 行第 1 列，同 名",
      "第 2 行第 1 列，未命名房间",
      "第 2 行第 2 列，未命名房间",
    ]);
    for (const name of names) expect(room.action(`重试播放 ${name}`)).toBeDefined();
    expect(room.board().content()).not.toMatch(/record-|隐藏房号|隐藏主播|内部诊断/);
  });

  it("tracks grid positions across spans and moves without moving the live player", async () => {
    const data = [...pair, { ...pair[0], id: "c", remarks: "邻格" }];
    api.getLiveInfo.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
    const room = await open(data, data.length, true);
    const c = room.tileById("c").all("player")[0];
    c.props.onReady(fakePlayer());
    const original = room.articles();
    room.click("管理");
    await flush();
    room.resize(0, "2x2");
    await flush();
    expect(room.action("重试播放 第 1 行第 3 列，同名").closest("article")).toBe(original[1]);
    room.move(1, "上移");
    room.closeManager();
    await flush();
    expect(room.tileById("b").props.style.gridColumn).toBe("1 / span 1");
    expect(room.tileById("a").props.style.gridColumn).toBe("2 / span 2");
    expect(room.action(`重试播放 ${second}`).closest("article")).toBe(original[0]);
    room.action(`重试播放 ${first}`).props.onClick();
    await flush();
    expect(api.getStreamUrl.mock.calls).toEqual([["c"], ["b"]]);
    expect(room.article("邻格").all("player")[0]).toBe(c);
    expect(original.map((tile) => tile.moves)).toEqual([0, 0, 0]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
  });

  it("reports the room that actually resumed when live and stream failures cross", async () => {
    const held = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(held.promise);
    api.getStreamUrl.mockRejectedValueOnce(new Error("诊断详情"));
    const room = await open();
    const retryB = room.tileById("b").all("n-button")[0];
    held.reject(new Error("诊断详情"));
    await flush();
    expect(room.tileById("b").all("n-button")[0]).toBe(retryB);
    expect(room.tile(0)).toContain("无法查询直播状态");
    expect(room.tile(1)).toContain("无法获取直播流");
    message.info.mockClear();
    for (const id of ["b", "a"]) {
      const click = room.tileById(id).all("n-button")[0].props.onClick;
      click();
      await flush();
      const player = fakePlayer();
      room.tileById(id).all("player")[0].props.onReady(player);
      player.emit("video:playing");
      player.emit("video:playing");
      click();
      await flush();
    }
    expect(message.info.mock.calls).toEqual([[`${second}：播放已恢复`], [`${first}：播放已恢复`]]);
    expect(api.getStreamUrl.mock.calls).toEqual([["b"], ["b"], ["a"]]);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["live", "stream"])("retires a slow %s action alongside a late ready", async (stage) => {
    const held = deferred<void>();
    if (stage === "live") api.getLiveInfo.mockReturnValueOnce(held.promise.then(() => live));
    else api.getStreamUrl.mockReturnValueOnce(held.promise.then(() => ({ url: "old" })));
    const room = await open();
    const b = room.tileById("b").all("player")[0];
    await vi.advanceTimersByTimeAsync(29_999);
    expect(room.board().all("n-button")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const retry = room.action(`重试播放 ${first}`).props.onClick;
    const late = room.action(`重试播放 ${second}`).props.onClick;
    expect(room.tile(0)).toContain("请求较慢");
    expect(room.tile(1)).toContain("播放器启动较慢");
    b.props.onReady(fakePlayer());
    late();
    retry();
    retry();
    await flush();
    const a = room.tileById("a").all("player")[0];
    a.props.onReady(fakePlayer());
    if (stage === "live") held.resolve();
    else held.reject(new Error("旧取流"));
    await vi.advanceTimersByTimeAsync(90_000);
    expect(api.getLiveInfo.mock.calls).toEqual([[["a"], true], [["b"], true], [["a"], true]]);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 2 : 3);
    expect(room.tileById("b").all("player")[0]).toBe(b);
    expect(room.tileById("a").all("player")[0]).toBe(a);
    expect(room.board().all("n-button")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops a removed room's old retry even after the same name and position return", async () => {
    api.getLiveInfo.mockRejectedValueOnce(new Error());
    const room = await open(pair, 2, true);
    const neighbor = room.tileById("b").all("player")[0];
    neighbor.props.onReady(fakePlayer());
    const stale = room.action(`重试播放 ${first}`).props.onClick;
    room.click("管理");
    await flush();
    room.click("移除", 0);
    await flush();
    expect(room.article("同名")).toBe(room.tileById("b"));
    api.getLiveInfo.mockRejectedValueOnce(new Error());
    room.click("添加");
    await flush();
    room.move(1, "上移");
    room.closeManager();
    await flush();
    const retry = room.action(`重试播放 ${first}`).props.onClick;
    stale();
    await flush();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
    expect(room.tileById("b").all("player")[0]).toBe(neighbor);
    const pending = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(pending.promise);
    retry();
    await flush();
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    stale();
    retry();
    pending.resolve(live);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(4);
    expect(api.getStreamUrl).toHaveBeenCalledExactlyOnceWith("b");
    expect(saveLayout).toHaveBeenCalledTimes(3);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renames only on confirmed list updates and preserves separate retries", async () => {
    api.getLiveInfo.mockRejectedValueOnce(new Error());
    const room = await open(pair, 2, true);
    const retry = room.action(`重试播放 ${first}`);
    const other = room.tileById("b").all("player")[0];
    other.props.onReady(fakePlayer());
    room.click("管理");
    await flush();
    const renamed = [pair[0], { ...pair[1], remarks: "乙房" }];
    api.infoList
      .mockResolvedValueOnce({ ...list, data: [renamed[1], renamed[1]] })
      .mockResolvedValueOnce({ ...list, data: renamed })
      .mockResolvedValueOnce({ ...list, data: [...pair].reverse() });
    saveLayout.mockRejectedValueOnce(new Error("保存详情"));
    room.resize(0, "2x1");
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    expect(room.action(`重试播放 ${first}`)).toBe(retry);
    expect(room.hasButton("重试保存")).toBe(true);
    await room.click("重试列表");
    await flush();
    expect(room.action("重试播放 同名")).toBe(retry);
    expect(room.article("乙房").all("player")[0]).toBe(other);
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("管理");
    await flush();
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    expect(room.action(`重试播放 ${first}`)).toBe(retry);
    expect(room.article("第 1 行第 3 列，同名").all("player")[0]).toBe(other);
    retry.props.onClick();
    await flush();
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("重试保存");
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(4);
    expect(api.getStreamUrl.mock.calls).toEqual([["b"], ["a"]]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.calls[1]).toEqual(saveLayout.mock.calls[0]);
    expect(room.loadError()).toBeUndefined();
  });

  it("names the failed danmaku tile and preserves the other subscription", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    createSocket.mockImplementationOnce(createMonitorDanmaSocket);
    const ws = new FakeSocket();
    const sockets = [ws];
    let socketCalls = 0;
    vi.mocked(getMonitorDanmaSocket).mockImplementation(async () => {
      if (socketCalls++ === 0) return ws as unknown as WebSocket;
      const replacement = new FakeSocket();
      replacement.open();
      sockets.push(replacement);
      return replacement as unknown as WebSocket;
    });
    const room = await open();
    const a = danmakuPlayer();
    const b = danmakuPlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    await flush();
    ws.open();
    ws.receive({ type: "error", id: "b", message: "弹幕详情" });
    await flush();
    expect(message.error).toHaveBeenCalledExactlyOnceWith(
      `${second}：弹幕连接失败。可关闭并重新开启播放器弹幕重试`,
    );
    expect(ws.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["a"] });
    ws.receive({ type: "danma", id: "a", message: { type: "comment", text: "正常" } });
    expect(a.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
    b.artplayerPluginDanmuku.option.visible = false;
    b.emit("artplayerPluginDanmuku:hide");
    b.artplayerPluginDanmuku.option.visible = true;
    b.emit("artplayerPluginDanmuku:show");
    await flush();
    const current = sockets.at(-1)!;
    expect(current).not.toBe(ws);
    expect(current.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["a", "b"] });
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    unmount();
    expect(sockets.every((socket) => socket.onmessage === null)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("targets the last of nine ended streams by position before the long room name", async () => {
    const remarks = "长名称".repeat(48);
    const data = Array.from("abcdefghi", (id) => ({ ...pair[0], id, remarks }));
    const room = await open(data);
    for (const tile of room.articles()) {
      const player = fakePlayer();
      tile.all("player")[0].props.onReady(player);
      player.emit("video:ended");
    }
    await flush();
    const buttons = room.board().all("n-button");
    expect(new Set(buttons.map((button) => button.props["aria-label"])).size).toBe(9);
    const last = room.action(`刷新状态 第 3 行第 3 列，${remarks}`);
    const click = last.props.onClick;
    click();
    click();
    await flush();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(10);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(10);
    expect(api.getStreamUrl).toHaveBeenLastCalledWith("i");
    const current = room.tileById("i").all("player")[0];
    current.props.onReady(fakePlayer());
    click();
    await flush();
    expect(room.tileById("i").all("player")[0]).toBe(current);
    const remaining = room.board().all("n-button");
    expect(remaining).toHaveLength(8);
    remaining.forEach((button, i) => expect(button).toBe(buttons[i]));
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("hidden toolbar recovery manager", () => {
  const hidden = {
    manageButtonVisible: false,
    rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
  };
  const entries = (node: Element) =>
    [...node.all("button"), ...node.all("n-button")].filter(
      (button) => (button.props["aria-label"] ?? button.content().trim()) === "管理房间",
    );

  async function openBoard() {
    getLayout.mockResolvedValueOnce(hidden);
    const room = await mount();
    expect(room.hasButton("管理")).toBe(false);
    return room;
  }

  it.each(["offline", "error"])("opens the drawer after two %s results", async (reason) => {
    if (reason === "offline") api.getLiveInfo.mockResolvedValue([{ living: false }]);
    else api.getLiveInfo.mockRejectedValue(new Error("模拟异常"));
    const room = await openBoard();
    await vi.advanceTimersByTimeAsync(5000);
    expect(room.managerOpen()).toBe(false);
    const label = reason === "offline" ? "刷新状态" : "重试播放";
    const buttons = room.board().all("n-button");
    expect(buttons.map((button) => button.props["aria-label"])).toEqual([
      `${label} a`,
      `${label} b`,
    ]);
    const controls = entries(room.board());
    expect(controls).toHaveLength(1);
    const entry = controls[0];
    expect(entry.content()).toContain("管理");
    expect(entry.props.type).toBe("button");
    expect(entry.props["aria-haspopup"]).toBe("dialog");
    expect(entry.props["aria-expanded"]).toBe(false);
    expect(entry.closest("article")).toBe(room.article("a"));
    expect(entry.parent?.props.role).not.toBe("status");
    entry.props.onClick();
    entry.props.onClick();
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(entry.props["aria-expanded"]).toBe(true);
    room.closeManager();
    await flush();
    expect(entry.props["aria-expanded"]).toBe(false);
    expect(entries(room.board())[0]).toBe(entry);
    expect(room.board().all("n-button")[1]).toBe(buttons[1]);
    expect(api.infoList).toHaveBeenCalledOnce();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).not.toHaveBeenCalled();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns focus to the recovery entry after the drawer closes", async () => {
    api.getLiveInfo.mockResolvedValue([{ living: false }]);
    const room = await openBoard();
    await vi.advanceTimersByTimeAsync(5000);
    const entry = entries(room.board())[0];
    entry.props.onClick({ currentTarget: entry });
    await flush();
    room.closeManager();
    await flush();
    expect(entry.focusCalls).toBe(1);
    expect(entry.focused).toBe(true);
  });

  it("removes a failed neighbor without changing playback or toolbar visibility", async () => {
    api.getStreamUrl.mockResolvedValueOnce({ url: "a-1" }).mockRejectedValueOnce(new Error());
    const room = await openBoard();
    const a = room.article("a").all("player")[0];
    a.props.onReady(fakePlayer());
    await flush();
    expect(entries(room.article("a"))).toHaveLength(0);
    expect(entries(room.article("b"))).toHaveLength(1);
    entries(room.article("b"))[0].props.onClick();
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(saveLayout).not.toHaveBeenCalled();
    room.click("移除", 1);
    room.closeManager();
    await flush();
    expect(entries(room.board())).toHaveLength(0);
    expect(room.article("a").all("player")[0]).toBe(a);
    expect(a.moves).toBe(0);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"]]);
    expect(saveLayout).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        manageButtonVisible: false,
        rooms: [expect.objectContaining({ id: "a" })],
      }),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves initial list failure to list retry and adds nothing to a healthy board", async () => {
    api.infoList.mockRejectedValueOnce(new Error());
    const room = await openBoard();
    expect(room.loadError()?.content()).toContain("重试列表");
    expect(entries(room.board())).toHaveLength(0);
    expect(room.managerOpen()).toBe(false);
    room.click("重试列表");
    await flush();
    room.player().onReady(fakePlayer());
    room.player(1).onReady(fakePlayer());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(entries(room.board())).toHaveLength(0);
    expect(room.loadError()).toBeUndefined();
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("transfers one entry across nine failures and ignores stale clicks before paint", async () => {
    const data = Array.from({ length: 9 }, (_, i) => ({
      ...rooms[0],
      id: String(i),
      remarks: "同名".repeat(72),
    }));
    const layout = { ...hidden, rooms: data.map(({ id }) => ({ id, size: "1x1" })) };
    getLayout.mockResolvedValueOnce(layout);
    api.infoList.mockResolvedValueOnce({ data, pagination: { total: 9 } });
    api.getLiveInfo.mockRejectedValue(new Error("模拟诊断"));
    const room = await mount();
    api.getLiveInfo.mockResolvedValue(live);
    const tiles = room.board().all("article");
    const retries = tiles.map((tile) => tile.all("n-button")[0]);
    for (const [index, tile] of tiles.entries()) {
      const controls = entries(room.board());
      expect(controls).toHaveLength(1);
      const entry = controls[0];
      expect(entry.closest("article")).toBe(tile);
      expect(entry.props["aria-label"]).toBe("管理房间");
      expect(entry.content()).not.toMatch(/同名|模拟诊断/);
      const open = entry.props.onClick;
      expect(tile.all("n-button")[0]).toBe(retries[index]);
      retries[index].props.onClick();
      open();
      await flush();
      expect(room.managerOpen()).toBe(false);
      const player = fakePlayer();
      tile.all("player")[0].props.onReady(player);
      player.emit("video:playing");
      await flush();
      expect(tile.moves).toBe(0);
    }
    expect(entries(room.board())).toHaveLength(0);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(18);
    expect(api.getStreamUrl.mock.calls).toEqual(data.map(({ id }) => [id]));
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("respects Ctrl+M without toggling the saved preference on drawer visits", async () => {
    vi.stubGlobal("window", Object.assign(new EventTarget(), { isWeb: true }));
    const toggle = () =>
      window.dispatchEvent(Object.assign(new Event("keydown"), { key: "m", ctrlKey: true }));
    api.getLiveInfo.mockRejectedValue(new Error());
    const room = await mount();
    expect(room.hasButton("管理")).toBe(true);
    expect(entries(room.board())).toHaveLength(0);
    toggle();
    await flush();
    expect(entries(room.board())).toHaveLength(1);
    const old = entries(room.board())[0].props.onClick;
    toggle();
    old();
    await flush();
    expect(entries(room.board())).toHaveLength(0);
    expect(room.managerOpen()).toBe(false);
    toggle();
    await flush();
    old();
    await flush();
    expect(room.managerOpen()).toBe(false);
    entries(room.board())[0].props.onClick();
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(saveLayout.mock.calls.map(([value]) => value.manageButtonVisible)).toEqual([
      false,
      true,
      false,
    ]);
    expect(api.getLiveInfo).toHaveBeenCalledOnce();
    expect(api.getStreamUrl).not.toHaveBeenCalled();
  });

  it.each(["live", "stream"])("keeps the drawer open through a late %s result", async (stage) => {
    const check = deferred<typeof live>();
    const stream = deferred<{ url: string }>();
    if (stage === "live") api.getLiveInfo.mockReturnValueOnce(check.promise);
    else api.getStreamUrl.mockReturnValueOnce(stream.promise);
    const room = await openBoard();
    const b = room.article("b").all("player")[0];
    b.props.onReady(fakePlayer());
    await vi.advanceTimersByTimeAsync(29_999);
    expect(entries(room.board())).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const [entry] = entries(room.board());
    const open = entry.props.onClick;
    open();
    await flush();
    expect(room.managerOpen()).toBe(true);
    if (stage === "live") check.resolve(live);
    else stream.resolve({ url: "late-a" });
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(entries(room.board())).toHaveLength(0);
    room.closeManager();
    const a = room.article("a").all("player")[0];
    await vi.advanceTimersByTimeAsync(30_000);
    open();
    await flush();
    expect(room.managerOpen()).toBe(false);
    expect(entries(room.article("a"))).toHaveLength(1);
    const afterDeadline = entries(room.article("a"))[0].props.onClick;
    a.props.onReady(fakePlayer());
    afterDeadline();
    await flush();
    expect(entries(room.board())).toHaveLength(0);
    expect(room.managerOpen()).toBe(false);
    expect(room.article("a").all("player")[0]).toBe(a);
    expect(room.article("b").all("player")[0]).toBe(b);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires the recovery prompt on pause and playing even within the same player", async () => {
    api.getLiveInfo.mockRejectedValueOnce(new Error());
    const room = await openBoard();
    room.player().onReady(fakePlayer());
    room.click("重试播放");
    await flush();
    const player = fakePlayer();
    room.player().onReady(player);
    await vi.advanceTimersByTimeAsync(30_000);
    const beforePause = entries(room.board())[0].props.onClick;
    player.emit("video:pause");
    await flush();
    expect(entries(room.board())).toHaveLength(0);
    player.emit("video:play");
    await vi.advanceTimersByTimeAsync(30_000);
    beforePause();
    await flush();
    expect(room.managerOpen()).toBe(false);
    const beforePlaying = entries(room.board())[0].props.onClick;
    player.emit("video:playing");
    beforePlaying();
    await flush();
    expect(room.managerOpen()).toBe(false);
    expect(entries(room.board())).toHaveLength(0);
    expect(api.getStreamUrl.mock.calls).toEqual([["b"], ["a"]]);
    expect(vi.getTimerCount()).toBe(0);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("keeps list, save and playback retries independent across drawer visits", async () => {
    api.getLiveInfo.mockRejectedValueOnce(new Error());
    const room = await openBoard();
    const b = room.article("b").all("player")[0];
    b.props.onReady(fakePlayer());
    const retry = room.article("a").all("n-button")[0];
    entries(room.board())[0].props.onClick();
    await flush();
    api.infoList.mockRejectedValueOnce(new Error("模拟列表异常"));
    saveLayout.mockRejectedValueOnce(new Error("模拟保存异常"));
    room.resize(1, "2x2");
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    const notice = room.loadError()!;
    expect(notice.all("n-button").map((button) => button.content().trim())).toEqual([
      "重试列表",
      "重试保存",
    ]);
    expect(notice.content() + room.board().content()).not.toContain("模拟");
    expect(room.article("a").all("n-button")[0]).toBe(retry);
    entries(room.board())[0].props.onClick();
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(room.loadError()).toBeUndefined();
    room.click("重试保存");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.calls[1][0]).toEqual(saveLayout.mock.calls[0][0]);
    expect(api.infoList).toHaveBeenCalledTimes(2);
    room.closeManager();
    await flush();
    expect(room.loadError()?.content()).toContain("重试列表");
    const listRetry = room.loadError()!.all("n-button")[0];
    retry.props.onClick();
    await flush();
    const player = fakePlayer();
    room.player().onReady(player);
    player.emit("video:playing");
    await flush();
    expect(entries(room.board())).toHaveLength(0);
    expect(room.loadError()!.all("n-button")[0]).toBe(listRetry);
    listRetry.props.onClick();
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(room.article("b").all("player")[0]).toBe(b);
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl.mock.calls).toEqual([["b"], ["a"]]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("supports desktop cancel while a save is pending with both bars hidden", async () => {
    const close = vi.fn();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { isWeb: false, close }));
    const saved = { ...hidden, hideTitleBar: true };
    getLayout.mockResolvedValueOnce(saved);
    api.getLiveInfo.mockResolvedValue([{ living: false }]);
    const pending = deferred<void>();
    saveLayout.mockReturnValueOnce(pending.promise);
    const room = await mount();
    try {
      entries(room.board())[0].props.onClick();
      await flush();
      expect(room.managerOpen()).toBe(true);
      room.move(1, "上移");
      await flush();
      const closing = room.click("关闭监控室窗口");
      await flush();
      room.closeManager();
      await flush();
      expect(room.loadError()?.content()).toContain("取消关窗");
      entries(room.board())[0].props.onClick();
      await flush();
      expect(room.managerOpen()).toBe(true);
      expect(room.loadError()).toBeUndefined();
      room.click("取消关窗");
      await closing;
      pending.resolve();
      await flush();
      expect(close).not.toHaveBeenCalled();
      expect(room.hasButton("取消关窗")).toBe(false);
      expect(saveLayout).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          manageButtonVisible: false,
          hideTitleBar: true,
          rooms: [expect.objectContaining({ id: "b" }), expect.objectContaining({ id: "a" })],
        }),
      );
      expect(api.getStreamUrl).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
      await flush();
    }
  });

  it("retires the entry after clearing the board and re-adding the same room", async () => {
    const saved = { ...layout, manageButtonVisible: false };
    getLayout.mockResolvedValueOnce(saved);
    const room = await mount();
    const first = fakePlayer();
    room.player().onReady(first);
    first.emit("video:ended");
    await flush();
    const old = entries(room.board())[0].props.onClick;
    old();
    await flush();
    expect(room.managerOpen()).toBe(true);
    room.click("移除");
    room.closeManager();
    await flush();
    expect(room.board().all("article")).toHaveLength(0);
    expect(entries(room.board())).toHaveLength(1);
    expect(room.board().all("button")).toHaveLength(0);
    room.click("管理房间");
    await flush();
    api.getLiveInfo.mockRejectedValueOnce(new Error());
    room.click("添加");
    room.closeManager();
    await flush();
    old();
    await flush();
    expect(room.managerOpen()).toBe(false);
    expect(entries(room.board())).toHaveLength(1);
    expect(room.article("a").content()).toContain("播放失败");
    const current = entries(room.board())[0].props.onClick;
    current();
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
  });

  it("retains a neighbor's subscription through drawer edits, retries and unmount", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    createSocket.mockImplementationOnce(createMonitorDanmaSocket);
    const ws = new FakeSocket();
    vi.mocked(getMonitorDanmaSocket).mockResolvedValueOnce(ws as unknown as WebSocket);
    const room = await openBoard();
    const a = danmakuPlayer();
    const b = danmakuPlayer();
    const neighbor = room.article("b").all("player")[0];
    room.player().onReady(a);
    neighbor.props.onReady(b);
    await flush();
    ws.open();
    room.player().onError();
    await flush();
    expect(ws.sentFrames.at(-1)).toEqual({ type: "set_rooms", ids: ["b"] });
    const entry = entries(room.article("a"))[0];
    entry.props.onClick();
    await flush();
    room.resize(0, "2x2");
    room.move(1, "上移");
    room.closeManager();
    await flush();
    expect(entries(room.board())[0]).toBe(entry);
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(neighbor.moves).toBe(0);
    expect(ws.sentFrames).toHaveLength(2);
    ws.receive({ type: "danma", id: "b", message: { type: "comment", text: "正常" } });
    expect(b.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
    const pending = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(pending.promise);
    room.click("重试播放");
    await vi.advanceTimersByTimeAsync(30_000);
    const open = entries(room.board())[0].props.onClick;
    const retry = room.article("a").all("n-button")[0].props.onClick;
    expect(room.managerOpen()).toBe(false);
    unmount();
    open();
    retry();
    pending.resolve(live);
    await flush();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(ws.readyState).toBe(3);
    expect(ws.onmessage).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("empty board and offline rooms", () => {
  it("preserves the saved room when the first page is empty despite a positive total", async () => {
    api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 2 } });
    const room = await mount();
    expect.soft(saveLayout).not.toHaveBeenCalled();
    expect.soft(room.managerOpen()).toBe(false);
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    expect(room.loadError()?.content()).toContain("房间列表不完整");
    room.click("重试列表");
    await flush();
    expect(room.player().option.url).toBe("a-1");
    expect(api.getLiveInfo).toHaveBeenCalledExactlyOnceWith(["a"], true);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("keeps a playing room when the last page is unexpectedly empty", async () => {
    const room = await mount();
    const player = room.player();
    room.click("管理");
    await flush();
    const firstPage = Array.from({ length: 100 }, (_, i) => ({ ...rooms[1], id: `room-${i}` }));
    api.infoList
      .mockResolvedValueOnce({ data: firstPage, pagination: { total: 101 } })
      .mockResolvedValueOnce({ data: [], pagination: { total: 101 } });
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect.soft(saveLayout).not.toHaveBeenCalled();
    expect.soft(room.player()).toBe(player);
    expect(room.loadError()?.content()).toContain("房间列表不完整");
    room.click("重试列表");
    await flush();
    expect(room.player()).toBe(player);
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("still clears a missing room on a confirmed empty list", async () => {
    api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
    const room = await mount();
    expect(room.loadError()).toBeUndefined();
    expect(room.managerOpen()).toBe(true);
    expect(saveLayout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rooms: [] }));
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    expect(api.getStreamUrl).not.toHaveBeenCalled();
  });

  it("distinguishes a genuinely empty list from loading, failure and no selection", async () => {
    getLayout.mockResolvedValueOnce({ rooms: [] });
    const pending = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(pending.promise);
    const room = await mount();
    expect(room.board().content()).toContain("正在加载");
    expect(room.board().all("n-button")).toHaveLength(0);
    pending.reject(new Error("list failed"));
    await flush();
    expect(room.board().content()).not.toContain("正在加载");
    expect(room.board().all("n-button")).toHaveLength(0);
    api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
    room.click("重试列表");
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(room.board().content()).toContain("房间列表为空");
    expect(room.board().all("span")[0].props.role).toBe("status");
    room.board().all("n-button")[0].props.onClick();
    await flush();
    expect(room.managerOpen()).toBe(true);
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    expect(room.board().content()).toContain("尚未添加直播间");
    expect(saveLayout).not.toHaveBeenCalled();
    expect(api.getLiveInfo).not.toHaveBeenCalled();
  });

  it("lets a user reopen the picker from an empty board with the toolbar hidden", async () => {
    const empty = { manageButtonVisible: false, rooms: [] };
    getLayout.mockResolvedValueOnce(empty);
    const room = await mount();
    expect(room.managerOpen()).toBe(true);
    room.closeManager();
    await vi.advanceTimersByTimeAsync(5000);
    expect(room.hasButton("管理")).toBe(false);
    expect(room.managerOpen()).toBe(false);
    expect(room.board().content()).toContain("尚未添加直播间");
    expect(room.board().all("n-button")[0].content().trim()).toBe("管理房间");
    room.board().all("n-button")[0].props.onClick();
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(saveLayout).not.toHaveBeenCalled();
    room.click("添加");
    room.closeManager();
    await flush();
    expect(room.board().content()).not.toContain("尚未添加直播间");
    expect(room.player().option.url).toBe("a-1");
    expect(saveLayout).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        manageButtonVisible: false,
        rooms: [expect.objectContaining({ id: "a" })],
      }),
    );
  });

  it("returns focus to the empty-board manager entry", async () => {
    const empty = { manageButtonVisible: false, rooms: [] } as typeof layout;
    getLayout.mockResolvedValueOnce(empty);
    api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
    const room = await mount();
    room.closeManager();
    await flush();
    const trigger = room.board().all("n-button")[0];
    trigger.props.onClick({ currentTarget: trigger });
    await flush();
    room.closeManager();
    await flush();
    expect(trigger.focusCalls).toBe(1);
    expect(trigger.focused).toBe(true);
  });

  it("can recheck a named offline tile without a toolbar or a request for its stream", async () => {
    const hidden = {
      manageButtonVisible: false,
      rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
    };
    getLayout.mockResolvedValueOnce(hidden);
    const data = [{ ...rooms[0], remarks: "甲房" }, rooms[1]];
    api.infoList.mockResolvedValueOnce({ ...list, data });
    api.getLiveInfo.mockResolvedValueOnce([{ living: false }]);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(5000);
    const tile = room.article("甲房");
    const other = room.article("b").all("player")[0];
    expect(room.hasButton("管理")).toBe(false);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl.mock.calls).toEqual([["b"]]);
    expect.soft(tile.content()).toContain("甲房");
    expect(tile.content()).toContain("未开播");
    expect(tile.all("n-button")).toHaveLength(1);
    const check = tile.all("n-button")[0];
    expect(check.props["aria-label"]).toBe("刷新状态 甲房");
    const pending = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(pending.promise);
    const click = check.props.onClick;
    click();
    click();
    await flush();
    expect(tile.content()).toContain("正在检查");
    expect(tile.all("n-button")).toHaveLength(0);
    expect(api.getLiveInfo.mock.calls).toEqual([
      [["a"], true],
      [["b"], true],
      [["a"], true],
    ]);
    pending.resolve([{ living: false }]);
    await flush();
    click();
    await flush();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl.mock.calls).toEqual([["b"]]);
    tile.all("n-button")[0].props.onClick();
    await flush();
    expect(tile.all("player")[0].props.option.url).toBe("a-1");
    expect(room.article("b").all("player")[0]).toBe(other);
    expect(api.getStreamUrl.mock.calls).toEqual([["b"], ["a"]]);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("retires an ended stream and its danmaku without declaring the room offline", async () => {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const other = room.article("b").all("player")[0];
    const a = danmakuPlayer();
    const { onReady, onError } = room.player();
    onReady(a);
    room.player(1).onReady(danmakuPlayer());
    await flush();
    expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
    a.emit("video:ended");
    await flush();
    expect.soft(socket.setRooms).toHaveBeenLastCalledWith(["b"]);
    expect.soft(room.article("a").all("player")).toHaveLength(0);
    expect(room.tile()).toContain("直播流已结束");
    expect(room.tile()).not.toContain("未开播");
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    api.getLiveInfo.mockResolvedValueOnce([{ living: false }]);
    room.click("刷新状态");
    await flush();
    expect(room.tile()).toContain("未开播");
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"]]);
    room.click("刷新状态");
    await flush();
    room.player().onReady(danmakuPlayer());
    onError();
    a.emit("video:ended");
    await flush();
    expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
    expect(room.player().option.url).toBe("a-1");
    expect(room.article("b").all("player")[0]).toBe(other);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("closes the last danmaku connection if the retried stream ends before playing", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    createSocket.mockImplementationOnce(createMonitorDanmaSocket);
    const ws = new FakeSocket();
    const connect = vi
      .mocked(getMonitorDanmaSocket)
      .mockResolvedValueOnce(ws as unknown as WebSocket);
    api.getLiveInfo.mockRejectedValueOnce(new Error("Network Error"));
    const room = await mount();
    room.click("重试播放");
    await flush();
    const a = danmakuPlayer();
    const { onReady, onError } = room.player();
    onReady(a);
    await flush();
    ws.open();
    expect(ws.sentFrames).toEqual([{ type: "set_rooms", ids: ["a"] }]);
    a.emit("video:ended");
    a.emit("video:playing");
    a.volume = 0.1;
    a.emit("video:volumechange");
    a.controls.refreshStream.click();
    onError();
    await vi.advanceTimersByTimeAsync(5000);
    expect(room.tile()).toContain("a：直播流已结束");
    expect(ws.readyState).toBe(3);
    expect(connect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(message.info).not.toHaveBeenCalled();
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("ignores the old check and its offline result after re-adding a room", async () => {
    const room = await mount();
    const a = fakePlayer();
    room.player().onReady(a);
    a.emit("video:ended");
    await flush();
    const check = room.article("a").all("n-button")[0].props.onClick;
    const pending = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(pending.promise);
    check();
    await flush();
    room.click("管理");
    await flush();
    room.click("移除");
    room.closeManager();
    await flush();
    expect(room.board().content()).toContain("尚未添加直播间");
    room.click("管理房间");
    await flush();
    room.click("添加");
    room.closeManager();
    await flush();
    const current = room.player();
    current.onReady(fakePlayer());
    pending.resolve([{ living: false }]);
    check();
    a.emit("video:ended");
    await flush();
    expect(room.player()).toBe(current);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(saveLayout).toHaveBeenCalledTimes(2);
  });
});

describe("player failure isolation", () => {
  type Player = ReturnType<typeof danmakuPlayer>;

  // Exercise Vue's mounted hook and ready event dispatch, including failures before error is wired.
  async function mountPlayers(start: (player: Player) => void | Promise<void>, toolbar = true) {
    const saved = {
      manageButtonVisible: toolbar,
      rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
    };
    getLayout.mockResolvedValueOnce(saved);
    const errors = vi.fn();
    const destroyed = vi.fn();
    const player = vue.defineComponent({
      props: ["option", "plugins", "isLive"],
      emits: ["ready", "error"],
      setup(props, { emit }) {
        const instance = danmakuPlayer();
        const url = props.option.url;
        vue.onMounted(async () => {
          if (url === "a-1") await start(instance);
          emit("ready", instance);
        });
        vue.onBeforeUnmount(() => {
          instance.isDestroy = true;
          destroyed(url);
        });
        return () => vue.h("player", { instance, option: props.option });
      },
    });
    const room = await mount(player, page, (error) => errors(error));
    return { ...room, errors, destroyed };
  }

  describe("stalled playback recovery", () => {
    it.each(["absent", "throwing"])(
      "keeps an in-tile retry with %s controls and the toolbar hidden",
      async (mode) => {
        let attempts = 0;
        const room = await mountPlayers((player) => {
          if (++attempts === 1) throw new Error("initial mount failure");
          if (mode === "absent") Reflect.deleteProperty(player, "controls");
          else {
            player.controls.update = () => {
              throw new Error("control unavailable");
            };
          }
        }, false);
        const tile = room.article("a");
        const other = room.article("b").all("player")[0];
        expect(room.hasButton("管理")).toBe(false);
        expect(tile.content()).toContain("播放失败");
        room.click("重试播放");
        await flush();
        const waiting = tile.all("player")[0];
        const a: Player = waiting.props.instance;
        expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
        await vi.advanceTimersByTimeAsync(29_999);
        expect(tile.all("n-button")).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1);
        const atDeadline = tile.all("n-button").length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
        expect(tile.all("player")[0]).toBe(waiting);
        expect(room.article("b").all("n-button")).toHaveLength(0);
        expect(message.info).toHaveBeenCalledTimes(1); // Hidden toolbar only.
        expect([atDeadline, tile.all("n-button").length]).toEqual([1, 1]);
        const retry = tile.all("n-button")[0];
        expect(retry.props["aria-label"]).toBe("重试播放 a");
        expect(tile.all("span")[0].props.role).toBe("status");
        expect(tile.content()).toContain("a：播放恢复较慢，可继续等待或重试");
        const { onMessage } = createSocket.mock.calls[0][0];
        await onMessage("b", { type: "comment", text: "neighbor" });
        expect(other.props.instance.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
        retry.props.onClick();
        retry.props.onClick();
        await flush();
        expect(a.isDestroy).toBe(true);
        expect(room.destroyed.mock.calls).toEqual([["a-1"], ["a-1"]]);
        expect(room.article("b").all("player")[0]).toBe(other);
        const next: Player = tile.all("player")[0].props.instance;
        expect(next).not.toBe(a);
        a.emit("video:playing");
        a.emit("video:pause");
        await vi.advanceTimersByTimeAsync(30_000);
        expect(tile.all("n-button")).toHaveLength(1);
        expect(message.info).toHaveBeenCalledTimes(1);
        next.emit("video:playing");
        next.emit("video:playing");
        await flush();
        expect(tile.all("n-button")).toHaveLength(0);
        expect(message.info).toHaveBeenCalledTimes(2);
        expect(message.info).toHaveBeenLastCalledWith("a：播放已恢复");
        expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"], ["a"]]);
        expect(room.errors).not.toHaveBeenCalled();
        expect(saveLayout).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });

  describe("stalled player startup", () => {
    it("keeps both tiles mounted and accepts late ready with the toolbar hidden", async () => {
      const gate = deferred<void>();
      const room = await mountPlayers(() => gate.promise, false);
      const tile = room.article("a");
      const original = tile.all("player")[0];
      const neighbor = room.article("b").all("player")[0];
      expect(room.hasButton("管理")).toBe(false);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(tile.all("n-button")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      const atDeadline = tile.all("n-button").length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(room.destroyed).not.toHaveBeenCalled();
      expect(tile.all("player")[0]).toBe(original);
      expect(socket.setRooms).toHaveBeenLastCalledWith(["b"]);
      expect(room.article("b").all("n-button")).toHaveLength(0);
      expect([atDeadline, tile.all("n-button").length]).toEqual([1, 1]);
      const retry = tile.all("n-button")[0];
      expect(retry.props["aria-label"]).toBe("重试播放 a");
      expect(tile.all("span")[0].props.role).toBe("status");
      expect(retry.parent?.props.class).toBe("monitor-room__tile-actions");
      expect(retry.parent?.parent?.props.class).toContain("monitor-room__startup");
      expect(tile.content()).toContain("a：播放器启动较慢，可继续等待");
      const { onMessage } = createSocket.mock.calls[0][0];
      await onMessage("b", { type: "comment", text: "neighbor" });
      expect(neighbor.props.instance.artplayerPluginDanmuku.emit).toHaveBeenCalledOnce();
      expect(original.props.instance.artplayerPluginDanmuku.emit).not.toHaveBeenCalled();
      gate.resolve();
      await flush();
      retry.props.onClick();
      await flush();
      expect(tile.all("n-button")).toHaveLength(0);
      expect(tile.all("player")[0]).toBe(original);
      expect(room.article("b").all("player")[0]).toBe(neighbor);
      expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
      expect(saveLayout).not.toHaveBeenCalled();
      expect(room.errors).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["resolve", "reject"])(
      "retries A once and ignores late %s on the same URL",
      async (outcome) => {
        const gate = deferred<void>();
        const room = await mountPlayers(vi.fn().mockImplementationOnce(() => gate.promise), false);
        const tile = room.article("a");
        const old = tile.all("player")[0].props.instance;
        const neighbor = room.article("b").all("player")[0];
        await vi.advanceTimersByTimeAsync(30_000);
        expect(tile.all("n-button")).toHaveLength(1);
        const retry = tile.all("n-button")[0].props.onClick;
        retry();
        retry();
        await flush();
        expect(old.isDestroy).toBe(true);
        expect(room.destroyed.mock.calls).toEqual([["a-1"]]);
        const current = tile.all("player")[0];
        expect(current.props.instance).not.toBe(old);
        if (outcome === "resolve") gate.resolve();
        else gate.reject(new Error("retired player"));
        retry();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(tile.all("player")[0]).toBe(current);
        expect(tile.all("n-button")).toHaveLength(0);
        expect(room.article("b").all("player")[0]).toBe(neighbor);
        expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
        expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
        expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
        expect(room.errors).not.toHaveBeenCalled();
        expect(saveLayout).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it("isolates retry, late ready and error across three stalled tiles on a full grid", async () => {
      const data = Array.from("abcdefghi", (id) => ({ id, channelId: id, providerId: "fixture" }));
      api.infoList.mockResolvedValueOnce({ data, pagination: { total: data.length } });
      getLayout.mockResolvedValueOnce({ rooms: data.map(({ id }) => ({ id, size: "1x1" })) });
      const room = await mount();
      const [a, b, c, ...healthy] = room.board().all("article");
      const neighbors = healthy.map((tile) => tile.all("player")[0]);
      for (const node of neighbors) node.props.onReady(fakePlayer());
      expect(vi.getTimerCount()).toBe(3);
      await vi.advanceTimersByTimeAsync(30_000);
      const retry = [a, b, c].map((tile) => tile.all("n-button")[0].props.onClick);
      expect(vi.getTimerCount()).toBe(0);
      const oldA = a.all("player")[0].props;
      const lateB = b.all("player")[0];
      const failedC = c.all("player")[0].props;
      retry[0]();
      lateB.props.onReady(fakePlayer());
      failedC.onError();
      // Old actions can arrive before Vue replaces the rendered buttons.
      retry.forEach((click) => click());
      await flush();
      expect(api.getStreamUrl).toHaveBeenCalledTimes(10);
      expect(b.all("player")[0]).toBe(lateB);
      expect(b.all("n-button")).toHaveLength(0);
      expect(c.content()).toContain("播放失败");
      expect(c.content()).not.toContain("启动较慢");
      expect(c.all("player")).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(1);
      c.all("n-button")[0].props.onClick();
      await flush();
      const currentC = fakePlayer();
      c.all("player")[0].props.onReady(currentC);
      oldA.onReady(fakePlayer());
      failedC.onError();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(a.content()).toContain("播放器启动较慢");
      expect(c.content()).toContain("播放恢复较慢");
      expect(room.board().all("n-button")).toHaveLength(2);
      expect(message.info).not.toHaveBeenCalled();
      currentC.emit("video:playing");
      await flush();
      expect(c.all("n-button")).toHaveLength(0);
      expect(room.board().all("n-button")).toHaveLength(1);
      expect(message.info).toHaveBeenCalledExactlyOnceWith("c：播放已恢复");
      healthy.forEach((tile, i) => expect(tile.all("player")[0]).toBe(neighbors[i]));
      const lastRetry = a.all("n-button")[0].props.onClick;
      unmount();
      lastRetry();
      await flush();
      expect(api.getStreamUrl.mock.calls.slice(9)).toEqual([["a"], ["c"]]);
      expect(api.getLiveInfo).toHaveBeenCalledTimes(11);
      expect(saveLayout).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("starts a fresh deadline after a slow lookup and ignores a retired ready", async () => {
      const stream = deferred<{ url: string }>();
      api.getStreamUrl.mockReturnValueOnce(stream.promise);
      const room = await mount();
      await vi.advanceTimersByTimeAsync(30_000);
      const lookupRetry = room.article("a").all("n-button")[0].props.onClick;
      stream.resolve({ url: "a-1" });
      await flush();
      const old = room.player();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(room.hasButton("重试播放")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      lookupRetry();
      await flush();
      expect(api.getLiveInfo).toHaveBeenCalledOnce();
      expect(room.hasButton("重试播放")).toBe(true);
      room.click("刷新");
      await flush();
      old.onReady(fakePlayer());
      old.onError();
      room.player().onReady({ ...fakePlayer(), isDestroy: true });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(room.hasButton("重试播放")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(room.tile()).toContain("播放器启动较慢");
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["remove", "prune", "unmount"])("retires the startup timer on %s", async (action) => {
      const room = await mount();
      const old = room.player();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(vi.getTimerCount()).toBe(1);
      if (action === "unmount") unmount();
      else if (action === "remove") room.click("移除");
      else {
        api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
        await room.click("刷新列表");
      }
      expect(vi.getTimerCount()).toBe(0);
      const stale = fakePlayer();
      old.onReady(stale);
      old.onError();
      await vi.advanceTimersByTimeAsync(1);
      expect(stale.on).not.toHaveBeenCalled();
      expect(api.getStreamUrl).toHaveBeenCalledOnce();
      expect(saveLayout).toHaveBeenCalledTimes(action === "unmount" ? 0 : 1);
    });

    it.each(["ready", "error"])("retires the timer on %s just before the hint", async (event) => {
      const room = await mount();
      await vi.advanceTimersByTimeAsync(29_999);
      if (event === "ready") room.player().onReady(fakePlayer());
      else room.player().onError();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(room.tile()).not.toContain("播放器启动较慢");
      expect(room.hasButton("重试播放")).toBe(event === "error");
      expect(api.getStreamUrl).toHaveBeenCalledOnce();
      expect(saveLayout).not.toHaveBeenCalled();
    });
  });

  it.each(["mount", "audio"])("offers an isolated retry on %s failure", async (stage) => {
    const fail = () => {
      throw new Error("fixture player failure");
    };
    const room = await mountPlayers((player) => {
      if (stage === "mount") fail();
      Object.defineProperty(player, "volume", { set: fail });
    }, false);
    await vi.advanceTimersByTimeAsync(5000);
    const a = room.article("a");
    const b = room.article("b").all("player")[0];
    expect(room.hasButton("管理")).toBe(false);
    expect(b.props.option.url).toBe("b-1");
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(room.errors).not.toHaveBeenCalled();
    expect(a.all("player")).toHaveLength(0);
    expect(a.content()).toContain("a：播放失败");
    expect(a.all("n-button")).toHaveLength(1);
    expect(a.all("n-button")[0].props["aria-label"]).toBe("重试播放 a");
    expect(room.destroyed.mock.calls).toEqual([["a-1"]]);
    expect(socket.setRooms).toHaveBeenLastCalledWith(["b"]);
    api.getStreamUrl.mockResolvedValueOnce({ url: "a-recovered" });
    const retry = a.all("n-button")[0].props.onClick;
    retry();
    retry();
    await flush();
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    expect(api.getLiveInfo).toHaveBeenLastCalledWith(["a"], true);
    expect(room.article("b").all("player")[0]).toBe(b);
    expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
    const current = a.all("player")[0].props;
    expect(current.option.url).toBe("a-recovered");
    expect(message.info).not.toHaveBeenCalledWith("a：播放已恢复");
    message.info.mockClear();
    current.instance.emit("video:playing");
    current.instance.emit("video:playing");
    expect(message.info.mock.calls).toEqual([["a：播放已恢复"]]);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it.each(["refresh", "remove"])("ignores a late mount failure after same-URL %s", async (action) => {
    const pending = deferred<void>();
    const room = await mountPlayers(vi.fn().mockImplementationOnce(() => pending.promise));
    const old = room.player().instance;
    room.click("管理");
    await flush();
    if (action === "refresh") room.click("刷新");
    else {
      room.click("移除");
      await flush();
      room.click("添加");
    }
    await flush();
    const current = room.article("a").all("player")[0];
    expect(current.props.option.url).toBe("a-1");
    expect(current.props.instance).not.toBe(old);
    expect(old.isDestroy).toBe(true);
    const writes = saveLayout.mock.calls.length;
    pending.reject(new Error("retired player"));
    await flush();
    expect(room.errors).not.toHaveBeenCalled();
    expect(room.hasButton("重试播放")).toBe(false);
    expect(saveLayout).toHaveBeenCalledTimes(writes);
    expect(room.article("a").all("player")[0]).toBe(current);
    expect(room.article("b").all("player")[0].props.option.url).toBe("b-1");
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
  });

  it("leaves a late rejection to Vue once the entire page is gone", async () => {
    const pending = deferred<void>();
    const room = await mountPlayers(() => pending.promise);
    unmount();
    const failure = new Error("after page unmount");
    pending.reject(failure);
    await flush();
    expect(room.errors).toHaveBeenCalledExactlyOnceWith(failure);
    expect(room.destroyed).toHaveBeenCalledTimes(2);
    expect(message.info).not.toHaveBeenCalled();
    expect(message.error).not.toHaveBeenCalled();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves failures in other UI components to Vue", async () => {
    const failure = new Error("drawer fixture");
    const drawer = {
      mounted() {
        throw failure;
      },
      render: () => vue.h("n-drawer"),
    };
    const resolver = vi
      .spyOn(modules.vue as typeof vue, "resolveComponent")
      .mockImplementation((name) => (name === "n-drawer" ? drawer : name));
    try {
      const room = await mountPlayers(() => {});
      expect(room.errors).toHaveBeenCalledExactlyOnceWith(failure);
      expect(room.hasButton("重试播放")).toBe(false);
      expect(room.destroyed).not.toHaveBeenCalled();
      expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
    } finally {
      resolver.mockRestore();
    }
  });

  it("keeps the stream and audio when the danmaku plugin lacks its settings", async () => {
    const room = await mountPlayers((player) => {
      Reflect.deleteProperty(player.artplayerPluginDanmuku, "option");
    });
    expect(room.errors).not.toHaveBeenCalled();
    expect(room.hasButton("重试播放")).toBe(false);
    expect(room.destroyed).not.toHaveBeenCalled();
    const a = room.article("a").all("player")[0].props.instance;
    expect(a.muted).toBe(true);
    expect(a.volume).toBe(0.7);
    a.emit("artplayerPluginDanmuku:show");
    await flush();
    expect(socket.setRooms).toHaveBeenLastCalledWith(["b"]);
    a.artplayerPluginDanmuku.option = { visible: true };
    a.emit("artplayerPluginDanmuku:config");
    await flush();
    expect(socket.setRooms).toHaveBeenLastCalledWith(["a", "b"]);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
  });

  it("drops comments if plugin settings disappear during a reload and resumes on return", async () => {
    const room = await mountPlayers(() => {});
    const a: Player = room.player().instance;
    const plugin = a.artplayerPluginDanmuku;
    const { onMessage } = createSocket.mock.calls[0][0];
    const comment = () => onMessage("a", { type: "comment", text: "fixture" });
    for (let i = 0; i < 200; i++) {
      await comment();
      vi.advanceTimersByTime(250);
    }
    const clearing = deferred<void>();
    plugin.load.mockReturnValueOnce(clearing.promise);
    const inFlight = comment();
    Reflect.deleteProperty(plugin, "option");
    clearing.resolve();
    await inFlight;
    vi.advanceTimersByTime(250);
    await comment();
    expect(plugin.emit).toHaveBeenCalledTimes(200);
    plugin.option = { visible: true };
    await comment();
    expect(plugin.emit).toHaveBeenCalledTimes(201);
    expect(room.destroyed).not.toHaveBeenCalled();
  });

  it.each(["absent", "throwing"])("degrades with %s refresh controls", async (mode) => {
    const room = await mountPlayers((player) => {
      if (mode === "absent") Reflect.deleteProperty(player, "controls");
      else {
        player.controls.update = () => {
          throw new Error("control unavailable");
        };
      }
    });
    const a = room.article("a").all("player")[0]?.props.instance;
    expect({
      escaped: room.errors.mock.calls.length,
      muted: a?.muted,
      volume: a?.volume,
      subscribed: socket.setRooms.mock.lastCall?.[0],
    }).toEqual({ escaped: 0, muted: true, volume: 0.7, subscribed: ["a", "b"] });
    expect(saveLayout).not.toHaveBeenCalled();
    expect(room.hasButton("重试播放")).toBe(false);
    a.muted = false;
    a.emit("video:volumechange");
    await flush();
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(saveLayout.mock.calls[0][0].rooms[0].muted).toBe(false);
    room.click("管理");
    await flush();
    api.getStreamUrl.mockResolvedValueOnce({ url: "a-new" });
    room.click("刷新");
    await flush();
    expect(room.player().option.url).toBe("a-new");
    expect(room.destroyed.mock.calls).toEqual([["a-1"]]);
  });
});

describe("network interruption and recovery", () => {
  function hideToolbar() {
    const hidden = {
      manageButtonVisible: false,
      rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
    };
    getLayout.mockResolvedValueOnce(hidden);
  }

  describe("room error privacy", () => {
    it("keeps concurrent failures and independent retries bound to the correct room", async () => {
      getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
      const held = deferred<typeof live>();
      api.getLiveInfo.mockReturnValueOnce(held.promise);
      api.getStreamUrl.mockRejectedValueOnce(new Error("模拟取流详情"));
      const room = await mount();
      const a = room.article("a");
      const b = room.article("b");
      expect(a.content()).toContain("正在检查");
      const retryB = b.all("n-button")[0];
      expect(retryB.props["aria-label"]).toBe("重试播放 b");
      held.reject(new Error("模拟查播详情"));
      await flush();
      expect(a.all("span")[0].content()).toBe("a：播放失败，无法查询直播状态");
      expect(b.all("span")[0].content()).toBe("b：无法获取直播流");
      expect(b.all("n-button")[0]).toBe(retryB);
      const retryA = a.all("n-button")[0];
      retryB.props.onClick();
      await flush();
      const neighbor = b.all("player")[0];
      const player = fakePlayer();
      neighbor.props.onReady(player);
      player.emit("video:playing");
      room.click("管理");
      await flush();
      const sound = room.manager().all("n-button").filter((button) => button.content() === "开声");
      expect(sound[0].props.disabled).toBe(true);
      expect(sound[1].props.disabled).toBe(false);
      sound[0].props.onClick();
      sound[1].props.onClick();
      await flush();
      expect(player.muted).toBe(false);
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(saveLayout.mock.calls[0][0].rooms).toMatchObject([
        { id: "a", muted: true },
        { id: "b", muted: false },
      ]);
      room.closeManager();
      await flush();
      expect(a.all("n-button")[0]).toBe(retryA);
      retryA.props.onClick();
      await flush();
      const current = fakePlayer();
      a.all("player")[0].props.onReady(current);
      current.emit("video:playing");
      retryB.props.onClick();
      await flush();
      expect(message.info.mock.calls).toEqual([["b：播放已恢复"], ["a：播放已恢复"]]);
      expect(api.getStreamUrl.mock.calls).toEqual([["b"], ["b"], ["a"]]);
      expect(b.all("player")[0]).toBe(neighbor);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("ignores stale actions and never retries long failures automatically", async () => {
      hideToolbar();
      const room = await mount();
      const tile = room.article("a");
      const neighbor = room.article("b").all("player")[0];
      const first = fakePlayer();
      room.player().onReady(first);
      neighbor.props.onReady(fakePlayer());
      let retry = first.controls.refreshStream.click;
      const detail = new Error("模拟长诊断".repeat(512));
      for (let i = 0; i < 12; i++) {
        if (i % 2) api.getStreamUrl.mockRejectedValueOnce(detail);
        else api.getLiveInfo.mockRejectedValueOnce(detail);
        retry();
        await flush();
        retry();
        await vi.advanceTimersByTimeAsync(90_000);
        const status = tile.all("span")[0];
        expect(status.content().length).toBeLessThan(32);
        expect(status.content()).toBe(i % 2 ? "a：无法获取直播流" : "a：播放失败，无法查询直播状态");
        expect(tile.all("n-button")).toHaveLength(1);
        retry = tile.all("n-button")[0].props.onClick;
        expect(api.getLiveInfo).toHaveBeenCalledTimes(i + 3);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(room.article("b").all("player")[0]).toBe(neighbor);
      expect(message.error).not.toHaveBeenCalled();
      expect(api.getStreamUrl).toHaveBeenCalledTimes(8);
      unmount();
      retry();
      await flush();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(14);
      expect(socket.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      [new TypeError("  Failed to fetch  "), "网络请求失败，请检查网络连接"],
      [new Error("Network Error\n"), "网络请求失败，请检查网络连接"],
      [new Error("Network Error 附加详情"), "播放失败，无法查询直播状态"],
      [new Error("无法获取直播流"), "播放失败，无法查询直播状态"],
      [new Error(), "播放失败，无法查询直播状态"],
      [{ message: "模拟详情" }, "播放失败，无法查询直播状态"],
      ["模拟详情", "播放失败，无法查询直播状态"],
    ] as const)("only maps known network errors to network advice (case %#)", async (reason, hint) => {
      api.getLiveInfo.mockRejectedValueOnce(reason);
      const room = await mount();
      expect(room.article("a").all("span")[0].content()).toBe("a：" + hint);
      expect(room.hasButton("重试播放")).toBe(true);
      expect(api.getStreamUrl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not run a diagnostic getter to build a room notice", async () => {
      const read = vi.fn(() => "模拟详情");
      const failure = Object.defineProperty(new Error(), "message", { get: read });
      api.getStreamUrl.mockRejectedValueOnce(failure);
      const room = await mount();
      expect(read).not.toHaveBeenCalled();
      expect(room.tile()).toContain("无法获取直播流");
      expect(room.hasButton("重试播放")).toBe(true);
    });

    it.each([
      ["live", "播放失败，无法查询直播状态"],
      ["stream", "无法获取直播流"],
    ])("replaces %s details and recovers just the named tile", async (stage, hint) => {
      hideToolbar();
      const error = new Error("内部诊断内容\n仅供测试");
      if (stage === "live") api.getLiveInfo.mockRejectedValueOnce(error);
      else api.getStreamUrl.mockRejectedValueOnce(error);
      const room = await mount();
      const tile = room.article("a");
      const neighbor = room.article("b").all("player")[0];
      neighbor.props.onReady(fakePlayer());
      const status = tile.all("span")[0];
      const retry = tile.all("n-button")[0];
      expect(status.props).toMatchObject({ role: "status", title: "a" });
      expect(status.content()).toBe("a：" + hint);
      expect(retry.props["aria-label"]).toBe("重试播放 a");
      expect(room.hasButton("管理")).toBe(false);
      expect(room.manager().content()).not.toContain("内部诊断");
      expect(room.loadError()).toBeUndefined();
      expect(message.error).not.toHaveBeenCalled();
      expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 1 : 2);
      retry.props.onClick();
      retry.props.onClick();
      await flush();
      const a = fakePlayer();
      tile.all("player")[0].props.onReady(a);
      a.emit("video:playing");
      await flush();
      expect(tile.all("n-button")).toHaveLength(0);
      expect(room.article("b").all("player")[0]).toBe(neighbor);
      expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 2 : 3);
      expect(saveLayout).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it.each(["live", "stream", "player"])("offers a tile retry on %s failure", async (stage) => {
    hideToolbar();
    if (stage === "live") api.getLiveInfo.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    if (stage === "stream") api.getStreamUrl.mockRejectedValueOnce(new Error("Network Error"));
    const room = await mount();
    if (stage === "player") room.player().onError();
    await vi.advanceTimersByTimeAsync(5000);
    expect(room.hasButton("管理")).toBe(false);
    const failed = room.article("a");
    const other = room.article("b").all("player")[0];
    expect(failed.all("player")).toHaveLength(0);
    expect(other.props.option.url).toBe("b-1");
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(failed.content()).toContain(stage === "player" ? "a：播放失败" : "a：网络请求失败");
    expect(failed.all("span")[0].props.role).toBe("status");
    expect(failed.content()).toContain("重试播放");
    const retry = failed.all("n-button")[0];
    expect(retry.props["aria-label"]).toBe("重试播放 a");
    api.getStreamUrl.mockResolvedValueOnce({ url: "a-recovered" });
    retry.props.onClick();
    await flush();
    expect(failed.all("player")[0].props.option.url).toBe("a-recovered");
    expect(failed.all("n-button")).toHaveLength(0);
    expect(room.article("b").all("player")[0]).toBe(other);
    expect(api.getLiveInfo.mock.calls).toEqual([
      [["a"], true],
      [["b"], true],
      [["a"], true],
    ]);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("keeps an initial list failure actionable even without an error message", async () => {
    hideToolbar();
    api.infoList.mockRejectedValueOnce(new Error());
    const room = await mount();
    await vi.advanceTimersByTimeAsync(5000);
    expect(room.hasButton("管理")).toBe(false);
    expect(room.player()).toBeUndefined();
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    expect(room.hasButton("重试列表")).toBe(true);
    expect(room.loadError()?.content()).toContain("加载房间列表失败");
    expect(room.loadError()?.props.role).toBe("status");
    room.click("重试列表");
    await flush();
    expect(room.hasButton("重试列表")).toBe(false);
    expect(room.player().option.url).toBe("a-1");
    expect(room.player(1).option.url).toBe("b-1");
    expect(api.infoList).toHaveBeenCalledTimes(2);
  });

  describe("stalled playback recovery", () => {
    async function retryRoom() {
      api.getLiveInfo.mockRejectedValueOnce(new Error("Network Error"));
      const room = await mount();
      room.click("重试播放");
      await flush();
      return { room, tile: room.article("a"), current: fakePlayer() };
    }

    it("gives recovery a full wait after late ready and retires the startup button", async () => {
      const { room, tile, current } = await retryRoom();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tile.content()).toContain("播放器启动较慢");
      const startup = tile.all("n-button")[0].props.onClick;
      room.player().onReady(current);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(tile.all("n-button")).toHaveLength(0);
      current.emit("video:play");
      current.emit("video:waiting");
      current.emit("video:canplay");
      await vi.advanceTimersByTimeAsync(1);
      expect(tile.content()).toContain("播放恢复较慢");
      const retry = tile.all("n-button")[0].props.onClick;
      startup();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
      expect(message.info).not.toHaveBeenCalled();
      current.emit("video:playing");
      retry();
      await flush();
      expect(api.getStreamUrl).toHaveBeenCalledOnce();
      expect(tile.all("n-button")).toHaveLength(0);
      expect(message.info).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("suspends hints on pause and invalidates a prior hint across resume", async () => {
      const { room, tile, current } = await retryRoom();
      room.player().onReady(current);
      await vi.advanceTimersByTimeAsync(29_999);
      current.emit("video:pause");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tile.all("n-button")).toHaveLength(0);
      current.emit("video:play");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(tile.all("n-button")).toHaveLength(0);
      current.emit("video:play");
      await vi.advanceTimersByTimeAsync(1);
      expect(tile.all("n-button")).toHaveLength(1);
      const beforePause = tile.all("n-button")[0].props.onClick;
      current.emit("video:pause");
      await flush();
      expect(tile.all("n-button")).toHaveLength(0);
      current.emit("video:play");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tile.all("n-button")).toHaveLength(1);
      beforePause();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
      expect(message.info).not.toHaveBeenCalled();
      room.click("重试播放");
      await flush();
      room.player().onReady(fakePlayer());
      current.emit("video:pause");
      current.emit("video:play");
      current.emit("video:playing");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(tile.content()).toContain("播放恢复较慢");
      expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
      expect(saveLayout).not.toHaveBeenCalled();
      expect(message.info).not.toHaveBeenCalled();
    });

    it.each(["ended", "error", "remove", "prune", "unmount"])(
      "retires the recovery timer and late player events on %s",
      async (action) => {
        const { room, current } = await retryRoom();
        room.player().onReady(current);
        await vi.advanceTimersByTimeAsync(29_999);
        expect(vi.getTimerCount()).toBe(1);
        if (action === "unmount") unmount();
        else if (action === "remove") room.click("移除");
        else if (action === "prune") {
          api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
          await room.click("刷新列表");
        } else if (action === "error") room.player().onError();
        else current.emit("video:ended");
        expect(vi.getTimerCount()).toBe(0);
        current.emit("video:play");
        expect(vi.getTimerCount()).toBe(0);
        current.emit("video:playing");
        current.controls.refreshStream.click();
        await vi.advanceTimersByTimeAsync(30_000);
        if (action === "ended") expect(room.tile()).toContain("直播流已结束");
        if (action === "error") expect(room.tile()).toContain("播放失败");
        expect(room.player()).toBeUndefined();
        expect(message.info).not.toHaveBeenCalled();
        expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
        expect(saveLayout).toHaveBeenCalledTimes(["remove", "prune"].includes(action) ? 1 : 0);
      },
    );

    it("keeps audio usable and invalidates the hint on player refresh and unmount", async () => {
      const { room, tile, current } = await retryRoom();
      room.player().onReady(current);
      await vi.advanceTimersByTimeAsync(30_000);
      const retry = tile.all("n-button")[0].props.onClick;
      room.click("管理");
      await flush();
      const sound = room.manager().all("n-button").find((b) => b.props["aria-label"] === "开声 a")!;
      expect(sound.props).toMatchObject({ disabled: false, loading: false });
      sound.props.onClick();
      await flush();
      expect(current.muted).toBe(false);
      expect(saveLayout).toHaveBeenCalledOnce();
      room.closeManager();
      current.controls.refreshStream.click();
      retry();
      await flush();
      const next = fakePlayer();
      room.player().onReady(next);
      expect(next.muted).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      const lastRetry = tile.all("n-button")[0].props.onClick;
      unmount();
      lastRetry();
      next.emit("video:play");
      next.emit("video:playing");
      await flush();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(message.info).not.toHaveBeenCalled();
      expect(socket.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not rearm after brief buffering followed by actual playback", async () => {
      const { room, tile, current } = await retryRoom();
      room.player().onReady(current);
      current.emit("video:waiting");
      await vi.advanceTimersByTimeAsync(29_999);
      current.emit("video:playing");
      current.emit("video:pause");
      current.emit("video:play");
      current.emit("video:waiting");
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tile.all("n-button")).toHaveLength(0);
      expect(message.info).toHaveBeenCalledOnce();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    });

    it.each(["ready", "deadline"])("avoids a hint when already playing at %s", async (when) => {
      const { room, tile, current } = await retryRoom();
      const active = { ...current, playing: when === "ready" };
      room.player().onReady(active);
      await vi.advanceTimersByTimeAsync(29_999);
      active.playing = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(tile.all("n-button")).toHaveLength(0);
      expect(message.info).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      // If playing preceded registration, a later pause or refresh is ordinary playback.
      active.playing = false;
      active.emit("video:pause");
      active.emit("video:play");
      await vi.advanceTimersByTimeAsync(30_000);
      expect.soft(tile.all("n-button")).toHaveLength(0);
      room.click("刷新");
      await flush();
      const refreshed = fakePlayer();
      room.player().onReady(refreshed);
      refreshed.emit("video:playing");
      expect(message.info).not.toHaveBeenCalled();
    });
  });

  it("announces recovery once only after the current player actually starts playing", async () => {
    const room = await mount();
    const first = fakePlayer();
    room.player().onReady(first);
    first.emit("video:playing");
    room.player().onError();
    await flush();
    api.getStreamUrl.mockRejectedValueOnce(new Error("Network Error"));
    await room.click("刷新");
    await flush();
    expect(room.player()).toBeUndefined();
    await room.click("刷新");
    await flush();
    const replaced = fakePlayer();
    room.player().onReady(replaced);
    await room.click("刷新");
    await flush();
    const current = fakePlayer();
    room.player().onReady(current);
    first.emit("video:playing");
    replaced.emit("video:playing");
    expect(message.info).not.toHaveBeenCalled();
    current.emit("video:playing");
    current.emit("video:playing");
    expect(message.info.mock.calls.map(([text]) => text)).toEqual(["a：播放已恢复"]);
  });

  it("keeps a slow retry single and rejects clicks from an earlier interruption", async () => {
    api.getLiveInfo.mockRejectedValueOnce(new Error("Network Error"));
    const room = await mount();
    const pending = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(pending.promise);
    const retry = room.article("a").all("n-button")[0].props.onClick;
    retry();
    retry();
    await flush();
    expect(room.tile()).toContain("正在检查");
    expect(room.tile()).not.toContain("网络请求失败");
    expect(room.hasButton("重试播放")).toBe(false);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    pending.reject(new Error("Failed to fetch"));
    await flush();
    retry();
    await flush();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(room.tile()).toContain("网络请求失败");
    room.click("重试播放");
    await flush();
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(message.info).not.toHaveBeenCalled();
    const player = fakePlayer();
    room.player().onReady(player);
    player.emit("video:playing");
    expect(message.info).toHaveBeenCalledOnce();
  });

  it.each(["live", "stream"])("offers recovery while the %s retry is stalled", async (stage) => {
    hideToolbar();
    const room = await mount();
    const tile = room.article("a");
    const neighbor = room.article("b").all("player")[0];
    room.player().onError();
    await flush();
    const held = deferred<void>();
    if (stage === "live") api.getLiveInfo.mockReturnValueOnce(held.promise.then(() => live));
    else api.getStreamUrl.mockReturnValueOnce(held.promise.then(() => ({ url: "old" })));
    room.click("重试播放");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(tile.all("n-button")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    const atDeadline = tile.all("n-button").length;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(room.hasButton("管理")).toBe(false);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
    expect([atDeadline, tile.all("n-button").length]).toEqual([1, 1]);
    expect(tile.content()).toContain("继续等待");
    const retry = tile.all("n-button")[0];
    expect(retry.props["aria-label"]).toBe("重试播放 a");
    retry.props.onClick();
    retry.props.onClick();
    await flush();
    const current = fakePlayer();
    room.player().onReady(current);
    held.resolve();
    await flush();
    expect(room.player().option.url).toBe("a-1");
    expect(api.getLiveInfo).toHaveBeenCalledTimes(4);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 3 : 4);
    expect(message.info).toHaveBeenCalledOnce(); // Hidden toolbar notice only.
    current.emit("video:playing");
    current.emit("video:playing");
    expect(message.info).toHaveBeenLastCalledWith("a：播放已恢复");
    expect(message.info).toHaveBeenCalledTimes(2);
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["resolve", "reject", "offline"])("lets a stalled lookup finish (%s)", async (outcome) => {
    const held = deferred<{ url: string }>();
    if (outcome === "offline") {
      api.getLiveInfo.mockReturnValueOnce(held.promise.then(() => [{ living: false }]));
    } else {
      api.getStreamUrl.mockReturnValueOnce(held.promise);
    }
    const room = await mount();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(room.hasButton("重试播放")).toBe(true);
    const retry = room.article("a").all("n-button")[0].props.onClick;
    if (outcome === "reject") held.reject(new Error("Network Error"));
    else held.resolve({ url: "slow" });
    await flush();
    retry();
    await flush();
    if (outcome === "resolve") {
      expect(room.player().option.url).toBe("slow");
      room.player().onReady(fakePlayer());
      expect(room.hasButton("重试播放")).toBe(false);
    } else if (outcome === "offline") {
      expect(room.tile()).toContain("未开播");
      expect(room.hasButton("刷新状态")).toBe(true);
    } else {
      expect(room.tile()).toContain("网络请求失败");
      expect(room.hasButton("重试播放")).toBe(true);
    }
    expect(api.getLiveInfo).toHaveBeenCalledOnce();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(outcome === "offline" ? 0 : 1);
    expect(message.info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("retiring room lookups", () => {
    function holdLookup(stage: string, url = "stale") {
      const held = deferred<void>();
      if (stage === "live") api.getLiveInfo.mockReturnValueOnce(held.promise.then(() => live));
      else api.getStreamUrl.mockReturnValueOnce(held.promise.then(() => ({ url })));
      return held;
    }

    it.each(["live", "stream"])("ends the %s wait only when the user retries", async (stage) => {
      const room = await mount();
      const held = holdLookup(stage);
      const finished = vi.fn();
      room.click("刷新").then(finished);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(room.hasButton("重试播放")).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const retry = room.article("a").all("n-button")[0];
      expect(retry.props["aria-label"]).toBe("重试播放 a");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(finished).not.toHaveBeenCalled();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(2);

      const current = holdLookup("stream", "replacement");
      retry.props.onClick();
      retry.props.onClick();
      await flush();
      expect(finished).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
      held.resolve();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(room.tile()).toContain("正在检查");
      await vi.advanceTimersByTimeAsync(1);
      expect(room.hasButton("重试播放")).toBe(true);
      current.resolve();
      await flush();
      expect(room.player().option.url).toBe("replacement");
      room.player().onReady(fakePlayer());
      expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 2 : 3);
      expect(finished).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(saveLayout).not.toHaveBeenCalled();
    });

    it.each([
      ["remove", "live"],
      ["remove", "stream"],
      ["prune", "live"],
      ["prune", "stream"],
    ])("on %s ends only A's %s wait and allows re-adding A", async (action, stage) => {
      getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
      const room = await mount();
      const retired = holdLookup(stage);
      const doneA = vi.fn();
      room.click("刷新").then(doneA);
      await flush();
      const neighbor = holdLookup("stream", "current-b");
      const doneB = vi.fn();
      room.click("刷新", 1).then(doneB);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(vi.getTimerCount()).toBe(2);
      if (action === "remove") room.click("移除");
      else {
        api.infoList.mockResolvedValueOnce({ data: [rooms[1]], pagination: { total: 1 } });
        await room.click("刷新列表");
      }
      await flush();
      expect(doneA).toHaveBeenCalledOnce();
      expect(doneB).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(room.article("b").all("n-button")[0].props["aria-label"]).toBe("重试播放 b");

      if (action === "prune") await room.click("刷新列表");
      await flush();
      room.click("添加");
      await flush();
      const replacement = room.article("a").all("player")[0];
      replacement.props.onReady(fakePlayer());
      if (action === "prune") retired.reject(new Error("old lookup"));
      else retired.resolve();
      await flush();
      expect(doneB).not.toHaveBeenCalled();
      neighbor.resolve();
      await flush();
      expect(doneB).toHaveBeenCalledOnce();
      expect(room.article("a").all("player")[0]).toBe(replacement);
      expect(replacement.props.option.url).toBe("a-1");
      const playerB = room.article("b").all("player")[0];
      expect(playerB.props.option.url).toBe("current-b");
      playerB.props.onReady(fakePlayer());
      expect(api.getLiveInfo).toHaveBeenCalledTimes(5);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 4 : 5);
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(message.error).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("keeps one refresh active and B's sound control usable through outages", async () => {
      getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
      const room = await mount();
      const b = fakePlayer();
      const neighbor = room.article("b").all("player")[0];
      neighbor.props.onReady(b);
      room.click("管理");
      await flush();
      const held: Array<ReturnType<typeof holdLookup>> = [];
      const finished = vi.fn();
      for (let i = 0; i < 24; i++) {
        held.push(holdLookup(i % 2 ? "stream" : "live"));
        room.click("刷新").then(finished);
        await flush();
        expect(finished).toHaveBeenCalledTimes(i);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(room.article("a").content()).toContain("请求较慢");
        expect(room.article("b").all("player")[0]).toBe(neighbor);
      }
      const sounds = room.manager().all("n-button").filter((el) => el.content().trim() === "开声");
      expect(sounds[0].props.disabled).toBe(true);
      expect(sounds[1].props.disabled).toBe(false);
      sounds[1].props.onClick();
      await room.click("刷新");
      await flush();
      expect(finished).toHaveBeenCalledTimes(24);
      const latest = room.article("a").all("player")[0];
      latest.props.onReady(fakePlayer());
      held.reverse().forEach((request, i) => {
        if (i % 4 < 2) request.reject(new Error("late failure"));
        else request.resolve();
      });
      await flush();
      expect(room.article("a").all("player")[0]).toBe(latest);
      expect(room.article("b").all("player")[0]).toBe(neighbor);
      expect(b.muted).toBe(false);
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(api.getLiveInfo).toHaveBeenCalledTimes(27);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(15);
      expect(message.error).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("ignores a completed check if a new refresh wins before the continuation", async () => {
      const room = await mount();
      const check = deferred<typeof live>();
      api.getLiveInfo.mockReturnValueOnce(check.promise);
      const previous = room.click("刷新");
      check.resolve(live);
      const next = holdLookup("live");
      const finished = vi.fn();
      room.click("刷新").then(finished);
      await previous;
      await flush();
      expect(api.getStreamUrl).toHaveBeenCalledOnce();
      expect(finished).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      await flush();
      expect(finished).toHaveBeenCalledOnce();
      next.resolve();
      await flush();
      expect(api.getStreamUrl).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(["live", "stream"])("ends the %s wait before a late failure on exit", async (stage) => {
      const room = await mount();
      const held = holdLookup(stage);
      const finished = vi.fn();
      room.click("刷新").then(finished);
      await vi.advanceTimersByTimeAsync(29_999);
      unmount();
      await flush();
      expect(finished).toHaveBeenCalledOnce();
      expect(socket.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      held.reject(new Error("late failure"));
      await flush();
      expect(finished).toHaveBeenCalledOnce();
      expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 1 : 2);
      expect(message.error).not.toHaveBeenCalled();
      expect(saveLayout).not.toHaveBeenCalled();
    });
  });

  it("times a stalled lookup across both stages from the latest refresh", async () => {
    const room = await mount();
    const old = deferred<typeof live>();
    const check = deferred<typeof live>();
    const stream = deferred<{ url: string }>();
    api.getLiveInfo.mockReturnValueOnce(old.promise).mockReturnValueOnce(check.promise);
    api.getStreamUrl.mockReturnValueOnce(stream.promise);
    room.click("刷新");
    await vi.advanceTimersByTimeAsync(20_000);
    room.click("刷新");
    expect(vi.getTimerCount()).toBe(1);
    old.resolve(live);
    await vi.advanceTimersByTimeAsync(20_000);
    check.resolve(live);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(room.hasButton("重试播放")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(room.hasButton("重试播放")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    stream.resolve({ url: "current" });
    await flush();
    expect(room.player().option.url).toBe("current");
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
  });

  it.each(["remove", "prune", "unmount"])("clears a stalled lookup timer on %s", async (action) => {
    const held = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(held.promise);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    if (action === "unmount") unmount();
    else if (action === "remove") room.click("移除");
    else {
      api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
      await room.click("刷新列表");
    }
    expect(vi.getTimerCount()).toBe(0);
    held.resolve(live);
    await vi.advanceTimersByTimeAsync(1);
    expect(api.getStreamUrl).not.toHaveBeenCalled();
    expect(message.error).not.toHaveBeenCalled();
  });

  it.each([1, 3])("recovers %i stalled tiles across repeated outages", async (count) => {
    const data = Array.from("abcdefghi", (id) => ({ id, channelId: id, providerId: "fixture" }));
    api.infoList.mockResolvedValueOnce({ data, pagination: { total: data.length } });
    getLayout.mockResolvedValueOnce({ rooms: data.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const affected = room.board().all("article").slice(0, count);
    const healthy = data.slice(count).map(({ id }) => room.article(id).all("player")[0]);
    for (const node of healthy) node.props.onReady(fakePlayer());
    const retry = () => {
      for (const tile of affected) tile.all("n-button")[0].props.onClick();
    };
    const rounds = 24;
    let expectedStreams = data.length;
    for (let i = 0; i < rounds; i++) {
      const held = deferred<void>();
      const blockLive = i % 2 === 1;
      for (const tile of affected) {
        tile.all("player")[0].props.onError();
        if (blockLive) api.getLiveInfo.mockReturnValueOnce(held.promise.then(() => live));
        else api.getStreamUrl.mockReturnValueOnce(held.promise.then(() => ({ url: "old" })));
      }
      await flush();
      retry();
      await flush();
      expect(vi.getTimerCount()).toBe(count);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(affected.every((tile) => tile.content().includes("继续等待"))).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      retry();
      await flush();
      // Exercise both late outcomes at each stage of the lookup.
      if (i % 4 < 2) held.resolve();
      else held.reject(new Error("late failure"));
      await flush();
      for (const tile of affected) {
        const current = fakePlayer();
        const player = tile.all("player")[0].props;
        expect(player.option.url).toBe(tile.getAttribute("data-room-id") + "-1");
        player.onReady(current);
        current.emit("video:playing");
        current.emit("video:playing");
      }
      healthy.forEach((node, j) => expect(room.player(j + count)).toBe(node.props));
      expect(message.info).toHaveBeenCalledTimes(count * (i + 1));
      expect(api.getLiveInfo).toHaveBeenCalledTimes(9 + 2 * count * (i + 1));
      expectedStreams += count * (blockLive ? 1 : 2);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(expectedStreams);
      expect(vi.getTimerCount()).toBe(0);
      expect(message.error).not.toHaveBeenCalled();
      expect(saveLayout).not.toHaveBeenCalled();
    }
  });

  it.each(["remove", "unmount"])("ignores a delayed recovery after %s", async (action) => {
    const room = await mount();
    room.player().onError();
    await flush();
    const retry = room.article("a").all("n-button")[0].props.onClick;
    retry();
    await flush();
    const player = fakePlayer();
    room.player().onReady(player);
    if (action === "remove") {
      room.click("移除");
      await flush();
      room.click("添加");
      await flush();
      const replacement = fakePlayer();
      room.player().onReady(replacement);
      replacement.emit("video:playing");
    } else {
      unmount();
    }
    player.emit("video:playing");
    retry();
    await flush();
    expect(message.info).not.toHaveBeenCalled();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(action === "remove" ? 3 : 2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps list retry separate from playback retry during a second disruption", async () => {
    const room = await mount();
    room.click("管理");
    await flush();
    api.infoList.mockRejectedValueOnce(new Error("   "));
    await room.click("刷新列表");
    room.closeManager();
    room.player().onError();
    await flush();
    expect(room.loadError()?.content()).toContain("加载房间列表失败");
    expect(room.hasButton("重试播放")).toBe(true);
    room.click("重试列表");
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(room.hasButton("重试播放")).toBe(true);
    expect(api.getLiveInfo).toHaveBeenCalledOnce();
    room.click("重试播放");
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(room.player().option.url).toBe("a-1");
  });

  it("does not report playback recovery for a normal refresh or a room going offline", async () => {
    const room = await mount();
    await room.click("刷新");
    await flush();
    const healthy = fakePlayer();
    room.player().onReady(healthy);
    healthy.emit("video:playing");
    room.player().onError();
    await flush();
    api.getLiveInfo.mockResolvedValueOnce([{ living: false }]);
    await room.click("刷新");
    await flush();
    expect(room.tile()).toContain("未开播");
    expect(room.hasButton("重试播放")).toBe(false);
    await room.click("刷新");
    await flush();
    const next = fakePlayer();
    room.player().onReady(next);
    next.emit("video:playing");
    expect(message.info).not.toHaveBeenCalled();
  });
});

describe("independent list and save retries", () => {
  async function failBoth(first: "list" | "save", keepOpen = false) {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const a = fakePlayer();
    const b = fakePlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    room.click("管理");
    await flush();
    const read = deferred<typeof list>();
    const write = deferred<void>();
    api.infoList.mockReturnValueOnce(read.promise);
    saveLayout.mockReturnValueOnce(write.promise);
    room.resize(0, "2x2");
    room.click("刷新列表");
    if (!keepOpen) room.closeManager();
    await flush();
    const failList = () => read.reject(new Error("internal list detail"));
    const failSave = () => write.reject(new Error("internal save detail"));
    if (first === "list") failList();
    else failSave();
    await flush();
    if (first === "list") failSave();
    else failList();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(saveLayout).toHaveBeenCalledOnce();
    return { room, a, b };
  }

  it("keeps list and save retries independent of player self-destruction", async () => {
    const { room, a } = await failBoth("save", true);
    const neighbor = room.article("b").all("player")[0];
    const manager = room.manager();
    a.emit("destroy");
    await flush();
    const retry = room.article("a").all("n-button")[0].props.onClick;
    expect(manager.content()).not.toContain("internal");
    const stream = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(stream.promise);
    room.click("刷新");
    retry();
    await flush();
    expect(manager.content()).toContain("加载房间列表失败");
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("刷新列表");
    await flush();
    expect(manager.content()).not.toContain("加载房间列表失败");
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("重试保存");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.calls[1]).toEqual(saveLayout.mock.calls[0]);
    expect(room.hasButton("重试保存")).toBe(false);
    stream.resolve({ url: "a-2" });
    await flush();
    const next = fakePlayer();
    room.player().onReady(next);
    next.emit("video:playing");
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    expect(room.player().option.url).toBe("a-2");
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("room error privacy preserves list and save actions while replacing a slow stream", async () => {
    const { room, a } = await failBoth("list");
    const neighbor = room.article("b").all("player")[0];
    const notice = room.loadError()!;
    const [retryList, retrySave] = notice.all("n-button");
    const held = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(held.promise);
    a.controls.refreshStream.click();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(room.hasButton("重试播放")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const slow = room.article("a").all("n-button")[0];
    api.getLiveInfo.mockRejectedValueOnce(new Error("internal live detail"));
    slow.props.onClick();
    await flush();
    held.reject(new Error("internal late stream detail"));
    slow.props.onClick();
    await flush();
    expect(room.article("a").all("span")[0].content()).toBe("a：播放失败，无法查询直播状态");
    expect(room.board().content() + notice.content()).not.toContain("internal");
    expect(notice.all("n-button")[0]).toBe(retryList);
    expect(notice.all("n-button")[1]).toBe(retrySave);
    retrySave.props.onClick();
    await flush();
    expect(room.hasButton("重试保存")).toBe(false);
    expect(room.hasButton("重试播放")).toBe(true);
    room.click("重试播放");
    await flush();
    const next = fakePlayer();
    room.player().onReady(next);
    next.emit("video:playing");
    await flush();
    expect(room.loadError()!.all("n-button")[0]).toBe(retryList);
    retryList.props.onClick();
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(5);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"], ["a"]]);
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(message.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["list", "save"] as const)("can save first when %s failed first", async (first) => {
    const { room } = await failBoth(first);
    const notice = room.loadError()!;
    expect(notice.props.role).toBe("status");
    expect(notice.all("n-button").map((node) => node.content().trim())).toEqual([
      "重试列表",
      "重试保存",
    ]);
    expect(notice.content()).toContain("加载房间列表失败");
    expect(notice.content()).toContain("保存监控室配置失败");
    expect(notice.content()).not.toContain("internal");
    const listButton = notice.all("n-button")[0];
    room.click("重试保存");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.calls[1][0]).toEqual(saveLayout.mock.calls[0][0]);
    expect(saveLayout.mock.calls[1][0].rooms[0].size).toBe("2x2");
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(room.loadError()!.all("n-button")).toHaveLength(1);
    expect(room.loadError()!.all("n-button")[0]).toBe(listButton);
    expect(room.loadError()?.content()).not.toContain("保存");
    room.click("重试列表");
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("offers one web save action inside the open manager without desktop instructions", async () => {
    const { room } = await failBoth("list", true);
    const retry = room.manager().all("n-button").find((node) => node.content() === "重试保存");
    expect(retry?.parent?.props.role).toBe("status");
    expect(retry!.parent!.content()).not.toContain("关闭窗口");
    expect(retry!.parent!.content()).not.toContain("internal");
    expect(room.loadError()?.content() ?? "").not.toContain("重试保存");
    retry!.props.onClick();
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(room.managerOpen()).toBe(true);
    expect(room.hasButton("重试保存")).toBe(false);
    expect(room.hasButton("刷新列表")).toBe(true);
  });

  it("shows both failures in the active surface and can refresh from the drawer", async () => {
    const { room } = await failBoth("list", true);
    const notices = () =>
      room.manager().all("div").filter((node) => node.props.role === "status");
    expect(notices().map((node) => node.content())).toEqual([
      expect.stringContaining("保存监控室配置失败"),
      expect.stringContaining("加载房间列表失败"),
    ]);
    expect(room.loadError()).toBeUndefined();
    room.closeManager();
    await flush();
    expect(notices()).toHaveLength(0);
    expect(room.loadError()!.all("n-button")).toHaveLength(2);
    room.click("管理");
    await flush();
    const refresh = () =>
      room.manager().all("n-button").find((node) => node.content().trim() === "刷新列表")!;
    const stale = refresh().props.onClick;
    api.infoList.mockRejectedValueOnce(new Error("Network Error"));
    stale();
    await flush();
    expect(room.manager().content()).toContain("网络请求失败");
    stale();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    refresh().props.onClick();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(4);
    expect(notices()).toHaveLength(1);
    expect(notices()[0].content()).toContain("重试保存");
    expect(saveLayout).toHaveBeenCalledOnce();
    room.closeManager();
    await flush();
    expect(room.loadError()!.all("n-button")).toHaveLength(1);
    room.click("重试保存");
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
  });

  it("keeps saving available through repeated list failures and a playback interruption", async () => {
    const { room } = await failBoth("save");
    const neighbor = room.article("b").all("player")[0];
    room.player().onError();
    await flush();
    for (let i = 0; i < 3; i++) {
      api.infoList.mockRejectedValueOnce(new Error("Network Error"));
      const retry = room.loadError()!.all("n-button")[0].props.onClick;
      retry();
      retry();
      await flush();
      expect(api.infoList).toHaveBeenCalledTimes(3 + i);
      expect(saveLayout).toHaveBeenCalledOnce();
    }
    expect(room.loadError()?.content()).toContain("网络请求失败");
    expect(room.article("a").all("n-button")[0].props["aria-label"]).toBe("重试播放 a");
    room.click("重试播放");
    await flush();
    const recovered = fakePlayer();
    room.player().onReady(recovered);
    expect(vi.getTimerCount()).toBe(1);
    recovered.emit("video:playing");
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("重试保存");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(room.hasButton("重试列表")).toBe(true);
    expect(api.infoList).toHaveBeenCalledTimes(5);
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps interface diagnostics out of the public status area on both failures", async () => {
    const { room } = await failBoth("list");
    expect.soft(room.loadError()?.content()).not.toContain("internal");
    room.loadError()!.all("n-button")[0].props.onClick();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect.soft(room.loadError()?.content()).not.toContain("internal");
    expect(room.loadError()?.content()).toContain("保存监控室配置失败");
    expect(message.error).not.toHaveBeenCalled();
  });

  it("keeps the save button live when a list retry stalls and is replaced", async () => {
    const { room, b } = await failBoth("list");
    const stalled = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(stalled.promise);
    const button = room.loadError()!.all("n-button")[1];
    room.click("重试列表");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(room.hasButton("重试列表")).toBe(false);
    expect(room.loadError()!.all("n-button")[0]).toBe(button);
    b.volume = 0.45;
    b.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(1);
    expect(room.loadError()?.content()).toContain("列表加载较慢");
    expect(room.loadError()!.all("n-button")[0]).toBe(button);
    await vi.advanceTimersByTimeAsync(248);
    expect(saveLayout).toHaveBeenCalledOnce();
    button.props.onClick();
    button.props.onClick();
    await vi.advanceTimersByTimeAsync(1);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "a", size: "2x2" },
      { id: "b", volume: 0.45 },
    ]);
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(room.hasButton("重试列表")).toBe(true);
    room.click("重试列表");
    await flush();
    stalled.resolve({ data: [], pagination: { total: 0 } });
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(api.infoList).toHaveBeenCalledTimes(4);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(room.board().all("article")).toHaveLength(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("saves only the confirmed survivors after a concurrent retry prunes a room", async () => {
    const { room, a } = await failBoth("save");
    const neighbor = room.article("b").all("player")[0];
    const write = deferred<void>();
    saveLayout.mockReturnValueOnce(write.promise);
    api.infoList.mockResolvedValueOnce({ data: [rooms[1]], pagination: { total: 1 } });
    const [read, save] = room.loadError()!.all("n-button").map((node) => node.props.onClick);
    save();
    read();
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(room.board().all("article")).toHaveLength(1);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.lastCall?.[0].rooms).toHaveLength(2);
    a.controls.refreshStream.click();
    a.emit("video:volumechange");
    save();
    read();
    write.reject(new Error("superseded"));
    await vi.advanceTimersByTimeAsync(250);
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(saveLayout).toHaveBeenCalledTimes(3);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "b" }]);
    expect(room.loadError()).toBeUndefined();
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["success", "failure"])("retires both retries before late %s on reopen", async (outcome) => {
    const { room } = await failBoth("list");
    const read = deferred<typeof list>();
    const write = deferred<void>();
    api.infoList.mockReturnValueOnce(read.promise);
    saveLayout.mockReturnValueOnce(write.promise);
    const [retryList, retrySave] = room.loadError()!.all("n-button").map((node) => node.props.onClick);
    retryList();
    retrySave();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(socket.close).toHaveBeenCalledOnce();
    api.infoList.mockRejectedValueOnce(new Error("new list failure"));
    const current = await mount();
    expect(getLayout).toHaveBeenCalledOnce();
    expect(current.hasButton("重试列表")).toBe(true);
    if (outcome === "success") {
      read.resolve({ data: [], pagination: { total: 0 } });
      write.resolve();
    } else {
      read.reject(new Error("old list failure"));
      write.reject(new Error("save failure"));
    }
    await flush();
    retryList();
    retrySave();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(api.infoList).toHaveBeenCalledTimes(4);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(current.hasButton("重试保存")).toBe(outcome === "failure");
    if (outcome === "failure") {
      current.click("重试保存");
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(3);
      expect(saveLayout.mock.calls[2][0]).toEqual(saveLayout.mock.calls[1][0]);
    }
    current.click("重试列表");
    await flush();
    expect(current.loadError()).toBeUndefined();
    expect(current.article("a").props.style.gridColumn).toContain("span 2");
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"], ["b"]]);
    expect(message.error).not.toHaveBeenCalled();
    unmount();
    expect(socket.close).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["list", "save"])("ignores an old %s action after the same failure recurs", async (kind) => {
    const room = await mount();
    room.click("管理");
    await flush();
    const target = kind === "list" ? api.infoList : saveLayout;
    const initial = target.mock.calls.length;
    const error = new Error("repeat");
    target.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
    if (kind === "list") room.click("刷新列表");
    else room.resize(0, "2x2");
    room.closeManager();
    await flush();
    const stale = room.loadError()!.all("n-button")[0].props.onClick;
    stale();
    await flush();
    const current = room.loadError()!.all("n-button")[0].props.onClick;
    stale();
    await flush();
    expect(target).toHaveBeenCalledTimes(initial + 2);
    current();
    current();
    await flush();
    expect(target).toHaveBeenCalledTimes(initial + 3);
    expect(room.loadError()).toBeUndefined();
  });
});

describe("manual retry priority", () => {
  it("never turns a repeated list retry into a layout write", async () => {
    const room = await mount();
    room.click("管理");
    await flush();
    saveLayout.mockRejectedValueOnce(new Error("save failed"));
    room.resize(0, "2x2");
    await flush();
    api.infoList.mockRejectedValueOnce(new Error("list failed"));
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    const pending = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(pending.promise);
    expect(room.loadError()?.content()).toContain("加载房间列表失败");
    const retry = room.loadError()!.all("n-button")[0].props.onClick;
    retry();
    retry();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect.soft(saveLayout).toHaveBeenCalledOnce();
    pending.resolve(list);
    await flush();
    expect(room.loadError()?.content()).toContain("保存监控室配置失败");
    room.click("重试保存");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
  });

  it("keeps only one manual save retry while its write is pending", async () => {
    const room = await mount();
    room.click("管理");
    await flush();
    const pending = deferred<void>();
    saveLayout.mockRejectedValueOnce(new Error("save failed")).mockReturnValueOnce(pending.promise);
    room.resize(0, "2x2");
    room.closeManager();
    await flush();
    const retry = room.loadError()!.all("n-button")[0].props.onClick;
    retry();
    await flush();
    expect.soft(room.hasButton("重试保存")).toBe(false);
    retry();
    retry();
    pending.resolve();
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(room.loadError()).toBeUndefined();
  });
});

describe("stalled initial layout", () => {
  it("lets a manual retry win when the old layout resolves in the same turn", async () => {
    const old = deferred<typeof layout>();
    const next = { rooms: [{ id: "b", size: "1x1" as const }] };
    getLayout.mockReturnValueOnce(old.promise).mockResolvedValueOnce(next);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    const retry = room.loadError()!.all("n-button")[0].props.onClick;
    old.resolve(layout);
    retry();
    await flush();
    expect(getLayout).toHaveBeenCalledTimes(2);
    expect(room.player().option.url).toBe("b-1");
    expect(room.player(1)).toBeUndefined();
  });

  it.each(["resolve", "reject"])(
    "keeps the new room and audio when an old layout finishes late (%s)",
    async (outcome) => {
      const old = deferred<typeof layout>();
      getLayout.mockReturnValueOnce(old.promise);
      const room = await mount();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(room.managerDisabled()).toBe(true);
      expect(room.hasButton("重试布局")).toBe(false);
      expect(room.board().content()).toContain("正在加载");
      await vi.advanceTimersByTimeAsync(1);
      expect(room.managerDisabled()).toBe(true);
      expect(api.infoList).not.toHaveBeenCalled();
      expect(saveLayout).not.toHaveBeenCalled();
      expect(room.hasButton("重试布局")).toBe(true);
      expect(room.loadError()?.props.role).toBe("status");
      const retry = room.loadError()!.all("n-button")[0].props.onClick;
      retry();
      retry();
      await flush();
      expect(getLayout).toHaveBeenCalledTimes(2);
      expect(room.managerDisabled()).toBe(false);
      expect(room.player().option.url).toBe("a-1");
      room.click("管理");
      await flush();
      room.click("添加");
      await flush();
      room.click("移除");
      await flush();
      const b = room.player();
      b.onReady(fakePlayer());
      room.click("开声");
      await flush();
      if (outcome === "resolve") old.resolve(layout);
      else old.reject(new Error("obsolete layout"));
      retry();
      await flush();
      expect(room.player()).toBe(b);
      expect(room.player().option).toMatchObject({ url: "b-1", muted: false });
      expect(room.player(1)).toBeUndefined();
      expect(room.loadError()).toBeUndefined();
      expect(getLayout).toHaveBeenCalledTimes(2);
      expect(api.infoList).toHaveBeenCalledOnce();
      expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"]]);
      expect(saveLayout).toHaveBeenCalledTimes(3);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "b", muted: false }]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("accepts a missing layout after a long wait without automatically retrying", async () => {
    const pending = deferred<undefined>();
    getLayout.mockReturnValueOnce(pending.promise);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(getLayout).toHaveBeenCalledOnce();
    expect(room.hasButton("重试布局")).toBe(true);
    pending.resolve(undefined);
    await flush();
    expect(room.loadError()).toBeUndefined();
    expect(room.managerOpen()).toBe(true);
    expect(room.managerDisabled()).toBe(false);
    expect(getLayout).toHaveBeenCalledOnce();
    expect(api.infoList).toHaveBeenCalledOnce();
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the latest failure and allows the normal error retry", async () => {
    const old = deferred<typeof layout>();
    getLayout.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error("layout failed"));
    const room = await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(room.hasButton("重试布局")).toBe(true);
    room.click("重试布局");
    await flush();
    old.resolve({ rooms: [] });
    await flush();
    expect(room.loadError()?.content()).toContain("加载监控室配置失败");
    expect(room.loadError()?.content()).not.toContain("加载较慢");
    expect(room.loadError()?.content()).not.toContain("layout failed");
    expect(room.managerDisabled()).toBe(true);
    expect(api.infoList).not.toHaveBeenCalled();
    room.click("重试布局");
    await flush();
    expect(room.player().option.url).toBe("a-1");
    room.player().onReady(fakePlayer());
    expect(getLayout).toHaveBeenCalledTimes(3);
    expect(api.infoList).toHaveBeenCalledOnce();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("isolates successive layout attempts from each other and the list deadline", async () => {
    const first = deferred<typeof layout>();
    const second = deferred<typeof layout>();
    const page = deferred<typeof list>();
    getLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    api.infoList.mockReturnValueOnce(page.promise);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(room.hasButton("重试布局")).toBe(true);
    const retry = room.loadError()!.all("n-button")[0].props.onClick;
    retry();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(room.hasButton("重试布局")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    retry();
    await flush();
    expect(getLayout).toHaveBeenCalledTimes(2);
    room.click("重试布局");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(room.managerDisabled()).toBe(false);
    expect(room.hasButton("重试列表")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(room.hasButton("重试列表")).toBe(true);
    first.reject(new Error("obsolete"));
    second.resolve({ rooms: [] });
    retry();
    await flush();
    expect(api.infoList).toHaveBeenCalledOnce();
    room.click("重试列表");
    await flush();
    page.resolve({ data: [], pagination: { total: 0 } });
    await flush();
    expect(room.player().option.url).toBe("a-1");
    room.player().onReady(fakePlayer());
    expect(getLayout).toHaveBeenCalledTimes(3);
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([29_999, 30_000])("retires the layout wait on unmount at %i ms", async (ms) => {
    const pending = deferred<typeof layout>();
    getLayout.mockReturnValueOnce(pending.promise);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(ms);
    expect(vi.getTimerCount()).toBe(ms < 30_000 ? 1 : 0);
    const retry = room.loadError()?.all("n-button")[0].props.onClick;
    expect(!!retry).toBe(ms === 30_000);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    retry?.();
    pending.reject(new Error("after unmount"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getLayout).toHaveBeenCalledOnce();
    expect(api.infoList).not.toHaveBeenCalled();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("stalled room list", () => {
  const extra = Array.from({ length: 100 }, (_, i) => ({
    id: `extra-${i}`,
    channelId: String(i),
    providerId: "fixture",
  }));
  const firstPage = { data: [rooms[1], ...extra.slice(0, 99)], pagination: { total: 101 } };
  const missingA = { data: extra.slice(99), pagination: { total: 101 } };
  const pair = {
    manageButtonVisible: false,
    rooms: rooms.map(({ id }) => ({ id, size: "1x1" })),
  };
  const retryIn = (node?: Element) =>
    node?.all("n-button").find((button) => button.content().trim() === "重试列表");

  it("lets a manual list retry win when the old page resolves in the same turn", async () => {
    getLayout.mockResolvedValueOnce(pair);
    const old = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(old.promise).mockResolvedValueOnce(list);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    const retry = retryIn(room.loadError())!;
    old.resolve(list);
    retry.props.onClick();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(room.player().option.url).toBe("a-1");
    expect(room.player(1).option.url).toBe("b-1");
  });

  it.each(["resolve", "reject"])(
    "restarts from page one with a hidden toolbar and ignores the old last page (%s)",
    async (outcome) => {
      getLayout.mockResolvedValueOnce(pair);
      const first = deferred<typeof list>();
      const second = deferred<typeof list>();
      api.infoList.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      const room = await mount();
      await vi.advanceTimersByTimeAsync(20_000);
      first.resolve(firstPage);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(room.hasButton("管理")).toBe(false);
      expect(room.hasButton("重试列表")).toBe(false);
      expect(api.infoList).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(room.loadError()?.content() ?? "").toContain("房间列表加载较慢");
      expect(room.loadError()?.props.role).toBe("status");
      expect(api.getLiveInfo).not.toHaveBeenCalled();
      expect(saveLayout).not.toHaveBeenCalled();
      const retry = retryIn(room.loadError())!.props.onClick;
      retry();
      retry();
      await flush();
      expect(api.infoList.mock.calls).toEqual([
        [{ page: 1, pageSize: 100 }],
        [{ page: 2, pageSize: 100 }],
        [{ page: 1, pageSize: 100 }],
      ]);
      const a = room.player();
      const b = room.player(1);
      expect([a.option.url, b.option.url]).toEqual(["a-1", "b-1"]);
      a.onReady(fakePlayer());
      b.onReady(fakePlayer());
      if (outcome === "resolve") second.resolve(missingA);
      else second.reject(new Error("obsolete list"));
      await flush();
      expect(room.player()).toBe(a);
      expect(room.player(1)).toBe(b);
      expect(room.loadError()).toBeUndefined();
      expect(room.managerOpen()).toBe(false);
      expect(getLayout).toHaveBeenCalledOnce();
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(saveLayout).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("keeps a manual stream refresh and the other player during repeated drawer retries", async () => {
    getLayout.mockResolvedValueOnce({ rooms: pair.rooms });
    const room = await mount();
    const b = room.player(1);
    room.click("管理");
    await flush();
    const first = deferred<typeof list>();
    const next = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const loading = room.click("刷新列表");
    await vi.advanceTimersByTimeAsync(30_000);
    const retry = retryIn(room.manager());
    expect(retry).toBeDefined();
    retry!.props.onClick();
    await flush();
    expect(retryIn(room.manager())).toBeUndefined();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    first.resolve(firstPage);
    api.getStreamUrl.mockResolvedValueOnce({ url: "new-a" });
    room.click("刷新");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(room.hasButton("刷新列表")).toBe(false);
    expect(room.hasButton("重试列表")).toBe(false);
    const a = room.player();
    expect(a.option.url).toBe("new-a");
    await vi.advanceTimersByTimeAsync(1);
    retry!.props.onClick();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    retryIn(room.manager())!.props.onClick();
    await loading;
    next.reject(new Error("obsolete retry"));
    await flush();
    expect(room.player()).toBe(a);
    expect(room.player(1)).toBe(b);
    expect(api.infoList).toHaveBeenCalledTimes(4);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
    expect(room.hasButton("刷新列表")).toBe(true);
    expect(room.loadError()).toBeUndefined();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["resolve", "reject"])("accepts the late list without a retry (%s)", async (outcome) => {
    const pending = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(pending.promise);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(api.infoList).toHaveBeenCalledOnce();
    expect(room.hasButton("重试列表")).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    if (outcome === "resolve") pending.resolve(list);
    else pending.reject(new Error("list failed"));
    await flush();
    expect(room.loadError()?.content() ?? "").not.toContain("加载较慢");
    expect(room.hasButton("重试列表")).toBe(outcome === "reject");
    if (outcome === "reject") {
      expect(room.loadError()?.content()).toContain("加载房间列表失败");
      room.click("重试列表");
      await flush();
    }
    expect(room.player().option.url).toBe("a-1");
    room.player().onReady(fakePlayer());
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finishes initialization once when the retry confirms an empty board", async () => {
    const stale = deferred<typeof list>();
    api.infoList
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
    const room = await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(room.hasButton("重试列表")).toBe(true);
    room.click("重试列表");
    await flush();
    expect(room.managerOpen()).toBe(true);
    expect(room.board().content()).toContain("房间列表为空");
    room.closeManager();
    stale.resolve(list);
    await flush();
    expect(room.managerOpen()).toBe(false);
    expect(room.board().content()).toContain("房间列表为空");
    expect(saveLayout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ rooms: [] }));
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the newest list error and the separate save retry when a stale page arrives", async () => {
    const room = await mount();
    room.click("管理");
    await flush();
    const a = room.player();
    const pending = deferred<typeof list>();
    saveLayout.mockRejectedValueOnce(new Error("save failed"));
    room.resize(0, "2x2");
    api.infoList.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("list failed"));
    room.click("刷新列表");
    room.closeManager();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(room.loadError()?.content()).toContain("保存监控室配置失败");
    expect(retryIn(room.loadError())).toBeDefined();
    retryIn(room.loadError())!.props.onClick();
    await flush();
    pending.resolve({ data: [], pagination: { total: 0 } });
    await flush();
    expect(room.loadError()?.content()).toContain("加载房间列表失败");
    room.click("重试列表");
    await flush();
    expect(room.loadError()?.content()).toContain("保存监控室配置失败");
    expect(room.player()).toBe(a);
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(api.infoList).toHaveBeenCalledTimes(4);
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the list timer on unmount and ignores a retained retry", async () => {
    const first = deferred<typeof list>();
    const second = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const room = await mount();
    await vi.advanceTimersByTimeAsync(30_000);
    const retry = retryIn(room.loadError());
    expect(retry).toBeDefined();
    retry!.props.onClick();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    retry!.props.onClick();
    first.resolve(firstPage);
    second.resolve(firstPage);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    expect(saveLayout).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("room list and playback ordering", () => {
  it.each(["live", "stream"])("keeps the list usable during slow %s startup", async (stage) => {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const pending = deferred<void>();
    if (stage === "live") api.getLiveInfo.mockReturnValueOnce(pending.promise.then(() => live));
    else api.getStreamUrl.mockReturnValueOnce(pending.promise.then(() => ({ url: "old-a" })));
    const room = await mount();
    room.click("管理");
    await flush();
    expect(room.tile()).toContain("正在检查");
    const playing = room.player();
    expect(playing.option.url).toBe("b-1");
    expect.soft(room.hasButton("刷新列表")).toBe(true);
    room.click("移除");
    await flush();
    expect(room.hasButton("刷新列表")).toBe(true);
    await room.click("刷新列表");
    pending.resolve();
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(stage === "live" ? 1 : 2);
    expect(room.player()).toBe(playing);
    expect(room.player(1)).toBeUndefined();
  });

  it.each(["during", "after"])("keeps playback if list retry ends %s refresh", async (when) => {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const other = room.player(1);
    room.click("管理");
    await flush();
    const retry = deferred<typeof list>();
    api.infoList.mockRejectedValueOnce(new Error("list failed")).mockReturnValueOnce(retry.promise);
    await room.click("刷新列表");
    room.closeManager();
    await flush();
    room.click("重试列表");
    room.click("管理");
    await flush();
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(room.hasButton("刷新列表")).toBe(false);
    const stream = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(stream.promise);
    room.click("刷新");
    await flush();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
    if (when === "after") {
      stream.resolve({ url: "a-new" });
      await flush();
    }
    const latest = when === "after" ? room.player() : undefined;
    retry.resolve(list);
    await flush();
    if (when === "during") {
      expect(room.tile()).toContain("正在检查");
      stream.resolve({ url: "a-new" });
      await flush();
    } else {
      expect(room.player()).toBe(latest);
    }
    expect(api.getLiveInfo).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
    expect(room.player().option.url).toBe("a-new");
    expect(room.player(1)).toBe(other);
  });

  it.each(["刷新列表", "重试列表"])("starts saved rooms once on recovery via %s", async (label) => {
    api.infoList.mockRejectedValueOnce(new Error("initial list failed"));
    const room = await mount();
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    if (label === "刷新列表") {
      room.click("管理");
      await flush();
    }
    await room.click(label);
    await flush();
    expect(api.getLiveInfo).toHaveBeenCalledExactlyOnceWith(["a"], true);
    expect(room.player().option.url).toBe("a-1");
  });

  it("waits for all pages and drops a removed room's pending stream", async () => {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const other = room.player(1);
    room.click("管理");
    await flush();
    const stream = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(stream.promise);
    room.click("刷新");
    await flush();
    const second = deferred<typeof list>();
    const extra = Array.from({ length: 100 }, (_, index) => ({
      id: `extra-${index}`,
      channelId: String(index),
      providerId: "fixture",
    }));
    api.infoList
      .mockResolvedValueOnce({
        data: [rooms[1], ...extra.slice(0, 99)],
        pagination: { total: 101 },
      })
      .mockReturnValueOnce(second.promise);
    room.click("刷新列表");
    await flush();
    expect(room.hasButton("刷新列表")).toBe(false);
    expect(room.tile()).toContain("正在检查");
    expect(saveLayout).not.toHaveBeenCalled();
    second.resolve({ data: extra.slice(99), pagination: { total: 101 } });
    await flush();
    expect(room.hasButton("刷新列表")).toBe(true);
    expect(saveLayout).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rooms: [expect.objectContaining({ id: "b" })] }),
    );
    stream.resolve({ url: "removed" });
    await flush();
    expect(room.player()).toBe(other);
    expect(room.player(1)).toBeUndefined();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
  });
});

describe("room churn", () => {
  it("releases room IDs on both manual removal and list pruning", async () => {
    // Inspect only this page's empty stores, excluding derived maps built from a list.
    const stores: Map<string, unknown>[] = [];
    const trackedMap = new Proxy(Map, {
      construct(target, args) {
        const map = Reflect.construct(target, args);
        if (!args.length) stores.push(map);
        return map;
      },
    });
    const retainedIds = () => new Set(stores.flatMap((store) => [...store.keys()]));
    const room = await mount("player", loadPage(trackedMap));
    room.player().onReady(fakePlayer());
    room.click("管理");
    await flush();
    for (let i = 1; i <= 32; i++) {
      const id = "fixture" + i;
      const data = [rooms[0], { ...rooms[1], id, channelId: id }];
      api.infoList.mockResolvedValueOnce({ data, pagination: { total: data.length } });
      await room.click("刷新列表");
      await flush();
      room.click("添加");
      await flush();
      room.player(1).onReady(fakePlayer());
      expect(retainedIds()).toEqual(new Set(["a", id]));
      if (i % 2) room.click("移除", 1);
      else await room.click("刷新列表");
      await flush();
      expect(retainedIds()).toEqual(new Set(["a"]));
    }
    room.click("移除");
    await flush();
    expect(retainedIds().size).toBe(0);
  });

  it("keeps a slow neighbor and drops late streams from repeated first loads of B", async () => {
    const a = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(a.promise);
    const room = await mount();
    room.click("管理");
    await flush();
    const previous = Array.from({ length: 8 }, () => deferred<{ url: string }>());
    for (const stream of previous) {
      api.getStreamUrl.mockReturnValueOnce(stream.promise);
      room.click("添加");
      await flush();
      room.click("移除", 1);
      await flush();
    }
    room.click("添加");
    await flush();
    const current = room.article("b").all("player")[0];
    expect(current.props.option.url).toBe("b-1");
    previous.reverse().forEach((stream, index) => {
      if (index % 2) stream.reject(new Error("old stream"));
      else stream.resolve({ url: "old" });
    });
    a.resolve({ url: "slow-a" });
    await flush();
    expect(room.article("a").all("player")[0].props.option.url).toBe("slow-a");
    expect(room.article("b").all("player")[0]).toBe(current);
    expect(current.props.option.url).toBe("b-1");
    expect(api.getStreamUrl).toHaveBeenCalledTimes(10);
  });

  it("replaces queued room edits across two slow writes and retries the last layout", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    saveLayout
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockRejectedValueOnce(new Error("last save failed"));
    const room = await mount();
    room.click("管理");
    await flush();
    room.click("添加");
    await flush();
    room.click("移除");
    await flush();
    room.click("添加");
    await flush();
    first.reject(new Error("obsolete"));
    await flush();
    expect.soft(room.hasButton("重试保存")).toBe(false);
    room.click("移除", 1);
    await flush();
    api.infoList.mockResolvedValueOnce({ data: [], pagination: { total: 0 } });
    await room.click("刷新列表");
    await flush();
    expect.soft(saveLayout).toHaveBeenCalledTimes(2);
    second.resolve();
    await flush();
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("重试保存");
    await flush();
    expect(room.hasButton("重试保存")).toBe(false);
    expect(
      saveLayout.mock.calls.map(([value]) => value.rooms.map((r: { id: string }) => r.id)),
    ).toEqual([
      ["a", "b"],
      ["b", "a"],
      [],
      [],
    ]);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
  });

  it("keeps a queued desktop setting separate from subsequent room edits", async () => {
    vi.stubGlobal("window", { ...window, isWeb: false });
    const first = deferred<void>();
    saveLayout
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("setting failed"));
    const room = await mount();
    room.click("管理");
    await flush();
    room.click("添加");
    await flush();
    const change = room.hideTitleBar();
    await flush();
    room.click("移除");
    await flush();
    room.click("移除");
    await flush();
    first.resolve();
    await change;
    await flush();
    expect(message.info).not.toHaveBeenCalled();
    expect.soft(room.hasButton("重试保存")).toBe(false);
    expect(saveLayout.mock.calls.map(([value]) => value)).toMatchObject([
      { hideTitleBar: false, rooms: [{ id: "a" }, { id: "b" }] },
      { hideTitleBar: true, rooms: [{ id: "a" }, { id: "b" }] },
      { hideTitleBar: true, rooms: [] },
    ]);
  });

  it("waits for just the final removal after a slow save when closing the window", async () => {
    const close = vi.fn();
    vi.stubGlobal("window", { ...window, isWeb: false, close });
    const first = deferred<void>();
    saveLayout
      .mockReturnValueOnce(first.promise)
      .mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 500)));
    const room = await mount();
    room.player().onReady(fakePlayer());
    room.click("管理");
    await flush();
    for (let i = 0; i < 12; i++) {
      room.click("添加");
      await vi.advanceTimersByTimeAsync(100);
      room.click("移除", 1);
      await vi.advanceTimersByTimeAsync(100);
    }
    const closing = room.click("关闭监控室窗口");
    const start = Date.now();
    expect(saveLayout).toHaveBeenCalledOnce();
    first.resolve();
    await vi.advanceTimersByTimeAsync(499);
    expect(close).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await closing;
    expect(close).toHaveBeenCalledOnce();
    expect.soft(Date.now() - start).toBe(500);
    expect.soft(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.calls[0][0].rooms).toMatchObject([{ id: "a" }, { id: "b" }]);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "a" }]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("desktop close with pending audio", () => {
  async function openManager() {
    const close = vi.fn();
    vi.stubGlobal("window", { ...window, isWeb: false, close });
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const a = fakePlayer();
    const b = fakePlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    room.click("管理");
    await flush();
    return { room, a, b, close };
  }

  describe("coalescing queued layout edits", () => {
    const releases: (() => void)[] = [];
    function holdWrite() {
      const write = deferred<void>();
      releases.push(write.resolve);
      return write;
    }

    // A failed assertion must not leave the shared queue blocked for the next test.
    afterEach(async () => {
      for (const release of releases.splice(0)) release();
      await vi.runAllTimersAsync();
    });

    it("starts a fresh batch as soon as the previous snapshot reaches the API", async () => {
      const { room, close } = await openManager();
      const first = holdWrite();
      const second = holdWrite();
      const last = holdWrite();
      saveLayout
        .mockReturnValueOnce(first.promise)
        .mockImplementationOnce(() => {
          // Re-enter while handing the second snapshot to storage.
          room.resize(0, "1x2");
          room.move(1, "上移");
          room.click("开声");
          return second.promise;
        })
        .mockReturnValueOnce(last.promise);
      room.click("开声");
      await flush();
      room.resize(0, "2x1");
      room.resize(0, "2x2");
      const closing = room.click("关闭监控室窗口");
      first.resolve();
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.calls[1][0].rooms).toMatchObject([
        { id: "a", muted: false, size: "2x2" },
        { id: "b", muted: true },
      ]);
      second.reject(new Error("obsolete"));
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(3);
      expect(saveLayout.mock.calls[2][0].rooms).toMatchObject([
        { id: "b", muted: false },
        { id: "a", muted: false, size: "1x2" },
      ]);
      expect(room.hasButton("重试保存")).toBe(false);
      expect(close).not.toHaveBeenCalled();
      last.resolve();
      await closing;
      expect(close).toHaveBeenCalledOnce();
      expect(saveLayout).toHaveBeenCalledTimes(3);
    });

    it.each(["success", "failure"])(
      "preserves the title-bar %s between two batches of edits",
      async (result) => {
        const { room, close } = await openManager();
        const first = holdWrite();
        const title = holdWrite();
        const last = holdWrite();
        saveLayout
          .mockReturnValueOnce(first.promise)
          .mockResolvedValueOnce(undefined)
          .mockReturnValueOnce(title.promise)
          .mockReturnValueOnce(last.promise);
        room.click("开声");
        await flush();
        room.resize(0, "2x1");
        room.resize(0, "2x2");
        const changed = room.hideTitleBar();
        room.move(1, "上移");
        await flush();
        room.click("开声");
        const closing = room.click("关闭监控室窗口");
        first.resolve();
        await flush();
        expect(saveLayout).toHaveBeenCalledTimes(3);
        expect(saveLayout.mock.calls[1][0].hideTitleBar).toBe(false);
        expect(saveLayout.mock.calls[2][0]).toEqual({
          ...saveLayout.mock.calls[1][0],
          hideTitleBar: true,
        });
        expect(saveLayout.mock.calls[2][0].rooms).toMatchObject([
          { id: "a", size: "2x2" },
          { id: "b", muted: true },
        ]);
        expect(message.info).not.toHaveBeenCalled();
        if (result === "success") title.resolve();
        else title.reject(new Error("setting failed"));
        await changed;
        await flush();
        expect(message.info).toHaveBeenCalledTimes(result === "success" ? 1 : 0);
        expect(saveLayout.mock.calls[3][0]).toMatchObject({
          hideTitleBar: true,
          rooms: [{ id: "b", muted: false }, { id: "a", size: "2x2" }],
        });
        expect(close).not.toHaveBeenCalled();
        expect(room.hasButton("重试保存")).toBe(false);
        last.resolve();
        await closing;
        expect(close).toHaveBeenCalledOnce();
        expect(saveLayout).toHaveBeenCalledTimes(4);
      },
    );

    it("keeps only confirmed survivors when the list prunes a room during a queued edit", async () => {
      const { room, a, b, close } = await openManager();
      const first = holdWrite();
      saveLayout.mockReturnValueOnce(first.promise);
      const neighbor = room.article("b").all("player")[0];
      room.click("开声");
      await flush();
      const closing = room.click("关闭监控室窗口");
      room.resize(0, "2x2");
      await flush();
      b.volume = 0.25;
      b.emit("video:volumechange");
      await vi.advanceTimersByTimeAsync(249);
      api.infoList.mockResolvedValueOnce({ data: [rooms[1]], pagination: { total: 1 } });
      await room.click("刷新列表");
      await flush();
      room.click("取消关窗");
      await closing;
      room.resize(0, "3x3");
      room.click("开声");
      a.emit("video:volumechange");
      a.controls.refreshStream.click();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(saveLayout).toHaveBeenCalledOnce();
      first.reject(new Error("obsolete"));
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.lastCall?.[0].rooms).toEqual([
        { id: "b", size: "3x3", muted: false, volume: 0.25 },
      ]);
      expect(room.article("b").all("player")[0]).toBe(neighbor);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(room.hasButton("重试保存")).toBe(false);
      expect(close).not.toHaveBeenCalled();
    });

    it("lets a reopened view replace the queued edit and retry its own failed layout", async () => {
      const { room, b, close } = await openManager();
      const first = holdWrite();
      saveLayout.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("late"));
      room.resize(0, "2x2");
      await flush();
      room.click("开声", 1);
      room.move(1, "上移");
      await flush();
      b.volume = 0.45;
      b.emit("video:volumechange");
      await vi.advanceTimersByTimeAsync(249);
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);

      const latest = await mount();
      expect(getLayout).toHaveBeenCalledOnce();
      expect(latest.player().option).toMatchObject({ url: "b-1", muted: false, volume: 0.45 });
      latest.player().onReady(fakePlayer());
      latest.player(1).onReady(fakePlayer());
      latest.click("管理");
      await flush();
      latest.click("移除", 1);
      await flush();
      latest.resize(0, "3x3");
      const closing = latest.click("关闭监控室窗口");
      b.volume = 0.1;
      b.emit("video:volumechange");
      await flush();
      expect(saveLayout).toHaveBeenCalledOnce();
      first.resolve();
      await closing;
      await flush();
      expect(close).not.toHaveBeenCalled();
      expect(saveLayout.mock.calls[1][0].rooms).toEqual([
        { id: "b", size: "3x3", muted: false, volume: 0.45 },
      ]);
      expect(latest.hasButton("重试保存")).toBe(true);
      latest.click("重试保存");
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(3);
      expect(saveLayout.mock.calls[2][0]).toEqual(saveLayout.mock.calls[1][0]);
      expect(close).not.toHaveBeenCalled();
      expect(socket.close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("waits one more write for nine rounds of resize, reorder and volume changes", async () => {
      const { room, b, close } = await openManager();
      const first = holdWrite();
      saveLayout
        .mockReturnValueOnce(first.promise)
        .mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 500)));
      room.click("开声");
      await flush();
      const neighbor = room.article("b").all("player")[0];
      for (let i = 0; i < 9; i++) {
        room.resize(i % 2, i % 2 ? "1x2" : "2x2");
        await flush();
        room.move(i % 2, i % 2 ? "上移" : "下移");
        await flush();
        b.volume = (i + 1) / 10;
        b.emit("video:volumechange");
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(saveLayout.mock.calls[0][0].rooms).toMatchObject([
        { id: "a", muted: false, size: "1x1" },
        { id: "b", volume: 0.7 },
      ]);
      const closing = room.click("关闭监控室窗口");
      const start = Date.now();
      first.resolve();
      await vi.advanceTimersByTimeAsync(499);
      expect(close).not.toHaveBeenCalled();
      await vi.runAllTimersAsync();
      await closing;
      expect.soft(Date.now() - start).toBe(500);
      expect.soft(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.lastCall?.[0].rooms).toEqual([
        { id: "b", size: "1x1", muted: true, volume: 0.9 },
        { id: "a", size: "2x2", muted: false, volume: 0.7 },
      ]);
      expect(close).toHaveBeenCalledOnce();
      expect(room.article("b").all("player")[0]).toBe(neighbor);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("sends the latest audio on the next write and blocks close if it fails", async () => {
      const { room, b, close } = await openManager();
      const first = holdWrite();
      saveLayout.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("save failed"));
      room.resize(0, "2x2");
      await flush();
      room.move(1, "上移");
      await flush();
      room.click("开声");
      await flush();
      b.volume = 0.35;
      b.emit("video:volumechange");
      await vi.advanceTimersByTimeAsync(249);
      const closing = room.click("关闭监控室窗口");
      await flush();
      expect(vi.getTimerCount()).toBe(0);
      expect(saveLayout).toHaveBeenCalledOnce();
      first.reject(new Error("obsolete"));
      await closing;
      await flush();
      expect.soft(close).not.toHaveBeenCalled();
      expect.soft(saveLayout).toHaveBeenCalledTimes(2);
      expect.soft(saveLayout.mock.calls[1][0].rooms).toMatchObject([
        { id: "b", volume: 0.35, muted: false },
        { id: "a", size: "2x2" },
      ]);
      expect(room.hasButton("重试保存")).toBe(true);
      room.click("重试保存");
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(3);
      expect(saveLayout.mock.calls[2][0]).toEqual(saveLayout.mock.calls[1][0]);
      expect(room.hasButton("重试保存")).toBe(false);
      expect(close).not.toHaveBeenCalled();
    });
  });

  describe("cancel pending close", () => {
    const button = (parent: Element, text: string) =>
      parent.all("n-button").find((node) => node.content().trim() === text);

    async function startClose() {
      const state = await openManager();
      const { room } = state;
      const pending = deferred<void>();
      saveLayout.mockReturnValueOnce(pending.promise);
      room.click("开声");
      const finished = vi.fn();
      const closing = room.click("关闭监控室窗口");
      void closing.then(finished);
      await flush();
      return { ...state, pending, finished, closing };
    }

    it.each(["success", "failure"])(
      "lets the user stay immediately and preserves the late save %s",
      async (result) => {
        const { room, a, b, close, pending, finished } = await startClose();
        try {
          const drawer = room.manager();
          expect(button(drawer, "关闭监控室窗口")?.props.loading).toBe(true);
          const cancel = button(drawer, "取消关窗");
          expect.soft(cancel).toBeDefined();
          await vi.advanceTimersByTimeAsync(90_000);
          expect(vi.getTimerCount()).toBe(0);
          expect(finished).not.toHaveBeenCalled();
          expect(close).not.toHaveBeenCalled();
          cancel?.props.onClick();
          await flush();
          expect.soft(finished).toHaveBeenCalledOnce();
          expect.soft(button(drawer, "关闭监控室窗口")?.props.loading).toBe(false);
          expect(room.hasButton("取消关窗")).toBe(false);
          expect([a.muted, b.muted]).toEqual([false, true]);
          expect(saveLayout).toHaveBeenCalledOnce();
          if (result === "success") pending.resolve();
          else pending.reject(new Error("save failed"));
          await flush();
          expect.soft(close).not.toHaveBeenCalled();
          expect(room.hasButton("重试保存")).toBe(result === "failure");
          if (result === "failure") {
            room.click("重试保存");
            await flush();
            expect(saveLayout).toHaveBeenCalledTimes(2);
            expect(saveLayout.mock.lastCall?.[0]).toEqual(saveLayout.mock.calls[0][0]);
            expect(close).not.toHaveBeenCalled();
          }
          expect(room.managerOpen()).toBe(true);
          expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
        } finally {
          pending.resolve();
          await flush();
        }
      },
    );

    it("keeps a single accessible action when leaving the drawer with a list failure", async () => {
      const { room, pending, close, finished } = await startClose();
      try {
        const drawer = room.manager();
        const cancel = button(drawer, "取消关窗")!;
        expect(cancel.parent?.props.role).toBe("status");
        expect(cancel.parent?.content()).toContain("取消关窗不影响保存");
        expect(room.loadError()).toBeUndefined();
        api.infoList.mockRejectedValueOnce(new Error("list unavailable"));
        await room.click("刷新列表");
        room.closeManager();
        await flush();
        expect(button(drawer, "取消关窗")).toBeUndefined();
        const notice = room.loadError()!;
        expect(notice.props.role).toBe("status");
        expect(notice.content()).toContain("成功后将关闭窗口");
        expect(notice.content()).toContain("加载房间列表失败");
        button(notice, "取消关窗")!.props.onClick();
        await flush();
        expect(finished).toHaveBeenCalledOnce();
        expect(room.hasButton("取消关窗")).toBe(false);
        expect(room.loadError()?.content()).toContain("加载房间列表失败");
        room.click("重试列表");
        await flush();
        expect(room.loadError()).toBeUndefined();
        expect(api.infoList).toHaveBeenCalledTimes(3);
        expect(saveLayout).toHaveBeenCalledOnce();
      } finally {
        pending.resolve();
        await flush();
      }
      expect(close).not.toHaveBeenCalled();
    });

    it("isolates a fresh close from repeated cancellations and waits for the newest edit", async () => {
      const { room, b, pending, close } = await startClose();
      const last = deferred<void>();
      saveLayout.mockReturnValueOnce(last.promise);
      try {
        const drawer = room.manager();
        const stale = button(drawer, "取消关窗")!.props.onClick;
        for (let i = 0; i < 24; i++) {
          room.click("取消关窗");
          room.click("关闭监控室窗口");
          await flush();
          stale();
          expect(room.hasButton("取消关窗")).toBe(true);
        }
        expect(vi.getTimerCount()).toBe(0);
        expect(saveLayout).toHaveBeenCalledOnce();
        b.volume = 0.45;
        b.emit("video:volumechange");
        await vi.advanceTimersByTimeAsync(249);
        pending.reject(new Error("obsolete"));
        await flush();
        expect(vi.getTimerCount()).toBe(0);
        expect(close).not.toHaveBeenCalled();
        expect(room.hasButton("重试保存")).toBe(false);
        expect(saveLayout).toHaveBeenCalledTimes(2);
        expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
          { id: "a", muted: false },
          { id: "b", volume: 0.45 },
        ]);
        stale();
        last.resolve();
        await flush();
        expect(close).toHaveBeenCalledOnce();
        expect(room.hasButton("取消关窗")).toBe(false);
      } finally {
        pending.resolve();
        last.resolve();
        await flush();
      }
    });

    it("keeps a clean close single and includes a same-turn edit", async () => {
      const { room, close } = await openManager();
      const pending = deferred<void>();
      saveLayout.mockReturnValueOnce(pending.promise);
      const closing = room.click("关闭监控室窗口");
      room.click("关闭监控室窗口");
      room.click("开声");
      await flush();
      expect.soft(close).not.toHaveBeenCalled();
      expect.soft(room.hasButton("取消关窗")).toBe(true);
      pending.resolve();
      await closing;
      await flush();
      expect(close).toHaveBeenCalledOnce();
      expect(saveLayout).toHaveBeenCalledOnce();
    });

    it("keeps the queue and independent playback running after cancelling", async () => {
      const { room, pending, close, b } = await startClose();
      const neighbor = room.article("b").all("player")[0];
      try {
        room.closeManager();
        await flush();
        room.click("取消关窗");
        room.player().onError();
        await flush();
        room.click("重试播放");
        await flush();
        const next = fakePlayer();
        room.player().onReady(next);
        expect(next.muted).toBe(false);
        b.volume = 0.35;
        b.emit("video:volumechange");
        await vi.advanceTimersByTimeAsync(249);
        expect(vi.getTimerCount()).toBe(2); // B's debounce and A's recovery.
        await vi.advanceTimersByTimeAsync(1);
        expect(vi.getTimerCount()).toBe(1);
        expect(saveLayout).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(29_750);
        expect(room.tile()).toContain("播放恢复较慢");
        next.emit("video:playing");
        await flush();
        expect(room.hasButton("重试播放")).toBe(false);
        expect(room.article("b").all("player")[0]).toBe(neighbor);
        expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
      } finally {
        pending.resolve();
        await flush();
      }
      expect(close).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
        { id: "a", muted: false },
        { id: "b", volume: 0.35 },
      ]);
    });

    it.each(["success", "failure"])(
      "detaches the old close on unmount and lets the reopened view handle %s",
      async (result) => {
        const { room, pending, close, finished } = await startClose();
        const stale = button(room.manager(), "取消关窗")!.props.onClick;
        const oldClose = button(room.manager(), "关闭监控室窗口")!.props.onClick;
        try {
          unmount();
          await flush();
          expect(finished).toHaveBeenCalledOnce();
          expect(socket.close).toHaveBeenCalledOnce();
          expect(vi.getTimerCount()).toBe(0);
          const reopened = await mount();
          expect(getLayout).toHaveBeenCalledOnce();
          expect(reopened.player().option.muted).toBe(false);
          reopened.player().onReady(fakePlayer());
          reopened.player(1).onReady(fakePlayer());
          reopened.click("管理");
          await flush();
          expect(reopened.hasButton("取消关窗")).toBe(false);
          const closing = reopened.click("关闭监控室窗口");
          oldClose();
          stale();
          await flush();
          expect(close).not.toHaveBeenCalled();
          expect(reopened.hasButton("取消关窗")).toBe(true);
          if (result === "success") pending.resolve();
          else pending.reject(new Error("save failed"));
          await closing;
          await flush();
          expect(close).toHaveBeenCalledTimes(result === "success" ? 1 : 0);
          expect(reopened.hasButton("重试保存")).toBe(result === "failure");
          expect(reopened.hasButton("取消关窗")).toBe(false);
          expect(saveLayout).toHaveBeenCalledOnce();
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          pending.resolve();
          await flush();
        }
      },
    );

    it("leaves web users free of desktop actions while saving", async () => {
      const room = await mount();
      room.player().onReady(fakePlayer());
      room.click("管理");
      const pending = deferred<void>();
      saveLayout.mockReturnValueOnce(pending.promise);
      room.click("开声");
      await flush();
      pending.resolve();
      expect(room.hasButton("关闭监控室窗口")).toBe(false);
      expect(room.hasButton("取消关窗")).toBe(false);
      expect(room.loadError()).toBeUndefined();
      await flush();
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("allows an uninterrupted slow save to close once without a forced timeout", async () => {
      const { room, close, pending, closing } = await startClose();
      room.click("关闭监控室窗口");
      await vi.advanceTimersByTimeAsync(90_000);
      expect(close).not.toHaveBeenCalled();
      pending.resolve();
      await closing;
      await flush();
      expect(close).toHaveBeenCalledOnce();
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(room.hasButton("取消关窗")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it.each(["success", "failure"])(
    "waits for a later mute change after the first write ends in %s",
    async (outcome) => {
      const { room, close } = await openManager();
      const first = deferred<void>();
      const last = deferred<void>();
      saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
      room.click("开声");
      await flush();
      const closing = room.click("关闭监控室窗口");
      room.click("开声");
      await flush();
      expect(saveLayout).toHaveBeenCalledOnce();
      if (outcome === "success") first.resolve();
      else first.reject(new Error("obsolete"));
      await flush();
      expect.soft(close).not.toHaveBeenCalled();
      expect.soft(room.hasButton("重试保存")).toBe(false);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
        { id: "a", muted: false },
        { id: "b", muted: false },
      ]);
      last.resolve();
      await closing;
      expect(close).toHaveBeenCalledOnce();
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    },
  );

  it("flushes a second player's volume during close without a second close or timer", async () => {
    const { room, a, b, close } = await openManager();
    const first = deferred<void>();
    const last = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    a.volume = 0.2;
    a.emit("video:volumechange");
    const closing = room.click("关闭监控室窗口");
    await flush();
    expect(saveLayout).toHaveBeenCalledOnce();
    b.volume = 0.45;
    b.emit("video:volumechange");
    room.click("关闭监控室窗口");
    await vi.advanceTimersByTimeAsync(249);
    first.resolve();
    await flush();
    expect.soft(close).not.toHaveBeenCalled();
    expect.soft(vi.getTimerCount()).toBe(0);
    expect.soft(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "a", volume: 0.2 },
      { id: "b", volume: 0.45 },
    ]);
    last.resolve();
    await closing;
    await vi.advanceTimersByTimeAsync(250);
    expect(close).toHaveBeenCalledOnce();
    expect(saveLayout).toHaveBeenCalledTimes(2);
  });

  it("retries the final room removal from the drawer even when list refresh failed", async () => {
    const { room, b, close } = await openManager();
    const first = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("save failed"));
    b.volume = 0.4;
    b.emit("video:volumechange");
    const closing = room.click("关闭监控室窗口");
    await flush();
    room.click("移除");
    api.infoList.mockRejectedValueOnce(new Error("list failed"));
    await room.click("刷新列表");
    first.resolve();
    await closing;
    await flush();
    expect(close).not.toHaveBeenCalled();
    expect(room.managerOpen()).toBe(true);
    expect(room.manager().content()).toContain("加载房间列表失败");
    expect(room.manager().content()).toContain("请重试后再关闭窗口");
    expect(room.loadError()).toBeUndefined();
    room.click("重试保存");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(3);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "b", volume: 0.4 }]);
    expect(room.manager().content()).toContain("加载房间列表失败");
    expect(room.manager().content()).not.toContain("请重试后再关闭窗口");
    room.closeManager();
    await flush();
    expect(room.loadError()?.content()).toContain("加载房间列表失败");
    expect(api.infoList).toHaveBeenCalledTimes(2);
    expect(room.hasButton("重试保存")).toBe(false);
    room.click("管理");
    await flush();
    await room.click("关闭监控室窗口");
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not block a clean close on a previous page's settled save failure", async () => {
    const { room } = await openManager();
    saveLayout.mockRejectedValueOnce(new Error("save failed"));
    room.click("开声");
    await flush();
    expect(room.hasButton("重试保存")).toBe(true);
    unmount();
    const reopened = await openManager();
    await reopened.room.click("关闭监控室窗口");
    expect(reopened.close).toHaveBeenCalledOnce();
    expect(saveLayout).toHaveBeenCalledOnce();
  });

  it.each(["before", "during"])(
    "keeps the window open if the volume save fails %s close and allows a manual retry",
    async (when) => {
      const { room, b, close } = await openManager();
      saveLayout.mockRejectedValueOnce(new Error("save failed"));
      b.volume = 0.35;
      b.emit("video:volumechange");
      if (when === "before") await vi.advanceTimersByTimeAsync(250);
      await room.click("关闭监控室窗口");
      await flush();
      expect(close).not.toHaveBeenCalled();
      expect(room.managerOpen()).toBe(true);
      expect(saveLayout).toHaveBeenCalledOnce();
      expect(room.hasButton("重试保存")).toBe(true);
      room.click("重试保存");
      await flush();
      expect(close).not.toHaveBeenCalled();
      expect(room.hasButton("重试保存")).toBe(false);
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
        { id: "a", volume: 0.7 },
        { id: "b", volume: 0.35 },
      ]);
      await room.click("关闭监控室窗口");
      expect(close).toHaveBeenCalledOnce();
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("desktop title bar persistence", () => {
  async function openDesktop() {
    const close = vi.fn();
    vi.stubGlobal("window", { ...window, isWeb: false, close });
    const room = await mount();
    const player = fakePlayer();
    room.player().onReady(player);
    room.click("管理");
    await flush();
    const control = room.manager().all("n-switch")[0];
    const change = (value: boolean) => control.props["onUpdate:value"](value);
    return { room, player, change, control, close };
  }

  const values = () => saveLayout.mock.calls.map(([saved]) => saved.hideTitleBar);

  it("keeps one queued snapshot and one confirmation across 48 changes", async () => {
    const first = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise);
    const { room, change, control, close } = await openDesktop();
    for (let i = 0; i < 48; i++) {
      change(i % 2 === 0);
      await flush();
    }
    const closing = room.click("关闭监控室窗口");
    await flush();
    const pending = values();
    const waiting = room.hasButton("取消关窗");
    first.resolve();
    await closing;
    await flush();
    expect(pending).toEqual([true]);
    expect(waiting).toBe(true);
    expect(control.props.value).toBe(false);
    expect.soft(saveLayout).toHaveBeenCalledTimes(2);
    expect.soft(message.info).toHaveBeenCalledOnce();
    expect(values().at(-1)).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    expect(api.getStreamUrl).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never confirms an obsolete success when the final change fails", async () => {
    const first = deferred<void>();
    const last = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const { room, change, close } = await openDesktop();
    change(true);
    await flush();
    change(false);
    const closing = room.click("关闭监控室窗口");
    first.resolve();
    await flush();
    const notices = message.info.mock.calls.length;
    const closed = close.mock.calls.length;
    last.reject(new Error("模拟诊断"));
    await closing;
    await flush();
    expect.soft(notices).toBe(0);
    expect.soft(message.info).not.toHaveBeenCalled();
    expect(closed).toBe(0);
    expect(close).not.toHaveBeenCalled();
    expect(room.manager().content()).not.toContain("模拟诊断");
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("重试保存");
    await flush();
    expect(values()).toEqual([true, false, false]);
    expect(room.hasButton("重试保存")).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps independent confirmations when each write has already finished", async () => {
    const { change } = await openDesktop();
    await change(true);
    await flush();
    change(true);
    await change(false);
    await flush();
    expect(values()).toEqual([true, false]);
    expect(message.info).toHaveBeenCalledTimes(2);
  });

  it("labels the desktop control and keeps the web drawer free of window settings", async () => {
    const { control } = await openDesktop();
    expect(control.props["aria-label"]).toBe("隐藏窗口标题栏");
    expect(control.props.disabled).toBe(false);
    unmount();
    vi.stubGlobal("window", { ...window, isWeb: true });
    const web = await mount();
    expect(web.manager().all("n-switch")).toHaveLength(0);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("coalesces before dispatch and keeps the latest of three changes", async () => {
    const { change, control } = await openDesktop();
    change(true);
    change(false);
    change(true);
    await flush();
    expect(values()).toEqual([true]);
    expect(control.props.value).toBe(true);
    expect(message.info).toHaveBeenCalledExactlyOnceWith(
      "已保存，重新打开监控室窗口后生效",
      { duration: 3000 },
    );
  });

  it("retains size, audio and room selection through alternating edits and toggles", async () => {
    const first = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise);
    const { room, player, change } = await openDesktop();
    change(true);
    await flush();
    const node = room.article("a").all("player")[0];
    room.click("添加");
    await flush();
    room.player(1).onReady(fakePlayer());
    for (let i = 0; i < 11; i++) {
      room.resize(0, i % 2 ? "1x1" : "2x2");
      change(i % 2 !== 0);
      await flush();
    }
    player.volume = 0.37;
    player.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(250);
    first.resolve();
    await flush();
    expect.soft(values()).toEqual([true, false]);
    expect(message.info).toHaveBeenCalledOnce();
    expect(saveLayout.mock.calls[0][0].rooms).toMatchObject([{ id: "a", size: "1x1" }]);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([
      { id: "a", size: "2x2", volume: 0.37 },
      { id: "b" },
    ]);
    expect(room.article("a").all("player")[0]).toBe(node);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("confirms only the latest change when its value matches the in-flight write", async () => {
    const first = deferred<void>();
    const last = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const { change } = await openDesktop();
    change(true);
    await flush();
    change(false);
    await flush();
    change(true);
    first.resolve();
    await flush();
    const early = message.info.mock.calls.length;
    last.resolve();
    await flush();
    expect.soft(early).toBe(0);
    expect.soft(values()).toEqual([true, true]);
    expect(message.info).toHaveBeenCalledOnce();
  });

  it("reuses the waiting title snapshot across repeated desktop visits", async () => {
    const pending = deferred<void>();
    saveLayout.mockReturnValueOnce(pending.promise);
    const observers = new Set<Set<unknown>>();
    class CountSaves extends Map {
      set(key: unknown, value: unknown) {
        if (key && typeof key === "object" && "observers" in key && key.observers instanceof Set) {
          observers.add(key.observers);
        }
        return super.set(key, value);
      }
    }
    const component = loadPage(CountSaves);
    const close = vi.fn();
    vi.stubGlobal("window", { ...window, isWeb: false, close });
    const finished = vi.fn();
    for (let i = 0; i < 8; i++) {
      const room = await mount("player", component);
      const control = room.manager().all("n-switch")[0];
      expect.soft(control.props.value).toBe(i % 2 !== 0);
      control.props["onUpdate:value"](i % 2 === 0).then(finished);
      await flush();
      unmount();
      await flush();
    }
    const detached = finished.mock.calls.length;
    const waiting = [...observers].map((group) => group.size);
    const reopened = await mount("player", component);
    const closing = reopened.click("关闭监控室窗口");
    pending.resolve();
    await closing;
    await flush();
    expect(detached).toBe(8);
    expect.soft(waiting).toEqual([0, 0]);
    expect(values()).toEqual([true, false]);
    expect(getLayout).toHaveBeenCalledOnce();
    expect(message.info).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("preserves the renewed title write before an edit on the reopened page", async () => {
    const first = deferred<void>();
    const title = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(title.promise);
    const { change } = await openDesktop();
    change(true);
    await flush();
    change(false);
    await flush();
    unmount();
    const next = await openDesktop();
    next.change(true);
    next.room.resize(0, "2x2");
    const closing = next.room.click("关闭监控室窗口");
    first.resolve();
    await flush();
    const notices = message.info.mock.calls.length;
    title.resolve();
    await closing;
    await flush();
    expect(notices).toBe(0);
    expect(values()).toEqual([true, true, true]);
    expect(saveLayout.mock.calls.map(([data]) => data.rooms[0].size)).toEqual([
      "1x1",
      "1x1",
      "2x2",
    ]);
    expect(message.info).toHaveBeenCalledOnce();
    expect(next.close).toHaveBeenCalledOnce();
  });

  it("waits for just the final slow write and keeps the cancel action usable", async () => {
    const first = deferred<void>();
    saveLayout
      .mockReturnValueOnce(first.promise)
      .mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 500)));
    const { room, change, close } = await openDesktop();
    change(true);
    await flush();
    const cancelled = room.click("关闭监控室窗口");
    await flush();
    const cancel = room.manager().all("n-button").find((b) => b.content().trim() === "取消关窗")!;
    for (let i = 0; i < 15; i++) {
      change(i % 2 !== 0);
      await flush();
    }
    cancel.props.onClick();
    await cancelled;
    const closing = room.click("关闭监控室窗口");
    cancel.props.onClick();
    first.reject(new Error("旧写入失败"));
    await vi.advanceTimersByTimeAsync(499);
    expect(room.hasButton("取消关窗")).toBe(true);
    expect(room.hasButton("重试保存")).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(message.info).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(values()).toEqual([true, false]);
    expect(message.info).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("schedules a fresh write when storage synchronously triggers another change", async () => {
    const { change, control } = await openDesktop();
    const last = deferred<void>();
    saveLayout
      .mockImplementationOnce(() => {
        change(false);
        change(true);
        change(false);
      })
      .mockReturnValueOnce(last.promise);
    change(true);
    await flush();
    const early = message.info.mock.calls.length;
    last.resolve();
    await flush();
    expect(early).toBe(0);
    expect(values()).toEqual([true, false]);
    expect(control.props.value).toBe(false);
    expect(message.info).toHaveBeenCalledOnce();
  });

  it("keeps list, playback and title retries independent beside a healthy room", async () => {
    const first = deferred<void>();
    const final = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(final.promise);
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const { room, change, close } = await openDesktop();
    const b = room.article("b").all("player")[0];
    b.props.onReady(fakePlayer());
    change(true);
    await flush();
    change(false);
    change(true);
    change(false);
    api.infoList.mockRejectedValueOnce(new Error("模拟列表详情"));
    await room.click("刷新列表");
    room.player().onError();
    room.closeManager();
    first.resolve();
    await flush();
    final.reject(new Error("模拟存储详情"));
    await flush();
    const boardActions = room.loadError()!.all("n-button");
    expect(boardActions.map((button) => button.content().trim())).toEqual(["重试列表", "重试保存"]);
    expect(room.loadError()?.content()).not.toMatch(/模拟|详情/);
    expect(message.info).not.toHaveBeenCalled();
    room.click("重试播放");
    await flush();
    const next = fakePlayer();
    room.player().onReady(next);
    next.emit("video:playing");
    await flush();
    expect(room.loadError()!.all("n-button")[1]).toBe(boardActions[1]);
    const retry = boardActions[1].props.onClick;
    retry();
    retry();
    await flush();
    expect(room.loadError()!.all("n-button")[0]).toBe(boardActions[0]);
    expect(values()).toEqual([true, false, false]);
    expect(saveLayout.mock.calls[2][0]).toEqual(saveLayout.mock.calls[1][0]);
    room.click("重试列表");
    await flush();
    expect(room.article("b").all("player")[0]).toBe(b);
    expect(api.infoList).toHaveBeenCalledTimes(3);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    expect(room.loadError()).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("detaches merged waiters and reports a late failure only to the reopened page", async () => {
    const first = deferred<void>();
    const last = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const { room, change, control, close } = await openDesktop();
    change(true);
    await flush();
    const queued = change(false);
    const merged = change(true);
    const finished = vi.fn();
    merged.then(finished);
    const closing = room.click("关闭监控室窗口");
    await flush();
    unmount();
    await closing;
    await flush();
    const detached = finished.mock.calls.length;
    control.props["onUpdate:value"](false);
    const next = await openDesktop();
    const waiting = next.room.click("关闭监控室窗口");
    first.resolve();
    await flush();
    last.reject(new Error("模拟诊断"));
    await waiting;
    await flush();
    expect(queued).toBe(merged);
    expect(detached).toBe(1);
    expect(finished).toHaveBeenCalledOnce();
    expect(values()).toEqual([true, true]);
    expect(next.control.props.value).toBe(true);
    expect(next.room.hasButton("重试保存")).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(next.close).not.toHaveBeenCalled();
    expect(message.info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("skips superseded title writes queued between ordinary edits", async () => {
    const first = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise);
    const { room, change, close } = await openDesktop();
    room.resize(0, "2x1");
    await flush();
    change(true);
    room.resize(0, "1x2");
    await flush();
    change(false);
    room.resize(0, "2x2");
    const closing = room.click("关闭监控室窗口");
    first.resolve();
    await closing;
    await flush();
    expect(values()).toEqual([false, false]);
    expect(saveLayout.mock.calls.map(([data]) => data.rooms[0].size)).toEqual(["2x1", "2x2"]);
    expect(message.info).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("leaving during layout saves", () => {
  it.each(["success", "failure"])("releases the old setting before late %s", async (result) => {
    const close = vi.fn();
    vi.stubGlobal("window", { ...window, isWeb: false, close });
    const held = deferred<void>();
    saveLayout.mockReturnValueOnce(held.promise);
    const room = await mount();
    room.player().onReady(fakePlayer());
    const finished = vi.fn();
    room.hideTitleBar().then(finished);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(finished).not.toHaveBeenCalled();
    expect(saveLayout).toHaveBeenCalledOnce();
    unmount();
    await flush();
    expect.soft(finished).toHaveBeenCalledOnce();

    const reopened = await mount();
    expect(getLayout).toHaveBeenCalledOnce();
    expect(reopened.manager().all("n-switch")[0].props.value).toBe(true);
    reopened.player().onReady(fakePlayer());
    reopened.click("管理");
    await flush();
    const closing = reopened.click("关闭监控室窗口");
    await flush();
    expect(reopened.hasButton("取消关窗")).toBe(true);
    expect(close).not.toHaveBeenCalled();
    if (result === "success") held.resolve();
    else held.reject(new Error("late failure"));
    await closing;
    await flush();
    expect(finished).toHaveBeenCalledOnce();
    expect(message.info).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(result === "success" ? 1 : 0);
    expect(reopened.hasButton("重试保存")).toBe(result === "failure");
    if (result === "failure") {
      reopened.click("重试保存");
      await flush();
      expect(saveLayout).toHaveBeenCalledTimes(2);
      expect(saveLayout.mock.calls[1][0]).toEqual(saveLayout.mock.calls[0][0]);
      expect(reopened.hasButton("重试保存")).toBe(false);
      expect(close).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("saves a final setting even if the view leaves before the write starts", async () => {
    vi.stubGlobal("window", { ...window, isWeb: false });
    const held = deferred<void>();
    saveLayout.mockReturnValueOnce(held.promise);
    const room = await mount();
    const finished = vi.fn();
    room.hideTitleBar().then(finished);
    expect(saveLayout).not.toHaveBeenCalled();
    unmount();
    await flush();
    expect(finished).toHaveBeenCalledOnce();
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(saveLayout.mock.calls[0][0].hideTitleBar).toBe(true);
    held.resolve();
    await flush();
    expect(message.info).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the active setting observer when only the close is cancelled", async () => {
    const close = vi.fn();
    vi.stubGlobal("window", { ...window, isWeb: false, close });
    const held = deferred<void>();
    saveLayout.mockReturnValueOnce(held.promise);
    const room = await mount();
    room.player().onReady(fakePlayer());
    const finished = vi.fn();
    room.hideTitleBar().then(finished);
    const closing = room.click("关闭监控室窗口");
    await flush();
    room.click("取消关窗");
    await closing;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(finished).not.toHaveBeenCalled();
    held.resolve();
    await flush();
    expect(finished).toHaveBeenCalledOnce();
    expect(message.info).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("flushes B on exit and lets A recover while the reopened board retries saving", async () => {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const first = deferred<void>();
    const last = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const old = await mount();
    const b = fakePlayer();
    old.player().onReady(fakePlayer());
    old.player(1).onReady(b);
    old.click("开声", 1);
    await flush();
    b.volume = 0.45;
    b.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(249);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    const room = await mount();
    const neighbor = room.article("b").all("player")[0];
    expect(neighbor.props.option).toMatchObject({ volume: 0.45, muted: false });
    neighbor.props.onReady(fakePlayer());
    room.player().onError();
    await flush();
    expect(saveLayout).toHaveBeenCalledOnce();
    first.reject(new Error("obsolete"));
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(room.loadError()).toBeUndefined();
    last.reject(new Error("save failed"));
    await flush();
    expect(room.loadError()?.props.role).toBe("status");
    expect(room.article("a").all("n-button")[0].props["aria-label"]).toBe("重试播放 a");
    room.click("重试播放");
    await flush();
    const a = fakePlayer();
    room.player().onReady(a);
    a.emit("video:playing");
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(room.hasButton("重试保存")).toBe(true);
    room.click("重试保存");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(3);
    expect(saveLayout.mock.calls[2][0]).toEqual(saveLayout.mock.calls[1][0]);
    expect(saveLayout.mock.calls[2][0].rooms[1]).toMatchObject({ volume: 0.45, muted: false });
    expect(room.article("b").all("player")[0]).toBe(neighbor);
    expect(room.loadError()).toBeUndefined();
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"], ["b"], ["a"]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a queued setting but keeps its layout for a later room edit", async () => {
    vi.stubGlobal("window", { ...window, isWeb: false });
    const held = deferred<void>();
    saveLayout.mockReturnValueOnce(held.promise);
    const room = await mount();
    room.resize(0, "2x2");
    await flush();
    const finished = vi.fn();
    room.hideTitleBar().then(finished);
    room.click("添加");
    await flush();
    expect(saveLayout).toHaveBeenCalledOnce();
    unmount();
    await flush();
    expect.soft(finished).toHaveBeenCalledOnce();
    const latest = await mount();
    expect(latest.player(1).option.url).toBe("b-1");
    latest.click("移除");
    await flush();
    expect(saveLayout).toHaveBeenCalledOnce();
    held.reject(new Error("obsolete write"));
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.lastCall?.[0]).toMatchObject({
      hideTitleBar: true,
      rooms: [{ id: "b" }],
    });
    expect(latest.hasButton("重试保存")).toBe(false);
    expect(message.info).not.toHaveBeenCalled();
  });
});

describe("room switch saves across unmount", () => {
  async function switchWithPendingSave() {
    let stored = layout;
    getLayout.mockImplementation(async () => stored);
    saveLayout.mockImplementation((value: typeof layout) => {
      stored = value;
    });
    const holdNextSave = () => {
      const pending = deferred<void>();
      saveLayout.mockImplementationOnce(async (value: typeof layout) => {
        await pending.promise;
        stored = value;
      });
      return pending;
    };
    const pending = holdNextSave();
    const room = await mount();
    room.click("管理");
    await flush();
    room.resize(0, "2x2");
    await flush();
    room.click("移除");
    await flush();
    room.click("添加", 1);
    await flush();
    expect(room.player().option.url).toBe("b-1");
    expect(saveLayout).toHaveBeenCalledOnce();
    unmount();
    return { pending, holdNextSave, saved: () => stored.rooms.map(({ id }) => id) };
  }

  it("skips the superseded empty board when the old page drains its saves", async () => {
    const { pending, saved } = await switchWithPendingSave();
    pending.resolve();
    await flush();
    expect(saved()).toEqual(["b"]);
    expect(
      saveLayout.mock.calls.map(([value]) => value.rooms.map((r: { id: string }) => r.id)),
    ).toEqual([["a"], ["b"]]);
  });

  it("does not start the old room when reopening before the switch is saved", async () => {
    const { pending, saved } = await switchWithPendingSave();
    const reopened = await mount();
    pending.resolve();
    await flush();
    expect(saved()).toEqual(["b"]);
    expect.soft(reopened.player().option.url).toBe("b-1");
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["b"]]);
  });

  it("keeps a removal on the reopened board when the older save completes", async () => {
    const { pending, saved } = await switchWithPendingSave();
    const reopened = await mount();
    reopened.click("管理");
    await flush();
    reopened.click("移除");
    await flush();
    expect(reopened.player()).toBeUndefined();
    expect(saveLayout).toHaveBeenCalledOnce();
    pending.resolve();
    await flush();
    expect(saved()).toEqual([]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
  });

  it("reads the saved layout normally after the switch finishes", async () => {
    const { pending } = await switchWithPendingSave();
    pending.resolve();
    await flush();
    const reopened = await mount();
    expect(getLayout).toHaveBeenCalledTimes(2);
    expect(reopened.player().option.url).toBe("b-1");
  });

  it("ignores a retained toolbar callback after the new board has been cleared", async () => {
    const { pending, saved } = await switchWithPendingSave();
    const listeners = vi.mocked(window.addEventListener).mock.calls.slice();
    expect(listeners.map(([name, , capture]) => [name, capture])).toEqual([
      ["keydown", true],
      ["keydown", true],
      ["keydown", false],
    ]);
    const reopened = await mount();
    reopened.click("管理");
    await flush();
    reopened.click("移除");
    await flush();
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "m",
      ctrlKey: true,
    });
    for (const [name, listener, capture] of listeners) {
      expect(window.removeEventListener).toHaveBeenCalledWith(name, listener, capture);
      if (name === "keydown" && typeof listener === "function") listener(event);
    }
    pending.resolve();
    await flush();
    expect.soft(event.defaultPrevented).toBe(false);
    expect(saved()).toEqual([]);
  });

  it("lets the current page retry a failed save of the switch it resumed", async () => {
    const { pending, holdNextSave, saved } = await switchWithPendingSave();
    const finalSave = holdNextSave();
    const reopened = await mount();
    pending.resolve();
    await flush();
    expect(saved()).toEqual(["a"]);
    expect(reopened.hasButton("重试保存")).toBe(false);
    finalSave.reject(new Error("save failed"));
    await flush();
    expect(reopened.hasButton("重试保存")).toBe(true);
    reopened.click("重试保存");
    await flush();
    expect(saved()).toEqual(["b"]);
    expect(reopened.hasButton("重试保存")).toBe(false);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["b"]]);
  });

  it("keeps a superseded save failure off the reopened board", async () => {
    const { pending, holdNextSave, saved } = await switchWithPendingSave();
    const finalSave = holdNextSave();
    pending.resolve();
    await flush();
    const reopened = await mount();
    const removal = holdNextSave();
    reopened.click("管理");
    await flush();
    reopened.click("移除");
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(2);
    finalSave.reject(new Error("obsolete"));
    await flush();
    expect(saveLayout).toHaveBeenCalledTimes(3);
    expect.soft(reopened.hasButton("重试保存")).toBe(false);
    removal.resolve();
    await flush();
    expect(saved()).toEqual([]);
    expect(reopened.hasButton("重试保存")).toBe(false);
    expect(message.error).not.toHaveBeenCalled();
  });

  it("preserves the last volume flush through two remounts and a failed old write", async () => {
    const { pending, saved } = await switchWithPendingSave();
    const reopened = await mount();
    const player = fakePlayer();
    reopened.player().onReady(player);
    player.volume = 0.35;
    player.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(249);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    const latest = await mount();
    player.volume = 0.1;
    player.emit("video:volumechange");
    pending.reject(new Error("old save failed"));
    await vi.advanceTimersByTimeAsync(250);
    expect(saved()).toEqual(["b"]);
    expect(saveLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout.mock.lastCall?.[0].rooms).toMatchObject([{ id: "b", volume: 0.35 }]);
    expect(latest.player().option).toMatchObject({ url: "b-1", volume: 0.35 });
    expect(latest.hasButton("重试保存")).toBe(false);
  });

  it("does not announce a failed desktop save while switching rooms", async () => {
    vi.stubGlobal("window", { ...window, isWeb: false });
    const first = deferred<void>();
    saveLayout.mockReturnValueOnce(first.promise);
    const room = await mount();
    room.click("管理");
    await flush();
    const change = room.hideTitleBar();
    await flush();
    room.click("移除");
    await flush();
    room.click("添加", 1);
    await flush();
    first.reject(new Error("old save failed"));
    await change;
    await flush();
    expect(room.player().option.url).toBe("b-1");
    expect(room.hasButton("重试保存")).toBe(false);
    expect(message.info).not.toHaveBeenCalled();
  });
});

describe("monitor playback", () => {
  it("keeps danmaku backoff while replacing an expired stream beside a playing room", async () => {
    vi.stubGlobal("WebSocket", { OPEN: 1 });
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    api.getStreamUrl.mockResolvedValueOnce({ url: "a-expired" });
    createSocket.mockImplementationOnce(createMonitorDanmaSocket);
    const connect = vi.mocked(getMonitorDanmaSocket).mockRejectedValue(new Error("unavailable"));
    const room = await mount();
    const other = room.player(1);
    const visiblePlayer = () => ({
      ...fakePlayer(),
      artplayerPluginDanmuku: { option: { visible: true } },
    });
    const expired = room.player();
    expect(expired.option.url).toBe("a-expired");
    expired.onReady(visiblePlayer());
    other.onReady(visiblePlayer());
    await flush();
    expect(connect).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(250);
    expired.onError();
    await flush();
    expect(room.tile()).toContain("播放失败");
    expect(room.player()).toBe(other);
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect.soft(connect).toHaveBeenCalledOnce();

    api.getStreamUrl.mockResolvedValueOnce({ url: "a-fresh" });
    await room.click("刷新");
    await flush();
    expect(room.player().option.url).toBe("a-fresh");
    const fresh = visiblePlayer();
    room.player().onReady(fresh);
    expect(vi.getTimerCount()).toBe(2); // Recovery and the existing danmaku backoff.
    fresh.emit("video:playing");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(749);
    expect.soft(connect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(api.getLiveInfo.mock.calls).toEqual([
      [["a"], true],
      [["b"], true],
      [["a"], true],
    ]);
    expect(api.getStreamUrl.mock.calls).toEqual([["a"], ["b"], ["a"]]);
    expect(room.player(1)).toBe(other);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses a fresh stream and a new player on a management refresh", async () => {
    const room = await mount();
    expect(room.player().option.url).toBe("a-1");
    const previous = room.player();
    api.getStreamUrl.mockResolvedValueOnce({ url: "a-2" });
    await room.click("刷新");
    await flush();
    expect(api.getLiveInfo).toHaveBeenLastCalledWith(["a"], true);
    expect(room.player()).not.toBe(previous);
    expect(room.player().option.url).toBe("a-2");
  });

  it("uses the same fresh lookup from the player's refresh control", async () => {
    const room = await mount();
    const player = fakePlayer();
    room.player().onReady(player);
    api.getStreamUrl.mockResolvedValueOnce({ url: "a-2" });
    player.controls.refreshStream.click();
    await flush();
    expect(player.reuseUrl).not.toHaveBeenCalled();
    expect(api.getLiveInfo).toHaveBeenCalledTimes(2);
    expect(api.getLiveInfo).toHaveBeenLastCalledWith(["a"], true);
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    expect(room.player().option.url).toBe("a-2");
  });

  it("refreshes both players independently and ignores retired controls", async () => {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const a = fakePlayer();
    const b = fakePlayer();
    room.player().onReady(a);
    room.player(1).onReady(b);
    const slow = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ url: "b-2" });
    a.controls.refreshStream.click();
    a.controls.refreshStream.click();
    b.controls.refreshStream.click();
    await flush();
    expect(room.tile()).toContain("正在检查");
    const newB = room.player();
    expect(newB.option.url).toBe("b-2");
    slow.resolve({ url: "a-2" });
    await flush();
    room.player().onReady(fakePlayer());
    a.controls.refreshStream.click();
    a.volume = 0.1;
    a.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(250);
    expect(api.getLiveInfo.mock.calls).toEqual([
      [["a"], true],
      [["b"], true],
      [["a"], true],
      [["b"], true],
    ]);
    expect(room.player().option.url).toBe("a-2");
    expect(room.player(1)).toBe(newB);
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("ignores stale live checks, stream results and rejections on rapid refresh", async () => {
    const room = await mount();
    const slowLive = deferred<typeof live>();
    const slowSuccess = deferred<{ url: string }>();
    const slowFailure = deferred<{ url: string }>();
    api.getLiveInfo.mockReturnValueOnce(slowLive.promise);
    api.getStreamUrl
      .mockReturnValueOnce(slowSuccess.promise)
      .mockReturnValueOnce(slowFailure.promise)
      .mockResolvedValueOnce({ url: "latest" });

    room.click("刷新");
    room.click("刷新");
    await flush();
    expect(room.player()).toBeUndefined();
    expect(room.tile()).toContain("正在检查");
    room.click("刷新");
    await flush();
    await room.click("刷新");
    await flush();
    const latest = room.player();
    expect(latest.option.url).toBe("latest");
    slowFailure.reject(new Error("old failure"));
    slowSuccess.resolve({ url: "old" });
    slowLive.resolve(live);
    await flush();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(4);
    expect(room.player()).toBe(latest);
    expect(room.player().option.url).toBe("latest");
  });

  it("does not revive an old URL when the latest live check fails", async () => {
    const room = await mount();
    const old = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(old.promise);
    room.click("刷新");
    await flush();
    api.getLiveInfo.mockRejectedValueOnce(new Error("live check failed"));
    await room.click("刷新");
    old.resolve({ url: "expired" });
    await flush();
    expect(room.tile()).toContain("播放失败，无法查询直播状态");
    expect(room.tile()).not.toContain("live check failed");
    expect(room.player()).toBeUndefined();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    await room.click("刷新");
    await flush();
    expect(api.getStreamUrl).toHaveBeenCalledTimes(3);
    expect(room.player().option.url).toBe("a-1");
  });

  it("keeps other rooms playing through offline, missing stream and recovery", async () => {
    getLayout.mockResolvedValueOnce({ rooms: rooms.map(({ id }) => ({ id, size: "1x1" })) });
    const room = await mount();
    const other = room.player(1);
    expect(other.option.url).toBe("b-1");
    api.getLiveInfo.mockResolvedValueOnce([{ living: false }]);
    await room.click("刷新");
    await flush();
    expect(room.tile()).toContain("未开播");
    expect(api.getStreamUrl).toHaveBeenCalledTimes(2);
    api.getStreamUrl.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("stream failed"));
    await room.click("刷新");
    await flush();
    expect(room.tile()).toContain("无法获取直播流");
    const missing = room.article("a").all("span")[0];
    await room.click("刷新");
    await flush();
    expect(room.article("a").all("span")[0]).not.toBe(missing);
    expect(room.tile()).toContain("无法获取直播流");
    expect(room.tile()).not.toContain("stream failed");
    expect(room.player()).toBe(other);
    await room.click("刷新");
    await flush();
    room.player().onError();
    await flush();
    expect(room.tile()).toContain("播放失败");
    api.getStreamUrl.mockResolvedValueOnce({ url: "recovered" });
    await room.click("刷新");
    await flush();
    expect(room.player().option.url).toBe("recovered");
    expect(room.player(1)).toBe(other);
    expect(api.getStreamUrl.mock.calls.filter(([id]) => id === "b")).toHaveLength(1);
  });

  it("ignores an old error even after removing and re-adding the same id", async () => {
    const room = await mount();
    const oldError = room.player().onError;
    room.click("移除");
    await flush();
    room.click("添加");
    await flush();
    const current = room.player();
    expect(current.option.url).toBe("a-1");
    oldError();
    await flush();
    expect(room.player()).toBe(current);
  });

  it("does not let a stale ready replace the new player or write its audio", async () => {
    const room = await mount();
    const oldReady = room.player().onReady;
    await room.click("刷新");
    await flush();
    const destroyed = fakePlayer();
    destroyed.isDestroy = true;
    room.player().onReady(destroyed);
    expect(destroyed.on).not.toHaveBeenCalled();
    const current = fakePlayer();
    room.player().onReady(current);
    const stale = fakePlayer();
    oldReady(stale);
    stale.volume = 0.1;
    stale.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(250);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(stale.on).not.toHaveBeenCalled();
    room.click("开声");
    expect(current.muted).toBe(false);
  });

  it("drops pending streams across a switch away and back", async () => {
    const room = await mount();
    const stream = deferred<{ url: string }>();
    api.getStreamUrl.mockReturnValueOnce(stream.promise);
    room.click("刷新");
    await flush();
    room.click("移除");
    await flush();
    room.click("添加", 1);
    await flush();
    expect(room.player().option.url).toBe("b-1");
    room.click("添加");
    await flush();
    stream.resolve({ url: "stale" });
    await flush();
    expect(room.player().option.url).toBe("b-1");
    expect(room.player(1).option.url).toBe("a-1");
  });

  it("does not request rooms after the layout resolves on an unmounted page", async () => {
    const pending = deferred<typeof layout>();
    getLayout.mockReturnValueOnce(pending.promise);
    await mount();
    unmount();
    pending.resolve(layout);
    await flush();
    expect(api.infoList).not.toHaveBeenCalled();
    expect(api.getLiveInfo).not.toHaveBeenCalled();
  });

  it("stops pagination and selected-room refresh on unmount", async () => {
    const pending = deferred<typeof list>();
    api.infoList.mockReturnValueOnce(pending.promise);
    await mount();
    unmount();
    pending.resolve({ data: rooms, pagination: { total: 101 } });
    await flush();
    expect(api.infoList).toHaveBeenCalledOnce();
    expect(api.getLiveInfo).not.toHaveBeenCalled();
    expect(saveLayout).not.toHaveBeenCalled();
  });

  it("does not fetch a stream for a pending live check after unmount", async () => {
    const pending = deferred<typeof live>();
    api.getLiveInfo.mockReturnValueOnce(pending.promise);
    await mount();
    unmount();
    pending.resolve(live);
    await flush();
    expect(api.getStreamUrl).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("flushes volume once on unmount and blocks late callbacks and timers", async () => {
    const room = await mount();
    const { onReady, onError } = room.player();
    const player = fakePlayer();
    onReady(player);
    player.volume = 0.35;
    player.emit("video:volumechange");
    await vi.advanceTimersByTimeAsync(249);
    expect(saveLayout).not.toHaveBeenCalled();
    unmount();
    await flush();
    expect(saveLayout).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ rooms: [expect.objectContaining({ volume: 0.35 })] }),
    );
    player.controls.refreshStream.click();
    const late = fakePlayer();
    onReady(late);
    late.volume = 0.05;
    late.emit("video:volumechange");
    onError();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.getLiveInfo).toHaveBeenCalledOnce();
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(late.on).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])("limits desktop save callbacks to this view (leave=%s)", async (leave) => {
    const close = vi.fn();
    vi.stubGlobal("window", { ...window, isWeb: false, close });
    const saving = deferred<void>();
    saveLayout.mockReturnValueOnce(saving.promise);
    const room = await mount();
    const change = room.hideTitleBar();
    const closing = room.click("关闭监控室窗口");
    await flush();
    expect(saveLayout).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    if (leave) unmount();
    saving.resolve();
    await Promise.all([change, closing]);
    expect.soft(close).toHaveBeenCalledTimes(leave ? 0 : 1);
    expect.soft(message.info).toHaveBeenCalledTimes(leave ? 0 : 1);
  });
});
