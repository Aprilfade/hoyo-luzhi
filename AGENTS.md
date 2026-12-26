# AI 协作规范

当 AI 代表用户发布 Issue 或 Pull Request 时，必须在 Issue 或 Pull Request 的正文中明确添加“由AI发布”。

## 本仓库（个人云端开发副本）

- 这是 `renmu123/biliLive-tools` 的下游个人开发副本，经授权采用 MIT 许可证，请保留上游署名与独立第三方许可声明。
- 云端开发说明见 `CLOUD_DEV.md`；当前优化进度/实测数据/限制见 `OPTIMIZATION.md`。
- 不提交任何 cookie、access token、个人 `appConfig.json`、`cookies.json`、录制素材或本地日志；密钥只放 GitHub Secrets。
- 托管 CI（`.github/workflows/ci.yml`）运行共享包类型检查与测试；没有 GPU 的云端环境不要声称已完成 NVENC 真实性能验证。
- 真实 FFmpeg 并行压制端到端测试默认跳过，用法见 `packages/shared/test/task/parallelBurnE2E.test.ts` 顶部注释。

# 基本命令

```bash
pnpm run format   # 格式化代码
pnpm run test     # 运行测试
```

# 依赖

`node`版本参照`.node-version`，`pnpm`版本参考`package.json/packageManager`字段
