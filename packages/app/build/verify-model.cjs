const path = require("node:path");
const { verifyWindowsSidecar } = require("./verify-danmu-engine.cjs");

// 在生成安装包/压缩包之前检查实际打包结果，两套打包配置共用。
module.exports = async (context) => {
  const { verifyModel } = await import("../../../scripts/install-models.js");
  const resources =
    context.electronPlatformName === "darwin"
      ? path.join(
          context.appOutDir,
          `${context.packager.appInfo.productFilename}.app`,
          "Contents",
          "Resources",
        )
      : path.join(context.appOutDir, "resources");
  const unpackedResources = path.join(resources, "app.asar.unpacked", "resources");
  const model = path.join(unpackedResources, "models", "yamnet.onnx");
  try {
    await verifyModel(model);
  } catch (error) {
    throw new Error(
      `打包产物中的 YAMNet 模型缺失或损坏。请先运行 pnpm run install:models。路径：${model}`,
      { cause: error },
    );
  }

  // Rust sidecar 目前仅随 Windows x64 桌面包发布；其他平台不要求该二进制。
  if (context.electronPlatformName === "win32") {
    const sidecar = path.join(unpackedResources, "bin", "danmu-engine.exe");
    try {
      await verifyWindowsSidecar(sidecar);
    } catch (error) {
      throw new Error(
        `Windows 安装包中的 Rust Sidecar 缺失、损坏或架构不匹配。请先运行 pnpm run build:danmu-engine。路径：${sidecar}`,
        { cause: error },
      );
    }
  }
};
