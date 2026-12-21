// Platform metadata, client-side share text URL hint detector, and formatting helpers.

export const PLATFORM_META = {
  douyin: { label: "抖音", badge: "抖音", proxyType: "douyin" },
  douyinhome: { label: "抖音主页", badge: "抖音主页", proxyType: "douyin" },
  xiaohongshu: { label: "小红书 / RedNote", badge: "小红书", proxyType: "xiaohongshu" },
  bilibili: { label: "哔哩哔哩", badge: "B站", proxyType: "bilibili" },
  kuaishou: { label: "快手", badge: "快手", proxyType: "kuaishou" },
  weibo: { label: "微博", badge: "微博", proxyType: "weibo" },
  doubao: { label: "豆包 AI", badge: "豆包 AI", proxyType: "auto" },
  jimeng: { label: "即梦 AI", badge: "即梦 AI", proxyType: "auto" },
  netease: { label: "网易云音乐", badge: "网易云音乐", proxyType: "netease" },
  toutiao: { label: "今日头条", badge: "今日头条", proxyType: "toutiao" },
  pipixia: { label: "皮皮虾", badge: "皮皮虾", proxyType: "pipixia" },
  pipigx: { label: "皮皮搞笑", badge: "皮皮搞笑", proxyType: "auto" },
  zuiyou: { label: "最右", badge: "最右", proxyType: "auto" },
};

const BARE_BILIBILI_ID_RE = /^(?:BV[0-9A-Za-z]{10}|(?:av|ep|ss|md|ml)[1-9]\d*)$/i;

export function isBareBilibiliId(text) {
  return BARE_BILIBILI_ID_RE.test(String(text || "").trim());
}

const HOST_HINTS = [
  { pattern: /douyin\.com\/user\//i, platform: "douyinhome" },
  { pattern: /(?:v\.douyin\.com|www\.douyin\.com|iesdouyin\.com)/i, platform: "douyin" },
  { pattern: /(?:xiaohongshu\.com|xhslink\.com|xhslink\.cn|rednote\.com)/i, platform: "xiaohongshu" },
  {
    pattern: /(?:(?:space\.|www\.|m\.)?bilibili\.com|b23\.tv|bili2233\.cn|bili\.im|^(?:BV[0-9A-Za-z]{10}|(?:av|ep|ss|md|ml)[1-9]\d*)$)/i,
    platform: "bilibili",
  },
  { pattern: /(?:kuaishou\.com|kwai\.com)/i, platform: "kuaishou" },
  { pattern: /(?:weibo\.com|weibo\.cn|t\.cn)/i, platform: "weibo" },
  { pattern: /doubao\.com/i, platform: "doubao" },
  { pattern: /(?:jimeng\.jianying\.com|dreamina\.capcut\.com)/i, platform: "jimeng" },
  { pattern: /(?:music\.163\.com|163cn\.tv)/i, platform: "netease" },
  { pattern: /toutiao\.com/i, platform: "toutiao" },
  { pattern: /pipix\.com/i, platform: "pipixia" },
  { pattern: /(?:ippzone\.com|pipigx\.com)/i, platform: "pipigx" },
  { pattern: /(?:izuiyou\.com|xiaochuankeji\.cn)/i, platform: "zuiyou" },
];

export const BILIBILI_CONTENT_TYPE_LABELS = {
  ugc: "UGC",
  bangumi: "番剧",
  cheese: "课堂",
  space: "UP空间",
  favlist: "收藏夹",
  season: "合集",
  series: "合集",
};

export function getBilibiliContentTypeLabel(contentType) {
  if (!contentType) return "";
  return BILIBILI_CONTENT_TYPE_LABELS[String(contentType).toLowerCase()] || String(contentType).toUpperCase();
}

export function sanitizeFilename(raw, fallback = "media") {
  const s = String(raw || "")
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
    .replace(/[\\/:*?"<>|;]+/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/\s+/g, " ")
    .replace(/_+/g, "_")
    .replace(/^[\s._-]+|[\s._-]+$/g, "")
    .slice(0, 96)
    .replace(/[\s._-]+$/g, "");
  return s || fallback;
}

export function buildSanitizedFilename(parts, fallback = "media") {
  const seen = new Set();
  const cleanParts = [];
  for (const raw of parts || []) {
    const val = String(raw || "").trim();
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleanParts.push(val);
  }
  return sanitizeFilename(cleanParts.join("_"), fallback);
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "--";
  if (n === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = n;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  const digits = idx === 0 ? 0 : val >= 100 ? 1 : 2;
  return `${val.toFixed(digits)} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec) {
  const n = Number(bytesPerSec);
  if (!Number.isFinite(n) || n <= 0) return "0 KB/s";
  if (n >= 1024 * 1024) {
    return `${(n / (1024 * 1024)).toFixed(2)} MB/s`;
  }
  return `${Math.max(0.1, n / 1024).toFixed(1)} KB/s`;
}

export function formatEta(seconds) {
  const n = Math.round(Number(seconds));
  if (!Number.isFinite(n) || n <= 0) return "--";
  if (n < 60) return `${n}s`;
  const hrs = Math.floor(n / 3600);
  const mins = Math.floor((n % 3600) / 60);
  const secs = n % 60;
  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, "0")}m`;
  }
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function detectPlatformHint(text) {
  const s = (text || "").trim();
  if (!s) return null;
  for (const rule of HOST_HINTS) {
    if (rule.pattern.test(s)) {
      return rule.platform;
    }
  }
  return null;
}

export function getPlatformLabel(name) {
  if (!name) return "自动识别";
  const key = String(name).toLowerCase();
  return PLATFORM_META[key]?.label || name;
}

export function formatCount(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return null;
  const n = Number(val);
  if (n >= 100000000) return `${(n / 100000000).toFixed(2)} 亿`;
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万`;
  return n.toLocaleString("zh-CN");
}

export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || Number(seconds) <= 0) return "";
  const total = Math.round(Number(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export async function copyTextToClipboard(text) {
  if (!text) return false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fallback below
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

export function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast toast-${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, 3200);
}

export function downloadBlobFile(content, filename, mimeType = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
