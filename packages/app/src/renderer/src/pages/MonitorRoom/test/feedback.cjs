// Run with node from the workspace root.
const assert = require("node:assert/strict");
const { mount, run } = require("./viewport.cjs");

// A visible status box can still contain only the room name. Measure the text before scrolling.
function visibleText(status) {
  const box = status.getBoundingClientRect();
  const nodes = document.createTreeWalker(status, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let text = "";
  while (nodes.nextNode()) {
    const node = nodes.currentNode;
    for (let i = 0; i < node.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect();
      if (
        r.width > 0 && r.left >= box.left && r.right <= box.right &&
        r.top >= box.top && r.bottom <= box.bottom &&
        status.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      ) text += node.data[i];
    }
  }
  return text;
}

async function check(context) {
  const page = await context.newPage();
  page.setDefaultTimeout(2000);
  await page.setViewportSize({ width: 320, height: 240 });
  await mount(page, Array(9).fill("1x1"), { allLive: true });
  await page.addStyleTag({ content: "n-spin { flex: none; width: 20px; height: 20px }" });
  const other = await page.locator('[data-room-id="1"] mock-player').elementHandle();
  const failures = [];
  let samples = 0;
  const tile = (id) => page.locator(`[data-room-id="${id}"]`);
  async function expectFeedback(id, expected) {
    const status = tile(id).locator('[role="status"]');
    assert.ok((await status.textContent()).includes(expected));
    const visible = await status.evaluate(visibleText);
    samples++;
    if (!visible.includes(expected)) failures.push({ ...page.viewportSize(), id, expected, visible });
  }

  await page.evaluate(() => window.notice.onRetryChange({ paused: false, retry() {} }));
  for (const id of ["3", "2"]) {
    const room = tile(id);
    const name = await room.getAttribute("aria-label");
    await room.locator("mock-player").dispatchEvent("video:ended");
    await expectFeedback(id, "直播流已结束");
    const action = room.getByRole("button", { name: "刷新状态 " + name, exact: true });
    await page.evaluate(() => {
      window.checkLive = () => new Promise((resolve) => {
        window.offline = () => resolve([{ living: false }]);
      });
    });
    await action.click();
    await expectFeedback(id, "正在检查");
    assert.equal(await room.locator("button").count(), 0);
    await page.evaluate(() => window.offline());
    await expectFeedback(id, "直播间未开播");
    await page.evaluate(() => {
      window.checkLive = async () => { throw new Error("播放失败"); };
    });
    await action.click();
    await expectFeedback(id, "播放失败");
  }

  // Reading the last line of the old message must not hide a fast retry's result.
  const longRoom = tile("2");
  const longName = await longRoom.getAttribute("aria-label");
  const status = longRoom.locator('[role="status"]');
  assert.ok((await status.textContent()).includes(longName));
  assert.ok(await status.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0;
  }));
  await page.evaluate(() => { window.checkLive = async () => [{ living: false }]; });
  await longRoom.getByRole("button", { name: "重试播放 " + longName, exact: true }).click();
  await expectFeedback("2", "直播间未开播");

  // Reserve space for a non-overlay scrollbar as well as the headless default.
  const gutter = await page.addStyleTag({ content: `
    article [role=status] { scrollbar-gutter: stable }
    article [role=status]::-webkit-scrollbar { width: 16px }
  ` });
  await page.evaluate(() => {
    window.checkLive = async () => { throw new Error("Network Error"); };
  });
  await longRoom.locator("button").click();
  await expectFeedback("2", "网络请求失败");
  await page.setViewportSize({ width: 370, height: 240 });
  await expectFeedback("2", "网络请求失败");
  await page.setViewportSize({ width: 320, height: 330 });
  await page.evaluate(() => { document.body.style.fontSize = "16px"; });
  await expectFeedback("2", "网络请求失败");
  await page.evaluate(() => { document.body.style.fontSize = ""; });
  await page.evaluate(() => window.notice.onRetryChange(null));
  await page.setViewportSize({ width: 601, height: 541 });
  await expectFeedback("2", "网络请求失败");
  await gutter.evaluate((el) => el.remove());
  for (const [width, height] of [[320, 240], [480, 300], [601, 320], [601, 541], [640, 600]]) {
    await page.setViewportSize({ width, height });
    await expectFeedback("2", "网络请求失败");
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await expectFeedback("2", longName + "：网络请求失败，请检查网络连接");
  assert.ok(await other.evaluate((node) => node.isConnected));
  const ids = Array.from({ length: 9 }, (_, i) => String(i + 1));
  assert.deepEqual(await page.evaluate(() => window.calls), {
    checks: [...ids, "3", "3", "2", "2", "2", "2"], streams: ids, saves: 0,
  });
  if (failures.length) console.table(failures);
  assert.equal(failures.length, 0, "result must be visible without scrolling");
  console.log(samples, "feedback checks OK");
}

run(check);
