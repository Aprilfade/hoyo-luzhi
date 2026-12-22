# 弹幕 XML 性能基准

这是一个**手动运行**的 Node.js 性能剖析脚本，不属于普通单元测试。CI 只用很小的合成样本执行 smoke test，不将云端耗时当作性能结论。

## 运行

在仓库根目录执行。脚本会先编译 shared 包及其 workspace 运行时依赖，再运行剖析；生成的 `lib/` 目录是本地构建产物，不会作为源码提交：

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

准备阶段会输出合成输入字节数、各类记录数和当前 heap/RSS 快照。脚本会预热一次，随后按配置重复测量并输出每个阶段的中位数、最小值和最大值；同时记录 Node 版本、平台、输入大小和 heap/RSS 快照。

## 限制

- 输入是合成 XML，不代表真实录播素材的字段分布或压缩比例。
- 当前快照是准备阶段的 heap/RSS，不是进程峰值内存；不同 Node 版本、操作系统和运行负载下不能直接横向比较。
- 此基准不调用外部 DanmakuFactory，因此**不包含 XML → ASS 的实际转换耗时**。ASS 阶段必须在拥有相同 DanmakuFactory 二进制、字体、弹幕配置和素材的机器上单独测量。
- 不要仅凭单次运行决定替换 XML 解析器。至少在同一机器上重复 3 次，记录中位数、输入大小、Node 版本和内存快照；并使用真实录播文件做正确性差分。

## 后续实验

现有 `fast-xml-parser` 接口接收完整字符串，因此当前大文件分支虽然逐行读取，却仍会把所有行拼成一个完整字符串再解析。下一步可将本基准作为基线，对比真正支持流式输入的解析器或 SAX 事件处理方式；在覆盖 XML 声明、metadata、属性、文本、空元素和异常文件等兼容性用例前，不替换生产解析路径。
