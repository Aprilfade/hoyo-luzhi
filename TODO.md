- [x] 为弹幕转换的部分配置增加可视化展示（实时布局示意 + 独立大预览；明确标注为布局示意，不冒充真实 ASS 渲染）
2. [x] 任务队列支持查看文件的相关参数
3. [x] 视频合并支持重新压制（可选 H.264/AAC CPU 重新编码，默认仍为流复制）
4. [x] 数据 dashboard
   1. 主播管理作为主页面，其次是直播场次，还有总共弹幕数量，其他统计数据
   2. 点击主播，可以查看录制历史管理，以及更加详细的弹幕数据，可以点击历史查看弹幕，也可以直接查看。
   3. 弹幕分析，弹幕总数，流水，词频，互动人数，互动最多，高能时刻
   4. [x] webhook 记录查看
5. 支持批量功能增加文件名冲突检测
6. 切片：切片油猴脚本数据结构的额外支持
7. 不同类型通知支持设置不同通知
8. 重构上传UI，上传失败时支持用之前的进行重试，上传任务支持修改参数
9. 录制：全局禁止监听
10. 录制：webhook的全局配置，注意向后兼容
11. 录制：B站标题变更时分段
12. 录制：抖音cookie模式

# 其他

ffmpeg支持8.0

# 录制

录制历史可以发送到切片

# 切片

- 波形图更多UI支持，设置UI修改
- 一种新的弹幕布局
- 快速生成初次切片
- 支持分析字幕

# Rust 核心迁移（渐进式，不破坏现有功能）

1. [x] 建立 Rust 弹幕引擎 crate，迁移字体自适应计算与 DanmakuFactory 参数生成，并建立 JSON CLI 契约。
2. [x] 迁移纯函数 processDanmuOffset：支持普通弹幕与 SC/礼物/舰长事件的时间过滤和偏移，并提供 JSON CLI 操作。
3. [x] 建立 TypeScript / Rust 共用黄金样本，覆盖字体插值/外推、参数转换、时间偏移和边界值；待 CI 通过后确认。
4. [ ] 对 XML 弹幕解析、过滤和 ASS 生成进行性能剖析，按实测瓶颈决定迁移顺序。
5. [ ] 建立 Windows x64 sidecar 构建与 Electron 打包流程（Windows Release 构建 CI 已建立；Electron resources 集成、Windows 安装包验证仍未完成）。
6. [ ] 增加可回退的 Rust 引擎适配层，先灰度验证，确认兼容后再考虑默认启用。
7. [ ] 对真实录播素材完成正确性、性能、内存和取消/异常恢复测试。

迁移原则：旧 TypeScript 路径继续作为回退实现；没有差分测试与真实构建验证前，不删除旧代码、不改变默认运行路径。

# 弹幕 XML 性能剖析

- [x] 增加可手动运行的合成 XML benchmark，分别测量文件读取/字符串累积、XML 解析、弹幕提取、自定义过滤和 XML 重新序列化；覆盖单行与多行 XML。
- [x] 增加 Windows x64 Rust sidecar NDJSON 端到端 benchmark（含进程启动、XML 流解析、JSON 序列化和 IPC）；与 TS 解析对照，CI 使用 250 条/类型 smoke test。
- [x] 建立手动触发的 Windows x64 重复 benchmark workflow：同一 runner 顺序跑 10k/50k/100k，每档预热 1 次、正式测量 3 次并上传 JSON 报告。
- [x] 审阅 workflow 产出的 10k/50k/100k 报告，记录中位数、Node/Rust 版本、输入大小及 heap/RSS（合成基线已写入 OPTIMIZATION.md；Node 全程 RSS 与 Rust 子进程 working set 不作直接比较）。
- [x] 为 Windows Rust sidecar 的 NDJSON summary 增加 OS 进程内存指标（working set/peak working set/private bytes/peak pagefile usage），benchmark 汇总重复运行的中位数。
- [x] 已对 5 份私有真实 Bilibili XML 完成事件 payload（raw off/on）与元数据正确性差分，并完成每份 1 次预热 + 3 次测量的首轮端到端性能剖析；当前样本为通用 RecorderXmlStyle，尚未覆盖真实 guard、BililiveRecorder/BLREC 专属样本及更多单行/多行格式。
- [ ] 在真实 DanmakuFactory 环境单独测量 XML → ASS 耗时，拆分外部进程启动与实际转换时间。
- [ ] 对比支持流式输入的 SAX/XML 解析方案；完成兼容性测试前不替换生产解析路径。


## 平台范围决定（2026-12-22）

- 桌面端 Rust sidecar 仅面向 Windows x64；不再要求 Linux 或 macOS 构建、测试、打包或验收。
- `.github/workflows/rust-sidecar.yml` 已调整为单一 `windows-latest` 构建，产物为 `danmu-engine-windows-x64`。
- Electron resources 集成、Windows 安装包内二进制校验、启动/退出/崩溃回退仍属于后续工作，不能把单独 cargo build 视为应用集成完成。


## Rust XML 流式原型进度（2026-12-22）

- 新增 `quick-xml` 流式 visitor，使用 `BufRead` 读取，不构造完整 XML 字符串或 DOM。
- 新增独立 `parseXmlMetadata` 流式元数据解析模块，覆盖录播姬属性、BLREC 子节点、RFC3339/毫秒时间戳、平台与录播姬版本，以及旧版纯文本注释别名；按 TypeScript matcher 优先级解析，不依赖 XML 节点先后顺序；仅在检测到元数据标记时保留最多 16 KiB 文本；仍未接入生产转换路径。
- 支持 d/sc/gift/guard 事件，解码 XML 属性实体、文本实体与 CDATA；可按 parseRaw 选择是否保留 raw 属性；visitor 错误可中止扫描。
- CLI `parseXmlStream` 接受 inputPath，返回四类事件计数；库 visitor 可供后续逐条处理。
- 当前仅为兼容性/架构原型：元数据解析已增加 TypeScript 共用黄金样本及旧版文本注释回退测试；尚未使用真实脱敏录播文件完成全量差分、尚未生成合并 XML，也未接入生产转换路径。
- 下一步：完成 Windows Rust CI、增加与 fast-xml-parser 的同素材差分样本，再在 Windows 上跑 10k/50k/100k 记录性能与内存测试。


## Rust/TypeScript XML benchmark 对照（2026-12-22）

- 扩展 `packages/shared/benchmark/danmuXml.test.ts`：配置 `DANMU_RUST_ENGINE_PATH` 后，会分别对单行和多行合成 XML 启动 Rust sidecar，逐行消费 NDJSON，并校验事件数量与最终 summary。
- Rust 测量口径是端到端（进程启动 + XML 解析 + JSON 序列化 + stdout IPC），不是纯 parser 微基准；与 TS parse-only 结果应按口径解释，不能只看单个数字宣称 Rust 更快。
- Windows CI 在 shared job 中构建 release sidecar，再运行两种输入格式的对照 smoke test。
- CI 小样本只验证协议/正确性，不代表性能结论。正式性能报告仍需本机 10k/50k/100k 记录、至少 3 次中位数、Node/Rust 版本及峰值内存数据。


## Rust sidecar Windows 内存指标（2026-12-22）

- `streamXmlEvents` 的最终 summary 增加 Windows 进程内存快照：WorkingSet、PeakWorkingSet、PrivateUsage、PeakPagefileUsage。
- 指标由 Windows `GetProcessMemoryInfo` 在 sidecar 进程退出前采集，不是 Node 主进程内存，也不是纯 Rust parser 的理论分配量。
- Benchmark 对预热后的每次 Rust sidecar 执行记录这些指标，并输出重复样本的中位数 MiB。
- 非 Windows 构建返回 null；产品目标和 CI 均为 Windows x64。


## Windows XML 性能基线工作流（2026-12-22）

- 新增 `.github/workflows/rust-xml-benchmark.yml`，仅手动触发，固定 Windows x64。
- 单个 runner 顺序执行 10k、50k、100k 条/类型，避免跨 runner 硬件差异。
- 每档预热 1 次、正式测量 3 次；Rust 指标含 OS working set/peak/private memory。
- 每档生成独立 JSON 报告并上传 30 天。该流程只用于合成素材基线，不能代替真实录播素材差分。


## XML visitor fail-closed guard（2026-12-22）

- Rust XML visitor 现在启用 quick-xml closing-tag 名称校验，避免错误闭合被误认为合法事件结束。
- 弹幕事件内部若出现嵌套普通元素或空元素，visitor 明确返回 unsupported nested markup，不再把子元素文本扁平拼接成 `#text`，避免与 fast-xml-parser 的对象结构产生静默差异。
- 新增单元测试覆盖普通嵌套元素、空嵌套元素和错误闭合标签。
- 这是保守的 fail-closed 行为；生产 TypeScript 路径不变。若真实录播样本出现此结构，需先补齐对象结构 parity，再考虑支持。


## Shared Rust/TypeScript XML golden fixture（2026-12-22）

- Rust integration tests now read the exact same `packages/shared/test/fixtures/danmu-xml-stream.json` fixture used by the TypeScript parity tests.
- Assert all four event collections with and without `parseRaw`, including entity decoding, CDATA, empty event elements, attributes and text.
- This closes the gap where TypeScript and Rust previously tested similar but separate XML strings; it still validates the checked-in golden expectation rather than arbitrary real recorder files.


## Rust XML metadata CI 修复与兼容性加固（2026-12-22）

- 性能基准实现补强：原 Vitest 基准虽然传入了 `DANMU_RUST_ENGINE_PATH`，但没有真正启动 Sidecar；现已增加 `streamXmlEvents` NDJSON 逐行消费、四类事件计数校验、Rust 进程内存中位数和可选 JSON 报告输出。CI smoke test 将实际覆盖该路径。

- 追加修复：平台识别严格对齐 `matchPlatform`，只有出现 `<BililiveRecorderRecordInfo` 才优先判定为 Bilibili；单独的 `<BililiveRecorder version=.../>` 不再误判为 Bilibili，且 RecordInfo 优先于 platform 子节点。
- CLI 元数据 title 的 XML entity 保留编码（例如 `&amp;`），与旧 TypeScript 正则提取结果一致；修正 CLI 合同测试的期望值，避免把流式事件解析器的实体解码语义混入元数据 matcher 契约。

- Windows Rust CI 首次暴露 UTF-8 中文测试数据误用 byte string literal 的编译错误；已改为 UTF-8 字符串并显式传入字节切片。
- 按现有 TypeScript matcher 的规则固定元数据来源优先级，避免 XML 节点顺序改变最终字段值。
- 增加优先级回归测试：即使 BLREC 子节点先出现，后出现的 BililiveRecorder 属性仍按旧 matcher 的优先级覆盖；用户名则保持 user_name 优先于 name。
- 空 platform 节点按旧逻辑回退为 unknown。
- 旧版纯文本回退同时覆盖普通 XML 文本和 CDATA 内容，新增 CDATA 回归测试。
- 旧文本注释回退缓冲限制为 16 KiB，且只在检测到元数据 marker 后开始累积，避免将整份录播 XML 文本持续复制到内存。
- 最新 Windows CI 正在验证以上修复；真实录播素材差分仍未完成。


### 私有真实 XML 首轮差分与性能结果（2026-12-22）

- [x] 5 份真实 Bilibili XML 的 TypeScript/Rust 事件 payload 差分：10/10（raw off/on）。
- [x] 5 份真实 XML 元数据字段差分：5/5。
- [x] 合成 Guard 事件差分：2/2；真实语料没有 Guard，不能把合成样本记为真实覆盖。
- [x] 合成元数据格式探针：6/6。
- [x] 每份真实 XML 预热 1 次、正式测量 3 次；报告记录文件大小、事件数、耗时中位数和每次样本。
- [ ] 扩充真实录播器样本、真实 Guard、单行/多行 XML 和更多大文件后再形成稳定性能结论。
- [ ] 真实 DanmakuFactory XML → ASS 测量仍待有对应 ASS/可运行转换环境后进行。


## Persistent Rust sidecar prototype（2026-12-22）

- [x] 新增 `--server` 长驻模式：stdin 每行一个 JSON 请求，stdout 使用带 requestId 的 NDJSON 响应。
- [x] 支持 genDanmuArgs、processDanmuOffset、parseXmlMetadata、parseXmlStream、streamXmlEvents 和 shutdown。
- [x] 单请求失败、文件不存在及 JSON 格式错误以 error record 返回，不主动终止进程；请求行限制 8 MiB。
- [x] 增加集成测试：同一进程连续处理错误请求、普通结果、四类 XML 事件流及 shutdown。
- [x] 实现 opt-in Node PersistentDanmuSidecar 客户端：requestId 分发、NDJSON 解帧、事件回调、超时、进程退出时拒绝待处理请求及优雅关闭；Windows CI 集成测试验证。
- [ ] 明确取消语义。当前 Rust server 顺序处理请求；客户端超时只停止等待，不会取消 Rust 正在执行的操作，也不支持并行执行。优先评估进程隔离式取消，避免一次取消误杀其他请求。
- [x] 增加 opt-in RestartingDanmuSidecar：仅对显式允许的纯操作在意外退出后重试一次；流式事件已交付后不重试，避免重复回调。
- [x] Node 端写入前限制请求体 8 MiB；Rust 服务端改为有界逐行读取，超限行被完整丢弃后继续处理下一条请求。
- [x] 修复 manager shutdown 与崩溃恢复竞态：close() 开始后，仍在途请求即使随后遇到进程退出也不会重新拉起 Sidecar；增加回归测试。
- [x] 增加 Windows Sidecar 故障注入集成测试：主动终止真实子进程，验证默认不重试、显式重试可恢复，以及两个并发请求只创建一个替代进程；等待最新 CI 通过。
- [x] 增加真实 XML 流部分交付故障注入：首个事件回调后主动终止 Sidecar，验证请求失败且不会重启并重放整条流；等待最新 CI 通过。
- [ ] 完成 Electron resources/installer 集成及打包应用生命周期验收。
- [ ] 完成以上生命周期验收前，生产仍使用 TypeScript。
