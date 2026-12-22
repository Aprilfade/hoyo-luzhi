# 弹幕 XML 性能基准

这是一个**手动运行**的 Vitest 性能剖析测试，不属于普通单元测试。CI 只用很小的合成样本执行 smoke test，不将云端耗时当作性能结论。

## 运行

在仓库根目录执行。测试由 Vitest 加载 TypeScript 源码，不需要先构建 workspace 运行时依赖：

```bash
pnpm --filter @biliLive-tools/shared run benchmark:danmu-xml
```

默认每种弹幕类型生成 10,000 条记录（共 40,000 条），每条记录附带 128 字节的 `raw` 属性；同时生成单行与多行两种 XML 文件，模拟录播文件的不同换行布局。可以调整规模：

PowerShell：

```powershell
$env:DANMU_XML_BENCH_COUNT = "50000"
$env:DANMU_XML_BENCH_RAW_BYTES = "512"
$env:DANMU_XML_BENCH_ITERATIONS = "7"
pnpm --filter @biliLive-tools/shared run benchmark:danmu-xml
```

Bash：

```bash
DANMU_XML_BENCH_COUNT=50000 DANMU_XML_BENCH_RAW_BYTES=512 DANMU_XML_BENCH_ITERATIONS=7 pnpm --filter @biliLive-tools/shared run benchmark:danmu-xml
```

## 测量阶段

- 文件读取 + 删除 `raw` 属性：当前常规小文件路径。
- 逐行读取后拼接完整字符串：分别测量单行与多行输入，模拟 `parseXmlFile()` 中大于 400 MiB 时的 `processRawStream()` 路径；单行输入会让 readline 一次交付整份 XML。
- `fast-xml-parser` 单独解析。
- `parseXmlObj()`：解析 + 当前递归遍历/提取四类弹幕。
- `processXmlItems()`：默认分桶，以及自定义 filter 的处理成本。
- `generateMergedXmlContent()`：自定义过滤后的 XML 重新序列化成本。

准备阶段会输出合成输入字节数、各类记录数、Node 版本、平台及 heap/RSS 快照。每个阶段预热一次，随后按配置重复测量并输出中位数、最小值和最大值。

## 限制

- 输入是合成 XML，不代表真实录播素材的字段分布或压缩比例。
- 当前快照是准备阶段的 heap/RSS，不是进程峰值内存；不同 Node 版本、操作系统和运行负载下不能直接横向比较。
- 此基准不调用外部 DanmakuFactory，因此**不包含 XML → ASS 的实际转换耗时**。ASS 阶段必须在拥有相同 DanmakuFactory 二进制、字体、弹幕配置和素材的机器上单独测量。
- 不要仅凭单次运行决定替换 XML 解析器。至少在同一机器上重复 3 次，记录中位数、输入大小、Node 版本和内存快照；并使用真实录播文件做正确性差分。

## 后续实验

现有 `fast-xml-parser` 接口接收完整字符串，因此当前大文件分支虽然逐行读取，却仍会把所有行拼成一个完整字符串再解析。下一步可将本基准作为基线，对比真正支持流式输入的解析器或 SAX 事件处理方式；在覆盖 XML 声明、metadata、属性、文本、空元素和异常文件等兼容性用例前，不替换生产解析路径。


端到端对照：新增 TypeScript 旧路径（文件读取 + raw 属性剥离 + `parseXmlObj()`）整体测量，与 Rust Sidecar（进程启动 + 文件读取 + XML visitor + NDJSON 序列化/IPC）对照。两者代表可集成路径成本，不应解释为纯解析器速度比。


最近的基准对照补充：TypeScript 完整旧路径（读取 + raw 剥离 + parseXmlObj）与 Rust Sidecar 端到端（进程启动 + XML visitor + NDJSON 输出）同时测量。两者包含的运行边界已在报告中明确区分，不能将端到端差值误读成 XML parser 单体性能差值。
