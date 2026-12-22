import request from "./request";

/**
 * 查询直播记录列表
 * @param params 查询参数
 * @returns 查询结果
 */
export interface QueryRecordsParams {
  room_id: string;
  platform: string;
  liveId?: string;
  page?: number;
  pageSize?: number;
  startTime?: number;
  endTime?: number;
}

export interface RecordHistoryItem {
  id: number;
  streamer_id: number;
  live_start_time: number;
  record_start_time: number;
  record_end_time?: number;
  title: string;
  video_file?: string;
  created_at: number;
  video_duration?: number;
  danma_num?: number;
  interact_num?: number;
  danma_density?: number | null; // 弹幕密度，弹幕数量/视频时长
}

export interface QueryRecordsResponse {
  code: number;
  data: RecordHistoryItem[];
  pagination: {
    total: number;
    page: number;
    pageSize: number;
  };
}

export interface StreamerLeaderboardItem {
  streamerId: number;
  name: string;
  platform: string;
  roomId: string;
  sessionCount: number;
  clipCount: number;
  totalDuration: number;
  totalDanmaNum: number;
  totalInteractNum: number;
  lastRecordTime: number | null;
}

export interface StreamerLeaderboardParams {
  page?: number;
  pageSize?: number;
  startTime?: number;
  endTime?: number;
  orderBy?: "sessionCount" | "totalDuration" | "totalDanmaNum" | "totalInteractNum";
}

export interface StreamerLeaderboardResponse {
  code: number;
  data: StreamerLeaderboardItem[];
  pagination: {
    total: number;
    page: number;
    pageSize: number;
  };
}

export interface RecentRecordClipItem {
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
}

export interface QueryRecentClipsResponse {
  code: number;
  data: RecentRecordClipItem[];
}

export interface DashboardStatsParams {
  startTime?: number;
  endTime?: number;
}

export interface DashboardStats {
  recordCount: number;
  sessionCount: number;
  totalVideoDuration: number;
  totalDanmaNum: number;
  totalInteractNum: number;
}

export interface DashboardStatsResponse {
  code: number;
  data: DashboardStats;
}

export async function getDashboardStats(params: DashboardStatsParams = {}) {
  const res = await request.get("/record-history/dashboard-stats", { params });
  return res.data as DashboardStatsResponse;
}

export async function getStreamerLeaderboard(params: StreamerLeaderboardParams = {}) {
  const res = await request.get("/record-history/streamer-leaderboard", { params });
  return res.data as StreamerLeaderboardResponse;
}

/**
 * 查询直播记录
 */
export async function queryRecords(params: QueryRecordsParams) {
  const res = await request.get("/record-history/list", {
    params,
  });
  return res.data;
}

export async function queryRecentClips(
  params: Pick<QueryRecordsParams, "room_id" | "platform" | "liveId">,
) {
  const res = await request.get("/record-history/recent-clips", {
    params,
  });
  return res.data as QueryRecentClipsResponse;
}

/**
 * 删除单个直播记录
 * @param id 记录ID
 * @returns 删除结果
 */
export async function removeRecord(id: number) {
  const res = await request.delete(`/record-history/${id}`);
  return res.data;
}

export async function getFileInfo(id: number): Promise<{
  videoFileId: string;
  videoFileExt: string;
  videoFilePath: string;
  danmaFileId: string | null;
  danmaFileExt: string | null;
  danmaFilePath: string | null;
}> {
  const res = await request.get(`/record-history/file/${id}`);
  return res.data;
}

export async function getDanmaFileInfo(videoFilePath: string): Promise<{
  danmaFileId: string | null;
  danmaFileExt: string | null;
  danmaFilePath: string | null;
}> {
  const res = await request.post(`/record-history/danma-file`, {
    videoFilePath,
  });
  return res.data;
}

/**
 * 下载视频文件
 */
export async function downloadFile(id: number): Promise<string> {
  const { videoFileId } = await getFileInfo(id);
  return `${request.defaults.baseURL}/assets/download/${videoFileId}`;
}

export default {
  queryRecords,
  getDashboardStats,
  getStreamerLeaderboard,
  queryRecentClips,
  removeRecord,
  downloadFile,
  getFileInfo,
  getDanmaFileInfo,
};
