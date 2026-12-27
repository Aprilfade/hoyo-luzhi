import { describe, expect, it } from "vitest";
import { XMLParser } from "fast-xml-parser";
import { layoutScrollDanmu, renderScrollFrame } from "../../src/danmu/scroll.js";

const screen = { width: 600, height: 64, lineHeight: 32, scrollSeconds: 6, duration: 20 };
const measure = (text: string) => text.length * 10;
const short = { ts: 0, text: "a".repeat(6) };
const long = { ts: 1, text: "W".repeat(60) };

describe("逐帧转义滚动弹幕正文", () => {
  const unit = "中ABCD&<>";
  const escaped = "中ABCD&amp;&lt;&gt;";
  const bodies = (svg: string) =>
    Array.from(svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g), (match) => match[1]);

  it.each([4095, 4096, 4097])("原文长度为 %i 个码元时分块保留跨界代理对、已有实体和结束标记", (length) => {
    // 第 1024、2048、3072 个码元分别落在高代理对、已有实体和第二个 ]> 内。
    const tail = "x".repeat(length - 3073);
    const text = "&".repeat(1023) + "😀" + "<".repeat(1022) + "&lt;" + "W".repeat(1019) + "]]>" + tail;
    const expected =
      "&amp;".repeat(1023) + "😀" + "&lt;".repeat(1022) + "&amp;lt;" + "W".repeat(1019) + "]]&gt;" + tail;
    expect(text.length).toBe(length);
    const plan = layoutScrollDanmu([{ ts: 0, text }], screen, measure);
    const parser = new XMLParser({ parseTagValue: false });
    for (const time of [0, 1, 6, 5.999999]) {
      const svg = renderScrollFrame(plan, time);
      if (time === 6) {
        expect(bodies(svg)).toHaveLength(0);
        continue;
      }
      expect(bodies(svg)[0] === expected).toBe(true);
      expect(parser.parse(svg).svg.svg.text === text).toBe(true);
    }
  });

  it("确定性混合超长正文跨预算回跳保持 XML 往返", () => {
    const alphabet = ["A", "中", "😀", "&", "<", ">", "\uD800", "\uDC00", "\u0001", "\uFEFF"];
    const sizes = [255, 4096, 262145];
    const sanitize = (text: string) =>
      text.replace(/[\r\n\t]/g, " ").replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, "\uFFFD");
    let state = 407;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
    for (const size of sizes) {
      let source = "";
      while (source.length < size) source += alphabet[Math.floor(random() * alphabet.length)];
      const sample = source.slice(0, size - 1) + "A";
      const expected = sanitize(sample);
      const plan = layoutScrollDanmu([{ ts: 0, text: sample }], screen, () => 100);
      expect(plan.items).toHaveLength(1);
      expect(plan.items[0].text).toBe(expected);
      for (const time of [0, 1, 5.999999, 0]) {
        const svg = renderScrollFrame(plan, time);
        expect(new XMLParser({ parseTagValue: false }).parse(svg).svg.svg.text).toBe(expected);
      }
    }
  });

  it("最宽实体块、无转义块和短尾交替时，回跳保留原文且不带出上一块的字符", () => {
    const full = "&".repeat(1024);
    const plain = "长W".repeat(512);
    const varied = "\uFEFF" + "😀<>".repeat(255) + "A\tB";
    const input = [
      full + plain + full + varied + "x",
      varied + full + plain + full + "\uD800<&",
    ].map((text, i) => ({ ts: i * 6, text }));
    const plan = layoutScrollDanmu(input, screen, measure);
    const expected = input.map(({ text }) =>
      text
        .replace("\t", " ")
        .replace("\uD800", "\uFFFD")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;"),
    );
    for (const time of [0, 6, 5.999999, 11.999999, 12, 6, 1]) {
      const texts = bodies(renderScrollFrame(plan, time));
      expect(texts.length).toBe(time === 12 ? 0 : 1);
      if (texts.length) expect(texts[0] === expected[Math.floor(time / 6)]).toBe(true);
    }
  });

  it.each([127, 128, 129])("首尾采样 8 至 9 个特殊字符，末块为 %i 时中间内容也完整转义", (size) => {
    const block = (left: number, right: number, middle: string) =>
      "&".repeat(left).padEnd(64, "W") + middle + ">".repeat(right).padStart(64, "x");
    const dense = "<😀>".repeat(224);
    const text =
      block(8, 8, dense) +
      block(8, 9, dense) +
      block(9, 8, dense) +
      block(9, 9, "中W".repeat(448)) +
      "<".repeat(size);
    const expected = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const plan = layoutScrollDanmu([{ ts: 0, text }], screen, measure);
    expect(text.length).toBe(4096 + size);
    for (const time of [1, 2, 0]) {
      const svg = renderScrollFrame(plan, time);
      expect(bodies(svg)[0] === expected).toBe(true);
      expect(new XMLParser({ parseTagValue: false }).parse(svg).svg.svg.text === text).toBe(true);
    }
  });

  it.each(["&", "<", ">", "&<", "&>", "<>", "&<>"])(
    "密集块前后的稀疏区间只在 %s 时保持全文，包含无特殊字符的区间",
    (symbols) => {
      const sparse = symbols.padStart(1024, "x");
      const dense = unit.repeat(128);
      const text = sparse + dense + "W".repeat(1024) + dense + sparse;
      const expected = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const layout = layoutScrollDanmu([{ ts: 0, text }], screen, measure);
      for (const time of [1, 2, 6, 1]) {
        const result = bodies(renderScrollFrame(layout, time));
        expect(result.length).toBe(time === 6 ? 0 : 1);
        if (result.length) expect(result[0] === expected).toBe(true);
      }
    },
  );

  it("满轨切换、离场和回跳只输出当前正文一次，布局不增加序列化字段", () => {
    const options = { ...screen, height: 256, scrollSeconds: 5, duration: 10, wideLaneCount: 2 };
    const input = Array.from({ length: 18 }, (_, i) => ({
      ts: i < 9 ? 0 : 5,
      text: i + unit.repeat(1024),
      user: "unused-name",
    }));
    const plan = layoutScrollDanmu(input, options, () => 98304);
    expect(plan.dropped.capacity).toBe(2);
    const before = JSON.stringify(plan);
    Object.freeze(plan);
    for (const item of plan.items) Object.freeze(item);
    for (const time of [0, 1, 4.999999, 5, 7, 10, 9, -1, 1, NaN, 5, 0]) {
      const svg = renderScrollFrame(plan, time);
      const texts = bodies(svg);
      expect(texts.length).toBe(time >= 0 && time < 10 ? 8 : 0);
      const offset = time < 5 ? 0 : 9;
      expect(texts.every((body, i) => body === i + offset + escaped.repeat(1024))).toBe(true);
      expect(svg.includes("unused-name")).toBe(false);
      expect(svg.includes('role="group" aria-label="滚动弹幕"')).toBe(true);
    }
    expect(JSON.stringify(plan) === before).toBe(true);
  });

  it("decorative item SVGs stay hidden from assistive technology while the group remains labeled", () => {
    const plan = layoutScrollDanmu([{ ts: 0, text: "accessible<&>" }], screen, measure);
    const svg = renderScrollFrame(plan, 1);
    expect(svg).toContain('role="group" aria-label="滚动弹幕"');
    expect(svg).toMatch(/<svg x="[^"]+" y="[^"]+" width="[^"]+" height="[^"]+" overflow="hidden" aria-hidden="true">/);
    expect((svg.match(/aria-hidden="true"/g) ?? []).length).toBe(1);
  });

  it("高密度同屏短正文跨帧重复时保持转义、轨位和回跳结果", () => {
    const groups = Array.from({ length: 20 }, (_, group) =>
      Array.from({ length: 8 }, (_, lane) => ({
        ts: group * 6,
        text: `${group}-${lane}&<>中英`,
      })),
    ).flat();
    const layout = layoutScrollDanmu(
      groups,
      { ...screen, height: 256, duration: 120 },
      (text) => text.length * 12,
    );
    expect(layout.items).toHaveLength(groups.length);
    expect(layout.items.map((item) => item.lane)).toEqual(
      Array.from({ length: groups.length }, (_, index) => index % 8),
    );
    for (const time of [0, 1, 5.999999, 6, 7, 11.999999, 12, 0, 60, 119.999999]) {
      const visibleGroup = Math.floor(time / 6);
      const expected = groups
        .slice(visibleGroup * 8, visibleGroup * 8 + 8)
        .map(({ text }) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"));
      expect(bodies(renderScrollFrame(layout, time))).toEqual(time >= 120 ? [] : expected);
    }
  });

  it("一次性短正文挤压缓存时保留热门正文的回读结果", () => {
    const hot = "热门<&>中英";
    const input = [
      { ts: 0, text: hot },
      ...Array.from({ length: 64 }, (_, index) => ({ ts: 0, text: `一次-${index}&<>` })),
      { ts: 0, text: hot },
      ...Array.from({ length: 64 }, (_, index) => ({ ts: 0, text: `一次-${index + 64}&<>` })),
    ];
    const layout = layoutScrollDanmu(
      input,
      { ...screen, height: 32 * input.length },
      (text) => text.length * 10,
    );
    const expected = input.map(({ text }) =>
      text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    );
    expect(layout.items).toHaveLength(input.length);
    for (const time of [1, 2, 3, 6, 1, 2]) {
      expect(bodies(renderScrollFrame(layout, time))).toEqual(time === 6 ? [] : expected);
    }
  });

  it("short cache hit then plain text and special text keeps exact output", () => {
    const special = "hot<&>text";
    const plain = "plain text without XML marks";
    const layout = layoutScrollDanmu([{ ts: 0, text: special }], screen, measure);
    let text = special;
    const changing = {
      ...layout,
      items: [
        {
          ...layout.items[0],
          get text() {
            return text;
          },
        },
      ],
    };
    const escaped = special.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    expect(bodies(renderScrollFrame(changing, 1))).toEqual([escaped]);
    text = plain;
    expect(bodies(renderScrollFrame(changing, 1))).toEqual([plain]);
    text = special;
    expect(bodies(renderScrollFrame(changing, 1))).toEqual([escaped]);
  });
  it("相同索引、宽度和时刻的布局交错绘制，正文改变后不能沿用旧 x 坐标", () => {
    const a = layoutScrollDanmu([{ ts: 0, text: unit.repeat(128) }], screen, measure);
    const b = layoutScrollDanmu([{ ts: 0, text: "B".repeat(1024) }], screen, measure);
    let text = a.items[0].text;
    const item = {
      ...a.items[0],
      get text() {
        return text;
      },
    };
    const changing = { ...a, items: [item] };
    const first = renderScrollFrame(changing, 1);
    expect(first === renderScrollFrame(a, 1)).toBe(true);
    expect(first === renderScrollFrame(b, 1)).toBe(false);
    text = b.items[0].text;
    expect(renderScrollFrame(changing, 1) === renderScrollFrame(b, 1)).toBe(true);
    text = "&lt;]]>😀".repeat(128);
    const svg = renderScrollFrame(changing, 1);
    expect(bodies(svg)[0] === "&amp;lt;]]&gt;😀".repeat(128)).toBe(true);
    expect(new XMLParser({ parseTagValue: false }).parse(svg).svg.svg.text === text).toBe(true);
    expect(renderScrollFrame(a, 1) === first).toBe(true);
  });

  it("转义前长度临界、转义后刚好用满及超出预算的正文均不截断", () => {
    const cases = [
      [255, ""],
      [256, ""],
      [52428, "ABCD"],
      [52428, "ABCDE"],
    ] as const;
    for (const [count, suffix] of cases) {
      const text = "&".repeat(count) + suffix;
      const expected = "&amp;".repeat(count) + suffix;
      const plan = layoutScrollDanmu([{ ts: 0, text }, { ts: 0, text }], screen, measure);
      for (const t of [1, 2, 1]) {
        const result = bodies(renderScrollFrame(plan, t));
        expect(result.length).toBe(2);
        expect(result.every((body) => body === expected)).toBe(true);
      }
    }
  });

  it.each(["&", "<", ">", "😀", "]]>", "&lt;"])("剩余额度在 %s 内耗尽时，回读全文不丢字也不重复转义", (boundary) => {
    // 转义后还剩 1 个码元。覆盖实体、代理对及原文含有类 XML 标记的情况。
const head = "&".repeat(52428) + "中AB";
    const text = head + boundary + "中文W<>&😀";
    const expected = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const plan = layoutScrollDanmu([{ ts: 0, text }, { ts: 0, text }], screen, measure);
    for (const t of [0, 1, 2, 5.999999, 6, 2, 1, 0]) {
      const svg = renderScrollFrame(plan, t);
      const result = bodies(svg);
      expect(result.length).toBe(t === 6 ? 0 : 2);
      expect(result.every((body) => body === expected)).toBe(true);
      expect(/[\p{Cs}]/u.test(svg)).toBe(false);
    }
  });

  it("前后同屏条目改变剩余额度，离场、回跳及动态改文不复用旧片段", () => {
    const main = "中ABCD&<>".repeat(14564);
    const input = [
      { ts: 0, text: "A&".repeat(4096) },
      { ts: 2, text: main + "x" },
      { ts: 4, text: "<B>".repeat(4096) },
    ];
    const layout = layoutScrollDanmu(input, { ...screen, height: 96, wideLaneCount: 2 }, measure);
    expect(layout.items.map((item) => item.lane)).toEqual([0, 1, 2]);
    const items = layout.items.map((item) => ({ ...item }));
    const plan = { ...layout, items };
    for (const t of [2, 2.5, 3, 4, 4.5, 5, 6, 6.5, 7, 8, 6, 4, 3, 3, 3]) {
      if (t === 7) items[1].text = main + "x";
      if (t === 8) items[1].text = "x" + main.slice(1) + "x";
      const svg = renderScrollFrame(plan, t);
      const active = items.filter((item) => t >= item.ts && t < item.ts + screen.scrollSeconds);
      const result = bodies(svg);
      expect(result.length).toBe(active.length);
      for (const [i, { text }] of active.entries()) {
        const expected = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        expect(result[i] === expected).toBe(true);
      }
      expect(svg === renderScrollFrame({ ...plan }, t)).toBe(true);
    }
  });

  it("纯文本前缀、超出原文长度上限以及后续小条目均保持完整", () => {
    const first = "x".repeat(262143) + "&";
    const second = "<".repeat(262145);
    const third = "&".repeat(52000);
    const plan = layoutScrollDanmu(
      [first, second, third].map((text) => ({ text, ts: 0 })),
      { ...screen, height: 96 },
      measure,
    );
    const expected = ["x".repeat(262143) + "&amp;", "&lt;".repeat(262145), "&amp;".repeat(52000)];
    for (const time of [1, 2, 3]) {
      const result = bodies(renderScrollFrame(plan, time));
      expect(result.length).toBe(3);
      expect(result.every((body, i) => body === expected[i])).toBe(true);
    }
  });

  it("同帧跨轨重复超限正文，夹杂不同内容或越过片尾后回跳仍逐条绘制", () => {
    const large = "中ABCD&<>".repeat(14563) + "W".repeat(11);
    const texts = [large, "&".repeat(52000), large, "x&>", large, large, large, large, "满轨"];
    const plan = layoutScrollDanmu(
      texts.map((text) => ({ text, ts: 0 })),
      { ...screen, height: 287, duration: 5, wideLaneCount: 2, balanceWideGaps: true },
      () => 98304,
    );
    const expected = texts.slice(0, 8).map((text) =>
      text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    );
    expect(expected[0].length).toBe(262145);
    expect(plan.items.map((item) => item.lane)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(plan.dropped.capacity).toBe(1);
    const before = JSON.stringify(plan);
    for (const t of [1, 2, 3, 5, 4.999999, NaN, 0, 1, 2]) {
      const svg = renderScrollFrame(plan, t);
      const result = bodies(svg);
      expect(result.length).toBe(t >= 0 && t < 5 ? 8 : 0);
      expect(result.every((body, i) => body === expected[i])).toBe(true);
      expect(svg.includes('role="group" aria-label="滚动弹幕"')).toBe(true);
    }
    expect(JSON.stringify(plan) === before).toBe(true);
  });

  it.each(["BAAAAAAA", "ABABABAB", "ABCDDCBA", "ABCDEFGH"])(
    "多份超限正文 %s 同刻入场时，完整保留每条的正文、位置和顺序",
    (order) => {
      const body = "中ABCD&<>".repeat(14563) + "W".repeat(10);
      const input = Array.from(order + "X", (tag) => ({ ts: 0, text: tag + body }));
      const layout = layoutScrollDanmu(
        input,
        { ...screen, height: 287, wideLaneCount: 2, balanceWideGaps: true },
        () => 98304,
      );
      const escaped = "中ABCD&amp;&lt;&gt;".repeat(14563) + "W".repeat(10);
      const expected = Array.from(order, (tag) => tag + escaped);
      expect(expected[0].length).toBe(262145);
      expect(layout.items.map((item) => item.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(layout.dropped.capacity).toBe(1);
      for (const t of [1, 2, 3, 6, 5.999999]) {
        const svg = renderScrollFrame(layout, t);
        const texts = bodies(svg);
        const rows = Array.from(svg.matchAll(/<svg x="[^"]+" y="([^"]+)"/g), (m) => Number(m[1]));
        expect(rows).toEqual(t === 6 ? [] : [0, 32, 64, 96, 128, 160, 192, 224]);
        expect(texts.length).toBe(rows.length);
        expect(texts.every((text, i) => text === expected[i])).toBe(true);
      }
    },
  );

  it.each([262143, 262144, 262145])("原文长度为 %i 时按实际内容区分相同前缀，换批及回跳无串扰", (size) => {
    const head = "x<>😀".repeat(4096).padEnd(size - 1, "W");
    const tags = "ABABDCDC";
    const input = Array.from(tags, (tag, i) => ({ ts: i < 4 ? 0 : 5, text: head + tag }));
    const layout = layoutScrollDanmu(
      input,
      { ...screen, height: 128, scrollSeconds: 5, duration: 10 },
      () => 98304,
    );
    const expected = head.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    expect(layout.items.length).toBe(8);
    expect(layout.items.every((item) => item.text.length === size)).toBe(true);
    for (const t of [0, 1, 2, 4.999999, 5, 6, 7, 10, 9, NaN, 1]) {
      const svg = renderScrollFrame(layout, t);
      const texts = bodies(svg);
      const offset = t < 5 ? 0 : 4;
      expect(texts.length).toBe(t >= 0 && t < 10 ? 4 : 0);
      expect(texts.every((body, i) => body === expected + tags[offset + i])).toBe(true);
      expect(svg.includes('role="group" aria-label="滚动弹幕"')).toBe(true);
    }
  });

  it("同帧超限项与能完整收录的项混排，下一帧原位改文不复用上帧的 x 坐标", () => {
    const large = "&".repeat(52429);
    const huge = "x".repeat(262144) + ">";
    const small = "<W>".repeat(100);
    const items = [huge, large, small, huge, large, small];
    const plan = layoutScrollDanmu(
      items.map((text) => ({ ts: 0, text, other: "ignored-field" })),
      { ...screen, height: 192 },
      () => 98304,
    );
    const layout = { ...plan, items: plan.items.map((item) => ({ ...item })) };
    for (const [i, text] of [large, small, huge, large, huge, small].entries()) {
      layout.items[i].text = text;
      const svg = renderScrollFrame(layout, 1);
      const texts = bodies(svg);
      expect(texts.length).toBe(6);
      expect(svg.includes("ignored-field")).toBe(false);
      for (const [j, item] of layout.items.entries()) {
        const expected = item.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
        expect(texts[j] === expected).toBe(true);
      }
    }
  });

  it.each([0, 2])("跨日 %i 条优先轨，八轨超限正文相邻时间步先拒绝再同轨共存", (wideLaneCount) => {
    const base = 86400;
    const step = 2 ** -36;
    const ticks = 5 * 2 ** 36;
    const cut = Number((98304n * BigInt(ticks) + 98903n) / 98904n);
    const time = (tick: number) => base + tick * step;
    const first = "&".repeat(52429);
    const second = "W<" + "x".repeat(262143);
    const input = [0, cut - 1, cut].flatMap((tick, batch) =>
      Array.from({ length: 8 }, (_, i) => ({
        ts: time(tick),
        text: (i + batch) % 3 === 0 ? first : second,
      })),
    );
    const plan = layoutScrollDanmu(
      input,
      { ...screen, height: 287, scrollSeconds: 5, duration: base + 10, wideLaneCount, balanceWideGaps: true },
      () => 98304,
    );
    expect(plan.dropped.capacity).toBe(8);
    expect(plan.items.map((item) => item.index)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23,
    ]);
    const front = "&amp;".repeat(52429);
    const back = "W&lt;" + "x".repeat(262143);
    for (const tick of [cut - 1, cut + 1, ticks - 1, ticks, cut + 1]) {
      const svg = renderScrollFrame(plan, time(tick));
      const rects = [...svg.matchAll(/<svg x="([^"]+)" y="([^"]+)" width="98304"/g)];
      const texts = bodies(svg);
      const starts = [0, cut].filter((start) => tick >= start && tick < start + ticks);
      expect(rects.length).toBe(starts.length * 8);
      expect(texts.length).toBe(rects.length);
      for (const [i, rect] of rects.entries()) {
        const start = starts[Math.floor(i / 8)];
        const batch = start === 0 ? 0 : 2;
        expect(texts[i] === ((i % 8 + batch) % 3 === 0 ? front : back)).toBe(true);
        expect(Number(rect[2])).toBe((i % 8) * 32);
        expect(Number(rect[1])).toBeCloseTo(600 - ((tick - start) * 98904) / ticks, 7);
        if (i >= 8) expect(Number(rect[1])).toBeGreaterThanOrEqual(Number(rects[i - 8][1]) + 98304);
      }
    }
  });
});

describe("滚动弹幕轨道", () => {
  it("入场相隔 50px 的长弹幕会追上短弹幕，应另选轨道", () => {
    const gapAt = (t: number) => 600 - 200 * (t - 1) - (660 - 110 * t);
    expect(gapAt(1)).toBe(50);
    expect(gapAt(2)).toBe(-40);
    const plan = layoutScrollDanmu([short, long], screen, measure);
    expect(plan.items.map((item) => item.lane)).toEqual([0, 1]);
    expect(plan.dropped.capacity).toBe(0);
  });

  it("同刻按原序保留，不占用不足一行的剩余高度，不为满轨项延期", () => {
    const burst = Array.from({ length: 100 }, () => short);
    const plan = layoutScrollDanmu(burst, { ...screen, height: 95 }, measure);
    expect(plan.laneCount).toBe(2);
    expect(plan.items.map((item) => [item.index, item.lane, item.ts])).toEqual([
      [0, 0, 0],
      [1, 1, 0],
    ]);
    expect(plan.dropped.capacity).toBe(98);
  });

  it("同轨能安全容纳多条，边缘恰好相接可复用，提前 1ms 则不行", () => {
    const plan = layoutScrollDanmu(
      [short, { ...long, ts: 2.999 }, { ...long, ts: 3 }, { ...short, ts: 6 }],
      { ...screen, height: 32 },
      measure,
    );
    expect(plan.items.map((item) => item.index)).toEqual([0, 2, 3]);
    expect(plan.dropped.capacity).toBe(1);
  });

  it("只在片尾之前相遇才算冲突", () => {
    const plan = layoutScrollDanmu([short, long], { ...screen, duration: 1.5 }, measure);
    expect(plan.items.map((item) => item.lane)).toEqual([0, 0]);
    expect(renderScrollFrame(plan, 1.499)).toContain(long.text);
    expect(renderScrollFrame(plan, 1.5)).not.toContain("<text");
  });

  it("未到开头、恰好离场和无效帧不绘制，允许反向定位", () => {
    const plan = layoutScrollDanmu([short], screen, measure);
    for (const t of [-0.001, 6, 20, NaN, Infinity]) {
      expect(renderScrollFrame(plan, t)).not.toContain("<text");
    }
    for (const t of [5.999, 0, 3]) expect(renderScrollFrame(plan, t)).toContain(short.text);
  });

  it("保留超长中英文正文，输出可解析的单行 SVG 文本，排除无关元数据", () => {
    const text = "弹幕".repeat(2048) + "W".repeat(4096) + "<tag>&";
    const input = [{ text, ts: 0, user: "unused-name" }];
    const plan = layoutScrollDanmu(input, screen, measure);
    const frame = renderScrollFrame(plan, 3);
    const doc = new XMLParser({ parseTagValue: false }).parse(frame);
    expect(doc.svg.svg.text).toBe(text);
    expect(frame).not.toContain(input[0].user);
    expect(frame).not.toContain("<tag>");
    expect(frame).toContain('role="group"');
  });
});

// 参考实现逐条对比同轨所有已接纳记录，不使用引擎的最短时间差或尾项优化。
it.each([1, 3, 8])("%i 条轨道与独立的全量区间检查一致性", (lanes) => {
  const options = { ...screen, height: lanes * 32, duration: 13, gap: 7 };
  const widths = [9, 65, 220, 600, 1_500, 98_304];
  const input = Array.from({ length: 400 }, (_, index) => ({
    ts: ((index * 137) % 260) / 20,
    text: String(widths[(index * 7 + Math.floor(index / 11)) % widths.length]),
  }));
  const expected: { index: number; lane: number; ts: number; width: number }[] = [];
  const x = (ts: number, width: number, t: number) =>
    options.width - ((options.width + width) / options.scrollSeconds) * (t - ts);
  const ordered = input.map(({ ts, text }, index) => ({ ts, width: Number(text), index }));
  ordered.sort((a, b) => a.ts - b.ts || a.index - b.index);
  for (const next of ordered) {
    for (let lane = 0; lane < lanes; lane++) {
      const safe = expected.every((prev) => {
        if (lane !== prev.lane) return true;
        const end = Math.min(prev.ts + options.scrollSeconds, options.duration);
        if (end <= next.ts) return true;
        return [next.ts, end].every((t) => {
          const separation = x(next.ts, next.width, t) - x(prev.ts, prev.width, t) - prev.width;
          return separation >= options.gap - 1e-7;
        });
      });
      if (safe) {
        expected.push({ ...next, lane });
        break;
      }
    }
  }
  const plan = layoutScrollDanmu(input, options, Number);
  expect(plan.items.map(({ text, ...item }) => item)).toEqual(expected);
  expect(plan.dropped.capacity).toBe(input.length - expected.length);
});

describe("宽弹幕优先轨", () => {
  const one = { ...screen, height: 32, wideLaneCount: 1 };

  it("默认和显式关闭保持原行为，启用后保留原时刻的宽弹幕", () => {
    const input = [short, long];
    const original = layoutScrollDanmu(input, { ...screen, height: 32 }, measure);
    const disabled = layoutScrollDanmu(input, { ...one, wideLaneCount: 0 }, measure);
    expect(disabled).toEqual(original);
    expect(original.items.map((item) => item.index)).toEqual([0]);
    const plan = layoutScrollDanmu(input, one, measure);
    expect(plan.items.map((item) => [item.index, item.ts])).toEqual([[1, 1]]);
    expect(plan.dropped.capacity).toBe(1);
  });

  it("按半屏阈值预留，同刻在宽弹幕内保持原序，剩余轨道仍按原序", () => {
    const input = ["299.99", "300", "301", "800"].map((text) => ({ ts: 0, text }));
    const plan = layoutScrollDanmu(input, { ...screen, wideLaneCount: 1 }, Number);
    expect(plan.items.map((item) => [item.index, item.lane])).toEqual([
      [0, 1],
      [1, 0],
    ]);
    expect(plan.dropped.capacity).toBe(2);
  });

  it("空档前后都要安全，恰好相接可以复用，乱序只测宽弹幕", () => {
    const input = [7, 4.7, 4, 1, 3.999, 10].map((ts, index) => ({
      ts,
      text: ts === 7 ? long.text : ts === 1 ? "V".repeat(60) : `${"a".repeat(5)}${index}`,
    }));
    let calls = 0;
    const plan = layoutScrollDanmu(input, one, (text) => {
      calls++;
      return measure(text);
    });
    expect(calls).toBe(input.length);
    expect(plan.items.map((item) => item.ts)).toEqual([1, 4, 7, 10]);
    expect(plan.dropped.capacity).toBe(2);
  });

  it("跨日偏移后预排项恰好安全，提前一微秒会追上", () => {
    const base = 86_400;
    const counts = [3, 2.999999].map((delta) => {
      const input = [{ ...short, ts: base }, { ...long, ts: base + delta }];
      const result = layoutScrollDanmu(input, { ...one, duration: base + 10 }, measure);
      expect(result.items.at(-1)?.index).toBe(1);
      return result.items.length;
    });
    expect(counts).toEqual([2, 1]);
  });

  it("空闲优先轨可放普通弹幕，片尾外的追尾无需拦截", () => {
    const input = [short, long];
    const cut = layoutScrollDanmu(input, { ...one, duration: 1.5 }, measure);
    expect(cut.items.map((item) => item.ts)).toEqual([0, 1]);
    const plain = layoutScrollDanmu([short, short], { ...screen, wideLaneCount: 2 }, measure);
    expect(plain.items.map((item) => item.lane)).toEqual([0, 1]);
  });

  it("超长中英文同刻到达，优先轨数量受完整行数限制", () => {
    const input = [short, { ts: 0, text: "x".repeat(4096) }, { ts: 0, text: "W".repeat(8192) }];
    const opts = { ...screen, wideLaneCount: 100 };
    const plan = layoutScrollDanmu(input, opts, measure);
    expect(plan.items.map((item) => item.index)).toEqual([1, 2]);
    expect(plan.items.map((item) => item.lane)).toEqual([0, 1]);
    expect(renderScrollFrame(plan, 3)).toContain(input[2].text);
    expect(renderScrollFrame(plan, 6)).not.toContain("<text");
    const none = layoutScrollDanmu(input, { ...opts, height: 31 }, measure);
    expect(none.dropped.capacity).toBe(3);
  });

  it("越界、不可测、空白内容都不能占用优先轨", () => {
    const input = [short, { ...long, ts: 20 }, { ...long, ts: NaN }, long, { ts: 0, text: " " }];
    const plan = layoutScrollDanmu(input, one, (text) => (text === long.text ? NaN : 60));
    expect(plan.items.map((item) => item.index)).toEqual([0]);
    expect(plan.dropped).toEqual({ invalidTime: 1, outside: 1, invalidText: 2, capacity: 0 });
  });

  it.each([1, 3, 8])("%i 轨乱序输入中独立核对所有同轨对的可见区间", (count) => {
    const opts = {
      ...screen,
      height: count * 32,
      duration: 13.25,
      gap: 9,
      wideLaneCount: Math.min(Math.ceil(count / 2), count - 1),
    };
    const widths = [20, 299, 300, 301, 800, 98_304, 64];
    const input = Array.from({ length: 500 }, (_, i) => ({
      ts: ((i * 73) % 265) / 20,
      text: String(widths[i % widths.length]),
    }));
    const plan = layoutScrollDanmu(input, opts, Number);
    expect(plan.items.length + plan.dropped.capacity).toBe(input.length);
    expect(new Set(plan.items.map((item) => item.index)).size).toBe(plan.items.length);
    const left = (item: (typeof plan.items)[number], t: number) =>
      opts.width - ((opts.width + item.width) / opts.scrollSeconds) * (t - item.ts);
    let shared = 0;
    for (const [i, next] of plan.items.entries()) {
      expect(next.ts).toBe(input[next.index].ts);
      expect(next.lane).toBeGreaterThanOrEqual(0);
      expect(next.lane).toBeLessThan(count);
      if (i > 0) expect(next.ts).toBeGreaterThanOrEqual(plan.items[i - 1].ts);
      for (const prev of plan.items.slice(0, i)) {
        if (prev.lane !== next.lane) continue;
        const end = Math.min(prev.ts + opts.scrollSeconds, opts.duration);
        if (end <= next.ts) continue;
        shared++;
        for (const t of [next.ts, end]) {
          const gap = left(next, t) - left(prev, t) - prev.width;
          expect(gap).toBeGreaterThanOrEqual(opts.gap - 1e-7);
        }
      }
    }
    expect(shared).toBeGreaterThan(0);
  });

  it("七种输入相位均缩短宽弹幕最长空档，默认模式与显式关闭一致", () => {
    const opts = { ...screen, width: 960, height: 256, gap: 8, scrollSeconds: 5 };
    const widths = [24, 60, 120, 528, 24, 48, 480];
    for (let phase = 0; phase < widths.length; phase++) {
      const input = Array.from({ length: 500 }, (_, i) => ({
        ts: i / 25,
        text: String(widths[(i + phase) % widths.length]),
      }));
      const original = layoutScrollDanmu(input, opts, Number);
      const priority = layoutScrollDanmu(input, { ...opts, wideLaneCount: 1 }, Number);
      expect(layoutScrollDanmu(input, { ...opts, wideLaneCount: 0 }, Number)).toEqual(original);
      const stats = (plan: typeof original) => {
        const wide = plan.items.filter((item) => item.width >= opts.width / 2);
        const times = [0, ...wide.map((item) => item.ts), opts.duration];
        const gaps = times.slice(1).map((time, i) => time - times[i]);
        return { longest: Math.max(...gaps), count: wide.length };
      };
      const before = stats(original);
      const after = stats(priority);
      expect(after.longest).toBeLessThan(before.longest);
      expect(after.count).toBeGreaterThan(before.count);
      // 固定样本中最多多出 12 条，防止用大量牺牲短弹幕来换取宽弹幕保留数。
expect(priority.dropped.capacity - original.dropped.capacity).toBeLessThanOrEqual(12);
    }
  });

  it.each([-1, 1.5, Infinity, NaN])("拒绝无效轨道 %s", (wideLaneCount) => {
    expect(() => layoutScrollDanmu([short], { ...screen, wideLaneCount }, measure)).toThrow(RangeError);
  });
});

describe("按测量宽度缩短优先轨的入场空档", () => {
  const one = { ...screen, height: 32, wideLaneCount: 1, balanceWideGaps: true };
  const dense = { ...one, width: 960, height: 256, gap: 8, scrollSeconds: 5 };
  const series = (pairs: number[][]) =>
    pairs.map(([ts, width], index) => ({ ts, text: `${width}.${"0".repeat(index + 1)}` }));
  const cycle = (widths: number[], length = 497, rate = 25) =>
    Array.from({ length }, (_, i) => ({ ts: i / rate, text: String(widths[i % widths.length]) }));
  type Plan = ReturnType<typeof layoutScrollDanmu>;

  function* widthOrders() {
    for (let a = 0; a < 7; a++) {
      for (let b = 0; b < 7; b++) {
        if (a === b) continue;
        const rest = [24, 60, 120, 24, 48];
        yield Array.from({ length: 7 }, (_, i) => (i === a ? 480 : i === b ? 528 : rest.shift()!));
      }
    }
  }

  function coverage(plan: Plan, widths = [480, 528]) {
    return widths.map((width) => {
      const group = plan.items.filter((item) => item.width === width);
      const times = [0, ...group.map((item) => item.ts), plan.screen.duration];
      const gap = Math.max(...times.slice(1).map((t, i) => t - times[i]));
      return { count: group.length, gap: +gap.toFixed(6) };
    });
  }

  // 与选轨算法独立，直接计算所有同轨共存项在区间两端的间距。
function checkGeometry(plan: Plan, input: { ts: number; text: string }[]) {
    const { width, duration, scrollSeconds, gap = 0 } = plan.screen;
    type Item = Plan["items"][number];
    const x = (item: Item, t: number) =>
      width - ((width + item.width) / scrollSeconds) * (t - item.ts);
    let minimum = Infinity;
    for (const [i, item] of plan.items.entries()) {
      const prev = plan.items[i - 1];
      if (prev && (prev.ts > item.ts || (prev.ts === item.ts && prev.index >= item.index))) {
        throw new Error("重复接纳或改变输入顺序");
      }
      if (item.ts !== input[item.index].ts || item.width !== Number(input[item.index].text)) {
        throw new Error("时间或宽度改动");
      }
      if (item.lane < 0 || item.lane >= plan.laneCount) throw new Error("越轨");
      for (let j = i - 1; j >= 0; j--) {
        const other = plan.items[j];
        const end = Math.min(other.ts + scrollSeconds, duration);
        // 合成时刻精确到微秒，恰好离场时按半开区间处理。
if (Math.round(end * 1e6) <= Math.round(item.ts * 1e6)) break;
        if (other.lane !== item.lane) continue;
        for (const t of [item.ts, end]) {
          minimum = Math.min(minimum, x(item, t) - x(other, t) - other.width);
        }
      }
    }
    expect(minimum).toBeGreaterThanOrEqual(gap - 1e-7);
  }

  it.each([1, 2])("每秒 40 条、%i 条优先轨，成组重选缩短单次替换无法消除的空档", (wideLaneCount) => {
    const widths = [24, 60, 120, 528, 24, 48, 480];
    const input = cycle(widths, 800, 40);
    const opts = { ...dense, wideLaneCount };
    const before = layoutScrollDanmu(input, { ...opts, balanceWideGaps: false }, Number);
    const after = layoutScrollDanmu(input, opts, Number);
    const fixed = (item: Plan["items"][number]) => item.width < 480 || item.lane >= wideLaneCount;
    expect(after.items.filter(fixed)).toEqual(before.items.filter(fixed));
    expect(after.dropped).toEqual(before.dropped);
    expect(after.dropped.capacity).toBe(wideLaneCount === 1 ? 304 : 319);
    checkGeometry(after, input);
    const [small, large] = coverage(after);
    expect(large.gap).toBeLessThanOrEqual(wideLaneCount === 1 ? 8.925 : 5.425);
    expect(small.gap).toBeLessThanOrEqual(4);
    expect(large.count).toBeGreaterThanOrEqual(wideLaneCount === 1 ? 4 : 6);
  });

  it.each([1, 2])("每秒 40 条、%i 条优先轨，42 种排列均无超过半片的空档", (wideLaneCount) => {
    const opts = { ...dense, wideLaneCount };
    const fixed = (item: Plan["items"][number]) => item.width < 480 || item.lane >= wideLaneCount;
    for (const widths of widthOrders()) {
      const input = cycle(widths, 800, 40);
      const before = layoutScrollDanmu(input, { ...opts, balanceWideGaps: false }, Number);
      const after = layoutScrollDanmu(input, opts, Number);
      const [small, large] = coverage(after);
      expect(small.gap).toBeLessThanOrEqual(wideLaneCount === 1 ? 3.875 : 1.75);
      expect(large.gap).toBeLessThanOrEqual(wideLaneCount === 1 ? 8.925 : 9.1);
      expect(large.count).toBeGreaterThanOrEqual(4);
      expect(after.dropped).toEqual(before.dropped);
      expect(after.items.filter(fixed)).toEqual(before.items.filter(fixed));
      checkGeometry(after, input);
    }
  });

  it("中点方案放不下时改试末段，不能用恰好在片尾的条目补位", () => {
    const input = cycle([24, 528, 60, 120, 24, 48, 480], 800, 40);
    const kept = (plan: Plan) => plan.items.filter((i) => i.width === 528).map((i) => i.ts);
    const plan = layoutScrollDanmu(input, dense, Number);
    expect(kept(plan)).toEqual([0.025, 0.2, 9.125, 18.05, 19.975]);
    expect(plan.dropped.capacity).toBe(310);
    checkGeometry(plan, input);

    input[799].ts = dense.duration;
    const cut = layoutScrollDanmu(input, dense, Number);
    expect(kept(cut)).toEqual([0.025, 0.2, 9.125, 19.8]);
    expect(cut.dropped).toMatchObject({ outside: 1, capacity: 309 });
    checkGeometry(cut, input);
  });

  // 三段可独立补位的输入，按最长空档选择时依次尝试各段候选。
const threeChains = (delta = 0) =>
    series([
      [1, 300], [3, 300], [3.4, 400], [5, 300], [5.8 + delta, 300], [7.8, 300],
      [9.8, 300], [10.2, 400], [11.8, 300], [12.6, 300], [14.6, 300],
      [16.6, 300], [17, 400], [18.6, 300], [19.4, 300], [21.4, 300],
    ]);

  it("逐轮按新轨迹补位，第三轮差一微秒时完整保留前两轮", () => {
    for (const delta of [0, -1e-6, 1e-6]) {
      const input = threeChains(delta).reverse();
      let calls = 0;
      const plan = layoutScrollDanmu(input, { ...one, duration: 22 }, (text) => {
        calls++;
        return Number(text);
      });
      expect(calls).toBe(input.length);
      expect(plan.items.map((i) => i.ts)).toEqual([
        1, ...(delta === 0 ? [3.4, 5.8] : [3, 5]), 7.8, 10.2, 12.6, 14.6, 17, 19.4, 21.4,
      ]);
      expect(coverage(plan, [400])[0].gap).toBe(delta === 0 ? 6.8 : 10.2);
      expect(plan.dropped.capacity).toBe(6);
      checkGeometry(plan, input);
    }
  });

  it("后续轮次仍跳过同刻竞争，不撤销已完成的重排", () => {
    for (const ts of [3.4, 5.8]) {
      const input = [...threeChains(), { ts, text: "300" }];
      const plan = layoutScrollDanmu(input, { ...one, duration: 22 }, Number);
      expect(plan.items.map((i) => i.ts)).toEqual([1, 3, 5, 7.8, 10.2, 12.6, 14.6, 17, 19.4, 21.4]);
      expect(plan.dropped.capacity).toBe(7);
      checkGeometry(plan, input);
    }
  });

  it("即使第四段也能合法补位，成组重选仍只运行三轮", () => {
    const input = [
      ...threeChains(),
      ...series([[23.4, 300], [23.8, 400], [25.4, 300], [26.2, 300], [28.2, 300]]),
    ];
    const plan = layoutScrollDanmu(input, { ...one, duration: 31 }, Number);
    expect(plan.items.filter((i) => i.width === 400).map((i) => i.ts)).toEqual([10.2, 17, 23.8]);
    expect(plan.dropped.capacity).toBe(8);
    checkGeometry(plan, input);
  });

  it("先后换入超长英文和中文，按原文和原时刻回跳，不带出额外字符", () => {
    const chinese = "x".repeat(4096);
    const english = "W".repeat(8192);
    const input = [1, 5, 7, 12, 13, 15, 19, 21, 26, 27, 29].map((ts) => ({
      ts,
      text: ts === 7 ? chinese : ts === 21 ? english : "短句",
      extra: "unused-field",
    }));
    const plan = layoutScrollDanmu(input, { ...one, duration: 32 }, (text) =>
      text === "短句" ? 300 : text.length * (text === english ? 12 : 24),
    );
    expect(plan.items.map((i) => i.ts)).toEqual([1, 7, 13, 15, 21, 27, 29]);
    expect(plan.dropped.capacity).toBe(4);
    for (const [ts, body] of [[21, english], [7, chinese]] as const) {
      expect(renderScrollFrame(plan, ts + 6)).not.toContain(body);
      expect(renderScrollFrame(plan, ts + 6 - 1e-6)).toContain(body);
      const frame = renderScrollFrame(plan, ts + 3);
      expect(frame).toContain('role="group" aria-label="滚动弹幕"');
      expect(frame).toContain('x="-48852"');
      expect(frame).toContain(body);
      expect(frame).not.toContain(input[0].extra);
    }
  });

  it("连换两项时两侧恰好安全，任一侧差一微秒都要保留整段原排布", () => {
    for (const base of [0, 86_400]) {
      for (const delta of [0, -1e-6, 1e-6]) {
        const input = series([
          [1, 300], [3, 300], [3.4, 400], [5, 300], [5.8 + delta, 300], [7.8, 300],
        ]);
        for (const item of input) item.ts += base;
        let calls = 0;
        const plan = layoutScrollDanmu(input.reverse(), { ...one, duration: base + 20 }, (text) => {
          calls++;
          return Number(text);
        });
        expect(calls).toBe(input.length);
        expect(plan.items.map((x) => x.index)).toEqual(delta === 0 ? [5, 3, 1, 0] : [5, 4, 2, 0]);
        expect(plan.dropped.capacity).toBe(2);
      }
    }
  });

  it("普通项、同刻竞争或片尾使后续无法补齐时不提交部分替换", () => {
    const prefix = [[1, 300], [3, 300], [3.4, 400], [5, 300]];
    for (const tail of [
      [[5.8, 300], [7, 100]],
      [[5.8, 300], [5.8, 300], [7.8, 300]],
      [[5.8, 300], [7, 300], [20, 300]],
      [[5.8, 301], [7.8, 300]],
    ]) {
      const input = series([...prefix, ...tail]);
      const original = layoutScrollDanmu(input, { ...one, balanceWideGaps: false }, Number);
      const plan = layoutScrollDanmu(input, one, Number);
      expect(plan.items).toEqual(original.items);
      expect(plan.dropped).toEqual(original.dropped);
    }
  });

  it("即使能安全连换，也不能用一个宽度组完全消失换取另一个组入场", () => {
    const input = series([[0.5, 320], [3, 300], [3.5, 400], [5.2, 320], [6, 320], [8.5, 320]]);
    const plan = layoutScrollDanmu(input, one, Number);
    expect(plan.items.map((item) => item.index)).toEqual([0, 1, 3, 5]);
    const alternative = layoutScrollDanmu([input[0], input[2], input[4], input[5]], one, Number);
    expect(alternative.dropped.capacity).toBe(0);
  });

  it("超长中英文连换时保留原文和原时刻，不输出额外字段，全文离场后能反向定位", () => {
    for (const body of ["x".repeat(4096), "W".repeat(8192)]) {
      const input = [1, 5, 7, 12, 13, 15].map((ts) => ({
        ts,
        text: ts === 7 ? body : "300",
        extra: "unused-field",
      }));
      const plan = layoutScrollDanmu(input, one, (text) => (text === body ? 98_304 : 300));
      expect(plan.items.map((item) => item.ts)).toEqual([1, 7, 13, 15]);
      expect(renderScrollFrame(plan, 13)).not.toContain(body);
      expect(renderScrollFrame(plan, 12.999999)).toContain(body);
      const frame = renderScrollFrame(plan, 10);
      expect(frame).toContain('role="group" aria-label="滚动弹幕"');
      expect(frame).toContain('x="-48852"');
      expect(frame).toContain(body);
      expect(frame).not.toContain(input[2].extra);
    }
  });

  it("497 条反例中缩短单组 19.72 秒空档，不挤占普通项或增加丢弃", () => {
    const input = cycle([480, 24, 60, 120, 528, 24, 48]);
    const opts = { ...dense, wideLaneCount: 2 };
    const before = layoutScrollDanmu(input, { ...opts, balanceWideGaps: false }, Number);
    const after = layoutScrollDanmu(input, opts, Number);
    expect(coverage(before)).toEqual([
      { count: 2, gap: 19.72 },
      { count: 21, gap: 1.68 },
    ]);
    expect(coverage(after)).toEqual([
      { count: 11, gap: 2.08 },
      { count: 12, gap: 1.96 },
    ]);
    expect(after.dropped).toEqual(before.dropped);
    expect(after.dropped.capacity).toBe(168);
    const unchanged = (item: (typeof after.items)[number]) => item.width < 480 || item.lane >= 2;
    expect(after.items.filter(unchanged)).toEqual(before.items.filter(unchanged));
    expect(after.screen.balanceWideGaps).toBe(true);
  });

  it("多组宽弹幕同时为空时逐轮恢复入场且不改变容量", () => {
    const widths = [624, 24, 60, 120, 24, 576, 48, 60, 24, 120, 480, 48, 24, 60, 120, 528];
    const input = Array.from({ length: 700 }, (_, index) => ({
      ts: index / 35,
      text: String(widths[index % widths.length]),
    }));
    const options = { ...dense, wideLaneCount: 1 };
    const before = layoutScrollDanmu(input, { ...options, balanceWideGaps: false }, Number);
    const after = layoutScrollDanmu(input, options, Number);
    const groups = [480, 528, 576, 624];
    const count = (plan: Plan, width: number) => plan.items.filter((item) => item.width === width).length;
    expect(groups.some((width) => count(before, width) === 0)).toBe(true);
    expect(groups.every((width) => count(after, width) > 0)).toBe(true);
    expect(after.dropped).toEqual(before.dropped);
    checkGeometry(after, input);
  });

  it.each([1, 2])("%i 条优先轨对照全部 42 种等量排列，约束较差组和总丢弃", (wideLaneCount) => {
    let improved = 0;
    for (const widths of widthOrders()) {
      const input = cycle(widths);
      const opts = { ...dense, wideLaneCount };
      const before = layoutScrollDanmu(input, { ...opts, balanceWideGaps: false }, Number);
      const after = layoutScrollDanmu(input, opts, Number);
      checkGeometry(after, input);
      const oldGap = Math.max(...coverage(before).map((g) => g.gap));
      const newGap = Math.max(...coverage(after).map((g) => g.gap));
      expect(newGap).toBeLessThanOrEqual(oldGap);
      expect(newGap).toBeLessThanOrEqual(wideLaneCount === 1 ? 5.6 : 3.64);
      if (newGap < oldGap) improved++;
      expect(after.dropped).toEqual(before.dropped);
    }
    expect(improved).toBeGreaterThanOrEqual(wideLaneCount === 1 ? 39 : 7);
  });

  it("不等量、乱序和同刻混合输入中保留原有分组，最坏空档不扩大", () => {
    let seed = 407;
    function rand(limit: number) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed * limit) / 2 ** 32);
    }
    let changed = 0;
    for (let round = 0; round < 400; round++) {
      const width = [480, 600, 960, 1280][rand(4)];
      const duration = [10, 11.5, 19.92, 20][rand(4)];
      const opts = {
        ...screen,
        width,
        duration,
        height: Math.max(1, 32 * rand(10) + rand(32)),
        scrollSeconds: [2, 3.25, 5, 6][rand(4)],
        gap: round % 12 === 0 ? width : [0, 3.5, 8, 11][rand(4)],
        wideLaneCount: rand(12),
      };
      const wide = [width / 2, width / 2 + 0.1, width * 0.55, width * 0.65, width, 98_304];
      const sizes = [24, 60, 120, width / 2 - 0.01, ...wide];
      const input = Array.from({ length: 300 }, () => ({
        ts: rand(20 * duration + 2) / 20,
        text: String(sizes[rand(sizes.length)]),
      }));
      const before = layoutScrollDanmu(input, opts, Number);
      const after = layoutScrollDanmu(input, { ...opts, balanceWideGaps: true }, Number);
      checkGeometry(after, input);
      expect(after.dropped).toEqual(before.dropped);
      expect(after.items.length).toBe(before.items.length);
      const a = coverage(before, wide);
      const b = coverage(after, wide);
      expect(b.every((g, i) => !a[i].count || g.count > 0)).toBe(true);
      expect(Math.max(...b.map((g) => g.gap))).toBeLessThanOrEqual(Math.max(...a.map((g) => g.gap)));
      const frequencies = new Map<number, number>();
      for (const { ts } of input) frequencies.set(ts, (frequencies.get(ts) ?? 0) + 1);
      const fixed = (item: Plan["items"][number]) =>
        item.width < width / 2 || item.lane >= opts.wideLaneCount || frequencies.get(item.ts)! > 1;
      expect(after.items.filter(fixed)).toEqual(before.items.filter(fixed));
      if (after.items.some((item, i) => item.index !== before.items[i].index)) changed++;
    }
    expect(changed).toBeGreaterThan(0);
  });

  it("乱序输入只测一次，候选需同时满足前后间距，跨日偏移仍精确到微秒", () => {
    for (const base of [0, 86_400]) {
      for (const delta of [-1e-6, 0, 1e-6]) {
        const input = series([[7, 300], [4 + delta, 600], [1, 300], [3, 300]]);
        for (const item of input) item.ts += base;
        let calls = 0;
        const plan = layoutScrollDanmu(input, { ...one, duration: base + 20 }, (text) => {
          calls++;
          return Number(text);
        });
        expect(calls).toBe(4);
        expect(plan.items.map((item) => item.index)).toEqual([2, delta === 0 ? 1 : 3, 0]);
        expect(plan.items.map((item) => item.ts)).toEqual([
          base + 1,
          base + (delta === 0 ? 4 : 3),
          base + 7,
        ]);
      }
    }
  });

  it("超长中英文可按原时刻替换，保持全文、无障碍分组和半开区间", () => {
    for (const text of ["x".repeat(4096), "W".repeat(8192)]) {
      const input = [1, 5, 7, 13].map((ts) => ({
        ts,
        text: ts === 7 ? text : "300",
        extra: "unused-field",
      }));
      const plan = layoutScrollDanmu(input, one, (line) => (line === text ? 98_304 : 300));
      expect(plan.items.map((item) => item.ts)).toEqual([1, 7, 13]);
      const frame = renderScrollFrame(plan, 10);
      expect(frame).toContain('x="-48852"');
      expect(frame).toContain('role="group" aria-label="滚动弹幕"');
      expect(frame).not.toContain(input[2].extra);
      for (const t of [6.999999, 13, 20, NaN]) expect(renderScrollFrame(plan, t)).not.toContain(text);
      for (const t of [12.999999, 10, 7]) expect(renderScrollFrame(plan, t)).toContain(text);
    }
  });

  it("有下一次入场时不把原组空档扩大到候选组空档之外，也不改动同刻竞争", () => {
    for (const input of [
      series([[1, 300], [3, 300], [4, 600], [7, 600], [16, 300]]),
      series([[1, 300], [3, 300], [3, 300], [4, 600], [7, 300]]),
      series([[1, 300], [3, 300], [4, 600], [4, 500], [7, 300]]),
    ]) {
      const original = layoutScrollDanmu(input, { ...one, balanceWideGaps: false }, Number);
      expect(layoutScrollDanmu(input, one, Number).items).toEqual(original.items);
    }
  });

  it("缺省、显式关闭和零优先轨保持原输入", () => {
    const input = cycle([24, 60, 120, 528, 24, 48, 480], 500);
    const { balanceWideGaps, ...options } = dense;
    const before = layoutScrollDanmu(input, options, Number);
    expect(layoutScrollDanmu(input, { ...options, balanceWideGaps: false }, Number)).toEqual(before);
    const off = { ...options, wideLaneCount: 0 };
    expect(layoutScrollDanmu(input, { ...off, balanceWideGaps }, Number)).toEqual(
      layoutScrollDanmu(input, off, Number),
    );
  });
});

describe("时间和输入边界", () => {
  it("分数行高恰好铺满时不丢轨，差一微像素则不越轨", () => {
    for (const [height, expected] of [[93.3, 3], [93.299999, 2]]) {
      const plan = layoutScrollDanmu(
        [short, short, short],
        { ...screen, height, lineHeight: 31.1 },
        measure,
      );
      expect(plan.laneCount).toBe(expected);
      expect(plan.items).toHaveLength(expected);
    }
  });

  it("计算得出的小数片尾和起点遵守左闭右开", () => {
    const cut = layoutScrollDanmu(
      [short, { ...long, ts: 0.3 }],
      { ...screen, duration: 0.1 + 0.2 },
      measure,
    );
    expect(cut.dropped.outside).toBe(1);
    expect(renderScrollFrame(cut, 0.3)).not.toContain("<text");
    const start = layoutScrollDanmu([{ ...short, ts: 0.1 + 0.2 }], screen, measure);
    expect(renderScrollFrame(start, 0.3)).toContain('x="600"');
    expect(renderScrollFrame(start, 0.299999)).not.toContain("<text");
  });

  it("大绝对时刻下片尾前的合法帧仍然绘制", () => {
    const duration = 1e12 + 10;
    const plan = layoutScrollDanmu(
      [{ ts: duration - 0.5, text: "x" }],
      { ...screen, duration, scrollSeconds: 1 },
      () => 100,
    );
    const time = duration - 0.0001;
    expect(time).toBeLessThan(duration);
    expect(plan.items).toHaveLength(1);
    expect(renderScrollFrame(plan, time)).toContain("x");
    expect(renderScrollFrame(plan, duration)).not.toContain("<text");
  });

  it("超长中文和英文按完整宽度处理，能从末帧跳回首帧", () => {
    const chinese = "x".repeat(4096);
    const english = "W".repeat(8192);
    const plan = layoutScrollDanmu(
      [short, { ts: 1, text: chinese }, { ts: 1, text: english }],
      { ...screen, height: 96 },
      (text) => text.length * (text === chinese ? 24 : 12),
    );
    expect(plan.items.map((item) => item.lane)).toEqual([0, 1, 2]);
    expect(plan.items.slice(1).map((item) => item.width)).toEqual([98304, 98304]);
    expect(renderScrollFrame(plan, 7)).not.toContain("<text");
    const frame = renderScrollFrame(plan, 4);
    expect(frame).toContain(chinese);
    expect(frame).toContain(english);
    expect(frame).toContain('x="-48852"');
    expect(renderScrollFrame(plan, 0)).not.toContain(english);
  });

  it("小数相加恰好离场，前一微秒仍可见", () => {
    const plan = layoutScrollDanmu(
      [{ ...short, ts: 0.1 }],
      { ...screen, scrollSeconds: 0.2 },
      measure,
    );
    expect(renderScrollFrame(plan, 0.299999)).toContain(short.text);
    expect(renderScrollFrame(plan, 0.3)).not.toContain("<text");
  });

  it.each([0, 3600, 86400])("%is 偏移下精确复用，提前一微秒仍拒绝", (base) => {
    const plan = layoutScrollDanmu(
      [0.2, 0.299999, 0.3].map((ts) => ({ ts: base + ts, text: "x" })),
      { ...screen, height: 32, width: 900, scrollSeconds: 1, duration: base + 2 },
      () => 100,
    );
    expect(plan.items.map((item) => item.index)).toEqual([0, 2]);
  });

  it("入场和追尾都要满足设定间距，恰好离场无需等待额外间距", () => {
    const plan = layoutScrollDanmu(
      [
        short,
        { ...long, ts: 3.29 },
        { ...long, ts: 3.3 },
        { ...short, ts: 6.59 },
        { ...short, ts: 6.6 },
      ],
      { ...screen, height: 32, gap: 60 },
      measure,
    );
    expect(plan.items.map((item) => item.index)).toEqual([0, 2, 4]);
    const expired = layoutScrollDanmu([long, { ...short, ts: 7 }], { ...screen, gap: 700 }, measure);
    expect(expired.items.map((item) => item.lane)).toEqual([0, 0]);
  });

  it("区分无效时间、越界、空白及不可测文本，先筛时间再测宽，保持输入不变", () => {
    const times = [NaN, 20, 19.999, -0.001, Infinity, 0, 1, 2, 3, 4];
    const input = times.map((ts, i) => Object.freeze({ ts, text: i === 6 ? "  " : String(i) }));
    const calls: string[] = [];
    const plan = layoutScrollDanmu(Object.freeze(input), screen, (text, size) => {
      expect(size).toBe(24);
      calls.push(text);
      return ({ "7": NaN, "8": 0, "9": Infinity } as Record<string, number>)[text] ?? 20;
    });
    expect(calls).toEqual(["5", "7", "8", "9", "2"]);
    expect(plan.items.map((item) => item.index)).toEqual([5, 2]);
    expect(plan.dropped).toEqual({ invalidTime: 2, outside: 2, invalidText: 4, capacity: 0 });
    expect(input.map((item) => item.ts)).toEqual(times);
  });

  it("保留代理对并替换非法 XML 字符，测宽与输出一致", () => {
    const input = [{ ts: 0, text: "甲😀\n乙\t\u0000\ud800" }];
    const expected = "甲😀 乙 \uFFFD\uFFFD";
    const plan = layoutScrollDanmu(input, screen, (text) => {
      expect(text).toBe(expected);
      return 100;
    });
    expect(renderScrollFrame(plan, 2)).toContain(expected);
  });

  it("清洗全部非法 XML 控制码点而保留合法 Emoji，测宽与解析结果一致", () => {
    const invalid = String.fromCharCode(1, 11, 12, 14, 127, 0xd800, 0x41, 0xdc00, 0xfffe, 0xffff);
    const source = `A😀${invalid}Z`;
    const expected = `A😀${"\uFFFD".repeat(6)}A${"\uFFFD".repeat(3)}Z`;
    let measuredText = "";
    const plan = layoutScrollDanmu([{ ts: 0, text: source }], screen, (text) => {
      measuredText = text;
      return 100;
    });
    expect(measuredText).toBe(expected);
    const frame = renderScrollFrame(plan, 1);
    expect(frame).toContain(`>${expected}</text>`);
    expect(new XMLParser({ parseTagValue: false }).parse(frame).svg.svg.text).toBe(expected);
  });

  it("零片长和零完整轨道分别计为越界和容量不足", () => {
    const noTime = layoutScrollDanmu([short], { ...screen, duration: 0 }, measure);
    const noRoom = layoutScrollDanmu([short], { ...screen, height: 31 }, measure);
    expect(noTime.dropped.outside).toBe(1);
    expect(noRoom.laneCount).toBe(0);
    expect(noRoom.dropped.capacity).toBe(1);
    expect(renderScrollFrame(noRoom, 0)).not.toContain("<text");
  });

  it.each([
    { gap: -1 },
    { width: 0 },
    { duration: Infinity },
    { scrollSeconds: NaN },
    { height: -10 },
    { lineHeight: Number.MIN_VALUE },
    { scrollSeconds: 1e-50 },
  ])("拒绝无法使用的配置 %j", (overrides) => {
    expect(() => layoutScrollDanmu([short], { ...screen, ...overrides }, measure)).toThrow(RangeError);
  });

  it("无法表示的总行程不输出非法 SVG 坐标", () => {
    const plan = layoutScrollDanmu(
      [short],
      { ...screen, width: Number.MAX_VALUE },
      () => Number.MAX_VALUE,
    );
    expect(plan.dropped.invalidText).toBe(1);
    expect(renderScrollFrame(plan, 0)).not.toMatch(/Infinity|NaN/);
  });
});

it("large absolute tail boundary keeps the previous representable timestamp", () => {
  const duration = 1e12 + 10;
  const ts = duration - 0.0001;
  expect(ts).toBeLessThan(duration);
  expect(duration - ts).toBeGreaterThan(0);
  const plan = layoutScrollDanmu(
    [{ ts, text: "tail" }],
    { ...screen, duration, scrollSeconds: 1 },
    () => 100,
  );
  expect(plan.dropped.outside).toBe(0);
  expect(plan.items).toHaveLength(1);
  expect(renderScrollFrame(plan, ts)).toContain("tail");
  expect(renderScrollFrame(plan, duration)).not.toContain("<text");
});

it("large absolute timestamps reject a one-step-early same-lane follow", () => {
  const base = 1e12;
  const plan = layoutScrollDanmu(
    [
      { ts: base, text: "a" },
      { ts: base + 1 - 0.0001, text: "b" },
    ],
    { ...screen, height: 32, duration: base + 10 },
    () => 10_000_000_000,
  );
  expect(plan.items.map((item) => item.index)).toEqual([0]);
  expect(plan.dropped.capacity).toBe(1);
});

it.each([0, 1])("大偏移下超长中英文相撞时分轨，优先轨 %i", (wideLaneCount) => {
  const base = 1e12;
  const step = 2 ** -13;
  const input = [
    { ts: base, text: "x".repeat(4096) },
    { ts: base + 8142 * step, text: "W".repeat(8192) },
  ];
  const options = { ...screen, duration: base + 2, scrollSeconds: 1, wideLaneCount };
  const measureLong = (text: string) => text.length * (text.startsWith("x") ? 24 : 12);
  // 600 px 画布，两条 98304 px 矩形。第 8142 步仍交叠，第 8143 步已分开。
expect(98304 - 98904 * 8142 * step).toBe(3.662109375);
  const two = layoutScrollDanmu(input, options, measureLong);
  expect(two.items.map((item) => item.lane)).toEqual([0, 1]);
  const one = { ...options, height: 32 };
  expect(layoutScrollDanmu(input, one, measureLong).dropped.capacity).toBe(1);
  const safe = [input[0], { ...input[1], ts: base + 8143 * step }];
  expect(layoutScrollDanmu(safe, one, measureLong).items.map((item) => item.lane)).toEqual([0, 0]);
});

it("大偏移下离场时间向下舍入时，末帧仍绘制且整屏间距不能提前复用", () => {
  const base = 1e12;
  const last = base + 1;
  const next = last + 2 ** -13;
  const plan = layoutScrollDanmu(
    [
      { ts: base, text: "base" },
      { ts: last, text: "last" },
      { ts: next, text: "next" },
    ],
    { ...screen, height: 32, gap: 600, scrollSeconds: 1.00005, duration: base + 2 },
    () => 98304,
  );
  expect(plan.items.map((item) => item.index)).toEqual([0, 2]);
  expect(renderScrollFrame(plan, next)).not.toContain("base");
  expect(renderScrollFrame(plan, next)).toContain("next");
  expect(renderScrollFrame(plan, last)).toContain("base");
});

it("跨时间偏移核对密集采样下的同轨间距", () => {
  const width = 960;
  const lineHeight = 32;
  const scrollSeconds = 5;
  const gap = 8;
  const relativeInput = Array.from({ length: 120 }, (_, index) => ({
    ts: ((index * 37) % 400) / 40,
    text: String([24, 60, 120, 480, 528, 98304][index % 6]),
  }));
  const x = (item: { ts: number; width: number }, time: number) =>
    width - ((width + item.width) / scrollSeconds) * (time - item.ts);

  for (const base of [0, 3_600, 86_400, 1e9, 1e12]) {
    const duration = base + 20;
    const input = relativeInput.map((item) => ({ ...item, ts: base + item.ts }));
    const plan = layoutScrollDanmu(
      input,
      {
        width,
        height: 256,
        lineHeight,
        scrollSeconds,
        duration,
        gap,
        wideLaneCount: 2,
        balanceWideGaps: true,
      },
      Number,
    );
    expect(plan.items.length + plan.dropped.capacity).toBe(input.length);
    expect(new Set(plan.items.map((item) => item.index)).size).toBe(plan.items.length);
    let shared = 0;
    for (let i = 0; i < plan.items.length; i++) {
      const next = plan.items[i];
      expect(next.ts).toBe(input[next.index].ts);
      expect(next.lane).toBeGreaterThanOrEqual(0);
      expect(next.lane).toBeLessThan(plan.laneCount);
      for (let j = 0; j < i; j++) {
        const prev = plan.items[j];
        if (prev.lane !== next.lane) continue;
        const end = Math.min(prev.ts + scrollSeconds, duration);
        if (end <= next.ts) continue;
        shared++;
        for (const time of [next.ts, end]) {
          const separation = x(next, time) - x(prev, time) - prev.width;
          expect(separation).toBeGreaterThanOrEqual(gap - 1e-7);
        }
      }
    }
    expect(shared).toBeGreaterThan(0);
  }
});

describe("时间舍入不能掩盖超长弹幕的实际位置", () => {
  const base = 2 ** 22;
  const step = 2 ** -30;
  const at = (tick: number) => base + tick * step;
  const options = { ...screen, duration: base + 1, scrollSeconds: 16384 * step };
  const chinese = "x".repeat(4096);
  const english = "W".repeat(8192);
  const measureLong = (text: string) => text.length * (text.startsWith("x") ? 24 : 12);
  const first = { ts: base, text: chinese };

  it.each([0, 1, 2])("优先 %i 条，提前不到一纳秒仍须分轨，下一步可复用", (wideLaneCount) => {
    const two = { ...options, wideLaneCount, balanceWideGaps: true };
    const one = { ...two, height: 32 };
    const early = { ts: at(16284), text: english };
    const safe = { ...early, ts: at(16285) };
    expect(98304 - (98904 * 16284) / 16384).toBe(3.662109375);
    const plan = layoutScrollDanmu([first, early], two, measureLong);
    expect(plan.items.map((item) => item.lane)).toEqual([0, 1]);
    expect(plan.dropped.capacity).toBe(0);
    expect(layoutScrollDanmu([first, early], one, measureLong).dropped.capacity).toBe(1);
    const reuse = layoutScrollDanmu([first, safe], one, measureLong);
    expect(reuse.items.map((item) => item.lane)).toEqual([0, 0]);
  });

  it("整屏间距只在前条完全离场时复用，回跳时不提前显示后条", () => {
    const plan = layoutScrollDanmu(
      [first, { ts: at(16383), text: "x" }, { ts: at(16384), text: english }],
      { ...options, height: 32, gap: 600 },
      measureLong,
    );
    expect(plan.items.map((item) => item.index)).toEqual([0, 2]);
    const next = renderScrollFrame(plan, at(16384));
    expect(next.includes(chinese)).toBe(false);
    expect(next.includes(english)).toBe(true);
    const last = renderScrollFrame(plan, at(16383));
    expect(last.includes(chinese)).toBe(true);
    expect(last.includes(english)).toBe(false);
    expect(last).toContain('x="-98297.96337890625"');
  });

  it("高速滚动时片尾前一步仍接收入场，精确片尾不测宽也不绘制", () => {
    const calls: string[] = [];
    const plan = layoutScrollDanmu(
      [{ ts: at(16383), text: "x" }, { ts: at(16384), text: "x" }],
      { ...options, duration: at(16384) },
      (text) => {
        calls.push(text);
        return 24;
      },
    );
    expect(calls).toEqual(["x"]);
    expect(plan.dropped.outside).toBe(1);
    expect(renderScrollFrame(plan, at(16383))).toContain("x");
    expect(renderScrollFrame(plan, at(16384))).not.toContain("<text");
  });

  it("跨日偏移、五秒滚动，按实际间距区分长弹幕的相邻时刻", () => {
    const start = 86400;
    const tick = 2 ** -36;
    const cut = 341512954028;
    const day = { ...screen, scrollSeconds: 5, duration: start + 10, height: 32 };
    expect(98304 - (98904 * cut * tick) / 5).toBeGreaterThan(1e-7);
    const plan = layoutScrollDanmu(
      [
        { ts: start, text: chinese },
        { ts: start + cut * tick, text: english },
        { ts: start + (cut + 1) * tick, text: english },
      ],
      day,
      measureLong,
    );
    expect(plan.items.map((item) => item.index)).toEqual([0, 2]);
  });

  it("同刻不同宽度的离场判断不受二分顺序影响", () => {
    const start = 86400;
    const day = { ...screen, scrollSeconds: 5, duration: start + 10 };
    for (const texts of [[chinese, "A"], ["A", chinese]]) {
      const plan = layoutScrollDanmu(texts.map((text) => ({ ts: start, text })), day, measureLong);
      expect(renderScrollFrame(plan, start + 5)).not.toContain("<text");
      expect(renderScrollFrame(plan, start + 5 - 2 ** -36).includes(chinese)).toBe(true);
      expect(renderScrollFrame(plan, start - 2 ** -36).includes(chinese)).toBe(false);
    }
  });

  it("跨日整屏间距下，短文本离场前仍需按后条的高速位移校验", () => {
    const start = 86400;
    const end = start + 5;
    const day = { ...screen, scrollSeconds: 5, duration: start + 10, height: 32, gap: 600 };
    const plan = layoutScrollDanmu(
      [
        { ts: start, text: "x" },
        { ts: end - 2 ** -36, text: english },
        { ts: end, text: english },
      ],
      day,
      measureLong,
    );
    expect(plan.items.map((item) => item.index)).toEqual([0, 2]);
  });

  it("片尾过滤在测宽之前也要保留跨日的前一个时间步", () => {
    const duration = 86400 + 2.5;
    const last = duration - 2 ** -36;
    const plan = layoutScrollDanmu(
      [{ ts: last, text: english }, { ts: duration, text: "x" }],
      { ...screen, scrollSeconds: 5, duration },
      measureLong,
    );
    expect(plan.items.map((item) => item.index)).toEqual([0]);
    expect(plan.dropped.outside).toBe(1);
    expect(renderScrollFrame(plan, last).includes(english)).toBe(true);
    expect(renderScrollFrame(plan, duration)).not.toContain("<text");
  });

  it.each([
    [0.1 + 0.2, 0.3, 0.1],
    [0.3 + 7.9, 8.2, 5],
  ])("小数片尾 %s 与 %s 在滚动 %s 秒时仍视为同一时刻", (duration, end, scrollSeconds) => {
    const plan = layoutScrollDanmu(
      [{ ts: end - scrollSeconds / 2, text: "x" }, { ts: end, text: "x" }],
      { ...screen, duration, scrollSeconds },
      measure,
    );
    expect(plan.dropped.outside).toBe(1);
    expect(renderScrollFrame(plan, end - 1e-6)).toContain("x");
    expect(renderScrollFrame(plan, end)).not.toContain("<text");
  });
});
