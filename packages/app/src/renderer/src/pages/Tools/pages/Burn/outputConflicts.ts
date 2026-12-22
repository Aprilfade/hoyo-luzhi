export interface BatchOutputFile {
  id: string;
  title: string;
  videoPath: string;
  danmakuPath?: string;
}

export interface BatchOutputPathApi {
  resolve(...paths: string[]): string;
  dirname(path: string): string;
}

/**
 * Find output paths that would collide within one batch or overwrite an input.
 * Windows paths are compared case-insensitively, matching the app's target platform.
 */
export function findBatchOutputConflicts(
  files: BatchOutputFile[],
  saveRadio: 1 | 2,
  savePath: string,
  pathApi: BatchOutputPathApi,
): string[] {
  const normalize = (value: string) => pathApi.resolve(value).replace(/\\/g, "/").toLowerCase();
  const outputs = new Map<string, { path: string; titles: string[] }>();
  const inputs = new Map<string, string>();

  for (const file of files) {
    const outputDirectory = saveRadio === 2 ? savePath : pathApi.dirname(file.videoPath);
    const outputPath = pathApi.resolve(outputDirectory, `${file.title}.mp4`);
    const outputKey = normalize(outputPath);
    const existing = outputs.get(outputKey);
    if (existing) {
      existing.titles.push(file.title);
    } else {
      outputs.set(outputKey, { path: outputPath, titles: [file.title] });
    }

    inputs.set(normalize(file.videoPath), file.videoPath);
    if (file.danmakuPath) inputs.set(normalize(file.danmakuPath), file.danmakuPath);
  }

  const conflicts: string[] = [];
  for (const [key, output] of outputs) {
    const sourcePath = inputs.get(key);
    if (sourcePath) {
      conflicts.push(`输出文件会覆盖输入文件：${sourcePath}`);
    }
    if (output.titles.length > 1) {
      conflicts.push(
        `多个任务将写入同一文件：${output.path}（${output.titles.join("、")}）`,
      );
    }
  }

  return conflicts;
}
