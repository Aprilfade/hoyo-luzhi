// Run with node from the workspace root.
const assert = require("node:assert/strict");
const { mount, run } = require("./viewport.cjs");

async function check(context) {
  const page = await context.newPage();
  await mount(page, ["1x1", "1x1"], { allLive: true });
  await page.addStyleTag({ content: "mock-player { display: block; width: 100%; height: 100% }" });
  await page.evaluate(() => {
    // F belongs only to the fixture. Use a key gesture to request real DOM fullscreen.
    for (const tile of document.querySelectorAll("article")) {
      tile.addEventListener("keydown", (event) => {
        if (event.key === "f") tile.querySelector("mock-player").requestFullscreen();
      });
    }
  });
  const press = (key) => page.keyboard.press(key);
  const state = () => page.evaluate(() => ({
    full: document.fullscreenElement?.closest("article")?.dataset.roomId ?? null,
    focus: document.activeElement.closest("article")?.dataset.roomId ?? null,
    muted: Array.from(document.querySelectorAll("mock-player"), (el) => el.player.muted),
    saves: window.calls.saves,
  }));
  const settle = () => page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  ));
  const expectState = async (label, expected) => {
    assert.deepEqual(await state(), expected, label);
  };
  const enterTile = async (key) => {
    await press(key);
    await page.waitForFunction(() => !!document.fullscreenElement, null, { timeout: 1500 });
    await settle();
  };

  await press("Tab"); // Manage
  await press("Tab"); // A
  await press("Tab"); // B
  const start = { full: null, focus: "2", muted: [true, true], saves: 0 };
  assert.deepEqual(await state(), start);
  await enterTile("f");
  assert.equal((await state()).full, "2");
  await press("m");
  const audible = { full: "2", focus: null, muted: [true, false], saves: 1 };
  await expectState("M with focus on the document", audible);
  await press("Escape");
  await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 1500 });
  await settle();
  await expectState("keyboard exit", { ...audible, full: null, focus: "2" });
  await press("m");
  await expectState("M after exit", { ...start, saves: 2 });

  // A stationary pointer over A re-enters A when B shrinks back into the grid.
  await page.locator("article").last().focus();
  await page.locator("article").first().hover();
  await enterTile("f");
  assert.equal((await state()).full, "2");
  await page.evaluate(() => document.exitFullscreen());
  await settle();
  await press("m");
  await expectState("after API exit over A", {
    ...start, muted: [true, false], saves: 3,
  });

  // A focusable player control must keep focus and get the first chance to handle Escape.
  await page.evaluate(() => {
    const player = document.querySelectorAll("mock-player")[1];
    const button = document.createElement("button");
    button.textContent = "全屏";
    button.onclick = () => player.requestFullscreen();
    player.append(button, document.createElement("input"));
    const exit = document.exitFullscreen.bind(document);
    window.exits = 0;
    document.exitFullscreen = () => {
      window.exits++;
      return exit();
    };
  });
  const control = page.locator("mock-player button");
  await control.focus();
  await enterTile("Enter");
  await page.evaluate(() => {
    for (const options of [
      { repeat: true }, { isComposing: true }, { ctrlKey: true }, { shiftKey: true },
      { altKey: true }, { metaKey: true }, { canceled: true },
    ]) {
      const e = new KeyboardEvent("keydown", {
        key: "Escape", bubbles: true, cancelable: true, ...options,
      });
      if (options.canceled) e.preventDefault();
      document.activeElement.dispatchEvent(e);
    }
  });
  await page.locator("mock-player input").focus();
  await press("m");
  await press("Escape");
  await settle();
  assert.equal(await page.evaluate(() => window.exits), 0);
  assert.equal((await state()).full, "2");
  await control.focus();
  await control.evaluate((el) => el.addEventListener("keydown", (event) => {
    if (event.key === "Escape") document.exitFullscreen();
  }, { once: true }));
  await press("Escape");
  await page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 1500 });
  await settle();
  const exits = await page.evaluate(() => window.exits);
  assert.equal(exits, 1, "the player already exited");
  assert.ok(await control.evaluate((el) => el === document.activeElement));
  await press("m");
  await expectState("retained focus", { ...start, saves: 4 });

  // Page-wide fullscreen still allows normal tile shortcuts. External fullscreen is left alone.
  await page.evaluate(() => document.querySelector("#app").requestFullscreen());
  await settle();
  assert.ok(await page.evaluate(() => document.fullscreenElement === document.querySelector("#app")));
  await press("m");
  await expectState("whole board fullscreen", { ...start, muted: [true, false], saves: 5 });
  await page.evaluate(() => document.exitFullscreen());
  await page.evaluate(() =>
    document.body.appendChild(document.createElement("section")).requestFullscreen(),
  );
  await settle();
  await press("Escape");
  await settle();
  assert.equal(await page.evaluate(() => window.exits), exits + 1);
  await page.evaluate(() => document.exitFullscreen());
  assert.deepEqual(await page.evaluate(() => [calls.checks, calls.streams]), [["1", "2"], ["1", "2"]]);
  console.log("Fullscreen mute and exit OK");
}

run(check);
