# 弹幕压制并行化 — 当前进度（2026-12-22 快照）

本文件是给云端开发者的交接说明，记录已经完成的代码、验证结果、实测数据和**尚未完成的部分**。  
当前仓库基于上游 `renmu123/biliLive-tools` 的 `master` 快照 `6ad6f6c`，许可证保持 `GPL-3.0-only`。

## 1. 目标与结论

目标：提升“把弹幕（+高能进度条）压制进视频”的速度。

当前结论（如实记录，暂不宣称达到 5x）：

- 在**轻量/稀疏弹幕**下，耗时主要受 NVENC 编码本身限制，现有单进程路径已接近硬件上限；并行无收益，代码会继续走原路径。
- 在**高密度弹幕**下，libass 单线程渲染是主瓶颈；新增的自适应分片并行实现把一条长任务拆成多个独立的 FFmpeg 进程并行渲染，再无损拼接并复用原始音轨。
- 实测 30s、`h264_nvenc -preset p1 -b:v 5000k` + 高能进度条：
  - 密集弹幕（60 条 / 30s，平均 20 个并发）端到端约 **1.33x**（3.25s → 2.44s）；
  - 极密弹幕（720 条 / 30s，平均 240 个并发）端到端约 **3.59x**（30.57s → 8.51s，10 路）。
- 30s 短片会摊入较多进程启动、关键帧拼接和 VBR 重置成本；更长的密集录播理论上收益更高，但还需要在云端 GPU 机器上补测并给出统计区间。
- 瓶颈拆分和与 5x 的差距见第 4、5 节。

## 2. 已完成的代码

| 文件 | 作用 |
| --- | --- |
| `packages/shared/src/task/parallelBurn.ts` | 纯函数：ASS 弹幕负载统计、ffprobe 关键帧解析、按关键帧规划并行分片（21 个单测） |
| `packages/shared/src/task/parallelTask.ts` | `ParallelFFmpegTask`：管理多个 FFmpeg worker、聚合进度、暂停/恢复/取消、失败时终止兄弟进程并清理临时目录、最终拼接与合入原始音轨（5 个单测） |
| `packages/shared/src/task/video.ts` | 在 `mergeAssMp4` 中自动判断是否启用并行；不满足条件时保持原 `FFmpegTask` 路径不变 |
| `packages/shared/test/task/parallelBurn.test.ts` | 负载统计/关键帧/分片规划单测（21 个） |
| `packages/shared/test/task/parallelTask.test.ts` | 并行任务生命周期单测（5 个） |
| `packages/shared/test/fixtures/fake-ffmpeg.mjs` | 上述任务测试用的轻量假 FFmpeg |
| `packages/shared/test/task/parallelBurnE2E.test.ts` | 手动启用的真实 FFmpeg 端到端测试（默认跳过，CI 不依赖 GPU） |

### 2.1 并行路径的准入条件（不满足则自动回退原路径）

- 默认弹幕压制形态：ASS 已就绪（XML 先经现有 DanmuConverter 转 ASS），无外部字幕、无自定义 `vf`、无 `addTimestamp`、无 `fps`/分辨率缩放、无 `pkOptimize`、无 `ss`/`to`、无 `limitTime`、无 `extraOptions`；
- `audioCodec` 为空或 `copy`；编码器不是 `copy`；
- 视频真实存在且时长 ≥ 20s，首关键帧与视频流起点偏差 ≤ 0.25s，至少能切出 2 段且每段 ≥ 3s；
- 弹幕负载达到阈值：`avgActive >= 14` 或 `charSecPerSec >= 150`；极密定义为 `avgActive >= 60` 或 `charSecPerSec >= 500`；
- 极密时最多 10 路（本机 16 逻辑核、NVENC 10 会话实测可用）；普通密集最多 8 路；CPU 编码器上限更低；
- 每个 worker 重新读取原视频/高能进度条并按源时间线渲染；不修改原视频/原 ASS。

### 2.2 正确性关键点

- worker 用 `-copyts -start_at_zero -ss 关键帧 [-t 段时长]`，让 `subtitles` / `overlay` 看到**全局时间线**，无需为每段改写 ASS，滚动弹幕 `\move` 不会在切点跳变。
- 高能进度条输入在 worker 内用 `trim=end=段尾` 截断，避免低帧率进度条帧在 `overlay` 结束后多输出尾部帧、污染片段时长。
- worker 只编码视频（`-an`）；所有 worker 完成后用 concat demuxer **无损拼接**视频，再从原始视频一次性复制音轨。
- 合入音轨时用原始流时间差 `videoStart - audioStart` 作为 `-itsoffset`，保留原视频/原音频的相对偏移（测试片原偏移 0.115s，输出 0.114s；原单进程输出 0.100s）；只复制一次音轨，避免逐段复制 AAC 带来的帧重复/漂移。
- 失败/取消时先终止所有兄弟 worker 再清理临时目录；进度按各段 `-progress` 的 `out_time_us` 聚合，任务结束置 100%。

### 2.3 Workload 分片规划算法（PR #42）

### 2.4 Workload 调度准备阶段避免重复解析 ASS（本轮）

- Workload 策略需要总体负载（用于并行准入判断）和 30 秒窗口负载（用于分片规划）。此前两项分别调用解析器，会对同一份 ASS 文本执行两次完整 Dialogue 解析。
- 新增 `analyzeAssWorkloadAndWindows`，先解析一次 Dialogue，再从同一事件集合生成总体统计和窗口统计；原有两个独立 API 保留并复用相同内部实现，结果契约不变。
- `prepareParallelBurn` 仅在显式选择 Workload 策略时使用合并分析；Uniform 生产路径仍只计算原有总体负载，不额外构造窗口。
- 该改动减少 Workload 模式的重复解析和临时事件对象分配。节省的实际毫秒数尚未在 RTX 4060 真实录播上测量；端到端收益须由同机基准确认。

- `planParallelSegmentsByWorkload` 已从逐边界贪心分位点改为全局 minimax 规划：在关键帧对齐、固定分片数和最小分片时长约束下，最小化所有分片中最大的估算 ASS 字符工作量。
- 规划器对候选最大负载执行有界二分可行性搜索；每轮通过单调双指针和可达前缀计数在线性时间内判断是否存在合法分区。最终回溯使用排序后的可达索引二分选择前驱，避免对每个关键帧扫描全部前驱。
- 新增回归样本：旧贪心方案在一个不均匀负载序列中会产生 40 单位的最重分片；全局最优关键帧分区可将最重分片降至 26 单位。该数值是合成估算负载，不是 GPU 实测加速比。
- 空/零负载、重叠窗口和不可行输入仍回退到原均匀规划；生产 worker 上限、编码参数和准入阈值没有变化。
- GitHub Windows CI 已通过 shared 包全量测试；PR #67 的 15 分钟 dense 素材已在目标 RTX 4060 Laptop 完成真实 NVENC E2E（音轨、27,005 帧和 packet presentation timing 全部通过）。性能矩阵仍需在目标机器运行，不能由无 GPU 的托管 runner 代替。
## 3. 验证记录

已执行的验证（本地 Windows、直播录制同时运行，负载有波动）：

- 共享包全量 Vitest：`46 passed | 2 skipped` 文件，`633 passed | 6 skipped` 用例（E2E 默认跳过；测试在最终一次 fail-fast 清理微调前全量通过，之后针对性跑了 `parallelBurn`、`parallelTask`、`burn`）。
- `parallelBurn`：21/21；`parallelTask`：5/5（包含一个分片失败时终止仍在 hang 的兄弟进程并清理）；`burn`：13/13。
- `pnpm --filter @biliLive-tools/shared run typecheck`：退出码 0。
- 真实 E2E（`mergeAssMp4` → `ParallelFFmpegTask`）：
  - dense 真实视频片段 30s：5 路，任务墙钟 2.44s（其中 worker 2.17s、拼接合入 0.27s），输出 30.65s 容器、视频 904 帧、AAC 1413 帧（1.93MB 音频同源）；输出视频 5.55 Mbps（单进程基线 4.92 Mbps，短视频 +12% 体积）。
  - extreme 合成 ASS 30s：10 路，任务墙钟 8.51s（worker 8.17s、拼接合入 0.33s），视频 904 帧；单进程基线 30.57s。
  - 两者均成功结束、无残留 worker/临时目录；已抽帧检查弹幕位置/高能进度条，并确认音轨帧数/时长与基线一致。

> 未完成：云端的重复测量（≥3 轮中位数）、长视频（≥5 分钟）基准、Windows 外的 ffmpeg 版本验证、应用 UI/Electron 构建验证。

## 4. 实测数据与环境

- 机器：AMD Ryzen 7 8845H（8 核 16 线程），RTX 4060 Laptop 8GB，32GB 内存，Windows；录制/直播软件同时运行，CPU 有背景负载。
- FFmpeg：应用内置 `ffmpeg 7.1.1`（`h264_nvenc` 可用；本机 `D:\ffmpeg\ffmpeg.exe` 9.1 反而因 NVIDIA 驱动 API 版本不匹配无法开 NVENC）。
- 编码参数：`h264_nvenc -b:v 5000k -preset p1 -c:a copy -threads 6`（当前用户“录播专用”配置的等价参数）。

| 场景 | 单进程基线 | 并行路径 | 约加速比 | 备注 |
| --- | ---: | ---: | ---: | --- |
| 稀疏真实片段（60s，平均 5.8 并发，首段 60s 内 25 条有效弹幕） | 3.02s | 未启用（保持单进程） | 1.0x | 主要受 NVENC 限制；纯编码 60s 下限约 2.1s |
| 密集真实片段（30s，60 条，平均 20 并发，峰值 31） | 3.25s | 2.44s（5 路） | 1.33x | 输出体积 19.3MB → 21.7MB（短片段关键帧/VBR 重置开销） |
| 极密合成片段（30s，720 条，平均 240 并发，峰值 372） | 30.57s | 8.51s（10 路） | 3.59x | 加速随并发/时长增长；30s 仍含较多冷启动与拼接开销 |

补充：作为参考，同一稀疏素材把编码器换成仓库默认 `libx264 -preset fast -crf 23` 时单进程需要 30.5s；当前用户的 NVENC 配置本身已有约 10x 优势（这是配置差异，不是本次代码改动带来的）。

## 5. 差距与下一步建议

为什么 30s 极端片段还不到 5x：

1. 每路 worker 都要重新初始化 libass、字体/字形缓存并加载码流，3s 片段的固定成本占比高；
2. 硬件编码器是共享资源，10 路并发 NVENC 会话的吞吐/启动调度不是线性叠加；本机还有直播软件占用 GPU；
3. 分段强制关键帧 + 短片段 VBR 重置会增加输出体积，长时间录播可摊薄；
4. 轻量/稀疏弹幕受硬件编码上限约束，**同一 H.264/NVENC 质量配置下不可能靠多进程获得 5x**；要提升只能改编码策略（例如默认 CPU 预设自动切硬件编码）或改变输出质量，这属于产品决策，没有偷偷做。

建议下一轮（云端）：

1. 用 5–10 分钟高密度真实素材测 3 轮中位数 + CPU/GPU/内存，确认长视频是否达到 5x 及体积开销；
2. 调 worker 数（6/8/10）、段长（6–20s）、`encoderThreads`；对比 `overlay` 高能进度条改为 ASS 矢量块的收益；
3. 将 `parallelBurn` 的阈值/并发做成设置项，并在 Electron UI 中明确显示“并行 N 路”；默认保持当前自动策略；
4. 若接受把 CPU 预设自动升级为 NVENC/AMF/QSV，需单独立项并做画质/码率对比（目前未改默认编码器）；
5. 调查 30s FLV 末尾 1 帧差异（源 905 帧，并行输出 904 帧；普通录制/长视频需复核）；
6. 在无 GPU 的 GitHub 托管 runner 上只跑单测/类型检查/构建；真实 NVENC 压测需要 GPU 云主机或接入带 GPU 的自托管 runner。

## 6. 如何继续（云端）

- 先读 `CLOUD_DEV.md`，在 GitHub 上连接 ChatGPT / Codex 或打开 Codespaces。
- 运行普通测试：`pnpm exec vitest run --root packages/shared`（无需 GPU；E2E 自动跳过）。
- 手动 E2E：见 `packages/shared/test/task/parallelBurnE2E.test.ts` 顶部环境变量说明；需要 Windows/NVIDIA 或带 NVENC 的 FFmpeg 环境。
- 本地（Windows）的 `D:\biliLive-toools\benchmark\` 是尚未完成 README/基线收尾的实验基准套件，**未纳入本仓库**；云端不要因为它阻塞。


## 7. XML 弹幕性能剖析进度（2026-12-22）

- PR #2 已合并到 `feat/rust-danmu-engine-phase1`，合并提交：`35f55c0327e68baf9f1a4653d2955f6b9fcc40d1`。
- 合成剖析覆盖：单行/多行 XML 读取、raw 属性清理、fast-xml-parser、parseXmlObj 递归提取、processXmlItems 分桶/过滤、generateMergedXmlContent 序列化。
- 每个阶段预热一次并重复测量，输出中位数、最小值、最大值；记录 Node/platform、输入大小和 heap/RSS 快照。
- GitHub Actions 在 Node 24.18.0 上通过类型检查、共享包测试、Rust 引擎测试及 XML profiler smoke test（小样本 250 条/类型、raw 16 字节）。
- 该 CI 样本只验证测试工具能执行，不作为生产性能基线；当前没有真实录播 XML、Windows 机器或 DanmakuFactory 的实测数字。
- 生产解析路径未改变，仍由 `fast-xml-parser` 接收完整字符串。大于 400 MiB 的路径仍是逐行读入后拼接成完整字符串，并非真正的流式 XML 解析。

下一步：
1. 在目标 Windows 机器上以 10k/50k/100k 条每类型分别运行至少 3 轮，记录中位数、Node 版本、输入大小、heap/RSS。
2. 用脱敏真实 XML 对照解析结果，确认 metadata、raw、CDATA、实体、空元素、属性顺序和异常输入行为。
3. 独立测量 DanmakuFactory XML→ASS 的启动与执行耗时。
4. 再决定是否引入 SAX/流式解析器；先做兼容性差分测试，不直接替换生产实现。


## Windows x64 Rust XML 合成性能基线（2026-12-22，GitHub Actions）

环境：Windows x64、Node v24.18.0、每类记录分别 10k / 50k / 100k，raw 属性 16 字节，预热 1 次、正式测量 3 次。输入均为合成 XML，每档含 d/sc/gift/guard 四类事件。

| 每类记录数 | XML 输入（单行） | TS 旧路径端到端中位数 | Rust Sidecar 端到端中位数 | Rust/TS 时间比 | Rust working set 中位数 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 3.60 MB | 157.162 ms | 90.158 ms | 0.57x（约 1.74x 吞吐） | 3.87 MiB |
| 50,000 | 18.35 MB | 769.152 ms | 409.638 ms | 0.53x（约 1.88x 吞吐） | 3.88 MiB |
| 100,000 | 36.74 MB | 1,516.367 ms | 788.870 ms | 0.52x（约 1.92x 吞吐） | 3.87 MiB |

Rust 进程 PrivateUsage 中位数约 0.73 MiB；PeakWorkingSet 与本次运行的 working set 相同。所有 Rust 样本的四类事件计数均与预期完全一致。完整原始 JSON 报告来自 workflow run `50995150838`，artifact `rust-xml-benchmark-50995150838`。

解释边界：

- 这里的 TS 数字是旧路径端到端（逐行累积、raw 清理、fast-xml-parser、递归提取）；Rust 数字是 Sidecar 端到端（新进程启动、文件读取、quick-xml visitor、NDJSON JSON 序列化和 stdout IPC）。它们是可集成路径的对照，不是纯 parser 微基准。
- 在这组**合成输入**上，Rust Sidecar 端到端约为 TS 旧路径的 52%–57% 用时；不能外推成真实录播 XML 的固定加速比，也不能据此切换生产路径。
- Node benchmark harness 的 RSS 在测量结束时分别为约 592.5 / 1059.8 / 1698.2 MiB，heapUsed 为约 422.8 / 643.2 / 409.0 MiB。这是整个 Vitest 进程在保留已解析对象和执行全部基准后的快照，**不是单次 TS 解析的峰值内存**，不得与 Rust 子进程 working set 直接比较。
- 单行与多行文件的大小差距较小，但多行 readline 累积中位数明显更高（10k：16.125ms；50k：117.562ms；100k：224.515ms），表明换行布局会影响旧读取路径成本。
- `generateMergedXmlContent` 中位数从 10k 的 69.514ms 增至 100k 的 692.528ms；Rust 当前只做事件 visitor/NDJSON 输出，尚未实现与现有 XML 合并序列化完全等价的产品功能，不能把该阶段计入 Rust 已完成的迁移范围。

结论：性能原型已取得可重复的合成基线，Rust 流式 visitor 展示出较低的独立进程内存占用和更短的端到端耗时；下一关是脱敏真实录播素材差分、XML→ASS 实测和取消/异常恢复验证。在这些工作完成前，TypeScript 继续作为唯一生产路径。


## 私有真实录播 XML 差分基线（2026-12-22）

使用独立私有素材库中的 5 份真实 Bilibili `RecorderXmlStyle` XML，在 Windows x64 GitHub Runner 上构建当前 Rust Release sidecar，并与项目当前使用的 `fast-xml-parser@5.9.3` 事件对象输出进行比较。

- 样本覆盖：最大样本、SC/礼物较丰富样本、中大型混合样本、小型非空样本、空事件样本。
- 总规模：2,662,076 bytes；manifest 登记 16,379 个事件（d=16,187、sc=46、gift=146、guard=0）。
- 对每份素材分别执行 `parseRaw=false` 与 `parseRaw=true`，逐事件对比完整 JSON payload：**10/10 比较通过**。
- 对每份素材比较旧 TypeScript 元数据 matcher 与 Rust metadata visitor 的 startTimestamp、roomId、title、username、platform：**5/5 比较通过**。
- Windows x64 Release sidecar 构建通过；workflow 使用 Git LFS checkout，并在解析前验证全部素材大小与 SHA-256。
- 完整机器报告作为私有仓库 GitHub Actions artifact 保存 30 天；素材本身不复制进公开项目仓库。

**覆盖边界必须保留：**

- 这 5 份样本均为通用 `RecorderXmlStyle`；录制器来源无法从 XML 专属标记确认，不能标记为 BililiveRecorder 或 BLREC。
- 样本中没有 `guard` 事件；因此不能据此声称 guard payload 已被真实素材验证。
- 该语料未覆盖嵌套事件子元素、所有 XML 编码/异常输入及不同录制器版本。
- 本轮验证的是 XML 事件对象和所列元数据字段，不包含完整 XML→ASS、DanmakuFactory 执行、Electron Sidecar 生命周期或生产任务管线。
- 真实 XML 含昵称、UID、房间信息及弹幕正文，必须继续留在私有素材库；公开项目只记录统计和测试结论。


比较口径补充：私有素材 runner 使用与应用 `parseXmlObj` 相同的 `fast-xml-parser` 版本和配置，并复刻其事件遍历/分桶方式；它没有 import 完整应用模块执行 `parseXmlFile`，因此不覆盖应用容器、文件读取和 `parseMeta` 的完整运行时集成。元数据比较则按当前 TypeScript 正则 matcher 的规则独立实现。后续需要在应用依赖环境中增加真实入口集成测试。

结论：Rust visitor 已在当前 5 份真实通用录播样本上通过 TypeScript payload parity；这足以进入下一轮边界扩展与转换链验证，但**不构成生产切换批准**。生产默认路径继续保持 TypeScript。


## 应用元数据 matcher 的真实调用差分扩展

本轮将 `matchDanmaTimestamp`、`matchRoomId`、`matchTitle`、`matchUser`、`matchPlatform` 与 `matchTimestamp` 提取到无依赖的 `packages/shared/src/task/videoMetadata.ts`。

- `video.ts` 继续导入并 re-export 原有 matcher 名称，保持既有调用方 API。
- 既有 `video.test.ts` 改为直接测试纯 matcher 模块，并新增平台识别测试。
- 私有差分 runner 直接从当前功能分支导入这份实际 TypeScript matcher 源码，不再复制 matcher 正则。
- 保持 `parseMeta` 原先读取 XML 前 30 行的输入窗口；完整 `parseMeta` / Electron 容器仍未在私有 runner 中直接调用。
- 另有 6 个合成格式探针用于 BililiveRecorder、BLREC、Douyu、OneLiveRec、字段优先级及零时间戳回退；这些探针不计入真实素材样本数。
- 私有差分报告仅输出 fixture ID、比较字段和通过状态，避免把真实主播名、房间号或元数据值写入 Actions 日志/Artifact。

这项重构的目的不是扩大真实格式覆盖声明，而是消除测试端重复实现 matcher 的漂移风险。


## OneLiveRec XML 注释元数据回退修正

真实素材差分扩展到合成 XML 包裹注释时，发现旧 TypeScript 回退规则 `channel: (.+)` 会把同一行末尾的 `</comment></i>` 一并捕获，导致房间号污染。Rust visitor 从 XML 文本节点提取的值则是干净的。

已修正纯 matcher 模块 `videoMetadata.ts`：OneLiveRec 的录制时间、标题、用户名、房间号回退模式现在不会跨越换行或 XML 标签起始符。新增单元回归测试，验证 `parseMeta` 使用的 matcher 输入中带有 XML closing tags 时仍返回干净值。

私有差分 runner 已升级为 v3：
- 真实素材事件对象：10 次比较通过（5 份 × 2 种 raw 模式）。
- 真实素材元数据：5 次比较通过。
- 合成 d/SC/gift/guard 事件：2 次比较通过，覆盖真实语料中缺少的 guard。
- 合成格式/优先级元数据：6 次比较通过。
- runner 直接导入实际 `videoMetadata.ts` matcher；报告不写出真实元数据值。

合成格式探针不计入真实素材数量；当前仍没有真实 guard、BililiveRecorder 或 BLREC 专属素材。完整 `parseMeta` / Electron 容器集成、真实 ASS 转换和 DanmakuFactory 端到端验证仍未完成。


## parseMeta 文件读取入口回归测试

新增 `video.test.ts` 集成用例：创建临时 OneLiveRec 风格 XML 文件，直接调用应用的 `parseMeta({ danmaFilePath })`，验证前 30 行读取、时间戳解析、房间号/标题/用户名提取和 platform fallback。测试结束后会清理临时目录。

这覆盖了不带视频文件时的完整弹幕文件元数据路径；视频 ffprobe 注释合并、完整 Electron 容器生命周期仍不在此用例范围内。


## 私有真实 XML 性能剖析接入

`biliLive-test-fixtures` 的 Windows x64 私有差分 runner 现对每份真实录播 XML 增加性能剖析，并将汇总写入受限 artifact：

- 每种实现 1 次预热 + 3 次正式测量，报告每次耗时与中位数。
- TypeScript：文件读取 + fast-xml-parser + 事件对象遍历。
- Rust：sidecar 进程启动 + 文件流读取 + quick-xml + NDJSON 序列化/IPC + Node 侧收集。
- 固定 `parseRaw=false`，同时记录文件大小与事件总数。
- 这是完整调用路径的端到端比较，不是纯 parser benchmark；Rust 端包含进程启动成本。报告只含 fixture ID、字节数、计数和耗时，不含真实 XML 内容或元数据字段值。

性能结果只用于趋势分析；在真实格式覆盖、异常/取消行为和 Electron 安装包集成完成前，不切换生产默认实现。


## 首轮私有真实 XML 性能结果（Windows x64）

差分 runner：`biliLive-test-fixtures` Actions run [51004894142](https://github.com/Aprilfade/biliLive-test-fixtures/actions/runs/51004894142)，执行成功。5 份私有真实 XML 的事件 payload 与元数据差分全部通过；另有 6 个合成元数据探针和 2 次合成事件差分通过。

每份素材均预热 1 次、测量 3 次，以下为各自中位数（毫秒）。TypeScript 计入文件读取、fast-xml-parser 和事件对象遍历；Rust 计入 sidecar 启动、文件读取、quick-xml、NDJSON 序列化/IPC 和 Node 收集。该口径反映当前可调用端到端路径，不是纯 parser 微基准。

| 私有素材（仅 ID） | 文件大小 | 事件数 | TypeScript | Rust sidecar |
| --- | ---: | ---: | ---: | ---: |
| bili-large-9120d | 1,469,342 B | 9,195 | 138.756 ms | 77.280 ms |
| bili-recorded-rich-sc-gift | 589,225 B | 3,659 | 38.740 ms | 41.963 ms |
| bili-recorded-medium-mixed | 593,397 B | 3,513 | 31.010 ms | 40.555 ms |
| bili-recorded-tiny-12d | 6,048 B | 12 | 1.638 ms | 17.336 ms |
| bili-recorded-empty | 4,064 B | 0 | 1.992 ms | 21.471 ms |

初步结论：
- 当前最大样本上，Rust sidecar 端到端约快 1.80 倍。
- 两份约 0.6 MB 的中型样本中，Rust 端到端略慢（约 8% / 31%）。
- 极小/空文件明显受独立进程启动成本影响，Rust 慢约 9–11 倍。
- 因此不能全局替换：未来适配层必须设置文件大小/事件量阈值，或采用长驻 sidecar/批量请求来摊薄启动成本；是否值得采用仍需更多真实大文件和长驻进程测量。
- 当前仅有 5 份真实样本，且素材分布有限；数据来自单次 GitHub Windows runner 环境，每份 3 次测量，不代表所有用户机器。

该轮没有修改生产默认解析路径，也没有将性能结果写成“Rust 全面更快”的结论。

## 弹幕压制端到端对照基准（2026-12-22）

新增手动 GPU E2E 基准入口：`packages/shared/test/task/parallelBurnE2E.test.ts`。

- 通过 `BILI_E2E=1` 与 `BILI_E2E_BENCHMARK=1` 显式启用，不进入普通 CI，不会在无 GPU runner 上误跑。
- 单进程基线通过 `mergeAssMp4` 的 `disableParallelBurn` 测试选项明确绕过并行准入，不注入额外 FFmpeg 滤镜；并行组走自动负载判断与关键帧切片。
- 额外测量 video-only 基线（相同输入视频、编码器、码率与可选高能进度条，但不传 ASS），用来估算解码/编码/音轨复用基础成本；ASS 单进程中位数减去该基线可作为字幕渲染开销的粗略估计，不是纯 libass 微基准。
- 默认比较 2、4、6、8、10 路 worker 上限，可通过 `BILI_E2E_WORKER_COUNTS` 自定义（2–32）。该参数只限制自适应规划的 worker 上限，不保证实际分段数一定达到上限。
- 每条路径预热 1 次、正式测量 3 次；测量轮次交替执行单进程与并行组的先后顺序，并反转 worker 数量测试顺序，以减轻温度和时钟变化带来的系统性偏差。报告记录每次墙钟耗时、输出字节数、输入文件大小、配置 worker 上限、实际规划 worker 数、编码参数、中位数和相对单进程加速比。
- 可用 `BILI_E2E_REPORT_PATH` 将 JSON 报告写入指定位置。启用高能进度条时，每次测量都会创建独立副本，避免任务清理逻辑影响后续样本。
- 该基准测量的是从 `mergeAssMp4` 到任务完成的端到端墙钟时间，包含滤镜/进程启动、编码、分片拼接和音轨复用；不等同于单独的 libass 渲染耗时。
- 每个 worker 上限额外选取第 1 轮并行输出，与第 1 轮单进程输出执行 FFmpeg SSIM 对比，报告 `qualityComparison.ssimAll`。该值衡量并行输出相对单进程参考输出的帧级相似度，不是相对原始无字幕视频的画质分数，也不能替代人工检查；比较失败会使基准失败。
- 报告还会把 ASS 按 30 秒窗口统计事件数、平均/峰值并发和字符·秒速率，列出最繁忙的 10 个窗口。该数据用于判断全片平均密度是否掩盖局部峰值；本轮只增加观测，不改变生产分片边界。
- E2E 报告会基于同一组真实 MP4 关键帧和 ASS 窗口，记录两种边界、每段估算字符·秒负载、变异系数（CV）和最大/最小非零负载比；并通过显式 `parallelBurnStrategy: "workload"` 实际执行负载均衡压制，与默认均匀策略对照耗时和 SSIM。代理负载指标不等同于 FFmpeg 实际耗时；必须以真实 Windows GPU 报告判断收益。

PowerShell 示例（路径请替换为本机真实文件）：

```powershell
$env:BILI_E2E = "1"
$env:BILI_E2E_BENCHMARK = "1"
$env:BILI_E2E_VIDEO = "D:\\bench\\dense-recording.mp4"
$env:BILI_E2E_ASS = "D:\\bench\\dense-recording.ass"
$env:BILI_E2E_HOT = "D:\\bench\\hot-progress.mp4" # 可选
$env:BILI_E2E_OUTPUT = "D:\\bench\\burn-output.mp4"
$env:BILI_E2E_FFMPEG = "D:\\biliLive-tools\\resources\\ffmpeg.exe"
$env:BILI_E2E_FFPROBE = "D:\\biliLive-tools\\resources\\ffprobe.exe"
$env:BILI_E2E_REPORT_PATH = "D:\\bench\\burn-benchmark.json"
pnpm --filter @biliLive-tools/shared exec vitest run test/task/parallelBurnE2E.test.ts
# Optional: choose a smaller matrix, e.g. 2 / 4 / 6 / 8 workers
$env:BILI_E2E_WORKER_COUNTS = "2,4,6,8"
```

边界：当前对照固定 NVENC、5000k VBR、preset p1、6 encoder threads；已覆盖 worker 上限矩阵，但尚未覆盖分段时长、编码线程、编码器或 GPU 解码参数矩阵。没有在真实 Windows GPU 机器运行并取得报告前，不更新加速比结论，也不宣称新代码带来性能提升。

### 使用私有真实录播素材运行 Windows GPU 基准

素材仓库：`Aprilfade/biliLive-test-fixtures`（Private）。先在本机分别克隆两个仓库，并确保素材仓库执行过 `git lfs pull`：

```powershell
git clone https://github.com/Aprilfade/biliLive-test-fixtures.git ..\\biliLive-test-fixtures
git -C ..\\biliLive-test-fixtures lfs pull
```

在 `biliLive-tools` 仓库根目录执行（FFmpeg/FFprobe 路径请指向应用实际使用的 Windows 二进制）：

```powershell
.\\scripts\\benchmark-video-burn.ps1 `
  -FixtureRoot ..\\biliLive-test-fixtures `
  -FfmpegPath .\\resources\\ffmpeg.exe `
  -FfprobePath .\\resources\\ffprobe.exe `
  -Case dense
```

- 默认先跑 15 分钟高密度录播、无高能进度条；默认 worker 上限 2/4/6/8/10（10 为规划器饱和探针，不代表会启动 10 个 Worker）。
- `-Case normal` 跑 4 分钟普通负载；`-Case both` 跑两种负载。
- 增加 `-IncludeHotProgress` 会为每种负载额外跑高能进度条对照，耗时会明显增加。
- 报告输出到 `benchmark-results/video-burn/`，包含逐次耗时、实际 worker 数、输出大小和中位数。
- 脚本先调用素材仓库的 SHA-256/大小验证脚本，并拒绝把 Git LFS 指针误当成 MP4/ASS 输入。
- 当前脚本只负责真实机器测量，不自动上传视频素材或性能报告，也不改变默认压制策略。


### 均匀分片与负载均衡分片的真实压制对照

性能基准现在会在同一组 MP4/ASS、编码器参数和 Worker 上限下，分别执行 `uniform` 与显式 opt-in 的 `workload` 分片策略；两者均执行一次预热和三次正式测量，并分别报告耗时中位数、相对单进程加速比，以及与单进程参考输出的 SSIM。结果写入 `workloadBalanced` 字段，报告 schemaVersion 升至 4；每个正式样本同时记录 startedAtIso / finishedAtIso，以便将 GPU 每秒遥测 CSV 与具体 worker 策略、迭代样本对齐。`parallelBurnStrategy` 默认不设置时仍使用原有均匀关键帧分片；负载均衡策略目前仅用于实验和基准验证，不改变生产默认行为。


### 目标硬件范围：NVIDIA GeForce RTX 4060 Laptop GPU（8GB）

本项目当前弹幕压制性能优化只针对 NVIDIA GeForce RTX 4060 Laptop GPU、8GB 显存，不扩展 AMD/Intel GPU 或其他 NVIDIA 型号的调优矩阵。基准脚本会通过 `nvidia-smi` 校验 GPU 型号及约 8GB 显存，避免在不匹配的设备上生成误导性数据；报告同时记录驱动、显存总量/占用、GPU 利用率和功耗快照；基准运行期间每秒采样 GPU 利用率、显存占用、功耗、核心频率和温度，并将汇总写入报告、原始采样保留为 CSV；同时记录 WMI 识别到的电脑型号、BIOS、活动电源计划和显示适配器/分辨率，便于识别 Turbo/电源计划变化及 Parsec 等虚拟显示环境。

Worker 上限默认使用 2/4/6/8/10。结合 RTX 4060 Laptop 实测，8 路是已观察到的实际并行分片上限；10 是规划器饱和探针，用于检查提高 worker limit 是否改变分片边界/调度结果，不代表预期会启动 10 个 Worker。2/4/6 路用于观察扩展曲线和资源争用，不预设 Worker 越多越快。所有策略仍使用同一编码参数和素材进行对照。当前测试采用 H.264 NVENC；不为其他 GPU 厂商增加兼容分支或额外调参工作。


#### RTX 4060 Laptop 实测基线（用户提供，2026-12-22）

- 设备：ASUS TUF Gaming A15 FA507UV；Ryzen 7 8845H（8C/16T）、32 GB DDR5-5600；RTX 4060 Laptop GPU 8188 MiB；驱动 595.71；Turbo、接通电源。
- GPU 标称/观察功耗边界：查询时默认限制约 55 W、最大可配置上限 140 W。远程/虚拟显示环境（Parsec Virtual Display 等）可能改变显示占用、功耗和 GPU 空闲基线；不同会话测量必须保留这些环境信息，不能把桌面独显结果直接类比。
- FFmpeg n7.1.1-5-g276bd388f3-20250322，H.264 NVENC、VBR 5000k、preset p1、音频 copy、encoderThreads 6。
- 15 分钟 dense 1080p30、无 hot-progress 的已测中位数：video-only 35.923 s；serial ASS 167.563 s；2 workers 100.553 s；4 workers 68.568 s；6 workers 54.229 s；8 workers 49.198 s。worker limit 10 仍只规划 8 个实际分片，中位数 45.662 s，较 limit 8 的 49.198 s 快约 7.2%；由于两组各仅 3 次测量且分片边界/运行波动尚需复核，保留 10 作为饱和探针，不把它解释成 10 路并发收益。
- 上述数据仅是已有版本/旧实验的基线，不代表新 workload-balanced 策略结果。normal 和 hot-progress 组合仍未完成实测。
- 默认对照矩阵为 2/4/6/8/10（10 为饱和探针）；每轮应固定 Turbo/接电状态、远程显示连接状态、FFmpeg 二进制和编码参数。PowerShell 5.1 脚本保持 ASCII/UTF-8 兼容；若加入中文文本，需保存 UTF-8 BOM。


#### GPU 遥测与单次样本时间关联

当前仓库中的历史基准 `benchmark-results/video-burn/dense-without-hot-20261222-232351.json` 实际为 schemaVersion 2，早于样本级 GPU 遥测、Worker 耗时和 schema v7 阶段耗时字段。它只能作为旧配置整体耗时的历史参考，不能用于推断 `worker-batch` / `concat` 占比，也不能与 v7 新报告直接做字段级比较。要完成阶段瓶颈判断，必须在目标 RTX 4060 Laptop 环境重新运行当前基准脚本并保存 schemaVersion 7 报告及配套 GPU CSV。

性能报告 schemaVersion 7 为每条 video-only、serial、uniform parallel 和 workload-balanced 样本记录 UTC 开始/结束时间（`startedAtIso` / `finishedAtIso`）。与同轮生成的 `*-gpu.csv` 时间序列配合，可以将整体 GPU 监测切分到单次样本窗口，分析不同 worker limit / strategy 的功耗、显存、利用率和温度。并行样本记录每个 FFmpeg Worker 的源视频起点、分片时长、实际启动/结束时间和单 Worker 墙钟耗时（`workerTimings`），并汇总最短/最长 Worker、耗时跨度、最大值/平均值比率及启动偏移（`workerTimingSummary`）。同时按 Worker 实际源时间范围积分 ASS 窗口负载，记录估算字符秒总量与平均字符负载速率（`workerWorkloadEstimates`）。

并行样本另外记录 `ParallelFFmpegTask` 的 `worker-batch` 与 `concat` 阶段耗时（`phaseTimings`），并按策略汇总两阶段的中位数、均值、范围和波动（`phaseTimingSummary`），用于区分分片压制与最终拼接分别占用了多少墙钟时间。 线程 × 分段时长矩阵汇总脚本也会把这两个阶段的中位数写入 CSV/JSON 汇总，便于后续对照实验按阶段定位瓶颈；历史旧 schema 报告的阶段字段保留为空，不会伪造数据。由于该字段组改变了报告结构，本轮报告 schemaVersion 从 6 升级为 7；GPU 报告完整性校验会对 v7 强制检查两阶段记录和汇总，缺失、重复或时间戳倒置的阶段会拒绝该报告。阶段时间属于并行任务生命周期诊断，不应与单 Worker 耗时相加推算总时长。 v7 校验还会从每条样本重新计算两阶段中位数，并核对汇总的 `sampleCount` 与 `medianMs`，避免摘要字段与原始样本不一致。 同时会核对每个阶段的 `elapsedMs` 与 ISO 时间戳差值（允许 5 ms 的时钟/精度误差），防止持续时间与起止时间互相矛盾。

基准报告按 uniform 与 workload-balanced 策略分别输出 Worker 级 Pearson 相关性（`workerWorkloadCorrelation`）：预测字符秒总量与实际 Worker 耗时，以及平均字符负载速率与单位源视频秒耗时。该统计仅用于探索性诊断；小样本、同一 GPU/热状态下的观测不能证明因果关系，也不能直接作为生产调度规则。纯函数及异常样本过滤有独立单元测试。

这些时间是 Worker 进程生命周期，不等同于纯 libass 渲染耗时；ASS 字符负载是预测代理，也不能单独证明字幕渲染成本。CSV 时间戳由 nvidia-smi 提供，分析时需统一时区后再关联。 每个 Worker 档位还会汇总至少三次正式样本中遥测覆盖率达标（≥80%）的记录，输出功耗、GPU 利用率、核心/显存频率、温度和显存的均值/峰值统计；Uniform 与 Workload 对照只有在两侧均有三次有效遥测且实际 Worker 数一致时才给出差值。差值按 Workload 减 Uniform 计算，缺失指标保持 null；这些数据描述整个 GPU 任务窗口，不代表单个 Worker 的独立功耗或资源占用。


## 分段时长与编码线程实验参数（benchmark-only）

新增手动 E2E 基准覆盖参数，不改变生产默认值：

- `BILI_E2E_MIN_SEGMENT_SECONDS`：规划器最小分段时长，允许 1–60 秒，默认 3 秒；非法值回退到 3 秒。用于评估短分段的 FFmpeg/libass 冷启动成本与长分段负载不均衡之间的折中。
- `BILI_E2E_ENCODER_THREADS`：基准输入的 encoderThreads，允许 1–16，默认 6。并行路径仍按现有生产规则将每个 worker 的实际线程数限制为最多 2，因此该参数不是“每个 Worker 一定使用 N 线程”；报告会明确记录请求值。
- 报告新增 `benchmarkTuning`，记录两项实验输入，避免不同参数的报告被误合并比较。
- 参数仅由手动 E2E 测试传入 `mergeAssMp4` 的 benchmark/testing override；未设置时生产路径仍固定最小分段 3 秒，线程分配规则不变。

PowerShell GPU harness 已提供对应参数，可一次运行一个配置并生成独立报告：

```powershell
.\\scripts\\benchmark-video-burn.ps1 -FixtureRoot <fixture-repo> -FfmpegPath <ffmpeg.exe> -FfprobePath <ffprobe.exe> -Case dense -MinSegmentSeconds 6 -EncoderThreads 6
```

其中 `-MinSegmentSeconds` 范围 1–60，`-EncoderThreads` 范围 1–16；报告会再次核对实际写入的 tuning 值，避免参数没有传入测试却误收结果。建议在同一台 RTX 4060 Laptop、同一电源/显示/FFmpeg/素材条件下，先固定 encoderThreads=6，依次运行 min segment 3/6/10/15 秒；每组保留 1 次预热 + 3 次正式测量。随后选出表现较好的分段时长，再对 encoderThreads=2/4/6/8 做小范围复核。每组都必须检查实际 worker 数、SSIM、帧数/时长、输出体积和遥测可靠性；只有真实 GPU 报告才能形成性能结论。


### Worker × encoder thread 组合矩阵运行器

新增 `scripts/benchmark-video-burn-thread-matrix.ps1`，用于在同一台 RTX 4060 Laptop、同一素材、同一 FFmpeg 和同一 Worker 上限下，顺序运行多个编码线程配置。它对每个线程配置调用现有 GPU 基准脚本，分别写入独立子目录，并汇总 uniform / workload-balanced 各 Worker 档位的耗时中位数、加速比、SSIM 和遥测可靠性。

示例（默认依次测试 2/4/6/8 个请求编码线程）：

```powershell
.\\scripts\\benchmark-video-burn-thread-matrix.ps1 `
  -FixtureRoot ..\\biliLive-test-fixtures `
  -FfmpegPath .\\resources\\ffmpeg.exe `
  -FfprobePath .\\resources\\ffprobe.exe `
  -Case dense `
  -WorkerCounts "2,4,6,8" `
  -EncoderThreadMatrix "2,4,6,8" `
  -MinSegmentSeconds 3
```

- 每个线程配置独立运行完整的预热 + 三次测量，避免不同线程设置共用输出文件。
- 每次启动都会在报告根目录下创建独立时间戳/随机 ID 子目录，避免重复运行时混入旧报告；汇总输出 `encoder-thread-matrix-summary.csv/json`，原始 JSON 和 GPU CSV 保留在各自的 `threads-N` 子目录；汇总同时列出 `requestedEncoderThreads` 与按当前生产规则推算的 `parallelWorkerThreads`。
- 允许的线程值为 1–16，拒绝非法值和重复值；单次配置失败时立即停止，不生成“完整矩阵”结论。
- 矩阵脚本和底层脚本均通过 Windows PowerShell 5.1 语法解析后，才能视为 CI 验收通过。
- 这只是让真实机器实验可重复、易比较的工具，不会改变生产线程策略，也不会自动推荐某个配置。云端 CI 没有目标 GPU，不能替代 RTX 4060 实测。
- 注意：当前并行压制路径会将每个 Worker 的线程数限制为 `max(1, min(2, floor(requestedEncoderThreads / actualWorkerCount)))`。请求线程数 2/4/6/8 并不等于每个 Worker 使用 2/4/6/8 线程；矩阵用于观察请求配置对串行基线及并行 Worker 实际线程分配的影响，不能把请求值直接解释为 Worker 实际线程数。


### P0 首轮：固定编码线程的分段时长 × Worker 矩阵

首轮实验先固定 `encoderThreads=6`，只改变最小分段时长和 Worker 上限。这样可以隔离“分段边界/Worker 数量”这两个主要变量，避免一开始把编码线程数也混进来，导致无法判断性能变化来自哪里。

推荐首轮共 **20 个配置**（4 种分段时长 × 5 种 Worker 上限）；每个配置均执行 Uniform 与 Workload 两种策略、每种策略预热 1 次并正式测量 3 次：

```powershell
.\\scripts\\benchmark-video-burn-thread-matrix.ps1 `
  -FixtureRoot ..\\biliLive-test-fixtures `
  -FfmpegPath .\\resources\\ffmpeg.exe `
  -FfprobePath .\\resources\\ffprobe.exe `
  -Case dense `
  -WorkerCounts "2,4,6,8,10" `
  -MinSegmentMatrix "3,6,10,15" `
  -EncoderThreadMatrix "6"
```

- 分段时长矩阵允许 1–60 秒；Worker 上限使用 2/4/6/8/10。10 仍是规划器饱和探针，不参与默认值推荐。
- 固定请求编码线程数为 6；并行 Worker 实际线程数仍由 `max(1, min(2, floor(6 / actualWorkerCount)))` 决定，不能把请求值当作每个 Worker 的线程数。
- 每个配置独立保存原始 JSON 与 GPU CSV；汇总文件为 `segment-thread-matrix-summary.csv/json`。
- 只接受 3 次有效测量、遥测覆盖率达标、SSIM/帧数/时长检查通过的结果。不同配置必须使用同一素材、FFmpeg 二进制、电源状态和显示环境。
- 该矩阵总计包含 20 个配置；由于每个配置都会执行多档 Worker 与两种策略，运行时间较长。首轮不要同时启用 hot-progress。

### P0 补充：并行压制启动阶段 I/O 并发

`prepareParallelBurn` 的准备阶段包含三项互相独立的 I/O：输入文件存在性检查、视频元数据 ffprobe、关键帧扫描 ffprobe，以及 ASS 文件读取。此前这些操作按顺序等待，导致关键帧扫描必须等元数据完成，ASS 读取又必须等关键帧扫描完成。

现在改为：
- 视频、ASS、高能进度条（如有）的存在性检查通过 `Promise.all` 并发执行。
- 视频元数据读取、关键帧扫描和 ASS 文件读取在确认输入存在后并发启动。
- 三项结果全部完成后再进入 ASS 负载分析和分片规划；任一必要输入失败仍回退原有单进程路径。
- 只改变准备阶段的执行顺序，不改变关键帧、ASS 分析、分片边界、编码参数或生产策略。

这项改动的预期收益是把原先相加的等待时间压缩为接近最慢单项的耗时。是否在 RTX 4060 Laptop 实机上取得净收益，必须用 schema v8 的 `launchPreparationElapsedMs` 对照验证；并发 I/O 也可能受到磁盘争用影响，因此不提前宣称具体加速比例。

### P0 补充：Worker 资源指标进入矩阵 CSV 汇总

单次 GPU 基准的 JSON 已包含每档 Worker 的 CPU/RSS 统计；现在分段时长 × 编码线程矩阵也把以下字段直接导出到 `segment-thread-matrix-summary.csv/json`：

- Worker user CPU time 中位数
- Worker system CPU time 中位数
- Worker FFmpeg real time 中位数
- Worker max RSS 中位数与峰值
- 有效 Worker 资源样本数

旧报告或缺失数据保持 null/0 样本，不会用零值填充。这样可以直接把端到端耗时、启动准备、worker-batch、concat、编码帧率、CPU 时间和 RSS 放在同一矩阵行比较；GPU 指标仍然是整张 GPU 的共享观测。

### P0 补充：FFmpeg Worker 进程级 CPU / 内存诊断（benchmark-only）

此前 GPU 遥测只能观察整张 RTX 4060 在任务窗口内的利用率、功耗、温度和显存；不能把这些数据归因到某一个 Worker。本轮增加独立的 FFmpeg 进程级观测，不伪造 per-worker GPU 数据：

- 手动 E2E 基准对并行 Worker 单独追加 FFmpeg 全局参数 `-benchmark`；生产任务默认不开启，不改变编码器、滤镜或分片策略。
- 从每个 Worker 的 stderr 末尾解析 FFmpeg 输出的 user CPU time、system CPU time、real time 和 max RSS（FFmpeg/平台未提供的指标保持 null）。
- 原始指标写入每个 Worker 的 `benchmarkStats`，每个 Worker 档位另汇总 CPU 时间中位数、real time 中位数、RSS 中位数与峰值。
- 报告 schema 升至 10；Windows 完整性检查器在启用该采集标记时，要求每个实际 Worker 都有 CPU/real-time 观测。max RSS 可能因 FFmpeg 构建/平台差异缺失，不会伪造为 0。
- 这些 CPU/RSS 数据属于 FFmpeg 子进程级指标；real time 是 FFmpeg 自己的计时，不等同于 libass 独占耗时。GPU 利用率/功耗仍是整个 GPU 任务窗口共享数据，不可按 Worker 分摊。

该诊断帮助判断 Worker 是否受 CPU 资源、进程内存或编码执行时间影响，但仍不能单凭 CPU time 推导纯字幕渲染成本。必须结合同一轮的 worker-batch、concat、端到端耗时、GPU 遥测、SSIM 与帧数检查解释。采集仅作用于手动基准，生产默认不变。

### P0 补充：Worker 负载预测与实际耗时的逐轮偏差诊断

此前 Worker 相关性汇总把不同重复运行中的 Worker 观测合并计算 Pearson 相关。该数值可能混合运行间温度/系统负载差异与同一轮内部的负载均衡效果，不足以直接判断一次分片是否均衡。

现在 E2E 基准为每轮独立输出 Worker 负载分布诊断：
- 估算负载使用该 Worker 覆盖区间内的 ASS character-seconds。
- 实际负载使用 Worker 进程生命周期耗时（包含解码、编码、启动、调度和 I/O，不是纯 libass 时间）。
- 分别计算估算负载与实际耗时的变异系数、max/mean，以及两种归一化分布之间的总变差距离（0 表示分布完全一致，数值越大表示偏差越大）。
- 每轮单独保留结果，再汇总各轮中位数；不把不同轮次拼成一组相关性数据。
- 少于两个有效 Worker 或估算总负载为零的轮次不参与分布距离汇总。

报告 schema 升至 9，PowerShell 完整性检查器同步接受 schema 4–9。该诊断只帮助识别 ASS 字符负载能否解释 Worker 耗时差异；实际 Worker 时间还包含视频解码/编码与系统开销，不能单凭该指标改变生产调度策略。

### P0 补充：ASS 固定时间窗扫描减少对象分配

并行调度准备阶段除全片负载外，还会计算每 30 秒窗口的局部负载。此前每个事件与窗口的交集都会向 sweep 数组创建两个对象（开始/结束事件），随后按时间与 delta 排序。高密度 ASS 在多个窗口累计时，会产生较多短命对象。

现在每个窗口分别保存原始开始时间与结束时间的数字数组，排序后用双指针合并：
- 不再为每个事件/窗口交集创建两个 `{ time, delta }` 对象。
- 相同时间戳仍先处理结束事件、再处理开始事件，保持半开区间语义和原峰值并发结果。
- eventCount、activeSeconds、characterSeconds 的累计方式不变。
- 只改变内部临时数据结构，不改变窗口边界、负载值或分片策略。

真实素材微基准同步扩展：设置 `ASS_BENCH_DURATION_SECONDS` 后，除全片 `analyzeAssWorkload` 外，还会测量生产准备路径使用的 `analyzeAssWorkloadAndWindows`（默认窗口 30 秒），并验证组合结果中的全片统计与独立结果一致。normal/dense 素材的 duration 应分别按 manifest 中的 240.166 / 900.166 秒设置；为避免误用，建议分开运行。

该优化预计减少窗口 sweep 的对象分配，但排序数字数组是否在目标 Node/V8 与真实素材上更快，必须通过 RTX 4060 实机基准确认。不能将 CI 通过或理论分配减少当作速度收益证明。

### P0 补充：ASS 负载分析器真实素材微基准

新增手动命令 `pnpm --filter @biliLive-tools/shared run benchmark:ass-workload`，直接测量应用实际导出的 `analyzeAssWorkload`，不经过 FFmpeg 或视频编码。

Windows PowerShell 示例（先确保私有素材仓库已执行 Git LFS pull）：

```powershell
$env:ASS_BENCH_FIXTURES = "..\\biliLive-test-fixtures\\video-burn\\normal\\normal-1080p.ass;..\\biliLive-test-fixtures\\video-burn\\dense\\dense-1080p.ass"
$env:ASS_BENCH_WARMUPS = "2"
$env:ASS_BENCH_ITERATIONS = "7"
pnpm --filter @biliLive-tools/shared run benchmark:ass-workload
Remove-Item Env:ASS_BENCH_FIXTURES, Env:ASS_BENCH_WARMUPS, Env:ASS_BENCH_ITERATIONS
```

也支持单文件变量 `ASS_BENCH_FIXTURE`。报告只输出文件 basename、字节数、Dialogue 数、解析耗时统计及进程内存快照，不输出 ASS 内容、弹幕文本或完整本机路径。

测量口径：
- 文件读取耗时单独记录；解析计时只包围同步的 `analyzeAssWorkload` 调用。
- 默认预热 2 次、正式测量 7 次；至少执行 3 次正式测量。
- 输出中位数、P95、最小/最大值，以及测量前后的 heap/RSS 差值。
- heap/RSS 差值是测量窗口前后快照，不是分配总量或峰值内存；若使用 `node --expose-gc` 启动测试，报告会标记显式 GC 可用。
- 此微基准只量化 ASS 解析/负载分析，不等于完整任务启动或视频压制速度；完整 E2E 仍需使用现有 schema v8 基准。

### P0 补充：ASS Dialogue 解析减少临时数组

负载分析器此前将整份 ASS 文本先移除 BOM、再按换行拆成完整行数组；每条 Dialogue 又通过 `split(",")` 创建字段数组，即使实际只需要 Start、End 和 Text 三列。这会在高密度、大型 ASS 上产生大量短命数组和字段字符串。

当前优化：
- 直接在原始 ASS 字符串上扫描 LF/CRLF 行边界，不再创建整份规范化副本和全量行数组。
- Dialogue 字段按逗号位置扫描，只提取 Start、End、Text；不再为每条弹幕创建完整字段数组。
- Text 为最后一列时保留逗号内容；非标准列顺序仍按原有单字段语义处理。
- Format 行仍使用原有列名解析逻辑；时间戳、字符计数和后续负载统计算法不变。
- 保留 BOM、CRLF、行首空白、小写 Dialogue、自定义 Format、空文本和带逗号文本等既有行为。

这是负载分析器的内存分配优化，不改变最终渲染，也不改变分片/编码策略。既有回归样本覆盖上述输入边界。合并后仍应在同一 RTX 4060 机器、同一真实大型 ASS 上进行前后对照，重点观察启动准备时间、进程内存峰值及总压制耗时；CI 通过本身不构成性能收益证明。

### P0 补充：ASS 可见字符统计单次扫描

ASS Dialogue 负载分析会对每条弹幕文本统计可见字符数。此前实现先用两次正则替换生成中间字符串，再用 `Array.from` 创建码点数组，仅为取得数组长度；高密度 ASS 中这会产生大量短命分配。

现在改为单次 UTF-16 扫描：
- 遇到完整 `{...}` 覆盖标签时直接跳过。
- 遇到 `\\N`、`\\n`、`\\h` 转义时跳过两个字符。
- 普通字符按 Unicode 码点计数，合法代理对仍计为一个字符。
- 未闭合的 `{` 保留为普通可见字符，保持原正则行为。
- 不创建剥离后的临时字符串或 `Array.from` 数组。

该优化只影响负载估算阶段，不改变 ASS 实际渲染内容、Dialogue 解析、准入阈值或分片策略。新增测试覆盖标签、换行/硬空格转义、普通反斜杠、emoji 和未闭合标签。CI 通过后仍需用 RTX 4060 的真实大型 ASS 样本测量启动准备耗时和内存分配，不能仅凭减少分配推断端到端加速比例。

### P0 补充：任务启动/规划开销计时（benchmark-only）

此前端到端耗时已包含 `mergeAssMp4` 调用，但没有单独显示它在任务返回前花了多久。现在每个 E2E 样本新增 `launchPreparationElapsedMs`，计时范围是调用 `mergeAssMp4` 到它返回 Task 的墙钟时间；并行路径通常包含视频元数据读取、关键帧探测、ASS 文件读取/负载分析、分片规划及任务入队，串行路径则包含命令构建及任务入队。

- 报告 schemaVersion 升至 8；每个并行样本记录该值，并在每个 Worker 档位下生成三次测量的中位数摘要。
- video-only 与 serial 顶层也分别记录启动准备耗时摘要，便于区分基线命令构建与并行规划的准备成本。
- 分段 × Worker × 编码线程矩阵 CSV/JSON 增加 `launchPreparationMedianMs`，可与 `workerBatchMedianMs`、`concatMedianMs` 并列查看。
- GPU 报告完整性检查会拒绝缺失/非正数的启动准备耗时，以及与原始样本不一致的中位数摘要；旧 schema 4–7 仍可读取，不会伪造该字段。
- 该值不是纯 ASS parser 耗时，也不是独立的规划器 CPU 时间；它还包括文件 I/O、ffprobe、命令构建和入队开销。若此值明显偏高，下一步才值得在内部继续拆分阶段。

这样可以判断当前总耗时是否主要花在编码/拼接，还是在每次任务真正启动前就已经消耗了显著时间，避免盲目优化 GPU 路径。

### P0 补充：NVDEC 硬件解码 A/B（benchmark-only）

现有 RTX 4060 基准默认没有显式打开 `FfmpegOptions.decode`。并行字幕路径若开启该选项，会使用 `-hwaccel cuda` 解码，但不设置 `hwaccel_output_format=cuda`：解码帧仍需下载到系统内存交给 libass 软件字幕滤镜。这个路径可能减轻 CPU 解码负担，也可能因 GPU→CPU 帧传输与同步开销而变慢，不能凭“硬件解码”字样推断更快。

- 基准脚本新增 `-HardwareDecode` 开关，默认关闭；它只设置 E2E 测试的 `FfmpegOptions.decode`，不会改变应用生产配置。
- JSON 的 `benchmarkTuning.hardwareDecode`、`encoder.decode` 和 `benchmarkContext.hardwareDecode` 必须彼此一致；报告完整性校验会拒绝请求值与报告不一致的样本。
- Worker × segment × encoder-thread 矩阵运行器也支持同一开关，并将该维度写入每行 CSV/JSON，防止不同解码模式被混为一组。
- 建议先固定 dense 素材、最小分段 3 秒、请求编码线程 6、相同 Worker 上限，分别运行软件解码和 NVDEC；每组均预热 1 次、正式测量 3 次。对比串行与并行耗时、worker-batch、concat、GPU 利用率/功耗/显存/温度、SSIM 与帧数/时长。
- 只有在 NVDEC 的并行字幕路径确实降低端到端中位数、输出质量一致且遥测可靠时，才考虑继续将它纳入更大的矩阵。即使 video-only 更快，也不能据此推断 libass 字幕路径同样受益。

示例（软件解码基线；默认行为）：

```powershell
.\\scripts\\benchmark-video-burn.ps1 -FixtureRoot ..\\biliLive-test-fixtures -FfmpegPath .\\resources\\ffmpeg.exe -FfprobePath .\\resources\\ffprobe.exe -Case dense -WorkerCounts "2,4,6,8,10" -MinSegmentSeconds 3 -EncoderThreads 6
```

同一配置的 NVDEC 对照只额外增加 `-HardwareDecode`。两组应使用相同电源模式、显示状态、驱动、FFmpeg 二进制和素材，避免将热状态或环境变化误判为解码收益。

### P0 第二轮：固定分段时长后再测编码线程

首轮选出表现稳定的分段时长后，再固定该值，使用相同素材测试请求编码线程数 `2,4,6,8`。第二轮只用于判断编码线程请求值是否影响串行基线、Worker 实际线程分配和端到端耗时；不能与首轮数据混为一个未经控制的比较。

### 结果判定

- 优先比较端到端耗时中位数和离散程度，其次检查 worker-batch / concat 阶段中位数，定位真正瓶颈。
- 必须同时检查实际 Worker 数、SSIM、输出帧数/时长、输出体积及 GPU 遥测可靠性。
- 只有在同一配置至少 3 次有效样本且两种策略具有可比 Worker 数时，才比较 Uniform 与 Workload。
- 云端 CI 只验证 PowerShell 语法及项目测试，不具备目标 RTX 4060 Laptop GPU；性能结论必须来自本机真实报告。

### P0 补充：全片 ASS 负载扫描减少对象分配

全片 `analyzeAssWorkloadFromEvents` 是并行调度准备阶段的实际调用路径。此前它为每条有效 Dialogue 分配两个 `{ time, delta }` 扫描线对象，再对 2N 个对象排序。现改为分别收集开始/结束时间的数字数组，各自数值排序后用双指针合并：

- 每条 Dialogue 不再创建两个临时扫描线对象，改为向两个 number 数组各写入一个时间戳。
- 相同时间戳仍优先处理结束时间，再处理开始时间，保持半开区间语义；首尾相接的弹幕不会被误算为并发。
- eventCount、activeSeconds、characterSeconds 与最终负载统计保持不变。
- 新增 2,000 条首尾相接 Dialogue 的回归压力测试；既有重叠、同时开始、裁剪边界和固定窗口 parity 测试继续覆盖统计语义。

这是针对调度准备 CPU/内存分配的实际代码优化，不改变生产分片策略或 FFmpeg 参数。对象分配减少不等于已经证明端到端更快；合并后应在同一 RTX 4060 Laptop、同一真实 ASS 上运行 `benchmark:ass-workload` 与 GPU E2E 基准，对照启动准备耗时、ASS 分析耗时、RSS、worker-batch 和端到端中位数。
### P0 补充：ASS 时间戳解析减少正则捕获分配

`parseAssTime` 在每条有效 Dialogue 上分别处理 Start/End，原实现为每个时间戳执行一次正则捕获，并创建 match 数组、捕获字符串及补齐小数位的临时字符串。现在保留 `trim()` 的兼容行为，改为逐字符扫描数字与分隔符，直接累计小时、分钟、秒和 1–3 位小数：

- 保留小时至少 1 位、分钟/秒 1–2 位、可选小数 1–3 位的输入格式。
- 保留 1 位小数按十分秒、2 位按百分秒、3 位按毫秒解释的旧行为。
- 仍拒绝分钟/秒超过 59、缺少字段、额外字符、4 位及以上小数和非有限结果。
- 新增 1/2/3 位小数、首尾空白及超长小数回归覆盖；其他 ASS 负载与分片测试继续验证整体语义。

这是减少高频时间戳解析临时对象的代码优化，不改变 ASS 内容或渲染结果。真实收益需用同一真实 ASS 执行 `benchmark:ass-workload` 对照解析耗时，再观察并行任务的 `launchPreparationElapsedMs`；在目标 RTX 4060 实测前不宣称加速比例。
### P0 补充：ASS 解析跳过非事件行的临时字符串

`parseAssDialogues` 需要扫描完整 ASS 文件，但真正影响负载分析的只有 `[Events]` 中的 `Format:` 与 `Dialogue:` 行。此前每一行（包括脚本元数据、样式、注释和空行）都会先 `slice()` 成一个新字符串，再尝试正则识别；大型 ASS 的无关行因此也产生临时分配。

现在先在原始字符串中检查去除行首空白后的首字符，只对可能以 `Format` 或 `Dialogue` 开头的行创建子串并继续原解析逻辑。其余行直接跳过，不改变事件字段提取、列顺序、时间戳解析或字符计数。

- `Format:`（包括样式区 Format）仍走原来的格式识别；不包含 Start/End/Text 的格式仍被忽略。
- `Dialogue:` 仍走原来的字段扫描逻辑。
- `Comment:`、脚本信息、样式行、章节头与空行不会创建整行子串。
- 新增 5,000 条 Comment 行的回归测试，确认它们不会进入事件统计，且真实 Dialogue 结果不变。

这是减少非事件行字符串分配的优化。实际收益取决于真实 ASS 中元数据/样式/注释占比，仍需在同一真实素材上运行 `benchmark:ass-workload`，观察解析中位数与 RSS；不把理论分配减少直接等同于端到端加速。
### P0 补充：并行 Worker 进度聚合改为增量累计

并行压制中，每个 FFmpeg Worker 会持续通过 `-progress pipe:1` 回报进度。此前每次收到任一 Worker 的进度行，都会遍历所有 Worker 求和，复杂度为每次更新 O(workerCount)。

现在每个 Worker 的进度变化只将差值累加到任务级缓存，总处理时长读取变为 O(1)；Worker 完成时也通过同一入口补齐其分片时长。进度百分比仍按全部分片时长归一化，仍限制在 99%，拼接成功后再到 100%。

新增 8 Worker 交错更新测试，检查进度单调、所有 Worker 均完成、最终拼接顺序和任务状态。该优化只减少高频进度回调中的数组遍历，不改变 FFmpeg 参数、Worker 调度、编码输出或进度语义。它属于低风险 CPU 开销优化，预期收益随 Worker 数与进度回报频率增长；是否影响端到端耗时仍需在真实 GPU 基准中验证。

### P0：并行压制准备阶段合并 ffprobe 探测

并行压制准备原本对同一视频启动两个 ffprobe 进程：一个读取容器/流元数据，另一个扫描关键帧。现在合并为一次 ffprobe JSON 调用，同时获取 format、streams 和关键帧时间戳；ASS 文件读取仍与该进程并发执行。

- 保留原有关键帧筛选方式 `-skip_frame nokey` 和视频流选择。
- 对时间戳排序、去重并忽略 N/A，保持分片规划输入稳定。
- ffprobe 启动失败、超时、退出非零或 JSON 不完整时，并行准备安全失败并回退到既有串行压制路径。
- 新增纯解析测试，覆盖音视频流信息、乱序/重复时间戳、N/A、损坏及不完整输出。
- 不改变分片边界算法、编码参数、Worker 数量策略或生产准入条件。

这项改动减少一次子进程启动和一次重复媒体探测，目标是降低 `launchPreparationElapsedMs`，但 JSON 构建/解析的成本可能抵消部分收益。必须在目标 RTX 4060 Laptop 上使用同一素材、同一 FFprobe/FFmpeg 版本，比较合并前后启动准备耗时和端到端中位数；不以 CI 通过代替性能实测。

### P0 实机实验：并行字幕滤镜图线程数 A/B

并行压制会同时启动多个 FFmpeg 进程，每个进程包含一个 `filter_complex` 图。FFmpeg 默认会为复杂滤镜图自动选择线程数；在多 Worker 场景下，多个进程各自采用自动线程数可能造成 CPU 线程过量竞争。字幕滤镜本身的可并行能力及其与 NVENC/NVDEC 的交互需要目标机器实测，不能仅凭默认线程策略推断瓶颈。

为避免未经测量就改变生产行为，本轮只增加 benchmark-only 参数：
- `parallelBurnFilterComplexThreads` 接受 1..32 的整数，并为每个并行 Worker 显式添加 `-filter_complex_threads N`。
- 未设置（或传入无效值）时不添加参数，保持 FFmpeg 原生默认。
- GPU E2E 基准脚本新增 `-FilterComplexThreads`，默认 0（原生默认）；线程矩阵脚本会把该维度写入汇总行，防止结果混组。
- 报告的 `benchmarkTuning.filterComplexThreads` 和运行参数摘要记录请求值；0 表示未覆盖默认值。
- 新增 1..32 边界及无效值回退单元测试。

建议在 RTX 4060 Laptop、同一 dense 素材和同一 FFmpeg 二进制上分别运行默认值、1、2、4；每组保持 Worker 上限、编码线程、分段时长和解码模式相同。比较端到端中位数、worker-batch、CPU user/system time、编码 FPS、GPU 利用率/功耗/温度、SSIM 和输出帧数。只有稳定改善且画质一致时，才讨论生产默认值调整。本轮没有改变生产默认，也没有宣称加速。

### Windows RTX 4060 滤镜线程矩阵运行方式

`scripts/benchmark-video-burn-thread-matrix.ps1` 现在可自动遍历滤镜图线程数，而不是每次手工重跑单个值：

- `-FilterComplexThreadMatrix "0,1,2,4"`：0 表示保留 FFmpeg 原生自动线程策略，1/2/4 表示显式限制每个 Worker 的滤镜图线程数。
- 输出按 `segments-Ns/threads-N/filter-threads-M/` 隔离，防止不同参数的 JSON 报告互相混入。
- 汇总 CSV/JSON 的每行都带有 `filterComplexThreads`，并在读取报告时核对报告参数和目录配置。
- 同一组建议固定编码线程为 6、最小分段 3 秒、NVDEC 开关不变，先跑 dense 样本；Worker 上限 2/4/6/8/10。若时间较长，可先用 2/4/6/8 筛选，再对候选配置做完整复测。
- 每组仍使用原有预热和正式重复次数，检查帧数、SSIM、GPU telemetry 覆盖率与 CPU/RSS 指标。不能把不同 GPU 温度/功耗状态或不同 FFmpeg 构建的结果直接混比。

示例（Windows PowerShell）：

```powershell
.\scripts\benchmark-video-burn-thread-matrix.ps1 `
  -FixtureRoot ..\biliLive-test-fixtures `
  -FfmpegPath .\resources\ffmpeg.exe `
  -FfprobePath .\resources\ffprobe.exe `
  -Case dense `
  -WorkerCounts "2,4,6,8,10" `
  -EncoderThreadMatrix "6" `
  -MinSegmentSeconds 3 `
  -FilterComplexThreadMatrix "0,1,2,4"
```

该脚本只产生实验报告，不会修改生产默认值。


### P0 基准矩阵首轮默认配置收敛

首轮性能筛选的目标是先定位 Worker 数与滤镜线程的组合，而不是同时引入编码线程这个额外变量。因此，benchmark-video-burn-thread-matrix.ps1 的默认 EncoderThreadMatrix 收敛为 6，默认最小时长为 3 秒，滤镜线程仍比较 0,1,2,4，Worker 默认比较 2,4,6,8,10。需要研究编码线程影响时，再显式传入 -EncoderThreadMatrix "2,4,6,8" 开启第二轮。

矩阵汇总现在从报告文件名解析 case/runMode，并验证 NVDEC、hot-progress、编码线程、滤镜线程、分段时长、重复次数和完整 Worker 集合；不再读取报告中不存在的 benchmarkContext 字段。Worker key 按数值排序，避免 10 被排到 2 前面。任何参数错配或缺失重复样本都会中止汇总，防止不同实验被误当成同一配置。

这只是 benchmark harness 的首轮默认设置，不会更改生产压制参数。性能结论仍以目标 RTX 4060 Laptop 的本机实测报告为准。


## 音视频结束时间误差与 RTX 4060 兼容性验收（2026-12-23）

### PTS/DTS 时间轴诊断结论

已确认并修复一次 RTX 4060 实机兼容性测试中的误报。原测试把 FFprobe 的流级 `start_time + duration` 当作展示结束时间；对存在 B 帧重排和尾部 PTS 间隙的源视频，这会混合 PTS 起点与非展示时间轴时长。

- 源视频 27,005 个包中，25,982 个包的 PTS 与 DTS 不同；demux 顺序存在 13,317 次 PTS 倒退。
- 源视频流级计算得到 900.299 s，但 packet 级最大 `PTS + duration` 得到 900.666313 s，少算 367.313 ms。
- 源/输出视频 packet presentation end 只差 28 μs；按 packet presentation end 计算，修正前误报的 371.341 ms 实际为 2.028 ms，低于原有 250 ms 阈值。
- 结论是测试计算方式缺陷，不是 NVENC 编码、音频复制或 MP4 封装造成的漂移。编码参数、生产路径和 250 ms 阈值均未修改。

### PR #67 已合并：真实 RTX 4060 E2E 通过

- 合并提交：`3eec921a9aa5a1af294e91df42a0ef88f56094c9`。
- 真实验收证据：私有仓库 `Aprilfade/biliLive-test-fixtures`，分支 `acceptance/rtx4060-e2e-pr67-pass-20261223`，报告提交 `edf3c6dad76cd8e0621d0aaed92808343227faf5`。
- 15 分钟 dense 源素材、8 个 Worker：源帧数 / Worker 编码帧总和 / 输出解码帧数均为 **27,005**；最后一个 Worker 从 3,334 帧修正为 3,335 帧。
- 输出保留 **1 条 AAC 音轨、42,194 个音频包**。
- packet presentation-end drift 为 **0.967 ms**，远低于未修改的 **250 ms** 阈值。
- 实机 E2E 退出码 0，耗时 262.7 秒。此轮明确没有运行性能矩阵，不能把 8 Worker 当作最佳并发结论。
- 584,546,909 字节输出 MP4 保留在本机，没有上传；私有验收分支只包含报告和诊断材料，不包含 MP4。
- GitHub Actions run `51247158249`：Shared package typecheck/unit tests 与 Rust engine tests 通过；XML 性能 profile 按预期跳过。

### 下一步：RTX 4060 首轮性能基准

兼容性门槛已经通过，接下来恢复性能优化。先固定变量，测 Worker 数和 Uniform / Workload 分片策略；暂时不要同时扫分段长度、编码线程和滤镜线程，避免变量混杂。

在仓库根目录的 Windows PowerShell 执行：

```powershell
.\scripts\benchmark-video-burn.ps1 `
  -FixtureRoot "D:\\biliLive-toools\\biliLive-test-fixtures" `
  -FfmpegPath "D:\\biliLive-toools\\biliLive-tools\\resources\\app.asar.unpacked\\resources\\bin\\ffmpeg.exe" `
  -FfprobePath "D:\\biliLive-toools\\biliLive-tools\\resources\\app.asar.unpacked\\resources\\bin\\ffprobe.exe" `
  -Case dense `
  -WorkerCounts "2,4,6,8,10" `
  -MinSegmentSeconds 3 `
  -EncoderThreads 6 `
  -FilterComplexThreads 0 `
  -TelemetryIntervalMs 250
```

首轮固定条件：

- 目标 GPU：NVIDIA GeForce RTX 4060 Laptop GPU 8GB。
- 素材：私有 fixture 的 15 分钟 dense 1080p 视频与 ASS。
- 编码：应用实际使用的 FFmpeg、H.264 NVENC、VBR 5 Mbps、preset p1、AAC copy。
- Worker 上限：2 / 4 / 6 / 8 / 10；10 仅作 planner saturation probe，不直接作为默认推荐。
- 最小分段 3 秒、encoderThreads 6、filterComplexThreads 0（保留 FFmpeg 默认）、默认软件解码。
- Uniform 与 Workload 两种策略各执行 1 次预热 + 3 次正式测量。
- 同步采集 250 ms GPU 功耗、利用率、显存、时钟和温度；记录每个 Worker 的 FFmpeg CPU / real / RSS 指标、启动准备时间、worker-batch、concat、SSIM、帧数及输出体积。

先完成这轮基线，再根据中位数、波动、GPU 遥测覆盖率、SSIM 和完整性结果选择候选 Worker 档位。第二轮才比较滤镜线程、最小分段时长及 NVDEC；所有实验参数仅作用于 benchmark，不自动修改生产默认值。不要把 CI 或单次兼容性 E2E 的耗时当作性能结论。

