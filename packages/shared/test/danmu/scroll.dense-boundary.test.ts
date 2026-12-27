import { expect, it } from "vitest";
import { layoutScrollDanmu, renderScrollFrame } from "../../src/danmu/scroll.js";

type Rect = { x: number; y: number; width: number; height: number };

const measure = (text: string) => {
  let width = 0;
  for (const char of text) width += char.codePointAt(0)! < 128 ? 12 : 24;
  return width;
};

const rectangles = (svg: string): Rect[] =>
  Array.from(
    svg.matchAll(/<svg x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/g),
    (match) => ({
      x: Number(match[1]),
      y: Number(match[2]),
      width: Number(match[3]),
      height: Number(match[4]),
    }),
  );

const bodies = (svg: string) =>
  Array.from(svg.matchAll(/<text [^>]*>([^<]*)<\/text>/g), (match) => match[1]);

const hasOverlap = (rects: readonly Rect[], viewportWidth: number) =>
  rects.some((a, i) =>
    rects.some(
      (b, j) =>
        j > i &&
        Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y) &&
        Math.min(a.x + a.width, b.x + b.width, viewportWidth) -
          Math.max(a.x, b.x, 0) > 1e-7,
    ),
  );

type TimedItem = { ts: number; lane: number; width: number };

const xAt = (item: TimedItem, time: number, screen: { width: number; scrollSeconds: number }) =>
  screen.width -
  (screen.width + item.width) * ((time - item.ts) / screen.scrollSeconds);

// 将同轨两条弹幕的线性运动按可见边界和相互边界分段，避免 60/240 fps 取样漏掉短暂碰撞。
const hasContinuousOverlap = (
  first: TimedItem,
  second: TimedItem,
  screen: { width: number; scrollSeconds: number; duration: number },
) => {
  const start = Math.max(first.ts, second.ts, 0);
  const end = Math.min(
    first.ts + screen.scrollSeconds,
    second.ts + screen.scrollSeconds,
    screen.duration,
  );
  if (!(end > start)) return false;
  const slope = (item: TimedItem) => -(screen.width + item.width) / screen.scrollSeconds;
  const intercept = (item: TimedItem) =>
    screen.width + ((screen.width + item.width) * item.ts) / screen.scrollSeconds;
  const roots: number[] = [start, end];
  for (const item of [first, second]) {
    const itemSlope = slope(item);
    const itemIntercept = intercept(item);
    for (const boundary of [0, screen.width]) {
      roots.push((boundary - itemIntercept) / itemSlope);
    }
  }
  const differenceSlope = slope(first) - slope(second);
  if (differenceSlope !== 0) {
    const differenceIntercept = intercept(first) - intercept(second);
    for (const boundary of [-first.width, second.width]) {
      roots.push((boundary - differenceIntercept) / differenceSlope);
    }
  }
  const points = roots.filter((time) => time >= start && time <= end).sort((a, b) => a - b);
  for (let i = 0; i + 1 < points.length; i++) {
    const time = (points[i] + points[i + 1]) / 2;
    const firstX = xAt(first, time, screen);
    const secondX = xAt(second, time, screen);
    if (
      Math.min(firstX + first.width, secondX + second.width, screen.width) -
        Math.max(firstX, secondX, 0) >
      1e-7
    ) {
      return true;
    }
  }
  return false;
};

it("keeps dense same-screen tracks ordered and collision-free", () => {
  const screen = {
    width: 960,
    height: 256,
    lineHeight: 32,
    scrollSeconds: 5,
    duration: 20,
    gap: 8,
    wideLaneCount: 2,
    balanceWideGaps: true,
  };
  const phrases = [
    "alpha",
    "\u4e2d\u6587\u5f39\u5e55",
    "W".repeat(44),
    "\u6df7\u5408".repeat(12),
    "<&>",
  ];
  const input = Array.from({ length: 800 }, (_, index) => ({
    ts: index / 40,
    text: phrases[index % phrases.length],
  }));
  const plan = layoutScrollDanmu(input, screen, measure);
  let overlapFrames = 0;
  let peakVisible = 0;
  for (let frame = 0; frame < screen.duration * 60; frame++) {
    const time = frame / 60;
    const rendered = rectangles(renderScrollFrame(plan, time));
    const expected = plan.items.filter(
      (item) => time >= item.ts && time < item.ts + screen.scrollSeconds,
    );
    expect(rendered.length).toBe(expected.length);
    const visible = rendered.filter(
      (rect) => rect.x < screen.width && rect.x + rect.width > 0,
    );
    peakVisible = Math.max(peakVisible, visible.length);
    if (hasOverlap(visible, screen.width)) overlapFrames++;
  }
  expect(plan.items.length + plan.dropped.capacity).toBe(input.length);
  expect(
    plan.items.every((item) => item.lane >= 0 && item.lane < plan.laneCount),
  ).toBe(true);
  expect(overlapFrames).toBe(0);
  expect(peakVisible).toBeGreaterThan(plan.laneCount);
});

it("keeps ultra-wide bilingual text readable in the same dense sample", () => {
  const screen = {
    width: 960,
    height: 256,
    lineHeight: 32,
    scrollSeconds: 5,
    duration: 20,
    gap: 8,
    wideLaneCount: 2,
    balanceWideGaps: true,
  };
  const chinese = "中".repeat(4096);
  const english = "W".repeat(8192);
  const phrases = ["alpha", "中文弹幕", "W".repeat(44), "混合".repeat(12), "<&>"];
  const input = Array.from({ length: 800 }, (_, index) => ({
    ts: index / 40,
    text:
      index % 37 === 0 ? chinese : index % 53 === 0 ? english : phrases[index % phrases.length],
  }));
  const longInput = input.filter((item) => item.text.length > 1000);
  const plan = layoutScrollDanmu(input, screen, measure);
  const longItems = plan.items.filter((item) => item.text.length > 1000);
  expect(longInput).toHaveLength(37);
  expect(longItems).toHaveLength(8);
  expect(new Set(longItems.map((item) => item.lane))).toEqual(new Set([0, 1]));
  const retainedEnglish = longItems.filter((item) => item.text === english);
  expect(retainedEnglish).toHaveLength(4);
  expect(plan.items.length + plan.dropped.capacity).toBe(input.length);
  expect(plan.dropped.invalidTime + plan.dropped.outside + plan.dropped.invalidText).toBe(0);
  expect(renderScrollFrame(plan, 0)).toContain(chinese);
  expect(renderScrollFrame(plan, retainedEnglish[0].ts)).toContain(english);
  for (let first = 0; first < plan.items.length; first++) {
    for (let second = first + 1; second < plan.items.length; second++) {
      const a = plan.items[first];
      const b = plan.items[second];
      if (a.lane === b.lane) expect(hasContinuousOverlap(a, b, screen)).toBe(false);
    }
  }
});

it("proves dense same-lane geometry stays collision-free between frame ticks", () => {
  const screen = {
    width: 960,
    height: 256,
    lineHeight: 32,
    scrollSeconds: 5,
    duration: 20,
    gap: 8,
    wideLaneCount: 2,
    balanceWideGaps: true,
  };
  const phrases = ["alpha", "中文弹幕", "W".repeat(44), "混合".repeat(12), "<&>"];
  const input = Array.from({ length: 800 }, (_, index) => ({
    ts: index / 40,
    text: phrases[index % phrases.length],
  }));
  const plan = layoutScrollDanmu(input, screen, measure);
  let sameLanePairs = 0;
  for (let first = 0; first < plan.items.length; first++) {
    for (let second = first + 1; second < plan.items.length; second++) {
      const a = plan.items[first];
      const b = plan.items[second];
      if (a.lane !== b.lane) continue;
      sameLanePairs++;
      expect(hasContinuousOverlap(a, b, screen)).toBe(false);
    }
  }
  expect(sameLanePairs).toBeGreaterThan(1000);
});

it("preserves input order when all tracks enter on one timestamp", () => {
  const screen = {
    width: 960,
    height: 256,
    lineHeight: 32,
    scrollSeconds: 5,
    duration: 10,
    gap: 8,
    wideLaneCount: 2,
  };
  const input = Array.from({ length: 8 }, (_, index) => ({
    ts: 0,
    text: `item-${index}-${"W".repeat(100)}`,
  }));
  const plan = layoutScrollDanmu(input, screen, measure);
  expect(plan.items.map((item) => item.index)).toEqual(input.map((_, index) => index));
  expect(new Set(plan.items.map((item) => item.lane)).size).toBe(plan.items.length);
  expect(plan.dropped.capacity).toBe(0);
  expect(bodies(renderScrollFrame(plan, 1))).toEqual(input.map((item) => item.text));
});

it("keeps long bilingual text complete across a large absolute time boundary", () => {
  const chinese = "\u4e2d".repeat(4096);
  const english = "W".repeat(8192);
  const base = 1e12;
  const step = 2 ** -13;
  const screen = {
    width: 960,
    height: 64,
    lineHeight: 32,
    scrollSeconds: 1,
    duration: base + 2,
    gap: 8,
  };
  const input = [
    { ts: base, text: chinese },
    { ts: base + 8143 * step, text: english },
  ];
  const plan = layoutScrollDanmu(input, screen, (text) =>
    text === chinese ? text.length * 24 : text.length * 12,
  );
  expect(plan.items.map((item) => item.lane)).toEqual([0, 0]);
  expect(plan.dropped).toEqual({ invalidTime: 0, outside: 0, invalidText: 0, capacity: 0 });
  const frame = renderScrollFrame(plan, base + 8143 * step);
  expect(bodies(frame)).toEqual([chinese, english]);
  expect(renderScrollFrame(plan, base + 2)).not.toContain("<text");
});

it("replaces XML-invalid code points before measuring and rendering", () => {
  const input = [
    {
      ts: 0,
      text: `A\nB\tC${String.fromCharCode(0)}${String.fromCharCode(0xd800)}D`,
    },
  ];
  const expected = `A B CD`.replace("CD", `C\ufffd\ufffdD`);
  const plan = layoutScrollDanmu(
    input,
    { width: 600, height: 32, lineHeight: 32, duration: 4, scrollSeconds: 2 },
    (text) => {
      expect(text).toBe(expected);
      return 100;
    },
  );
  expect(bodies(renderScrollFrame(plan, 1))).toEqual([expected]);
});

it("accounts for every discarded input category", () => {
  const input = [
    { ts: 0, text: "ok" },
    { ts: Number.NaN, text: "bad-time" },
    { ts: -1, text: "outside" },
    { ts: 10, text: "outside-tail" },
    { ts: 1, text: "invalid-measure" },
    { ts: 1, text: "   " },
  ];
  const plan = layoutScrollDanmu(
    input,
    { width: 600, height: 32, lineHeight: 32, duration: 5, scrollSeconds: 2 },
    (text) => (text === "invalid-measure" ? Number.NaN : text.length * 10),
  );
  const droppedTotal = Object.values(plan.dropped).reduce((sum, count) => sum + count, 0);
  expect(plan.items).toHaveLength(1);
  expect(plan.dropped).toEqual({ invalidTime: 1, outside: 2, invalidText: 2, capacity: 0 });
  expect(plan.items.length + droppedTotal).toBe(input.length);
});

it("keeps the last representable frame before a large absolute tail", () => {
  const duration = 1e12 + 20;
  const before = duration - 0.0001;
  expect(before).toBeLessThan(duration);
  const plan = layoutScrollDanmu(
    [{ ts: before, text: "tail" }],
    { width: 600, height: 32, lineHeight: 32, duration, scrollSeconds: 1 },
    () => 100,
  );
  expect(plan.items).toHaveLength(1);
  expect(renderScrollFrame(plan, before)).toContain("tail");
  expect(renderScrollFrame(plan, duration)).not.toContain("<text");
});

it("keeps seeded mixed-width layouts collision-free across same-lane intervals", () => {
  const nextRandom = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  };
  for (let seed = 1; seed <= 120; seed++) {
    const random = nextRandom(seed);
    const width = [320, 600, 960, 1280][Math.floor(random() * 4)];
    const lineHeight = 32;
    const rows = 1 + Math.floor(random() * 8);
    const duration = 4 + random() * 16;
    const scrollSeconds = 0.5 + random() * 6;
    const gap = random() * Math.min(width, 80);
    const wideLaneCount = Math.floor(random() * (rows + 1));
    const screen = {
      width,
      height: rows * lineHeight,
      lineHeight,
      duration,
      scrollSeconds,
      gap,
      wideLaneCount,
      balanceWideGaps: random() > 0.35,
    };
    const widths = [12, 24, Math.max(1, width / 2 - 0.01), width / 2, width, width * 2, 98_304];
    const input = Array.from({ length: 120 }, (_, index) => ({
      ts: Math.floor(random() * duration * 120) / 20,
      text: String(widths[Math.floor(random() * widths.length)]),
    }));
    const plan = layoutScrollDanmu(input, screen, Number);
    const discarded = Object.values(plan.dropped).reduce((sum, count) => sum + count, 0);
    expect(plan.items.length + discarded, `seed=${seed}`).toBe(input.length);
    for (let first = 0; first < plan.items.length; first++) {
      for (let second = first + 1; second < plan.items.length; second++) {
        const a = plan.items[first];
        const b = plan.items[second];
        if (a.lane === b.lane) {
          expect(hasContinuousOverlap(a, b, screen), `seed=${seed} pair=${first},${second}`).toBe(false);
        }
      }
    }
  }
});

it("keeps adversarial variable-width layouts collision-free across same-lane intervals", () => {
  const nextRandom = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  };
  let sameLanePairs = 0;
  for (let seed = 1; seed <= 800; seed++) {
    const random = nextRandom(seed);
    const width = [240, 320, 600, 960, 1280, 1920][Math.floor(random() * 6)];
    const rows = 1 + Math.floor(random() * 10);
    const lineHeight = [16, 24, 32, 48][Math.floor(random() * 4)];
    const duration = 2 + random() * 30;
    const scrollSeconds = 0.01 + random() * 12;
    const screen = {
      width,
      height: rows * lineHeight,
      lineHeight,
      duration,
      scrollSeconds,
      gap: random() * Math.min(width * 1.2, 240),
      wideLaneCount: Math.floor(random() * (rows + 3)),
      balanceWideGaps: random() > 0.3,
    };
    const widths = [1, 12, width / 2 - 1e-6, width / 2, width, width * 2, width * 1e4];
    const input = Array.from({ length: 100 }, () => ({
      ts: Math.floor(random() * duration * 10_000) / 10_000,
      text: String(widths[Math.floor(random() * widths.length)]),
    }));
    const plan = layoutScrollDanmu(input, screen, Number);
    const dropped = Object.values(plan.dropped).reduce((sum, value) => sum + value, 0);
    expect(plan.items.length + dropped, `seed=${seed}`).toBe(input.length);
    for (let first = 0; first < plan.items.length; first++) {
      for (let second = first + 1; second < plan.items.length; second++) {
        const a = plan.items[first];
        const b = plan.items[second];
        if (a.lane !== b.lane) continue;
        sameLanePairs++;
        expect(hasContinuousOverlap(a, b, screen), `seed=${seed} pair=${first},${second}`).toBe(false);
      }
    }
  }
  expect(sameLanePairs).toBeGreaterThan(10_000);
});

it("keeps requested same-lane gaps in adversarial priority layouts", () => {
  const nextRandom = (seed: number) => {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  };
  let checked = 0;
  for (let seed = 1; seed <= 800; seed++) {
    const random = nextRandom(seed);
    const width = [240, 320, 600, 960, 1280, 1920][Math.floor(random() * 6)];
    const rows = 1 + Math.floor(random() * 10);
    const lineHeight = [16, 24, 32, 48][Math.floor(random() * 4)];
    const duration = 2 + random() * 30;
    const scrollSeconds = 0.01 + random() * 12;
    const screen = {
      width,
      height: rows * lineHeight,
      lineHeight,
      duration,
      scrollSeconds,
      gap: random() * Math.min(width * 1.2, 240),
      wideLaneCount: Math.floor(random() * (rows + 3)),
      balanceWideGaps: random() > 0.3,
    };
    const widths = [1, 12, width / 2 - 1e-6, width / 2, width, width * 2, width * 1e4];
    const input = Array.from({ length: 100 }, () => ({
      ts: Math.floor(random() * duration * 10_000) / 10_000,
      text: String(widths[Math.floor(random() * widths.length)]),
    }));
    const plan = layoutScrollDanmu(input, screen, Number);
    for (let first = 0; first < plan.items.length; first++) {
      for (let second = first + 1; second < plan.items.length; second++) {
        const a = plan.items[first];
        const b = plan.items[second];
        if (a.lane !== b.lane) continue;
        const earlier = a.ts <= b.ts ? a : b;
        const later = a.ts <= b.ts ? b : a;
        const end = Math.min(earlier.ts + screen.scrollSeconds, screen.duration);
        if (!(end > later.ts)) continue;
        const separation = (time: number) =>
          screen.width -
          (screen.width + later.width) * ((time - later.ts) / screen.scrollSeconds) -
          (screen.width -
            (screen.width + earlier.width) * ((time - earlier.ts) / screen.scrollSeconds)) -
          earlier.width;
        checked++;
        expect(
          Math.min(separation(later.ts), separation(end)),
          `seed=${seed}`,
        ).toBeGreaterThanOrEqual(screen.gap - 1e-7);
      }
    }
  }
  expect(checked).toBeGreaterThan(10_000);
});
