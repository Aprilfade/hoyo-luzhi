/** 单行、从右向左、相同滚动时长。时间单位为秒，尺寸与测得的字宽单位为像素。 */
export interface ScrollOptions {
  width: number;
  height: number;
  lineHeight: number;
  scrollSeconds: number;
  /** 片尾时间，半开区间 [0, duration)。 */
  duration: number;
  /** 同轨弹幕的最小水平间距，默认为零。 */
  gap?: number;
  /** 为宽度至少半屏的弹幕优先选轨，空档仍可复用。默认 0，最多使用所有完整轨道。 */
  wideLaneCount?: number;
  /** 在优先轨内按相同实测像素宽度分组，尝试单条替换和最多三轮成组重选以缩短最长入场空档。默认关闭。 */
  balanceWideGaps?: boolean;
}

// 为文字上下留白，测宽和绘制必须使用同一字号。
const FONT_RATIO = 0.75;

interface Placement {
  index: number;
  ts: number;
  lane: number;
  width: number;
  text: string;
}

export interface ScrollLayout {
  readonly screen: Readonly<ScrollOptions>;
  readonly laneCount: number;
  readonly items: readonly Readonly<Placement>[];
  readonly dropped: Readonly<{
    invalidTime: number;
    outside: number;
    invalidText: number;
    capacity: number;
  }>;
}

// 仅容忍浮点舍入误差，如 0.1 + 0.2 和 0.3 的差值。
const MAX_FLOAT_TIME_TOLERANCE = 1e-9;
// 高速滚动时即使只差一纳秒，也可能有数个像素的正文仍在画内。
const MAX_ROUNDING_PIXELS = 1e-8;
// 片尾在测宽前过滤，按滚动进度限制舍入误差。十万像素行程下相当于 1e-8 px。
const MAX_END_PROGRESS_ERROR = 1e-13;

function tolerance(reference: number): number {
  return Math.min(Number.EPSILON * Math.abs(reference), MAX_FLOAT_TIME_TOLERANCE);
}

function reached(value: number, boundary: number): boolean {
  return value >= boundary || boundary - value <= tolerance(boundary);
}

function withinTimeTolerance(
  early: number,
  reference: number,
  screen: ScrollOptions,
  travel: number,
): boolean {
  return (
    early <= tolerance(reference) &&
    (early / screen.scrollSeconds) * travel <= MAX_ROUNDING_PIXELS
  );
}

function atEnd(time: number, screen: ScrollOptions): boolean {
  const { duration, scrollSeconds } = screen;
  return (
    time >= duration ||
    duration - time <= Math.min(tolerance(duration), scrollSeconds * MAX_END_PROGRESS_ERROR)
  );
}

// 先求实际经过时间。把等待时长加到大时间戳上可能向下舍入，提前放行同轨弹幕。
function elapsedAtLeast(
  time: number,
  start: number,
  seconds: number,
  screen: ScrollOptions,
  travel: number,
): boolean {
  const elapsed = time - start;
  return elapsed >= seconds || withinTimeTolerance(seconds - elapsed, time, screen, travel);
}

function canFollow(prev: Placement, ts: number, width: number, screen: ScrollOptions): boolean {
  const { width: viewport, scrollSeconds, duration, gap = 0 } = screen;
  // 即使接近离场，后条也可能更快。两处时间判断都按较快的一条限制误差。
  const widest = Math.max(prev.width, width);
  const distance = viewport + widest;
  if (elapsedAtLeast(ts, prev.ts, scrollSeconds, screen, distance)) return true;
  if (ts === prev.ts || gap >= viewport) return false;

  // 间隔随时间线性变化。若后条速度不超过前条，间隔在入场时最小。
  // 否则在前条离场或片尾最小。将该端点的间隔 >= gap 换算为最小入场时间差。
  const progress = Math.min(1, (duration - prev.ts) / scrollSeconds);
  const clearance = prev.width + (widest - prev.width) * progress;
  const delay = ((clearance + gap) / distance) * scrollSeconds;
  return elapsedAtLeast(ts, prev.ts, delay, screen, distance);
}

/** 在前 count 轨按原序预排宽弹幕。逆序存储，逐条出栈即可查看下一条预排项。 */
function reserveWide(items: Placement[], count: number, screen: ScrollOptions): Placement[][] {
  const lanes: Placement[][] = [];
  const threshold = screen.width / 2;
  const longThreshold = screen.width * 2;
  // 超长正文的安全间隔由完整行程决定，先预留会避免普通宽弹幕把所有轨道占满。
  // 同一时刻仍按输入索引处理，保持同刻正文的稳定顺序。
  const wide = items
    .filter((item) => item.width >= threshold)
    .sort((a, b) => {
      if (a.ts === b.ts) return a.index - b.index;
      const longOrder = Number(b.width >= longThreshold) - Number(a.width >= longThreshold);
      return longOrder || a.ts - b.ts || a.index - b.index;
    });
  for (const item of wide) {
    for (let lane = 0; lane < count; lane++) {
      const queue = (lanes[lane] ??= []);
      const prev = queue.at(-1);
      if (prev && !canFollow(prev, item.ts, item.width, screen)) continue;
      item.lane = lane;
      queue.push(item);
      break;
    }
  }
  for (const queue of lanes) queue.reverse();
  return lanes;
}

function tiedAt(items: readonly Placement[], i: number) {
  return items[i - 1]?.ts === items[i].ts || items[i + 1]?.ts === items[i].ts;
}

// 未接纳的宽度组也参与比较，防止用另一组完全消失换取表面上的改善。
function longestWideGap(
  pending: readonly Placement[],
  screen: ScrollOptions,
  changes?: ReadonlyMap<Placement, number>,
) {
  const last = new Map<number, number>();
  const widths = new Set<number>();
  const accepted = new Set<number>();
  // missing 先于 length 比较，避免多个宽度组全片没有入场时互相阻塞。
  let gap = { width: 0, start: 0, length: 0, missing: 0 };
  function record(width: number, start: number, end: number) {
    if (end - start > gap.length) {
      gap = { width, start, length: end - start, missing: gap.missing };
    }
  }
  for (const item of pending) {
    if (item.width < screen.width / 2) continue;
    widths.add(item.width);
    const start = last.get(item.width) ?? 0;
    if ((changes?.get(item) ?? item.lane) < 0) {
      if (!last.has(item.width)) last.set(item.width, 0);
      continue;
    }
    accepted.add(item.width);
    record(item.width, start, item.ts);
    last.set(item.width, item.ts);
  }
  for (const [width, start] of last) record(width, start, screen.duration);
  for (const width of widths) {
    if (accepted.has(width)) continue;
    gap.missing++;
    if (screen.duration > gap.length) {
      gap = { width, start: 0, length: screen.duration, missing: gap.missing };
    }
  }
  return gap;
}

// 每个位置只取首个能跟在前项之后的候选，通常选最靠近空档中点的位置。
function tryWideChain(
  pending: readonly Placement[],
  lane: readonly number[],
  gap: ReturnType<typeof longestWideGap>,
  screen: ScrollOptions,
  preferLast: boolean,
) {
  const middle = gap.start + gap.length / 2;
  let distance = Infinity;
  let slot = -1;
  let pick = -1;
  for (let k = 0; k < lane.length; k++) {
    const index = lane[k];
    const old = pending[index];
    if (old.width < screen.width / 2 || old.width === gap.width || tiedAt(pending, index)) continue;
    const prev = k > 0 ? pending[lane[k - 1]] : undefined;
    const end = lane[k + 1] ?? pending.length;
    for (let j = index + 1; j < end; j++) {
      const item = pending[j];
      if (item.lane >= 0 || item.width !== gap.width || tiedAt(pending, j)) continue;
      if (item.ts <= gap.start || (prev && !canFollow(prev, item.ts, item.width, screen))) continue;
      const delta = Math.abs(item.ts - middle);
      if (delta < gap.length / 2 && (preferLast || delta < distance)) {
        distance = delta;
        slot = k;
        pick = j;
      }
      break;
    }
  }
  if (slot < 0) return;

  // 只暂存轨道变动。若后项追尾，用另一条同宽落选项补齐，不能补齐就放弃整条链。
  const changes = new Map<Placement, number>();
  for (let k = slot; k < lane.length; k++) {
    const index = lane[k];
    const old = pending[index];
    if (k > slot) {
      const prev = pending[pick];
      if (old.ts > prev.ts && canFollow(prev, old.ts, old.width, screen)) break;
      if (old.width < screen.width / 2 || tiedAt(pending, index)) return;
      for (pick = Math.max(pick, index) + 1; pick < pending.length; pick++) {
        const item = pending[pick];
        if (item.lane >= 0 || item.width !== old.width || tiedAt(pending, pick)) continue;
        if (canFollow(prev, item.ts, item.width, screen)) break;
      }
      if (pick === pending.length) return;
    }
    changes.set(old, -1);
    changes.set(pending[pick], old.lane);
  }
  // 单次替换沿用原有的分组空档约束。
  if (changes.size > 2) return changes;
}

// 首轮拆分后，两侧仍可能各有一个长空档。限制总轮数，避免长片反复全量扫描。
const MAX_WIDE_REPAIRS = 3;
// 同一批高密度输入通常会重复正文。测宽回调在一次布局中使用同一字号，重复清洗正文可复用确定性宽度。
// 限制缓存，避免一次性唯一正文令布局阶段长期保留全部键。
const MAX_MEASURED_WIDTHS = 256;

function repairWideGaps(pending: readonly Placement[], priority: number, screen: ScrollOptions) {
  let gap = longestWideGap(pending, screen);
  let preferLast = false;
  for (let round = 0; round < MAX_WIDE_REPAIRS && gap.length > screen.scrollSeconds; round++) {
    // 上一轮可能换掉了同轨的前后项，必须按当前入场顺序重新检查间距。
    const lanes: number[][] = [];
    for (let i = 0; i < pending.length; i++) {
      const lane = pending[i].lane;
      if (lane >= 0 && lane < priority) (lanes[lane] ??= []).push(i);
    }

    let best: Map<Placement, number> | undefined;
    let nextGap = gap;
    for (const lane of lanes) {
      if (!lane || lane.length < 2) continue;
      const changes = tryWideChain(pending, lane, gap, screen, preferLast);
      if (!changes) continue;
      const candidate = longestWideGap(pending, screen, changes);
      const improvesMissing = candidate.missing < nextGap.missing;
      const improvesGap = candidate.missing === nextGap.missing && !reached(candidate.length, nextGap.length);
      if (improvesMissing || improvesGap) {
        best = changes;
        nextGap = candidate;
      }
    }
    if (!best) {
      // 中点附近的连换可能延伸到片尾之外。超过两次滚动历时才用下一轮试末段的短链。
      if (preferLast || gap.length <= 2 * screen.scrollSeconds) return;
      preferLast = true;
      continue;
    }
    // 只提交严格缩短全局最长空档的完整方案，新空档仍优先从中点拆分。
    for (const [item, lane] of best) item.lane = lane;
    gap = nextGap;
    preferLast = false;
  }
}

// 先用落选的宽弹幕替换最近一次宽弹幕入场，不改动普通弹幕、同刻竞争或总容量。
function balanceWideGaps(
  pending: readonly Placement[],
  items: readonly Placement[],
  priority: number,
  screen: ScrollOptions,
): Placement[] {
  const threshold = screen.width / 2;
  const longThreshold = screen.width * 2;
  // 逆序入栈。每经过一条已接纳记录，就能看到同轨和同宽的下一条。
  const byLane: Placement[][] = [];
  const byWidth = new Map<number, number[]>();
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.lane < priority) (byLane[item.lane] ??= []).push(item);
    if (item.width < threshold) continue;
    const times = byWidth.get(item.width) ?? [];
    times.push(item.ts);
    byWidth.set(item.width, times);
  }

  const tails: Placement[] = [];
  const last = new Map<number, number>();
  let slot: { item: Placement; prev: Placement | undefined; previousTime: number } | undefined;
  for (const [i, item] of pending.entries()) {
    const { lane, ts, width } = item;
    const tied = tiedAt(pending, i);
    if (lane >= 0) {
      const prev = tails[lane];
      if (lane < priority) {
        byLane[lane].pop();
        tails[lane] = item;
        if (slot?.item.lane === lane) slot = undefined;
      }
      if (width < threshold) continue;
      byWidth.get(width)?.pop();
      const previousTime = last.get(width);
      last.set(width, ts);
      slot =
        lane < priority && !tied && previousTime !== undefined
          ? { item, prev, previousTime }
          : undefined;
      continue;
    }
    if (!slot || tied || width < threshold || width === slot.item.width) continue;

    // 移除原项后合并的空档必须包含在候选组原有的空档内。
    // 插入候选只会拆分该空档，因此所有组中最大的空档不会增加。
    const old = slot.item;
    // 超长正文完整显示需要整段滚动时长。平衡普通宽度组时不能把它换掉，
    // 否则优先轨预排得到的可读性收益会在最后一步丢失。
    if (old.width >= longThreshold && width < longThreshold) continue;
    const start = last.get(width);
    if (start !== undefined && slot.previousTime <= start) continue;
    const oldEnd = byWidth.get(old.width)?.at(-1) ?? screen.duration;
    const newEnd = byWidth.get(width)?.at(-1) ?? screen.duration;
    if (oldEnd > newEnd) continue;
    const next = byLane[old.lane].at(-1);
    if (slot.prev && !canFollow(slot.prev, ts, width, screen)) continue;
    if (next && !canFollow(item, next.ts, next.width, screen)) continue;

    item.lane = old.lane;
    old.lane = -1;
    tails[item.lane] = item;
    last.set(old.width, slot.previousTime);
    last.set(width, ts);
    slot = undefined;
  }
  repairWideGaps(pending, priority, screen);
  return pending.filter((item) => item.lane >= 0);
}

/**
 * 按原时间显示，不延后或改写输入。默认按时间和输入顺序选择最靠上的安全轨道。
 * 启用优先轨时先预排宽弹幕，再按原序填补空档，可能减少普通弹幕的保留数。
 * balanceWideGaps 仅在优先轨内等量替换，可能减少某个宽度组的保留数。
 * measureText 由调用方按字体提供，返回完整单行宽度，不能用屏宽截断长文。
 */
export function layoutScrollDanmu(
  input: readonly { ts: number; text: string }[],
  options: ScrollOptions,
  measureText: (text: string, fontSize: number) => number,
): ScrollLayout {
  const { width, height, lineHeight, duration, scrollSeconds, gap = 0 } = options;
  const { wideLaneCount = 0 } = options;
  if (!Number.isSafeInteger(wideLaneCount) || wideLaneCount < 0) {
    throw new RangeError("宽弹幕优先轨数量应为非负整数");
  }
  const rows = height / lineHeight;
  const ceiling = Math.ceil(rows);
  const laneCount = reached(rows, ceiling) ? ceiling : Math.floor(rows);
  if (
    ![width, height, lineHeight, scrollSeconds].every((n) => Number.isFinite(n) && n > 0) ||
    !Number.isSafeInteger(laneCount) ||
    !Number.isFinite(duration) ||
    !Number.isFinite(duration + scrollSeconds) ||
    duration < 0 ||
    scrollSeconds <= 2 * Number.EPSILON * duration ||
    !Number.isFinite(gap) ||
    gap < 0
  ) {
    throw new RangeError("无效的弹幕画面尺寸、时长或间距");
  }

  const screen: ScrollOptions = { width, height, lineHeight, duration, scrollSeconds, gap };
  const priority = Math.min(wideLaneCount, laneCount);
  if (priority > 0) screen.wideLaneCount = priority;
  if (priority > 0 && options.balanceWideGaps === true) screen.balanceWideGaps = true;
  const items: Placement[] = [];
  const tails: Placement[] = [];
  const pending: Placement[] = [];
  const dropped = { invalidTime: 0, outside: 0, invalidText: 0, capacity: 0 };
  const measuredWidths = new Map<string, number>();
  const order: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const { ts } = input[i];
    if (!Number.isFinite(ts)) dropped.invalidTime++;
    else if (ts < 0 || atEnd(ts, screen)) dropped.outside++;
    else order.push(i);
  }
  order.sort((a, b) => input[a].ts - input[b].ts);

  function place(item: Placement, reserved?: Placement[][]) {
    if (item.lane >= 0) {
      reserved?.[item.lane].pop();
    } else {
      // 同历时、同向滚动，只需核对前一条和下一条。后者也可能从背后追上当前弹幕。
      for (let lane = 0; lane < laneCount; lane++) {
        const prev = tails[lane];
        if (prev && !canFollow(prev, item.ts, item.width, screen)) continue;
        const next = reserved?.[lane]?.at(-1);
        if (next && !canFollow(item, next.ts, next.width, screen)) continue;
        item.lane = lane;
        break;
      }
    }
    if (item.lane < 0) {
      dropped.capacity++;
      return;
    }
    tails[item.lane] = item;
    items.push(item);
  }

  for (const index of order) {
    const { ts, text } = input[index];
    if (typeof text !== "string" || !text.trim()) {
      dropped.invalidText++;
      continue;
    }
    // 测量和输出使用同一行文本。替换 XML 不允许的字符，保留完整 Unicode 码点。
    const line = text.replace(/[\r\n\t]/g, " ").replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, "\uFFFD");
    let measured = measuredWidths.get(line);
    if (measured === undefined) {
      measured = measureText(line, lineHeight * FONT_RATIO);
      if (Number.isFinite(measured) && measured > 0) {
        measuredWidths.set(line, measured);
        if (measuredWidths.size > MAX_MEASURED_WIDTHS) {
          const oldest = measuredWidths.keys().next().value;
          if (typeof oldest === "string") measuredWidths.delete(oldest);
        }
      }
    }
    if (!Number.isFinite(width + measured) || measured <= 0) {
      dropped.invalidText++;
      continue;
    }
    const item = { index, ts, lane: -1, width: measured, text: line };
    if (priority > 0) pending.push(item);
    else place(item);
  }
  if (priority > 0) {
    const reserved = reserveWide(pending, priority, screen);
    for (const item of pending) place(item, reserved);
    if (screen.balanceWideGaps && dropped.capacity > 0) {
      return { screen, laneCount, items: balanceWideGaps(pending, items, priority, screen), dropped };
    }
  }
  return { screen, laneCount, items, dropped };
}

// 每个布局只保留最近一帧实际绘制的长正文转义结果。按 UTF-16 码元计量，
// 超出预算仍完整输出。以原文为键，同一位置改文或回跳时不会误用旧正文。
const MIN_CACHED_LENGTH = 256;
const MAX_ESCAPED_LENGTH_PER_FRAME = 256 * 1024;

interface OverflowText {
  source: string;
  prefix?: { end: number; escaped: string };
}

interface FrameEscapes {
  full: Map<string, string>;
  remaining: number;
  overflow?: OverflowText;
}

interface DrawingEscapes extends FrameEscapes {
  // 只引用本次绘制已经拼入 SVG 的超限结果，不写入 lastEscapes。
  frameOnly?: Map<string, string>;
}

const lastEscapes = new WeakMap<ScrollLayout, FrameEscapes>();
// 短正文通常会在高密度同屏场景中反复出现。只缓存含 XML 特殊字符的
// 短正文，限制条目数，避免把一次性弹幕的正文长期留在布局级缓存中。
const MAX_SHORT_ESCAPES = 128;
const shortEscapes = new WeakMap<ScrollLayout, Map<string, string>>();

function entity(text: string) {
  return { text, codes: Array.from(text, (c) => c.charCodeAt(0)) };
}

const amp = entity("&amp;");
const lt = entity("&lt;");
const gt = entity("&gt;");

function entityFor(code: number) {
  if (code === 38) return amp;
  if (code === 60) return lt;
  if (code === 62) return gt;
}

function escapeCharacter(char: string): string {
  return entityFor(char.charCodeAt(0))?.text ?? char;
}

const ESCAPE_BLOCK_SIZE = 1024;
const SAMPLE_SIZE = 64;

// 每块两端分别采样 64 个码元，超过 1/8 才用缓冲区。局部密集不影响后面的普通文本。
// 采样只决定用哪种方式转义，两条路径都处理整块。
function denseSample(text: string, start: number): boolean {
  let count = 0;
  for (let i = start; i < start + SAMPLE_SIZE; i++) {
    if (entityFor(text.charCodeAt(i))) count++;
    if (count > SAMPLE_SIZE / 8) return true;
  }
  return false;
}

// 只有一种实体时直接替换，避免在很长的普通文本中为少数匹配启动回调。
function escapeSparse(text: string): string {
  const hasAmp = text.includes("&");
  const hasLt = text.includes("<");
  const hasGt = text.includes(">");
  if (!hasLt && !hasGt) return hasAmp ? text.replace(/&/g, amp.text) : text;
  if (!hasAmp && !hasGt) return text.replace(/</g, lt.text);
  if (!hasAmp && !hasLt) return text.replace(/>/g, gt.text);
  return text.replace(/[&<>]/g, escapeCharacter);
}

// 避免为每个实体调用一次正则替换回调。每块最多展开为 5120 个码元，
// fromCharCode 原样还原 UTF-16，跨块的代理对在拼接后仍然完整。
function escapeText(text: string): string {
  if (!text.includes("&") && !text.includes("<") && !text.includes(">")) return text;
  if (text.length < 4 * ESCAPE_BLOCK_SIZE) return text.replace(/[&<>]/g, escapeCharacter);

  let buffer: number[] | undefined;
  let written = 0;
  const parts: string[] = [];
  for (let start = 0; start + 2 * SAMPLE_SIZE <= text.length; start += ESCAPE_BLOCK_SIZE) {
    const end = Math.min(start + ESCAPE_BLOCK_SIZE, text.length);
    if (!denseSample(text, start) || !denseSample(text, end - SAMPLE_SIZE)) continue;

    // 连续稀疏块一次替换，避免每块都切片并启动正则匹配。
    if (written < start) parts.push(escapeSparse(text.slice(written, start)));
    buffer ??= new Array<number>(ESCAPE_BLOCK_SIZE * amp.codes.length).fill(0);
    let size = 0;
    for (let i = start; i < end; i++) {
      const code = text.charCodeAt(i);
      const codes = entityFor(code)?.codes;
      if (codes) {
        for (let j = 0; j < codes.length; j++) buffer[size++] = codes[j];
      } else {
        buffer[size++] = code;
      }
    }
    buffer.length = size;
    parts.push(String.fromCharCode(...buffer));
    written = end;
  }
  if (!written) return escapeSparse(text);
  if (written < text.length) parts.push(escapeSparse(text.slice(written)));
  // 同一段可能被多轨、跨帧复用。一次合并，减少每次编码时遍历片段的开销。
  return parts.join("");
}

// 先在原文上找切点，再单独转义前缀。截取整个转义结果可能让超预算的底层字符串一直存活。
function escapePrefix(source: string, budget: number) {
  let end = 0;
  let length = 0;
  while (end < source.length) {
    const size = entityFor(source.charCodeAt(end))?.codes.length ?? 1;
    if (length + size > budget) break;
    length += size;
    end++;
  }
  // 切点不能落在 UTF-16 代理对中间。
  if (end > 0 && end < source.length && /[\uDC00-\uDFFF]/.test(source[end])) end--;
  return { end, escaped: escapeText(source.slice(0, end)) };
}

function escapeForFrame(source: string, current: DrawingEscapes, previous?: FrameEscapes): string {
  const sameFrame = current.full.get(source) ?? current.frameOnly?.get(source);
  if (sameFrame !== undefined) return sameFrame;

  // 连续两帧遇到同一条超限正文时才分段。首次绘制和跳到不同正文时无需预扫描。
  const prefix =
    previous?.overflow?.source === source
      ? (previous.overflow.prefix ?? escapePrefix(source, previous.remaining))
      : undefined;
  const text =
    previous?.full.get(source) ??
    (prefix ? prefix.escaped + escapeText(source.slice(prefix.end)) : escapeText(source));
  if (text.length === source.length) return text;

  if (text.length <= current.remaining) {
    current.full.set(source, text);
    current.remaining -= text.length;
  } else {
    // 同一帧可以出现多种放不下的正文。原文过长时只在本帧复用，不占跨帧前缀名额。
    (current.frameOnly ??= new Map()).set(source, text);
    if (!current.overflow && source.length <= MAX_ESCAPED_LENGTH_PER_FRAME) {
      current.overflow = { source, prefix };
    }
  }
  return text;
}

function escapeShortForLayout(layout: ScrollLayout, source: string): string {
  let cache = shortEscapes.get(layout);
  const cached = cache?.get(source);
  if (cached !== undefined && cache) {
    // 命中项移到队尾，避免少量高频正文被一次性正文挤出缓存。
    cache.delete(source);
    cache.set(source, cached);
    return cached;
  }
  if (!source.includes("&") && !source.includes("<") && !source.includes(">")) {
    return source;
  }
  const text = escapeText(source);
  if (!cache) {
    cache = new Map();
    shortEscapes.set(layout, cache);
  }
  cache.set(source, text);
  if (cache.size > MAX_SHORT_ESCAPES) {
    const oldest = cache.keys().next().value;
    if (typeof oldest === "string") cache.delete(oldest);
  }
  return text;
}

/** 生成指定时刻的静态 SVG。按离场时刻二分，支持任意方向定位，不启动定时器。 */
export function renderScrollFrame(layout: ScrollLayout, time: number): string {
  const { screen, items } = layout;
  const { width, height, lineHeight, scrollSeconds } = screen;
  const fontSize = lineHeight * FONT_RATIO;
  let svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    'overflow="hidden" role="group" aria-label="滚动弹幕">';
  const previous = lastEscapes.get(layout);
  if (previous) lastEscapes.delete(layout);
  if (!Number.isFinite(time) || time < 0 || atEnd(time, screen)) return svg + "</svg>";
  let current: DrawingEscapes | undefined;

  // 字宽不同，舍入容差也不同。二分只跳过确定离场的前缀，临界项逐条核对。
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (time - items[mid].ts >= scrollSeconds) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < items.length && reached(time, items[i].ts); i++) {
    const item = items[i];
    const distance = width + item.width;
    if (time < item.ts && !withinTimeTolerance(item.ts - time, item.ts, screen, distance)) continue;
    if (elapsedAtLeast(time, item.ts, scrollSeconds, screen, distance)) continue;
    const progress = Math.max(0, time - item.ts) / scrollSeconds;
    const x = width - distance * progress;
    const y = item.lane * lineHeight;
    const source = item.text;
    let text: string;
    if (source.length < MIN_CACHED_LENGTH) {
      text = escapeShortForLayout(layout, source);
    } else {
      current ??= { full: new Map(), remaining: MAX_ESCAPED_LENGTH_PER_FRAME };
      text = escapeForFrame(source, current, previous);
    }
    svg +=
      `<svg x="${x}" y="${y}" width="${item.width}" height="${lineHeight}" ` +
      'overflow="hidden" aria-hidden="true">';
    svg +=
      `<text y="${fontSize}" font-size="${fontSize}" textLength="${item.width}" ` +
      `lengthAdjust="spacingAndGlyphs" xml:space="preserve">${text}</text></svg>`;
  }
  if (current) {
    const { full, remaining, overflow } = current;
    // 完整条目优先。仅为首条超限正文保留剩余额度，余额变化时下帧重新确定切点。
    if (overflow && remaining >= MIN_CACHED_LENGTH) {
      const prefix = remaining === previous?.remaining ? overflow.prefix : undefined;
      lastEscapes.set(layout, { full, remaining, overflow: { source: overflow.source, prefix } });
    } else if (full.size) {
      lastEscapes.set(layout, { full, remaining });
    }
  }
  return svg + "</svg>";
}
