import path from "node:path";
import fs from "fs-extra";

import Router from "@koa/router";
import { replaceExtName } from "@biliLive-tools/shared/utils/index.js";
import recordHistory from "@biliLive-tools/shared/recorder/recordHistory.js";
import log from "@biliLive-tools/shared/utils/log.js";
import { webhookHistoryService } from "@biliLive-tools/shared/db/index.js";
import { fileCache } from "../index.js";

const router = new Router({
  prefix: "/record-history",
});

const resolveVideoFileExt = (videoFile: string) => {
  const extname = path.extname(videoFile).toLowerCase();
  switch (extname) {
    case ".flv":
      return "flv";
    case ".ts":
      return "ts";
    default:
      return "";
  }
};

/**
 * 查询 Webhook 事件历史
 * @route GET /record-history/webhook-history
 * 时间范围使用毫秒时间戳，结束时间为排他边界。
 */
router.get("/webhook-history", async (ctx) => {
  if (!webhookHistoryService) {
    ctx.status = 503;
    ctx.body = { code: 503, message: "Webhook 历史记录服务尚未初始化" };
    return;
  }

  const parseInteger = (value: unknown): number | undefined => {
    if (value === undefined || value === "") return undefined;
    if (typeof value !== "string" || !/^\d+$/.test(value)) return Number.NaN;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
  };

  const page = parseInteger(ctx.query.page) ?? 1;
  const pageSize = parseInteger(ctx.query.pageSize) ?? 20;
  const startTime = parseInteger(ctx.query.startTime);
  const endTime = parseInteger(ctx.query.endTime);
  const status = ctx.query.status;
  const eventType = ctx.query.eventType;
  const roomId = ctx.query.roomId;
  const allowedStatuses = ["received", "accepted", "ignored", "failed", "processing", "processed", "skipped"];
  const validStatus = status === undefined || (typeof status === "string" && allowedStatuses.includes(status));

  if (
    !Number.isInteger(page) ||
    page < 1 ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100 ||
    (startTime !== undefined && (!Number.isSafeInteger(startTime) || startTime < 0)) ||
    (endTime !== undefined && (!Number.isSafeInteger(endTime) || endTime < 0)) ||
    (startTime !== undefined && endTime !== undefined && endTime <= startTime) ||
    !validStatus ||
    (eventType !== undefined && typeof eventType !== "string") ||
    (roomId !== undefined && typeof roomId !== "string")
  ) {
    ctx.status = 400;
    ctx.body = { code: 400, message: "Webhook 历史查询参数无效" };
    return;
  }

  try {
    const result = webhookHistoryService.paginate({
      page,
      pageSize,
      startTime,
      endTime,
      status: status as any,
      eventType: eventType as string | undefined,
      roomId: roomId as string | undefined,
    });
    ctx.body = {
      code: 200,
      data: result.data,
      pagination: {
        total: result.total,
        page: result.page,
        pageSize: result.pageSize,
      },
    };
  } catch (error) {
    log.error("查询 Webhook 历史记录失败", error);
    ctx.status = 500;
    ctx.body = { code: 500, message: "查询 Webhook 历史记录失败" };
  }
});


router.get("/streamer-leaderboard", async (ctx) => {
  const { page, pageSize, startTime, endTime, orderBy } = ctx.query;
  const parseOptionalNumber = (value: unknown): number | undefined => {
    if (value === undefined || value === "") return undefined;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
  };

  const parsedPage = parseOptionalNumber(page);
  const parsedPageSize = parseOptionalNumber(pageSize);
  const parsedStartTime = parseOptionalNumber(startTime);
  const parsedEndTime = parseOptionalNumber(endTime);
  const allowedOrderBy = [
    "sessionCount",
    "totalDuration",
    "totalDanmaNum",
    "totalInteractNum",
  ] as const;
  const selectedOrderBy =
    typeof orderBy === "string" && allowedOrderBy.includes(orderBy as (typeof allowedOrderBy)[number])
      ? (orderBy as (typeof allowedOrderBy)[number])
      : "totalDuration";
  const invalidOrderBy =
    orderBy !== undefined &&
    (typeof orderBy !== "string" ||
      !allowedOrderBy.includes(orderBy as (typeof allowedOrderBy)[number]));

  if (
    invalidOrderBy ||
    (parsedStartTime !== undefined && parsedStartTime < 0) ||
    (parsedEndTime !== undefined && parsedEndTime < 0) ||
    [parsedPage, parsedPageSize, parsedStartTime, parsedEndTime].some(
      (value) => value !== undefined && !Number.isFinite(value),
    ) ||
    (parsedPage !== undefined && parsedPage < 1) ||
    (parsedPageSize !== undefined && (parsedPageSize < 1 || parsedPageSize > 100)) ||
    (parsedStartTime !== undefined &&
      parsedEndTime !== undefined &&
      parsedEndTime <= parsedStartTime)
  ) {
    ctx.status = 400;
    ctx.body = { code: 400, message: "排行榜分页或时间范围参数无效" };
    return;
  }

  try {
    const result = recordHistory.getStreamerLeaderboard({
      page: parsedPage ?? 1,
      pageSize: parsedPageSize ?? 20,
      startTime: parsedStartTime,
      endTime: parsedEndTime,
      orderBy: selectedOrderBy,
    });
    ctx.body = {
      code: 200,
      data: result.data,
      pagination: {
        total: result.total,
        page: parsedPage ?? 1,
        pageSize: parsedPageSize ?? 20,
      },
    };
  } catch (error: any) {
    ctx.status = 500;
    ctx.body = {
      code: 500,
      message: "查询主播排行榜失败",
      error: error?.message,
    };
  }
});

/**
 * 查询直播记录
 * @route GET /record-history/list
 * @param {string} room_id - 房间号
 * @param {string} platform - 平台
 * @param {string} [liveId] - 直播ID
 * @param {number} [page=1] - 页码
 * @param {number} [pageSize=100] - 每页条数
 * @param {number} [startTime] - 开始时间（时间戳）
 * @param {number} [endTime] - 结束时间（时间戳）
 * @returns
 */
router.get("/dashboard-stats", async (ctx) => {
  const parseTimestamp = (value: unknown, field: string): number | undefined => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string" || !/^[0-9]+$/.test(value)) {
      throw new Error(`${field} 必须是非负整数时间戳`);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new Error(`${field} 必须是非负安全整数时间戳`);
    }
    return parsed;
  };

  try {
    const startTime = parseTimestamp(ctx.query.startTime, "startTime");
    const endTime = parseTimestamp(ctx.query.endTime, "endTime");
    if (startTime !== undefined && endTime !== undefined && endTime <= startTime) {
      ctx.status = 400;
      ctx.body = { code: 400, message: "endTime 必须晚于 startTime" };
      return;
    }
    ctx.body = {
      code: 200,
      data: recordHistory.getDashboardStats({ startTime, endTime }),
    };
  } catch (error: any) {
    ctx.status = 400;
    ctx.body = { code: 400, message: error?.message || "统计参数无效" };
  }
});

router.get("/list", async (ctx) => {
  const { room_id, platform, liveId, page, pageSize, startTime, endTime } = ctx.query;

  if (!room_id || !platform) {
    ctx.status = 400;
    ctx.body = {
      code: 400,
      message: "房间号和平台不能为空",
    };
    return;
  }

  try {
    const result = recordHistory.queryRecordsByRoomAndPlatform({
      room_id: room_id as string,
      platform: platform as string,
      liveId: liveId ? String(liveId) : undefined,
      page: page ? parseInt(page as string) : undefined,
      pageSize: pageSize ? parseInt(pageSize as string) : undefined,
      startTime: startTime ? parseInt(startTime as string) : undefined,
      endTime: endTime ? parseInt(endTime as string) : undefined,
    });

    // 为每条记录计算弹幕密度
    const dataWithDensity = result.data.map((record) => ({
      ...record,
      danma_density:
        record.danma_num && record.video_duration && record.video_duration > 0
          ? Math.round((record.danma_num / record.video_duration) * 100) / 100 // 保留两位小数
          : 0,
    }));

    ctx.body = {
      code: 200,
      data: dataWithDensity,
      pagination: result.pagination,
    };
  } catch (error: any) {
    ctx.status = 500;
    ctx.body = {
      code: 500,
      message: "查询直播记录失败",
      error: error?.message,
    };
  }
});

/**
 * 删除单个直播记录
 * @route DELETE /record-history/:id
 * @param {number} id - 记录ID
 */
router.delete("/:id", async (ctx) => {
  const { id } = ctx.params;

  if (!id || isNaN(parseInt(id))) {
    ctx.status = 400;
    ctx.body = {
      code: 400,
      message: "记录ID不能为空且必须为数字",
    };
    return;
  }

  try {
    const success = recordHistory.removeRecord(parseInt(id));

    if (success) {
      ctx.body = {
        code: 200,
        message: "删除成功",
      };
    } else {
      ctx.status = 404;
      ctx.body = {
        code: 404,
        message: "记录不存在或已被删除",
      };
    }
  } catch (error: any) {
    ctx.status = 500;
    ctx.body = {
      code: 500,
      message: "删除直播记录失败",
      error: error?.message,
    };
  }
});

/**
 * 获取视频文件路径
 * @param id 记录ID
 * @returns
 */
const getVideoFile = async (id: number): Promise<string | null> => {
  const data = recordHistory.getRecordById(id);
  if (!data) {
    throw new Error("记录不存在");
  }
  if (!data.video_file) {
    throw new Error("视频文件不存在");
  }
  if (await fs.pathExists(data.video_file)) {
    return data.video_file;
  }
  const mp4File = replaceExtName(data.video_file, ".mp4");
  if (await fs.pathExists(mp4File)) {
    return mp4File;
  }
  return null;
};

const createVideoFileResponse = async (videoFile: string) => {
  const stats = await fs.stat(videoFile);

  return {
    videoFilePath: videoFile,
    videoFileId: fileCache.setFile(videoFile),
    videoFileExt: resolveVideoFileExt(videoFile),
    videoFileSize: stats.size,
    videoFileUpdatedAt: stats.mtimeMs,
  };
};

/**
 * 获取弹幕文件路径，优先查询ass文件，其次查询xml文件
 * @param videoFile 视频文件路径
 * @returns 弹幕文件路径
 */
const getDanmaFile = async (
  videoFile: string,
): Promise<{
  file: string;
  ext: string;
} | null> => {
  const assFile = replaceExtName(videoFile, ".ass");
  if (await fs.pathExists(assFile)) {
    return { file: assFile, ext: "ass" };
  }
  const danmaFile = replaceExtName(videoFile, ".xml");
  if (await fs.pathExists(danmaFile)) {
    return { file: danmaFile, ext: "xml" };
  }
  return null;
};

const createDanmaFileResponse = async (videoFile: string) => {
  const danmaFile = await getDanmaFile(videoFile);
  let danmaFileId: string | null = null;
  if (danmaFile) {
    danmaFileId = fileCache.setFile(danmaFile.file);
  }

  return {
    danmaFilePath: danmaFile?.file || null,
    danmaFileId,
    danmaFileExt: danmaFile?.ext || null,
  };
};

/**
 * 获取历史记录文件信息
 * @route GET /record-history/file/:id
 * @param {number} id - 记录ID
 */
router.get("/file/:id", async (ctx) => {
  const { id } = ctx.params;

  if (!id || isNaN(parseInt(id))) {
    ctx.status = 400;
    ctx.body = "记录ID不能为空且必须为数字";
  }

  const videoFile = await getVideoFile(parseInt(id));
  if (!videoFile) {
    ctx.status = 400;
    ctx.body = "视频文件不存在";
    return;
  }
  const videoInfo = await createVideoFileResponse(videoFile);
  const danmaInfo = await createDanmaFileResponse(videoFile);

  ctx.body = {
    ...videoInfo,
    ...danmaInfo,
  };
});

router.get("/recent-clips", async (ctx) => {
  const { room_id, platform, liveId } = ctx.query;

  if (!room_id || !platform) {
    ctx.status = 400;
    ctx.body = {
      code: 400,
      message: "房间号和平台不能为空",
    };
    return;
  }

  try {
    const recentCandidates = recordHistory.queryRecentClipsByRoomAndPlatform({
      room_id: String(room_id),
      platform: String(platform),
      liveId: liveId ? String(liveId) : undefined,
      candidateLimit: 15,
    });

    const items: Array<{
      id: number;
      title: string;
      liveStartTime?: number;
      recordStartTime: number;
      recordEndTime?: number;
      videoDuration?: number;
      videoFilePath: string;
      videoFileId: string;
      videoFileExt: string;
      videoFileSize: number;
      videoFileUpdatedAt: number;
    }> = [];

    for (const clip of recentCandidates) {
      if (items.length >= 5) break;

      try {
        const videoFile = await getVideoFile(clip.id);
        if (!videoFile) continue;

        const videoInfo = await createVideoFileResponse(videoFile);
        items.push({
          id: clip.id,
          title: clip.title,
          liveStartTime: clip.live_start_time,
          recordStartTime: clip.record_start_time,
          recordEndTime: clip.record_end_time,
          videoDuration: clip.video_duration,
          ...videoInfo,
        });
      } catch {
        continue;
      }
    }

    ctx.body = {
      code: 200,
      data: items,
    };
  } catch (error: any) {
    ctx.status = 500;
    ctx.body = {
      code: 500,
      message: "查询最近录制片段失败",
      error: error?.message,
    };
  }
});

router.post("/danma-file", async (ctx) => {
  const { videoFilePath } = ctx.request.body as {
    videoFilePath?: string;
  };

  if (!videoFilePath) {
    ctx.status = 400;
    ctx.body = {
      code: 400,
      message: "videoFilePath不能为空",
    };
    return;
  }

  if (!(await fs.pathExists(videoFilePath))) {
    ctx.status = 404;
    ctx.body = {
      code: 404,
      message: "视频文件不存在",
    };
    return;
  }

  ctx.body = await createDanmaFileResponse(videoFilePath);
});

export default router;
