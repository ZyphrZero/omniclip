// Platform metadata, client-side share text URL hint detector, Bilibili download preferences, and formatting helpers.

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
const DOUYIN_WORK_QUERY_RE = /[?&](?:modal_id|aweme_id|vid)=[A-Za-z0-9_-]+/i;

export function isBareBilibiliId(text) {
  return BARE_BILIBILI_ID_RE.test(String(text || "").trim());
}

const HOST_HINTS = [
  {
    test: (s) => /douyin\.com\/user\//i.test(s) && !DOUYIN_WORK_QUERY_RE.test(s),
    platform: "douyinhome",
  },
  {
    pattern: /(?:v\.douyin\.com|(?:www\.|m\.|qingtao\.)?douyin\.com|(?:www\.|m\.)?iesdouyin\.com)/i,
    platform: "douyin",
  },
  {
    pattern: /(?:xiaohongshu\.com|xhslink\.com|xhslink\.cn|xhs\.com|rednote\.com)/i,
    platform: "xiaohongshu",
  },
  {
    pattern:
      /(?:(?:space\.|www\.|m\.)?bilibili\.com|b23\.tv|bili2233\.cn|bili\.im|^(?:BV[0-9A-Za-z]{10}|(?:av|ep|ss|md|ml)[1-9]\d*)$|\bBV1[0-9A-Za-z]{9}\b)/i,
    platform: "bilibili",
  },
  { pattern: /(?:kuaishou\.com|kwai\.com|chenzhongtech\.com|gifshow\.com)/i, platform: "kuaishou" },
  { pattern: /(?:weibo\.com|weibo\.cn|t\.cn)/i, platform: "weibo" },
  { pattern: /doubao\.com/i, platform: "doubao" },
  {
    pattern: /(?:jimeng\.jianying\.com|jimeng\.com|v\.jimeng\.aiseet\.atry\.com|dreamina\.capcut\.com)/i,
    platform: "jimeng",
  },
  { pattern: /(?:music\.163\.com|163cn\.tv)/i, platform: "netease" },
  { pattern: /(?:toutiao\.com|ixigua\.com|365yg\.com)/i, platform: "toutiao" },
  { pattern: /(?:pipix\.com|pipixia\.com)/i, platform: "pipixia" },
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

export function detectBilibiliSubtypeLabel(rawInput) {
  const s = String(rawInput || "").trim();
  if (!s) return "";

  // Bare IDs
  if (/^(?:ep|ss|md)[1-9]\d*$/i.test(s)) return "番剧 / 影视";
  if (/^ml[1-9]\d*$/i.test(s)) return "收藏夹";
  if (/^(?:BV[0-9A-Za-z]{10}|av[1-9]\d*)$/i.test(s)) return "投稿视频";

  // Explicit Bilibili URL subtypes (in specificity order matching internal/platforms/bilibili/content_types.go)
  if (/bilibili\.com\/cheese\/play\/(?:ep|ss)[1-9]\d*/i.test(s)) return "课堂课程";
  if (/bilibili\.com\/bangumi\/(?:play\/(?:ep|ss)|media\/md)[1-9]\d*/i.test(s)) return "番剧 / 影视";
  if (/bilibili\.com\/festival\/[A-Za-z0-9_-]+/i.test(s)) return "活动专题";
  if (
    /(?:bilibili\.com\/(?:list\/ml|medialist\/detail\/ml)[1-9]\d*|space\.bilibili\.com\/[1-9]\d*\/favlist)/i.test(s)
  ) {
    return "收藏夹";
  }
  if (
    /(?:space\.bilibili\.com\/[1-9]\d*\/(?:lists\/[1-9]\d*|channel\/(?:collectiondetail|seriesdetail))|(?:www\.|m\.)?bilibili\.com\/(?:list\/[1-9]\d*|medialist\/play\/))/i.test(
      s
    )
  ) {
    return "合集 / 列表";
  }
  if (/space\.bilibili\.com\/[1-9]\d*(?:\/video)?(?:[/?#\s]|$)/i.test(s)) return "UP 主空间";
  if (/(?:b23\.tv|bili2233\.cn|bili\.im)\/[A-Za-z0-9_-]+/i.test(s)) return "短链分享";
  if (/(?:bilibili\.com\/video\/(?:BV[0-9A-Za-z]{10}|av[1-9]\d*)|\bBV1[0-9A-Za-z]{9}\b)/i.test(s)) {
    return "投稿视频";
  }

  return "";
}

const BILI_DL_PREFS_STORAGE_KEY = "sv_studio_bili_dl_prefs_v1";

const DEFAULT_BILI_DL_PREFS = Object.freeze({
  mode: "video_audio",
  container: "mp4",
  audio_format: "original",
  threads: 0,
  speed_limit_kb: 0,
  filename_template: "",
  cdn_mirror_fallback: true,
  quick_collapsed: false,
  extras: Object.freeze({
    cover: false,
    embed_cover: false,
    subtitles: false,
    subtitle_format: "srt",
    danmaku: false,
    danmaku_format: "xml",
    chapters: false,
    metadata: false,
    metadata_format: "nfo",
  }),
});

const VALID_DL_MODES = new Set(["video_audio", "video_only", "audio_only"]);
const VALID_DL_CONTAINERS = new Set(["mp4", "mkv"]);
const VALID_DL_AUDIO_FORMATS = new Set(["original", "mp3"]);
const VALID_SUBTITLE_FORMATS = new Set(["srt", "ass", "json"]);
const VALID_DANMAKU_FORMATS = new Set(["xml", "ass"]);
const VALID_METADATA_FORMATS = new Set(["nfo", "json"]);

function normalizeNonNegInt(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function normalizeBiliDownloadPrefs(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const ex = src.extras && typeof src.extras === "object" ? src.extras : {};

  const mode = VALID_DL_MODES.has(src.mode) ? src.mode : DEFAULT_BILI_DL_PREFS.mode;
  const container = VALID_DL_CONTAINERS.has(src.container) ? src.container : DEFAULT_BILI_DL_PREFS.container;
  const audioFormat = VALID_DL_AUDIO_FORMATS.has(src.audio_format)
    ? src.audio_format
    : DEFAULT_BILI_DL_PREFS.audio_format;

  return {
    mode,
    container,
    audio_format: audioFormat,
    threads: normalizeNonNegInt(src.threads, DEFAULT_BILI_DL_PREFS.threads),
    speed_limit_kb: normalizeNonNegInt(src.speed_limit_kb, DEFAULT_BILI_DL_PREFS.speed_limit_kb),
    filename_template: typeof src.filename_template === "string" ? src.filename_template : "",
    cdn_mirror_fallback:
      typeof src.cdn_mirror_fallback === "boolean"
        ? src.cdn_mirror_fallback
        : DEFAULT_BILI_DL_PREFS.cdn_mirror_fallback,
    quick_collapsed:
      typeof src.quick_collapsed === "boolean" ? src.quick_collapsed : DEFAULT_BILI_DL_PREFS.quick_collapsed,
    extras: {
      cover: typeof ex.cover === "boolean" ? ex.cover : DEFAULT_BILI_DL_PREFS.extras.cover,
      embed_cover: typeof ex.embed_cover === "boolean" ? ex.embed_cover : DEFAULT_BILI_DL_PREFS.extras.embed_cover,
      subtitles: typeof ex.subtitles === "boolean" ? ex.subtitles : DEFAULT_BILI_DL_PREFS.extras.subtitles,
      subtitle_format: VALID_SUBTITLE_FORMATS.has(ex.subtitle_format)
        ? ex.subtitle_format
        : DEFAULT_BILI_DL_PREFS.extras.subtitle_format,
      danmaku: typeof ex.danmaku === "boolean" ? ex.danmaku : DEFAULT_BILI_DL_PREFS.extras.danmaku,
      danmaku_format: VALID_DANMAKU_FORMATS.has(ex.danmaku_format)
        ? ex.danmaku_format
        : DEFAULT_BILI_DL_PREFS.extras.danmaku_format,
      chapters: typeof ex.chapters === "boolean" ? ex.chapters : DEFAULT_BILI_DL_PREFS.extras.chapters,
      metadata: typeof ex.metadata === "boolean" ? ex.metadata : DEFAULT_BILI_DL_PREFS.extras.metadata,
      metadata_format: VALID_METADATA_FORMATS.has(ex.metadata_format)
        ? ex.metadata_format
        : DEFAULT_BILI_DL_PREFS.extras.metadata_format,
    },
  };
}

export function loadBiliDownloadPrefs() {
  try {
    const raw = localStorage.getItem(BILI_DL_PREFS_STORAGE_KEY);
    if (!raw) return normalizeBiliDownloadPrefs(null);
    return normalizeBiliDownloadPrefs(JSON.parse(raw));
  } catch {
    return normalizeBiliDownloadPrefs(null);
  }
}

export function saveBiliDownloadPrefs(partial = {}) {
  const current = loadBiliDownloadPrefs();
  const patch = partial && typeof partial === "object" ? partial : {};
  const merged = normalizeBiliDownloadPrefs({
    ...current,
    ...patch,
    extras: {
      ...current.extras,
      ...(patch.extras && typeof patch.extras === "object" ? patch.extras : {}),
    },
  });
  try {
    localStorage.setItem(BILI_DL_PREFS_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // ignore private-browsing / storage quota failures
  }
  return merged;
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

export const sanitizeBilibiliFilename = sanitizeFilename;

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

export const formatETA = formatEta;

export function detectPlatformHint(text) {
  const s = (text || "").trim();
  if (!s) return null;
  for (const rule of HOST_HINTS) {
    if (typeof rule.test === "function" ? rule.test(s) : rule.pattern.test(s)) {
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

export function showToast(message, type = "info", options = {}) {
  const container = document.getElementById("toastContainer");
  if (!container) return;

  const opts = options && typeof options === "object" ? options : {};
  const hasAction = Boolean(opts.actionLabel) && typeof opts.onAction === "function";
  const durationMs =
    Number.isFinite(Number(opts.durationMs)) && Number(opts.durationMs) > 0
      ? Number(opts.durationMs)
      : hasAction
        ? 5600
        : 3200;

  const el = document.createElement("div");
  el.className = `toast toast-${type}`;

  const msgSpan = document.createElement("span");
  msgSpan.textContent = String(message ?? "");
  el.appendChild(msgSpan);

  let dismissed = false;
  let hideTimer = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s ease";
    setTimeout(() => el.remove(), 220);
  };

  if (hasAction) {
    const actionBtn = document.createElement("button");
    actionBtn.type = "button";
    actionBtn.className = "toast-action-btn";
    actionBtn.textContent = String(opts.actionLabel);
    actionBtn.addEventListener("click", () => {
      dismiss();
      opts.onAction();
    });
    el.appendChild(actionBtn);
  }

  container.appendChild(el);
  hideTimer = setTimeout(dismiss, durationMs);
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
