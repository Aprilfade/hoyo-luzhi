import { describe, expect, it } from "vitest";

import { resolveDanmuEngineExecutablePath } from "../src/main/danmuEnginePath";

describe("resolveDanmuEngineExecutablePath", () => {
  it("resolves the unpacked sidecar in a packaged Windows app", () => {
    expect(
      resolveDanmuEngineExecutablePath({
        platform: "win32",
        isPackaged: true,
        resourcesPath: "C:/Program Files/biliLive-tools/resources",
        appPath: "unused",
      }),
    ).toBe(
      "C:\\Program Files\\biliLive-tools\\resources\\app.asar.unpacked\\resources\\bin\\danmu-engine.exe",
    );
  });

  it("resolves the app resources sidecar during Windows development", () => {
    expect(
      resolveDanmuEngineExecutablePath({
        platform: "win32",
        isPackaged: false,
        resourcesPath: "unused",
        appPath: "C:/work/biliLive-tools/packages/app",
      }),
    ).toBe("C:\\work\\biliLive-tools\\packages\\app\\resources\\bin\\danmu-engine.exe");
  });

  it("does not resolve a Windows executable on other platforms", () => {
    expect(
      resolveDanmuEngineExecutablePath({
        platform: "darwin",
        isPackaged: true,
        resourcesPath: "/Applications/biliLive-tools.app/Contents/Resources",
        appPath: "/workspace/packages/app",
      }),
    ).toBeUndefined();
  });
});
