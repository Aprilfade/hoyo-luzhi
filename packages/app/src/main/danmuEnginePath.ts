import { win32 as pathWin32 } from "node:path";

export interface DanmuEnginePathContext {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  resourcesPath: string;
  appPath: string;
}

/**
 * Resolve the Windows sidecar path for both packaged Electron and development.
 * The sidecar is intentionally not resolved on other platforms.
 */
export function resolveDanmuEngineExecutablePath(
  context: DanmuEnginePathContext,
): string | undefined {
  if (context.platform !== "win32") return undefined;

  const resourceRoot = context.isPackaged
    ? pathWin32.join(context.resourcesPath, "app.asar.unpacked", "resources")
    : pathWin32.join(context.appPath, "resources");

  return pathWin32.join(resourceRoot, "bin", "danmu-engine.exe");
}
