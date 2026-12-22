# 云端开发指南（ChatGPT / GitHub，不碰本地）

结论：**可以做到“代码、测试、构建、PR 全程在云端”**，但要区分两件事：

1. **写代码 + 跑单测/类型检查/CI**：完全可以在 GitHub 云端完成（ChatGPT 的 GitHub 连接 / Codex 云端任务、GitHub Codespaces、GitHub Actions）。
2. **真实弹幕压制性能（NVENC、高能进度条、Electron 界面）**：GitHub 托管 runner / 普通 Codespace 没有 NVIDIA GPU 和 Windows 桌面；必须在**带 GPU 的云端 Windows 主机**或**自托管 GPU runner**上验证。ChatGPT 网页本身也不能直接操作你的电脑或直接替你点 GitHub 授权。

这个仓库已经为云端开发准备好：

- 私有仓库：`https://github.com/Aprilfade/biliLive-tools`（可从仓库 Settings 改为 public）；
- `.devcontainer/`：一键云端开发环境（Node 24 + pnpm 11.5 + FFmpeg + 中文字体）；
- `.github/workflows/ci.yml`：每次 push / PR 自动运行类型检查和共享包测试（不需要 GPU）；
- `OPTIMIZATION.md`：当前性能优化进度、实测数据、限制与下一步；
- 手动 GPU E2E 测试：`packages/shared/test/task/parallelBurnE2E.test.ts`（默认跳过）。

## 方式一：ChatGPT 的 GitHub 集成 / Codex 云端（推荐给“全程不碰本地”）

1. 在 ChatGPT 的“连接器/集成”或 Codex 云端中连接 GitHub，授权访问 `Aprilfade/biliLive-tools`（私有仓库需要显式授权该仓库）。
2. 在 ChatGPT 里直接给它 GitHub 仓库链接和任务，例如：
   > 在 Aprilfade/biliLive-tools 的 main 上，先读 AGENTS.md、CLOUD_DEV.md、OPTIMIZATION.md。继续完成弹幕压制性能优化：先跑共享包测试，再在长视频上评估并行分片；改动走分支和 Draft PR，不要提交密钥。由AI发布。
3. 让它开分支/提交 PR；每个 PR 会触发 GitHub Actions 的 `CI`（类型检查 + 测试），结果在 PR 页面可见。
4. 涉及 GPU 的真实压测：把任务交给能访问 GPU runner 的云端执行环境，或在 PR 里写清“未做 NVENC 实测”。

注意：

- ChatGPT 网页版“能读 GitHub / 写补丁”的能力取决于你账号当前开放的 GitHub 连接器/云端执行产品；如果只有聊天窗口，它可以审阅和给补丁，但**实际运行命令仍要靠 GitHub Actions / Codespaces**。
- 不要把 GitHub PAT、剪映/平台 cookie、`appConfig.json` 粘贴进聊天或提交到仓库；需要凭据时只配置在 GitHub Secrets。
- 私有仓库第一次 push 后，确认 Actions 已启用（Settings → Actions → General）。

## 方式二：GitHub Codespaces（浏览器里的完整 VS Code）

1. 打开仓库 → 绿色 `Code` → `Codespaces` → `Create codespace on main`。
2. 等待 `.devcontainer/post-create.sh` 完成（会安装 FFmpeg、字体、pnpm，并执行 `pnpm install --no-frozen-lockfile --ignore-scripts`）。
3. 在 Codespace 终端运行：

```bash
pnpm exec vitest run --root packages/shared
pnpm --filter @biliLive-tools/shared run typecheck
```

4. 提交走正常 Git 分支 / PR；Codespace 关闭后数据仍保留（可手动删除以节省额度）。

限制：

- Codespaces 没有 NVIDIA GPU，也没有 Windows 桌面；只能跑单测、typecheck、CPU 逻辑与文档。
- 需要 Windows 安装包 / 真实 NVENC 压测时，用带 GPU 的 Windows 云主机（或自托管 GitHub Actions runner）：
  - 安装应用同款 FFmpeg（要求 `h264_nvenc` 可用）与合适 NVIDIA 驱动；
  - 用 `BILI_E2E=1 ...` 环境变量运行 `parallelBurnE2E.test.ts`（见文件顶部）；
  - 或按 `OPTIMIZATION.md` 的建议重建跨平台 benchmark。
- GitHub 托管 runner 使用的 FFmpeg 通常没有 `h264_nvenc`；CI 不跑 GPU 测试，不要把它当性能结论。

## 方式三：让 ChatGPT 只做“审阅 + 计划”，Actions 负责执行

如果 ChatGPT 账号没有云端代码执行：

- 让它针对仓库开 Issue / PR 说明，或用它的 GitHub 连接器提交补丁；
- 由 `.github/workflows/ci.yml` 在 PR 上跑类型检查和 633+ 个共享包测试；
- 把真实 GPU 压测作为 PR 的“未验证项”，由云端 Windows GPU 环境补结果；
- 每次让 AI 发布 Issue/PR 时，按上游 `AGENTS.md` 添加“由AI发布”。

## 仓库内常用命令（云端）

```bash
# 安装（云端无 Electron 需求时；与本地已验证方式一致）
pnpm install --no-frozen-lockfile --ignore-scripts

# 共享包测试（E2E 默认 skipped）
pnpm exec vitest run --root packages/shared

# 类型检查
pnpm --filter @biliLive-tools/shared run typecheck

# 手动真实 NVENC E2E（仅 GPU Windows 云主机）
BILI_E2E=1 \
BILI_E2E_VIDEO='C:/work/dense.flv' \
BILI_E2E_ASS='C:/work/dense.ass' \
BILI_E2E_HOT='C:/work/hotprogress.mp4' \
BILI_E2E_OUTPUT='C:/work/out.mp4' \
BILI_E2E_FFMPEG='C:/ffmpeg/bin/ffmpeg.exe' \
BILI_E2E_FFPROBE='C:/ffmpeg/bin/ffprobe.exe' \
pnpm exec vitest run --root packages/shared test/task/parallelBurnE2E.test.ts
```

> 说明：仓库的 `pnpm-lock.yaml` 继承自上游快照，与个别 `package.json` 版本存在已知不一致（上游 CI 也需 `--no-frozen-lockfile`）。云端首次安装如遇提示，使用上面的 `--no-frozen-lockfile` 即可；修复 lockfile 可作为云端第一项小任务。

## 安全与合规清单

- 仓库保持 `GPL-3.0-only`，保留上游 README/许可证/署名；这是个人副本，不是上游官方版本。
- 不提交：`appConfig.json`、`cookies.json`、`.env`、日志、录制视频/XML、`node_modules`、模型权重、API key。
- 不把真实主播录制文件作为测试 fixture 上传；用 `parallelBurnE2E.test.ts` 手动指定云端本地素材，或用合成素材。
- 由 AI 发布的 Issue/PR 正文要标注“由AI发布”。
- 若使用 ChatGPT/第三方云端服务，遵守对应服务条款；本仓库的隐私说明不能替代你对第三方平台的授权判断。
