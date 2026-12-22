// @vitest-environment node
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findBatchOutputConflicts } from "../src/renderer/src/pages/Tools/pages/Burn/outputConflicts";

const file = (id: string, videoPath: string, title: string, danmakuPath?: string) => ({
  id,
  videoPath,
  title,
  danmakuPath,
});

describe("批量转换输出文件冲突检测", () => {
  it("发现指定目录下重复的输出文件名（Windows 大小写不敏感）", () => {
    const conflicts = findBatchOutputConflicts(
      [
        file("1", "C:\\one\\a.flv", "same"),
        file("2", "D:\\two\\b.flv", "SAME"),
      ],
      2,
      "C:\\output",
      path.win32,
    );

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain("多个任务将写入同一文件");
  });

  it("源目录模式下只检查实际相同的输出路径", () => {
    expect(
      findBatchOutputConflicts(
        [file("1", "C:\\one\\a.flv", "same"), file("2", "D:\\two\\b.flv", "same")],
        1,
        "",
        path.win32,
      ),
    ).toEqual([]);
  });

  it("源目录模式下同一目录的重名输出会被拦截", () => {
    const conflicts = findBatchOutputConflicts(
      [file("1", "C:\\one\\a.flv", "same"), file("2", "C:\\one\\b.flv", "SAME")],
      1,
      "",
      path.win32,
    );

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain("多个任务将写入同一文件");
  });

  it("无论保存模式如何，均阻止覆盖选中的视频或弹幕输入文件", () => {
    const conflicts = findBatchOutputConflicts(
      [
        file("1", "C:\\recordings\\source.flv", "result"),
        file("2", "D:\\recordings\\other.flv", "source", "C:\\output\\source.mp4"),
      ],
      2,
      "C:\\output",
      path.win32,
    );

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain("输出文件会覆盖输入文件");
  });

  it("无冲突时返回空数组", () => {
    expect(
      findBatchOutputConflicts(
        [file("1", "C:\\one\\a.flv", "one"), file("2", "D:\\two\\b.flv", "two")],
        2,
        "C:\\output",
        path.win32,
      ),
    ).toEqual([]);
  });
});
