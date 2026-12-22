/**
 * Pure metadata matchers shared by the video task and the Rust differential
 * harness. Keep these rules dependency-free so compatibility tests can execute
 * the exact application implementation without loading the Electron container.
 */
export const matchDanmaTimestamp = (str: string): number | null => {
  const bililiveRecorderRegex = /start_time="(.+?)"/;
  const blrecRegex = /<record_start_time>(.+?)<\/record_start_time>/;
  const douyuRegex = /<video_start_time>(.+?)<\/video_start_time>/;
  const bililiveRecorderVideoRegex = /录制时间: ([^\\r\\n<]+)/;
  const oneLiveRecVideoRegex = /start_time: ([^\\r\\n<]+)/;

  const regexes = [
    bililiveRecorderRegex,
    blrecRegex,
    douyuRegex,
    bililiveRecorderVideoRegex,
    oneLiveRecVideoRegex,
  ];
  for (const regex of regexes) {
    const timestamp = matchTimestamp(str, regex);
    if (timestamp) {
      return timestamp;
    }
  }
  return null;
};

/**
 * 元数据房间号匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchRoomId = (str: string): string | null => {
  const bililiveRecorderRegex = /roomid="(.+?)"/;
  // douyu的和blrec的参数一致
  const blrecRegex = /<room_id>(.+?)<\/room_id>/;
  const oneLiveRecRegex = /channel: ([^\\r\\n<]+)/;

  const regexes = [bililiveRecorderRegex, blrecRegex, oneLiveRecRegex];
  for (const regex of regexes) {
    const match = str.match(regex);
    if (match) {
      return match[1] || null;
    }
  }
  return null;
};

/**
 * 元数据标题匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchTitle = (str: string): string | null => {
  const bililiveRecorderRegex = /title="(.+?)"/;
  // douyu的和blrec的参数一致
  const blrecRegex = /<room_title>(.+?)<\/room_title>/;
  const bililiveRecorderVideoRegex = /直播标题: ([^\\r\\n<]+)/;
  const oneLiveRecVideoRegex = /title: ([^\\r\\n<]+)/;

  const regexes = [
    bililiveRecorderRegex,
    blrecRegex,
    bililiveRecorderVideoRegex,
    oneLiveRecVideoRegex,
  ];
  for (const regex of regexes) {
    const match = str.match(regex);
    if (match) {
      return match[1];
    }
  }
  return null;
};

/**
 * 元数据用户名匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchUser = (str: string): string | null => {
  const bililiveRecorderRegex = /name="(.+?)"/;
  // douyu的和blrec的参数一致
  const blrecRegex = /<user_name>(.+?)<\/user_name>/;
  const bililiveRecorderVideoRegex = /主播名: ([^\\r\\n<]+)/;
  const oneLiveRecVideoRegex = /user_name: ([^\\r\\n<]+)/;

  const regexes = [
    blrecRegex,
    bililiveRecorderRegex,
    bililiveRecorderVideoRegex,
    oneLiveRecVideoRegex,
  ];
  for (const regex of regexes) {
    const match = str.match(regex);
    if (match) {
      return match[1];
    }
  }
  return null;
};

/**
 * 元数据平台匹配
 * @param {string} str 需要匹配的字符串
 */
export const matchPlatform = (str: string): string | null => {
  // 录播姬参数
  if (str.includes("<BililiveRecorderRecordInfo")) {
    return "Bilibili";
  }
  // biliLive-tools
  const match = str.match(/<platform>(.+?)<\/platform>/);
  if (match) {
    return (match[1] || "").toLowerCase();
  }
  return "unknown";
};

/**
 * 使用正则匹配时间戳
 * param {string} str 需要匹配的字符串
 * param {RegExp} regex 匹配的正则，捕获组为时间
 */
export function matchTimestamp(str: string, regex: RegExp): number | null {
  const match = str.match(regex);
  if (match) {
    const time = match[1];
    // 检查是否是纯数字（支持毫秒时间戳）
    if (/^\d+$/.test(time)) {
      return Math.floor(parseInt(time, 10) / 1000);
    }
    // 尝试解析日期字符串
    const timestamp = Math.floor(new Date(time).getTime() / 1000);
    return timestamp || null;
  }

  return null;
}

