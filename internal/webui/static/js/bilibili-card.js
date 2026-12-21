// Bilibili-specific 3.0 result card components: VIP QR-login banner, hardened DASH <video>+<audio> sync,
// 1-click queue CTA + proxy download row, collapsible preference-persistent advanced download drawer,
// and in-place paginated multi-page episode/collection selector.

import { apiRequest, buildProxyUrl, createBilibiliDownload, isSafeHttpUrl } from "./api.js";
import {
  buildSanitizedFilename,
  copyTextToClipboard,
  formatDuration,
  getBilibiliContentTypeLabel,
  isBareBilibiliId,
  loadBiliDownloadPrefs,
  saveBiliDownloadPrefs,
  showToast,
} from "./platforms.js";
import { openAuthForPlatform } from "./auth-modal.js";
import {
  isBilibiliDownloadEnabled,
  openBilibiliDownloadsTab,
  submitDownloadTask,
} from "./bilibili-downloads.js";

const DISABLED_ENGINE_HINT = "服务端已禁用本地落盘下载，请使用右侧流式直下";
const DISABLED_BATCH_HINT = "服务端已禁用本地落盘下载，请切换单集后使用流式直下";
const MAX_LOAD_ALL_PAGES = 15;
const MAX_LOAD_ALL_ITEMS = 400;

const DEFAULT_PREFS = {
  mode: "video_audio",
  container: "mp4",
  audio_format: "original",
  threads: 0,
  speed_limit_kb: 0,
  filename_template: "",
  cdn_mirror_fallback: true,
  quick_collapsed: false,
  extras: {
    cover: false,
    embed_cover: false,
    subtitles: false,
    subtitle_format: "srt",
    danmaku: false,
    danmaku_format: "xml",
    chapters: false,
    metadata: false,
    metadata_format: "nfo",
  },
};

const MODE_SHORT_LABELS = {
  video_audio: "音画合并",
  video_only: "仅视频",
  audio_only: "仅音频",
};

function loadPrefsSafe() {
  try {
    if (typeof loadBiliDownloadPrefs === "function") {
      const loaded = loadBiliDownloadPrefs();
      if (loaded && typeof loaded === "object") {
        return {
          ...DEFAULT_PREFS,
          ...loaded,
          extras: {
            ...DEFAULT_PREFS.extras,
            ...(loaded.extras && typeof loaded.extras === "object" ? loaded.extras : {}),
          },
        };
      }
    }
  } catch {
    // ignore storage errors
  }
  return { ...DEFAULT_PREFS, extras: { ...DEFAULT_PREFS.extras } };
}

function savePrefsSafe(partial) {
  try {
    if (typeof saveBiliDownloadPrefs === "function") {
      saveBiliDownloadPrefs(partial);
    }
  } catch {
    // ignore storage errors
  }
}

export function isBilibiliPayload(media, platform) {
  if (platform === "bilibili") return true;
  const ex = media?.extra;
  if (!ex || typeof ex !== "object") return false;
  return Boolean(
    ex.bvid ||
      ex.ep_id ||
      ex.season_id ||
      Array.isArray(ex.dash_video) ||
      Array.isArray(ex.dash_audio) ||
      Array.isArray(ex.available_qualities) ||
      ["ugc", "bangumi", "cheese", "space", "favlist", "season", "series"].includes(
        String(ex.content_type || "").toLowerCase()
      )
  );
}

export function hasBilibiliDashAudio(media, extra) {
  if (!extra || typeof extra !== "object") return false;
  if (extra.stream_mode === "dash") return true;
  return Array.isArray(extra.dash_audio) && extra.dash_audio.length > 0;
}

export function appendBilibiliHeaderBadges(subRow, extra) {
  if (!subRow || !extra || typeof extra !== "object") return;
  if (extra.content_type) {
    const ctBadge = document.createElement("span");
    ctBadge.className = "badge badge-bili";
    ctBadge.textContent = getBilibiliContentTypeLabel(extra.content_type);
    subRow.appendChild(ctBadge);
  }
  if (extra.bvid || extra.ep_id) {
    const idCode = document.createElement("code");
    idCode.textContent = extra.bvid || `ep${extra.ep_id}`;
    subRow.appendChild(idCode);
  }
  if (extra.series_title || extra.collection?.title) {
    const seriesSpan = document.createElement("span");
    seriesSpan.textContent = `所属: ${extra.collection?.title || extra.series_title}`;
    subRow.appendChild(seriesSpan);
  }
}

export function buildBilibiliVipBanner(extra, options = {}) {
  const vipBanner = document.createElement("div");
  vipBanner.className = "alert-banner alert-warn bili-vip-banner";

  const vipText = document.createElement("div");
  vipText.className = "bili-vip-text";
  const strong = document.createElement("strong");
  strong.textContent = "需要 B 站登录 / 大会员权限以解锁完整高画质";
  const p = document.createElement("p");
  p.textContent =
    "当前视频包含更高清晰度（如 1080P+ / 4K / HDR / 杜比 / 8K）或大会员专属内容，完成 B 站扫码登录或配置 Cookie 后可解锁。";
  vipText.append(strong, p);
  vipBanner.appendChild(vipText);

  const btnAuth = document.createElement("button");
  btnAuth.type = "button";
  btnAuth.className = "btn btn-primary btn-xs";
  btnAuth.textContent = "前往 B 站扫码登录";
  btnAuth.addEventListener("click", () => {
    if (typeof openAuthForPlatform === "function") {
      openAuthForPlatform("bilibili", {
        autoStartQR: true,
        returnTab: options?.returnTab || "single",
        onLoginSuccess: () => options?.onReparseWithParams?.({}),
      });
    } else if (typeof options?.onNavigateTab === "function") {
      options.onNavigateTab("auth");
    }
  });
  vipBanner.appendChild(btnAuth);

  return vipBanner;
}

function formatAudioTrackLabel(track) {
  const id = Number(track?.id || 0);
  switch (id) {
    case 30280:
      return "192K AAC (高码率)";
    case 30232:
      return "132K AAC (标准)";
    case 30216:
      return "64K AAC (流畅)";
    case 30250:
    case 30255:
      return "杜比全景声 (Dolby Atmos)";
    case 30251:
      return "Hi-Res 无损 FLAC";
    default:
      return track?.label || (id > 0 ? `音轨 #${id}` : "默认音轨");
  }
}

function resolveCanonicalBilibiliUrl(media, extra, sourceUrl) {
  const ct = String(extra?.content_type || "").toLowerCase();
  if (ct === "bangumi" && extra.ep_id) {
    return `https://www.bilibili.com/bangumi/play/ep${extra.ep_id}`;
  }
  if (ct === "cheese" && extra.ep_id) {
    return `https://www.bilibili.com/cheese/play/ep${extra.ep_id}`;
  }
  if (extra.bvid) {
    const pageNum = Number(extra.page || 1);
    return pageNum > 1
      ? `https://www.bilibili.com/video/${extra.bvid}?p=${pageNum}`
      : `https://www.bilibili.com/video/${extra.bvid}`;
  }
  if (extra.aid) {
    const pageNum = Number(extra.page || 1);
    return pageNum > 1
      ? `https://www.bilibili.com/video/av${extra.aid}?p=${pageNum}`
      : `https://www.bilibili.com/video/av${extra.aid}`;
  }
  if (typeof sourceUrl === "string" && sourceUrl.trim()) {
    return sourceUrl.trim();
  }
  return "";
}

function buildBilibiliDownloadFilename(media, extra, qualityLabel = "") {
  return buildSanitizedFilename(
    [
      media?.title,
      extra?.part && extra.part !== media?.title ? extra.part : "",
      extra?.page > 1 ? `P${extra.page}` : "",
      extra?.bvid || (extra?.ep_id ? `ep${extra.ep_id}` : ""),
      qualityLabel || media?.quality,
    ],
    "bilibili_video"
  );
}

function buildBilibiliAudioFilename(media, extra, audioTrack) {
  return buildSanitizedFilename(
    [
      media?.title,
      extra?.part && extra.part !== media?.title ? extra.part : "",
      extra?.page > 1 ? `P${extra.page}` : "",
      extra?.bvid || (extra?.ep_id ? `ep${extra.ep_id}` : ""),
      audioTrack?.rawLabel || "audio",
    ],
    "bilibili_audio"
  );
}

function normalizeBilibiliEpisodes(extra) {
  if (!extra || typeof extra !== "object") return [];
  if (Array.isArray(extra.episodes) && extra.episodes.length > 0) {
    return extra.episodes.map((ep, idx) => {
      const pageNum = Number(ep.page || 0);
      const bvid = ep.bvid || "";
      const fallbackUrl =
        ep.ep_id && (ep.content_type === "bangumi" || extra.content_type === "bangumi")
          ? `https://www.bilibili.com/bangumi/play/ep${ep.ep_id}`
          : ep.ep_id && (ep.content_type === "cheese" || extra.content_type === "cheese")
            ? `https://www.bilibili.com/cheese/play/ep${ep.ep_id}`
            : bvid
              ? `https://www.bilibili.com/video/${bvid}${pageNum > 1 ? `?p=${pageNum}` : ""}`
              : "";
      return {
        index: ep.index || idx + 1,
        contentType: ep.content_type || extra.content_type || "ugc",
        section: ep.section || "",
        title: ep.title || ep.part || `第 ${idx + 1} 集`,
        part: ep.part || "",
        bvid,
        aid: ep.aid || "",
        cid: ep.cid || "",
        epId: ep.ep_id || "",
        page: pageNum,
        durationFormat: ep.duration_format || formatDuration(ep.duration),
        cover: ep.cover || "",
        url: ep.url || fallbackUrl,
        badge: ep.badge || "",
        author: ep.author || "",
      };
    });
  }
  if (Array.isArray(extra.pages) && extra.pages.length > 1) {
    const bvid = extra.bvid || "";
    return extra.pages.map((pg, idx) => {
      const pNum = Number(pg.page || idx + 1);
      return {
        index: pg.index || idx + 1,
        contentType: "ugc",
        section: "",
        title: pg.title || pg.part || `P${pNum}`,
        part: pg.title || pg.part || "",
        bvid,
        aid: extra.aid || "",
        cid: pg.cid || "",
        epId: "",
        page: pNum,
        durationFormat: pg.duration_format || formatDuration(pg.duration),
        cover: "",
        url: bvid ? `https://www.bilibili.com/video/${bvid}?p=${pNum}` : "",
        badge: "",
        author: "",
      };
    });
  }
  if (extra.season && Array.isArray(extra.season.episodes) && extra.season.episodes.length > 1) {
    return extra.season.episodes.map((ep, idx) => ({
      index: idx + 1,
      contentType: "ugc",
      section: ep.section || "",
      title: ep.title || `第 ${idx + 1} 集`,
      part: "",
      bvid: ep.bvid || "",
      aid: ep.aid || "",
      cid: ep.cid || "",
      epId: "",
      page: 1,
      durationFormat: ep.duration_format || formatDuration(ep.duration),
      cover: "",
      url: ep.bvid ? `https://www.bilibili.com/video/${ep.bvid}` : "",
      badge: "",
      author: "",
    }));
  }
  return [];
}

function buildPayloadOptionsFromPrefs(prefs, cfg, streamCtx) {
  const sv = streamCtx?.selectedVideo;
  const sa = streamCtx?.selectedAudio;
  const maxThreads = Number(cfg?.max_threads) || 10;
  const defaultThreads = Number(cfg?.default_threads) || 4;
  const opts = {
    mode: prefs.mode || "video_audio",
    container: prefs.container || "mp4",
    audio_format: prefs.audio_format || "original",
    cdn_mirror_fallback:
      typeof prefs.cdn_mirror_fallback === "boolean"
        ? prefs.cdn_mirror_fallback
        : cfg?.cdn_mirror_fallback !== false,
    extras: {
      cover: Boolean(prefs.extras?.cover),
      embed_cover: Boolean(prefs.extras?.embed_cover),
      subtitles: Boolean(prefs.extras?.subtitles),
      subtitle_format: prefs.extras?.subtitle_format || "srt",
      danmaku: Boolean(prefs.extras?.danmaku),
      danmaku_format: prefs.extras?.danmaku_format || "xml",
      chapters: Boolean(prefs.extras?.chapters),
      metadata: Boolean(prefs.extras?.metadata),
      metadata_format: prefs.extras?.metadata_format || "nfo",
    },
  };
  if (sv?.qn > 0) opts.qn = sv.qn;
  if (sv?.label) opts.quality = sv.label;
  if (sv?.codec) opts.codec = sv.codec;
  if (sa?.id > 0) opts.audio_id = sa.id;

  const rawThreads = Number(prefs.threads) > 0 ? Number(prefs.threads) : defaultThreads;
  if (Number.isFinite(rawThreads) && rawThreads >= 1) {
    opts.threads = Math.min(maxThreads, Math.max(1, Math.round(rawThreads)));
  }
  const speedVal = Number(prefs.speed_limit_kb);
  if (Number.isFinite(speedVal) && speedVal >= 0) {
    opts.speed_limit_kb = Math.round(speedVal);
  }
  const tmpl = String(prefs.filename_template || "").trim();
  if (tmpl) {
    opts.filename_template = tmpl;
  }
  return opts;
}

function checkDownloadEngineEnabled(liveCfg) {
  if (liveCfg && liveCfg.enabled === false) return false;
  if (typeof isBilibiliDownloadEnabled === "function") {
    return Boolean(isBilibiliDownloadEnabled());
  }
  return true;
}

function jumpToDownloadsQueue(options) {
  if (typeof openBilibiliDownloadsTab === "function") {
    openBilibiliDownloadsTab();
  } else if (typeof options?.onNavigateTab === "function") {
    options.onNavigateTab("downloads");
  } else {
    window.dispatchEvent(new CustomEvent("studio:switch-tab", { detail: { tab: "downloads" } }));
  }
}

async function enqueueBilibiliTask(payload, options) {
  if (typeof submitDownloadTask === "function") {
    return submitDownloadTask(payload, { navigateToTab: false });
  }
  if (typeof options?.onSubmitBilibiliDownload === "function") {
    return options.onSubmitBilibiliDownload(payload, { navigateToTab: false });
  }
  const res = await createBilibiliDownload(payload);
  if (!res.ok) {
    showToast(res.msg || "提交高速下载失败", "error");
    return res;
  }
  const count = Array.isArray(res.data?.tasks) ? res.data.tasks.length : 1;
  showToast(`已加入 ${count} 个高速下载任务`, "success", {
    actionLabel: "查看下载队列 →",
    onAction: () => jumpToDownloadsQueue(options),
  });
  return res;
}

/**
 * Renders the Bilibili video stage, collapsible advanced download drawer, and paginated episode selector
 * onto `card`.
 */
export function renderBilibiliMediaSections(card, media, extra, options = {}, registerDispose = null) {
  let liveConfig = { ...(options.biliDownloadConfig || {}) };
  let isDisposed = false;
  const configSubscribers = [];

  const isEngineEnabled = () => checkDownloadEngineEnabled(liveConfig);

  const onDlConfigEvent = (e) => {
    if (isDisposed) return;
    if (e?.detail && typeof e.detail === "object") {
      liveConfig = { ...liveConfig, ...e.detail };
    }
    for (const fn of configSubscribers) {
      try {
        fn(liveConfig, isEngineEnabled());
      } catch {
        // ignore subscriber errors
      }
    }
  };

  window.addEventListener("bili:dl-config", onDlConfigEvent);
  if (typeof registerDispose === "function") {
    registerDispose(() => {
      isDisposed = true;
      window.removeEventListener("bili:dl-config", onDlConfigEvent);
    });
  }

  const streamCtx = {
    selectedVideo: null,
    selectedAudio: null,
    getEngineOptions: null,
    onStreamSelectionChange: [],
    isEngineEnabled,
    getLiveConfig: () => liveConfig,
    onConfigChange: (fn) => configSubscribers.push(fn),
    isDisposed: () => isDisposed,
  };

  if (isSafeHttpUrl(media?.url)) {
    card.appendChild(buildBilibiliVideoStage(media, extra, options, streamCtx));
    card.appendChild(buildBilibiliDownloadEnginePanel(media, extra, options, streamCtx));
  }

  const episodes = normalizeBilibiliEpisodes(extra);
  if (episodes.length > 1 || Boolean(extra?.collection) || Boolean(extra?.has_more)) {
    card.appendChild(buildBilibiliEpisodeSelector(episodes, extra, options, streamCtx, registerDispose));
  }
}

function buildBilibiliVideoStage(media, extra, options, streamCtx) {
  const platform = "bilibili";
  const grid = document.createElement("div");
  grid.className = "video-stage-grid";

  const playerBox = document.createElement("div");
  playerBox.className = "video-player-box";

  const videoEl = document.createElement("video");
  videoEl.controls = true;
  videoEl.playsInline = true;
  videoEl.preload = "metadata";
  if (isSafeHttpUrl(media.cover)) {
    videoEl.poster = buildProxyUrl(media.cover, { platform, mediaType: "image" });
  }
  videoEl.src = buildProxyUrl(media.url, { platform, mediaType: "video" });
  playerBox.appendChild(videoEl);

  // Build normalized DASH audio track list
  const audioTracks = [];
  const seenAudioUrls = new Set();
  if (Array.isArray(extra.dash_audio)) {
    for (const tr of extra.dash_audio) {
      if (!tr || !isSafeHttpUrl(tr.url) || seenAudioUrls.has(tr.url)) continue;
      seenAudioUrls.add(tr.url);
      audioTracks.push({
        id: Number(tr.id || 0),
        label: formatAudioTrackLabel(tr),
        rawLabel: tr.label || "",
        url: tr.url,
        bandwidth: Number(tr.bandwidth || 0),
        codec: tr.codec || "",
        format: tr.format || "m4s",
      });
    }
  }
  if (audioTracks.length === 0 && extra.stream_mode === "dash" && isSafeHttpUrl(media?.music?.url)) {
    audioTracks.push({
      id: 0,
      label: "默认 DASH 音轨",
      rawLabel: "AAC",
      url: media.music.url,
      bandwidth: 0,
      codec: "aac",
      format: "m4s",
    });
  }

  let selectedAudio = audioTracks[0] || null;
  let dashAudioEl = null;
  let audioFailedForCurrentTrack = false;
  let dashAudioErrorToasted = false;

  if (selectedAudio) {
    dashAudioEl = document.createElement("audio");
    dashAudioEl.preload = "auto";
    dashAudioEl.hidden = true;
    dashAudioEl.src = buildProxyUrl(selectedAudio.url, { platform, mediaType: "audio" });
    // Link both inside DOM and via property on videoEl so disposeMediaWithin(root) always cleans it up
    videoEl._dashAudioEl = dashAudioEl;
    playerBox.appendChild(dashAudioEl);

    const syncAudioClock = (force = false) => {
      if (!dashAudioEl || audioFailedForCurrentTrack || Number.isNaN(videoEl.currentTime)) return;
      if (force || Math.abs((dashAudioEl.currentTime || 0) - videoEl.currentTime) > 0.25) {
        try {
          dashAudioEl.currentTime = videoEl.currentTime;
        } catch {
          // ignore before audio metadata loads
        }
      }
    };

    const tryPlayDashAudio = () => {
      if (!dashAudioEl || audioFailedForCurrentTrack || videoEl.paused) return;
      dashAudioEl.playbackRate = videoEl.playbackRate || 1;
      dashAudioEl.volume = videoEl.volume;
      dashAudioEl.muted = videoEl.muted;
      dashAudioEl.play().catch(() => {});
    };

    videoEl.addEventListener("play", () => {
      syncAudioClock(true);
      tryPlayDashAudio();
    });
    videoEl.addEventListener("pause", () => dashAudioEl.pause());
    videoEl.addEventListener("ended", () => dashAudioEl.pause());
    videoEl.addEventListener("error", () => dashAudioEl.pause());
    videoEl.addEventListener("waiting", () => dashAudioEl.pause());
    videoEl.addEventListener("stalled", () => {
      if (videoEl.readyState < 3) {
        dashAudioEl.pause();
      }
    });
    videoEl.addEventListener("playing", () => {
      syncAudioClock(true);
      tryPlayDashAudio();
    });
    videoEl.addEventListener("canplay", () => {
      if (!videoEl.paused && dashAudioEl.paused) {
        syncAudioClock(true);
        tryPlayDashAudio();
      }
    });
    videoEl.addEventListener("seeking", () => {
      dashAudioEl.pause();
      syncAudioClock(true);
    });
    videoEl.addEventListener("seeked", () => {
      syncAudioClock(true);
      tryPlayDashAudio();
    });
    videoEl.addEventListener("ratechange", () => {
      dashAudioEl.playbackRate = videoEl.playbackRate || 1;
    });
    videoEl.addEventListener("volumechange", () => {
      dashAudioEl.volume = videoEl.volume;
      dashAudioEl.muted = videoEl.muted;
    });
    videoEl.addEventListener("timeupdate", () => {
      if (!videoEl.paused && !videoEl.seeking) {
        syncAudioClock(false);
        if (dashAudioEl.paused && videoEl.readyState >= 3 && dashAudioEl.readyState >= 2) {
          tryPlayDashAudio();
        }
      }
    });

    // Companion DASH audio stall/recovery & one-time error toast
    dashAudioEl.addEventListener("waiting", () => {
      // Wait for audio buffer; will snap back to videoEl.currentTime on canplay/playing
    });
    dashAudioEl.addEventListener("stalled", () => {
      if (videoEl.paused) dashAudioEl.pause();
    });
    dashAudioEl.addEventListener("canplay", () => {
      audioFailedForCurrentTrack = false;
      if (videoEl.paused) {
        dashAudioEl.pause();
      } else {
        syncAudioClock(true);
        if (dashAudioEl.paused && videoEl.readyState >= 3) {
          tryPlayDashAudio();
        }
      }
    });
    dashAudioEl.addEventListener("playing", () => {
      audioFailedForCurrentTrack = false;
      if (videoEl.paused) {
        dashAudioEl.pause();
      } else {
        syncAudioClock(false);
      }
    });
    dashAudioEl.addEventListener("error", () => {
      if (
        streamCtx.isDisposed() ||
        !dashAudioEl.hasAttribute("src") ||
        !dashAudioEl.getAttribute("src")
      ) {
        return;
      }
      audioFailedForCurrentTrack = true;
      try {
        dashAudioEl.pause();
      } catch {
        // ignore
      }
      if (!dashAudioErrorToasted) {
        dashAudioErrorToasted = true;
        showToast("DASH 独立音轨加载失败，可尝试切换音轨或使用高速下载混流", "error");
      }
    });
  }

  const sidePanel = document.createElement("div");
  sidePanel.className = "stream-side-panel";

  // Build deduplicated video stream candidates list (extra.dash_video + video_backup + media.url)
  const streams = [];
  const seenUrls = new Set();
  const dashVideoByUrl = new Map();

  if (Array.isArray(extra.dash_video)) {
    for (const dv of extra.dash_video) {
      if (dv && isSafeHttpUrl(dv.url)) {
        dashVideoByUrl.set(dv.url, dv);
      }
    }
  }

  const pushStream = (item, isPrimary = false) => {
    if (!item || !isSafeHttpUrl(item.url) || seenUrls.has(item.url)) return;
    seenUrls.add(item.url);
    const dv = dashVideoByUrl.get(item.url);
    streams.push({
      url: item.url,
      qn: Number(item.id || dv?.id || 0),
      label: item.label || item.quality || dv?.label || (isPrimary ? media.quality || "默认最高画质" : "备选流"),
      width: item.width || dv?.width || 0,
      height: item.height || dv?.height || 0,
      frameRate: item.frame_rate || dv?.frame_rate || "",
      codec: item.codec || dv?.codec || "",
      format: item.format || dv?.format || "mp4",
      bitRate: item.bit_rate || item.bandwidth || dv?.bandwidth || 0,
      sizeLabel: item.size_label || (isPrimary ? media.size_label : ""),
      isPrimary,
    });
  };

  const primaryBackup = Array.isArray(media.video_backup)
    ? media.video_backup.find((bk) => bk && bk.url === media.url)
    : null;
  const primaryDash = dashVideoByUrl.get(media.url);
  pushStream(
    {
      ...primaryDash,
      ...primaryBackup,
      url: media.url,
      label: primaryDash?.label || primaryBackup?.label || media.quality || "主视频直链 (推荐)",
    },
    true
  );
  if (Array.isArray(extra.dash_video)) {
    for (const dv of extra.dash_video) pushStream(dv, false);
  }
  if (Array.isArray(media.video_backup)) {
    for (const bk of media.video_backup) pushStream(bk, false);
  }

  let selectedVideo = streams[0] || {
    url: media.url,
    qn: 0,
    label: media.quality || "",
    codec: "",
    format: "mp4",
  };

  const notifyStreamContext = () => {
    streamCtx.selectedVideo = selectedVideo;
    streamCtx.selectedAudio = selectedAudio;
    for (const fn of streamCtx.onStreamSelectionChange) {
      try {
        fn(selectedVideo, selectedAudio);
      } catch {
        // ignore listener errors
      }
    }
  };
  notifyStreamContext();

  // 1. Primary Action Box (.bili-cta-row + secondary links)
  const dlBox = document.createElement("div");
  dlBox.className = "side-box";

  const dlTitle = document.createElement("h4");
  dlTitle.className = "side-box-title";
  const durStr = formatDuration(media.duration);
  dlTitle.textContent = `无水印下载${durStr ? ` · 时长 ${durStr}` : ""}`;

  const dlActions = document.createElement("div");
  dlActions.className = "download-actions-col";

  const ctaRow = document.createElement("div");
  ctaRow.className = "bili-cta-row";

  const btnQuickEnqueue = document.createElement("button");
  btnQuickEnqueue.type = "button";
  btnQuickEnqueue.className = "btn btn-primary";
  btnQuickEnqueue.textContent = "⚡ 加入高速下载队列";

  const btnProxyDl = document.createElement("a");
  btnProxyDl.className = "btn btn-secondary";
  btnProxyDl.download = "";
  btnProxyDl.textContent = "流式直下 MP4 (代理)";

  ctaRow.append(btnQuickEnqueue, btnProxyDl);

  const disabledNote = document.createElement("span");
  disabledNote.className = "field-help bili-dl-disabled-note";
  disabledNote.textContent = DISABLED_ENGINE_HINT;

  let enqueueBusy = false;
  const syncQuickEnqueueState = () => {
    const enabled = streamCtx.isEngineEnabled();
    btnQuickEnqueue.disabled = enqueueBusy || !enabled;
    btnQuickEnqueue.title = enabled
      ? "使用当前画质/音轨与已保存偏好加入 B 站多线程高速下载队列"
      : DISABLED_ENGINE_HINT;
    disabledNote.hidden = enabled;
  };
  syncQuickEnqueueState();
  streamCtx.onConfigChange(syncQuickEnqueueState);

  btnQuickEnqueue.addEventListener("click", async () => {
    if (!streamCtx.isEngineEnabled()) {
      showToast(DISABLED_ENGINE_HINT, "error");
      return;
    }
    const targetUrl = resolveCanonicalBilibiliUrl(media, extra, options.sourceUrl);
    if (!targetUrl) {
      showToast("缺少有效的 B 站目标链接，无法提交下载任务", "error");
      return;
    }
    const engineOpts =
      typeof streamCtx.getEngineOptions === "function"
        ? streamCtx.getEngineOptions()
        : buildPayloadOptionsFromPrefs(loadPrefsSafe(), streamCtx.getLiveConfig(), streamCtx);

    enqueueBusy = true;
    btnQuickEnqueue.textContent = "正在加入队列...";
    syncQuickEnqueueState();
    try {
      await enqueueBilibiliTask({ url: targetUrl, ...engineOpts }, options);
    } finally {
      enqueueBusy = false;
      btnQuickEnqueue.textContent = "⚡ 加入高速下载队列";
      syncQuickEnqueueState();
    }
  });

  const rowSecondary = document.createElement("div");
  rowSecondary.className = "download-actions-row";

  const btnCopyDirect = document.createElement("button");
  btnCopyDirect.type = "button";
  btnCopyDirect.className = "btn btn-subtle btn-xs";
  btnCopyDirect.style.flex = "1";
  btnCopyDirect.textContent = "复制原始视频直链";
  btnCopyDirect.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(selectedVideo.url);
    showToast(ok ? "已复制当前画质视频直链" : "复制失败", ok ? "success" : "error");
  });
  rowSecondary.appendChild(btnCopyDirect);

  if (isSafeHttpUrl(media.cover)) {
    const btnCoverDl = document.createElement("a");
    btnCoverDl.className = "btn btn-subtle btn-xs";
    btnCoverDl.href = buildProxyUrl(media.cover, {
      platform,
      mediaType: "image",
      filename: buildSanitizedFilename([media.title, extra.bvid, "cover"], "cover"),
      download: true,
    });
    btnCoverDl.download = "";
    btnCoverDl.textContent = "下载高清封面";
    rowSecondary.appendChild(btnCoverDl);
  }

  let audioOnlyLink = null;

  const syncDownloadHrefs = () => {
    const fname = buildBilibiliDownloadFilename(media, extra, selectedVideo.label);
    btnProxyDl.href = buildProxyUrl(selectedVideo.url, {
      platform,
      mediaType: "video",
      audioUrl: selectedAudio?.url || undefined,
      filename: fname,
      download: true,
    });
    btnProxyDl.title = selectedAudio
      ? `通过本地代理实时混流直下有声 MP4 (${selectedVideo.label || "默认"} + ${selectedAudio.label})`
      : `通过本地代理流式直下 MP4 (${selectedVideo.label || "默认"})`;

    if (audioOnlyLink && selectedAudio && isSafeHttpUrl(selectedAudio.url)) {
      audioOnlyLink.href = buildProxyUrl(selectedAudio.url, {
        platform,
        mediaType: "audio",
        filename: buildBilibiliAudioFilename(media, extra, selectedAudio),
        download: true,
      });
      audioOnlyLink.title = `仅流式直下当前所选音轨 (${selectedAudio.label})`;
    }
  };

  dlActions.append(ctaRow, disabledNote, rowSecondary);
  dlBox.append(dlTitle, dlActions);
  sidePanel.appendChild(dlBox);

  // 2. Quality / Video Stream Switcher Box
  if (streams.length > 0) {
    const qBox = document.createElement("div");
    qBox.className = "side-box";
    const qHead = document.createElement("h4");
    qHead.className = "side-box-title";
    qHead.textContent = `视频画质与编码流 (${streams.length})`;

    const qList = document.createElement("div");
    qList.className = "quality-list";

    streams.forEach((st, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `quality-option${idx === 0 ? " is-active" : ""}`;

      const left = document.createElement("div");
      const main = document.createElement("div");
      main.className = "quality-main";
      main.textContent = st.label;

      const subParts = [];
      if (st.width > 0 && st.height > 0) subParts.push(`${st.width}×${st.height}`);
      if (st.frameRate) subParts.push(`${st.frameRate} fps`);
      if (st.codec) subParts.push(st.codec.toUpperCase());
      if (st.bitRate > 0) subParts.push(`${Math.round(st.bitRate / 1000)} kbps`);
      if (st.sizeLabel) subParts.push(st.sizeLabel);

      const sub = document.createElement("div");
      sub.className = "quality-sub";
      sub.textContent = subParts.join(" · ") || st.format.toUpperCase();
      left.append(main, sub);

      const tag = document.createElement("span");
      tag.className = "badge badge-neutral";
      tag.textContent = st.isPrimary ? "主直链" : st.qn > 0 ? `qn=${st.qn}` : `#${idx}`;

      btn.append(left, tag);
      btn.addEventListener("click", () => {
        if (selectedVideo.url === st.url) return;
        selectedVideo = st;
        qList.querySelectorAll(".quality-option").forEach((el) => el.classList.remove("is-active"));
        btn.classList.add("is-active");
        const prevTime = videoEl.currentTime || 0;
        const wasPaused = videoEl.paused;
        if (dashAudioEl) dashAudioEl.pause();
        videoEl.src = buildProxyUrl(st.url, { platform, mediaType: "video" });
        videoEl.addEventListener(
          "loadedmetadata",
          () => {
            if (prevTime > 0 && prevTime < videoEl.duration) {
              videoEl.currentTime = prevTime;
            }
            if (!wasPaused) {
              videoEl.play().catch(() => {});
            }
          },
          { once: true }
        );
        syncDownloadHrefs();
        notifyStreamContext();
      });

      qList.appendChild(btn);
    });

    qBox.append(qHead, qList);

    // Available quality tiers discovery strip (re-fetch unlocked tiers / jump to QR login for locked tiers)
    if (Array.isArray(extra.available_qualities) && extra.available_qualities.length > 0) {
      const loadedQNs = new Set(streams.map((s) => s.qn).filter((n) => n > 0));
      const extraTiers = extra.available_qualities.filter(
        (q) => q && (!q.unlocked || !loadedQNs.has(Number(q.id)))
      );
      if (extraTiers.length > 0) {
        const tierWrap = document.createElement("div");
        tierWrap.className = "bili-avail-qualities";
        const tierLabel = document.createElement("span");
        tierLabel.className = "bili-avail-label";
        tierLabel.textContent = "其他画质档位:";
        tierWrap.appendChild(tierLabel);

        for (const q of extraTiers) {
          if (q.unlocked && typeof options.onReparseWithParams === "function") {
            const pill = document.createElement("button");
            pill.type = "button";
            pill.className = "bili-tier-pill is-unlocked";
            pill.textContent = q.desc || q.label || `qn=${q.id}`;
            pill.title = `点击重新解析获取 ${q.desc || q.label} 画质`;
            pill.addEventListener("click", () => {
              options.onReparseWithParams({ quality: String(q.id) });
            });
            tierWrap.appendChild(pill);
          } else {
            const pill = document.createElement("button");
            pill.type = "button";
            pill.className = "bili-tier-pill is-locked";
            pill.textContent = `🔒 ${q.label || q.desc || `qn=${q.id}`}`;
            pill.title = "需登录 B 站账号或大会员权限解锁，点击前往扫码登录";
            pill.addEventListener("click", () => {
              if (typeof openAuthForPlatform === "function") {
                openAuthForPlatform("bilibili", {
                  autoStartQR: true,
                  returnTab: options?.returnTab || "single",
                  onLoginSuccess: () => options?.onReparseWithParams?.({ quality: String(q.id) }),
                });
              } else if (typeof options?.onNavigateTab === "function") {
                options.onNavigateTab("auth");
              }
            });
            tierWrap.appendChild(pill);
          }
        }
        qBox.appendChild(tierWrap);
      }
    }

    sidePanel.appendChild(qBox);
  }

  // 3. DASH Audio Track Switcher Box + Compact Audio-Only Stream Link (replaces bottom competing <audio>)
  if (audioTracks.length > 0) {
    const aBox = document.createElement("div");
    aBox.className = "side-box";

    const aHead = document.createElement("h4");
    aHead.className = "side-box-title";
    aHead.style.flexWrap = "wrap";
    aHead.style.gap = "6px";

    const aTitleSpan = document.createElement("span");
    aTitleSpan.textContent = `DASH 音轨选择 (${audioTracks.length})`;

    audioOnlyLink = document.createElement("a");
    audioOnlyLink.className = "btn btn-subtle btn-xs";
    audioOnlyLink.download = "";
    audioOnlyLink.textContent = "仅流式下载当前音轨 (.m4a)";

    aHead.append(aTitleSpan, audioOnlyLink);

    const aList = document.createElement("div");
    aList.className = "quality-list bili-audio-list";

    audioTracks.forEach((tr, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `quality-option${idx === 0 ? " is-active" : ""}`;

      const left = document.createElement("div");
      const main = document.createElement("div");
      main.className = "quality-main";
      main.textContent = tr.label;

      const subParts = [];
      if (tr.codec) subParts.push(tr.codec.toUpperCase());
      if (tr.bandwidth > 0) subParts.push(`${Math.round(tr.bandwidth / 1000)} kbps`);
      if (tr.format) subParts.push(tr.format.toUpperCase());

      const sub = document.createElement("div");
      sub.className = "quality-sub";
      sub.textContent = subParts.join(" · ") || "DASH Audio";
      left.append(main, sub);

      const tag = document.createElement("span");
      tag.className = `badge ${tr.id === 30250 || tr.id === 30251 ? "badge-bili" : "badge-neutral"}`;
      tag.textContent = tr.id > 0 ? `#${tr.id}` : "默认";

      btn.append(left, tag);
      btn.addEventListener("click", () => {
        if (selectedAudio && selectedAudio.url === tr.url) return;
        selectedAudio = tr;
        audioFailedForCurrentTrack = false;
        aList.querySelectorAll(".quality-option").forEach((el) => el.classList.remove("is-active"));
        btn.classList.add("is-active");

        if (dashAudioEl) {
          const prevTime = videoEl.currentTime || 0;
          const wasPlaying = !videoEl.paused;
          dashAudioEl.pause();
          dashAudioEl.src = buildProxyUrl(tr.url, { platform, mediaType: "audio" });
          dashAudioEl.addEventListener(
            "loadedmetadata",
            () => {
              audioFailedForCurrentTrack = false;
              dashAudioErrorToasted = false;
              try {
                if (prevTime > 0) dashAudioEl.currentTime = prevTime;
              } catch {
                // ignore
              }
              dashAudioEl.playbackRate = videoEl.playbackRate || 1;
              dashAudioEl.volume = videoEl.volume;
              dashAudioEl.muted = videoEl.muted;
              if (wasPlaying && !videoEl.paused) {
                dashAudioEl.play().catch(() => {});
              }
            },
            { once: true }
          );
          dashAudioEl.load();
        }

        syncDownloadHrefs();
        notifyStreamContext();
        showToast(`已切换音轨：${tr.label}`, "info");
      });

      aList.appendChild(btn);
    });

    aBox.append(aHead, aList);
    sidePanel.appendChild(aBox);
  }

  syncDownloadHrefs();
  grid.append(playerBox, sidePanel);
  return grid;
}

export function buildBilibiliDownloadEnginePanel(media, extra, options, streamCtx) {
  let cfg = streamCtx?.getLiveConfig?.() || options.biliDownloadConfig || {};
  const savedPrefs = loadPrefsSafe();

  const details = document.createElement("details");
  details.className = "bili-dl-panel";
  details.open = false; // Default collapsed to avoid 12-field clutter on every result card

  const summary = document.createElement("summary");
  summary.className = "bili-dl-panel-summary";

  const summaryLeft = document.createElement("div");
  summaryLeft.className = "bili-dl-summary-left";
  const titleSpan = document.createElement("strong");
  titleSpan.textContent = "⚙️ 高级下载参数与附属资源";
  const streamSummary = document.createElement("span");
  streamSummary.className = "bili-dl-stream-summary";
  summaryLeft.append(titleSpan, streamSummary);

  const summaryRight = document.createElement("span");
  summaryRight.className = "bili-dl-summary-hint";
  summaryRight.textContent = "展开配置";

  details.addEventListener("toggle", () => {
    summaryRight.textContent = details.open ? "收起配置" : "展开配置";
  });

  summary.append(summaryLeft, summaryRight);
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "bili-dl-panel-body";

  const makeField = (labelText, controlEl, hintText = "") => {
    const wrap = document.createElement("div");
    wrap.className = "form-field";
    const lbl = document.createElement("label");
    lbl.textContent = labelText;
    wrap.append(lbl, controlEl);
    if (hintText) {
      const h = document.createElement("span");
      h.className = "field-help";
      h.textContent = hintText;
      wrap.appendChild(h);
    }
    return wrap;
  };

  const makeSelect = (pairs, defaultVal) => {
    const sel = document.createElement("select");
    sel.className = "select-input select-sm";
    let matched = false;
    for (const [val, text] of pairs) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      if (val === defaultVal) {
        opt.selected = true;
        matched = true;
      }
      sel.appendChild(opt);
    }
    if (!matched && sel.options.length > 0) {
      sel.options[0].selected = true;
    }
    return sel;
  };

  const modeSelect = makeSelect(
    [
      ["video_audio", "音视频合并 (推荐)"],
      ["video_only", "仅视频 (无声)"],
      ["audio_only", "仅音频"],
    ],
    savedPrefs.mode || "video_audio"
  );

  const containerSelect = makeSelect(
    [
      ["mp4", "MP4 (通用兼容)"],
      ["mkv", "MKV (多轨/章节友好)"],
    ],
    savedPrefs.container || "mp4"
  );

  const audioFormatSelect = makeSelect(
    [
      ["original", "原音轨 (无损直出)"],
      ["mp3", "转码 MP3 (需 FFmpeg)"],
    ],
    savedPrefs.audio_format || "original"
  );

  let maxThreads = Number(cfg.max_threads) || 10;
  const initialThreads =
    Number(savedPrefs.threads) > 0
      ? Math.min(maxThreads, Math.max(1, Number(savedPrefs.threads)))
      : Number(cfg.default_threads) || 4;

  const threadsFieldLabel = document.createElement("label");
  threadsFieldLabel.textContent = `并发线程 (1-${maxThreads})`;
  const threadsInput = document.createElement("input");
  threadsInput.type = "number";
  threadsInput.className = "text-input";
  threadsInput.min = "1";
  threadsInput.max = String(maxThreads);
  threadsInput.value = String(initialThreads);
  const threadsWrap = document.createElement("div");
  threadsWrap.className = "form-field";
  threadsWrap.append(threadsFieldLabel, threadsInput);

  const initialSpeed =
    Number.isFinite(Number(savedPrefs.speed_limit_kb)) && Number(savedPrefs.speed_limit_kb) >= 0
      ? Number(savedPrefs.speed_limit_kb)
      : Number(cfg.speed_limit_kb) || 0;
  const speedLimitInput = document.createElement("input");
  speedLimitInput.type = "number";
  speedLimitInput.className = "text-input";
  speedLimitInput.min = "0";
  speedLimitInput.step = "100";
  speedLimitInput.value = String(initialSpeed);
  speedLimitInput.placeholder = "0 表示不限速";

  const templateInput = document.createElement("input");
  templateInput.type = "text";
  templateInput.className = "text-input";
  templateInput.value = String(savedPrefs.filename_template || "");
  templateInput.placeholder = cfg.default_filename_template || "{title}<_P{page}_{part}>_{bvid}_{quality}";

  const controlsGrid = document.createElement("div");
  controlsGrid.className = "bili-dl-grid";
  controlsGrid.append(
    makeField("下载模式", modeSelect),
    makeField("封装容器", containerSelect),
    makeField("音频格式", audioFormatSelect),
    threadsWrap,
    makeField("限速 (KB/s, 0不限)", speedLimitInput)
  );

  const templateRow = document.createElement("div");
  templateRow.className = "bili-dl-template-row";
  templateRow.appendChild(
    makeField(
      "文件名模板",
      templateInput,
      "支持变量: {title} {part} {page} {bvid} {quality} {codec} {author}，可选段 <...>"
    )
  );

  const cdnLabel = document.createElement("label");
  cdnLabel.className = "switch-field bili-cdn-switch";
  const cdnSwitch = document.createElement("input");
  cdnSwitch.type = "checkbox";
  cdnSwitch.className = "switch";
  cdnSwitch.checked =
    typeof savedPrefs.cdn_mirror_fallback === "boolean"
      ? savedPrefs.cdn_mirror_fallback
      : cfg.cdn_mirror_fallback !== false;
  const cdnText = document.createElement("span");
  cdnText.className = "switch-text";
  const cdnTitle = document.createElement("span");
  cdnTitle.className = "switch-title";
  cdnTitle.textContent = "CDN 镜像自动回退";
  const cdnDesc = document.createElement("span");
  cdnDesc.className = "switch-desc";
  cdnDesc.textContent = "遇限速节点自动切换可用镜像源";
  cdnText.append(cdnTitle, cdnDesc);
  cdnLabel.append(cdnSwitch, cdnText);
  templateRow.appendChild(cdnLabel);

  // Extra Assets Checkboxes
  const extrasSection = document.createElement("div");
  extrasSection.className = "bili-dl-extras";
  const extrasHeading = document.createElement("div");
  extrasHeading.className = "bili-dl-extras-title";
  extrasHeading.textContent = "附加资源打包（随下载任务一并拉取保存）";

  const extrasGrid = document.createElement("div");
  extrasGrid.className = "bili-dl-extras-grid";

  const makeExtraCheck = (text, defaultChecked = false, selectPairs = null, defaultFmt = "") => {
    const group = document.createElement("div");
    group.className = "bili-extra-item";
    const lbl = document.createElement("label");
    lbl.className = "checkbox-pill bili-extra-pill";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(defaultChecked);
    const sp = document.createElement("span");
    sp.textContent = text;
    lbl.append(cb, sp);
    group.appendChild(lbl);

    let sel = null;
    if (selectPairs) {
      sel = makeSelect(selectPairs, defaultFmt);
      sel.className = "select-input select-sm bili-extra-fmt";
      sel.disabled = !cb.checked;
      cb.addEventListener("change", () => {
        sel.disabled = !cb.checked;
      });
      group.appendChild(sel);
    }
    extrasGrid.appendChild(group);
    return { cb, sel };
  };

  const exPrefs = savedPrefs.extras || {};
  const exCover = makeExtraCheck("封面图", exPrefs.cover);
  const exEmbedCover = makeExtraCheck("内嵌封面", exPrefs.embed_cover);
  const exSubtitles = makeExtraCheck(
    "字幕",
    exPrefs.subtitles,
    [
      ["srt", "SRT"],
      ["ass", "ASS"],
      ["json", "JSON"],
    ],
    exPrefs.subtitle_format || "srt"
  );
  const exDanmaku = makeExtraCheck(
    "弹幕",
    exPrefs.danmaku,
    [
      ["xml", "XML"],
      ["ass", "ASS"],
    ],
    exPrefs.danmaku_format || "xml"
  );
  const exChapters = makeExtraCheck("章节", exPrefs.chapters);
  const exMetadata = makeExtraCheck(
    "元数据",
    exPrefs.metadata,
    [
      ["nfo", "NFO"],
      ["json", "JSON"],
    ],
    exPrefs.metadata_format || "nfo"
  );

  extrasSection.append(extrasHeading, extrasGrid);

  // Single Action Button inside Advanced Drawer (no duplicate stream proxy button)
  const actionsBar = document.createElement("div");
  actionsBar.className = "bili-dl-actions";

  const btnSubmitEngine = document.createElement("button");
  btnSubmitEngine.type = "button";
  btnSubmitEngine.className = "btn btn-primary";
  btnSubmitEngine.textContent = "按当前高级参数加入下载队列";
  actionsBar.appendChild(btnSubmitEngine);

  const readCurrentPrefsSnapshot = () => {
    const tVal = parseInt(threadsInput.value, 10);
    const threads =
      Number.isFinite(tVal) && tVal >= 1 ? Math.min(maxThreads, Math.max(1, tVal)) : 0;
    const sVal = parseInt(speedLimitInput.value, 10);
    const speedLimit = Number.isFinite(sVal) && sVal >= 0 ? sVal : 0;
    return {
      mode: modeSelect.value || "video_audio",
      container: containerSelect.value || "mp4",
      audio_format: audioFormatSelect.value || "original",
      threads,
      speed_limit_kb: speedLimit,
      filename_template: templateInput.value.trim(),
      cdn_mirror_fallback: cdnSwitch.checked,
      extras: {
        cover: exCover.cb.checked,
        embed_cover: exEmbedCover.cb.checked,
        subtitles: exSubtitles.cb.checked,
        subtitle_format: exSubtitles.sel?.value || "srt",
        danmaku: exDanmaku.cb.checked,
        danmaku_format: exDanmaku.sel?.value || "xml",
        chapters: exChapters.cb.checked,
        metadata: exMetadata.cb.checked,
        metadata_format: exMetadata.sel?.value || "nfo",
      },
    };
  };

  const collectEngineOptions = () =>
    buildPayloadOptionsFromPrefs(readCurrentPrefsSnapshot(), cfg, streamCtx);

  if (streamCtx) {
    streamCtx.getEngineOptions = collectEngineOptions;
  }

  const syncSummary = () => {
    const snap = readCurrentPrefsSnapshot();
    const sv = streamCtx?.selectedVideo;
    const mode = snap.mode;
    containerSelect.disabled = mode === "audio_only";

    const fmtPart =
      mode === "audio_only"
        ? snap.audio_format === "mp3"
          ? "MP3"
          : "原音轨"
        : snap.container.toUpperCase();
    const modePart = MODE_SHORT_LABELS[mode] || "音画合并";

    const pillParts = [fmtPart, modePart];
    if (sv?.label) pillParts.push(sv.label);
    if (snap.threads > 0) pillParts.push(`${snap.threads} 线程`);

    const enabledExtras = [
      snap.extras.cover && "封面",
      snap.extras.embed_cover && "内封",
      snap.extras.subtitles && "字幕",
      snap.extras.danmaku && "弹幕",
      snap.extras.chapters && "章节",
      snap.extras.metadata && "元数据",
    ].filter(Boolean);
    if (enabledExtras.length > 0) {
      pillParts.push(
        enabledExtras.length <= 2
          ? `含${enabledExtras.join("/")}`
          : `附属×${enabledExtras.length}`
      );
    }

    streamSummary.textContent = pillParts.join(" · ");
  };

  const handleFieldChange = () => {
    savePrefsSafe(readCurrentPrefsSnapshot());
    syncSummary();
  };

  [
    modeSelect,
    containerSelect,
    audioFormatSelect,
    threadsInput,
    speedLimitInput,
    templateInput,
    cdnSwitch,
    exCover.cb,
    exEmbedCover.cb,
    exSubtitles.cb,
    exSubtitles.sel,
    exDanmaku.cb,
    exDanmaku.sel,
    exChapters.cb,
    exMetadata.cb,
    exMetadata.sel,
  ].forEach((el) => {
    el?.addEventListener("change", handleFieldChange);
  });

  if (streamCtx) {
    streamCtx.onStreamSelectionChange.push(syncSummary);
  }
  syncSummary();

  let submitBusy = false;
  const syncSubmitState = () => {
    const enabled = streamCtx ? streamCtx.isEngineEnabled() : checkDownloadEngineEnabled(cfg);
    btnSubmitEngine.disabled = submitBusy || !enabled;
    btnSubmitEngine.title = enabled ? "" : DISABLED_ENGINE_HINT;
  };
  syncSubmitState();

  streamCtx?.onConfigChange?.((nextCfg) => {
    cfg = nextCfg || cfg;
    maxThreads = Number(cfg.max_threads) || 10;
    threadsInput.max = String(maxThreads);
    threadsFieldLabel.textContent = `并发线程 (1-${maxThreads})`;
    if (cfg.default_filename_template) {
      templateInput.placeholder = cfg.default_filename_template;
    }
    const latestSaved = loadPrefsSafe();
    if (!(Number(latestSaved.threads) > 0) && Number(cfg.default_threads) > 0) {
      threadsInput.value = String(cfg.default_threads);
    }
    syncSubmitState();
    syncSummary();
  });

  btnSubmitEngine.addEventListener("click", async () => {
    if (streamCtx && !streamCtx.isEngineEnabled()) {
      showToast(DISABLED_ENGINE_HINT, "error");
      return;
    }
    const targetUrl = resolveCanonicalBilibiliUrl(media, extra, options.sourceUrl);
    if (!targetUrl) {
      showToast("缺少有效的 B 站目标链接，无法提交下载任务", "error");
      return;
    }
    const payload = {
      url: targetUrl,
      ...collectEngineOptions(),
    };
    submitBusy = true;
    syncSubmitState();
    try {
      await enqueueBilibiliTask(payload, options);
    } finally {
      submitBusy = false;
      syncSubmitState();
    }
  });

  body.append(controlsGrid, templateRow, extrasSection, actionsBar);
  details.appendChild(body);
  return details;
}

function resolveCollectionPaginationTarget(extra, sourceUrl) {
  const col = extra?.collection && typeof extra.collection === "object" ? extra.collection : null;
  const ct = String(col?.content_type || extra?.content_type || "").toLowerCase();
  const colId = String(col?.id || "").trim();
  const authorId = String(col?.author_id || "").trim();

  if (ct === "favlist" && colId) {
    return { url: `https://www.bilibili.com/list/ml${colId}` };
  }
  if ((ct === "season" || ct === "series") && authorId && colId) {
    return { url: `https://space.bilibili.com/${authorId}/lists/${colId}?type=${ct}` };
  }
  if (ct === "space" && (colId || authorId)) {
    return { url: `https://space.bilibili.com/${colId || authorId}` };
  }
  const raw = String(sourceUrl || "").trim();
  if (!raw) return null;
  if (isBareBilibiliId(raw)) {
    return { url: raw, id: raw };
  }
  return { url: raw };
}

function getEpisodeIdentityKeys(ep) {
  const keys = [];
  if (ep?.url && typeof ep.url === "string" && ep.url.trim()) {
    keys.push(`url:${ep.url.trim()}`);
  }
  if (ep?.bvid) {
    const p = Number(ep.page) > 0 ? Number(ep.page) : 1;
    keys.push(`bv:${String(ep.bvid).toLowerCase()}:p${p}`);
  }
  if (ep?.epId) {
    keys.push(`ep:${String(ep.epId)}`);
  }
  return keys;
}

export function buildBilibiliEpisodeSelector(
  initialEpisodes,
  extra,
  options = {},
  streamCtx = null,
  registerDispose = null
) {
  const episodes = initialEpisodes.map((ep, i) => ({ ...ep, index: ep.index || i + 1 }));
  const seenKeys = new Set();
  for (const ep of episodes) {
    for (const k of getEpisodeIdentityKeys(ep)) seenKeys.add(k);
  }

  const col = extra?.collection && typeof extra.collection === "object" ? extra.collection : null;
  let currentPage = Math.max(1, Number(col?.page) || 1);
  const pageSize = Math.max(1, Math.min(40, Number(col?.page_size) || 20));
  let totalCount = Math.max(
    episodes.length,
    Number(col?.total) || Number(extra?.total_episodes) || episodes.length
  );
  const hasExplicitMoreFlag =
    col && typeof col.has_more === "boolean"
      ? col.has_more
      : typeof extra?.has_more === "boolean"
        ? extra.has_more
        : null;
  let hasMore =
    hasExplicitMoreFlag !== null ? hasExplicitMoreFlag : Boolean(col) && episodes.length < totalCount;
  const showPaginationBar = hasMore || (Boolean(col) && (currentPage > 1 || totalCount > episodes.length));

  const section = document.createElement("section");
  section.className = "bili-episodes-section";

  const head = document.createElement("div");
  head.className = "bili-episodes-head";

  const titleWrap = document.createElement("div");
  titleWrap.className = "bili-episodes-title-wrap";

  const title = document.createElement("strong");
  const colTitle = col?.title || extra?.series_title || extra?.season?.title || "";
  title.textContent = colTitle ? `分集 / 合集选集 · 《${colTitle}》` : "分集 / 合集选集";

  const countBadge = document.createElement("span");
  countBadge.className = "badge badge-neutral";
  const updateCountBadge = () => {
    countBadge.textContent =
      hasMore || totalCount > episodes.length
        ? `当前 ${episodes.length} / 共 ${totalCount} 项`
        : `共 ${episodes.length} 项`;
  };
  updateCountBadge();

  titleWrap.append(title, countBadge);

  const controls = document.createElement("div");
  controls.className = "bili-episodes-controls";

  const selectedIndices = new Set();

  const btnSelectAll = document.createElement("button");
  btnSelectAll.type = "button";
  btnSelectAll.className = "btn btn-subtle btn-xs";
  btnSelectAll.textContent = "全选";

  const btnInvert = document.createElement("button");
  btnInvert.type = "button";
  btnInvert.className = "btn btn-subtle btn-xs";
  btnInvert.textContent = "反选";

  const btnClear = document.createElement("button");
  btnClear.type = "button";
  btnClear.className = "btn btn-ghost btn-xs";
  btnClear.textContent = "清空";

  const selCountSpan = document.createElement("span");
  selCountSpan.className = "bili-ep-sel-count";
  selCountSpan.textContent = "已选 0 项";

  const btnBatchSubmit = document.createElement("button");
  btnBatchSubmit.type = "button";
  btnBatchSubmit.className = "btn btn-primary btn-xs";
  btnBatchSubmit.disabled = true;
  btnBatchSubmit.textContent = "批量提交高速下载";

  controls.append(btnSelectAll, btnInvert, btnClear, selCountSpan, btnBatchSubmit);
  head.append(titleWrap, controls);
  section.appendChild(head);

  let searchQuery = "";
  if (episodes.length > 12 || totalCount > 12 || showPaginationBar) {
    const filterInput = document.createElement("input");
    filterInput.type = "search";
    filterInput.className = "text-input bili-ep-search";
    filterInput.placeholder = "筛选分集标题、分区或 BV 号...";
    filterInput.addEventListener("input", () => {
      searchQuery = filterInput.value.trim().toLowerCase();
      renderList();
    });
    section.appendChild(filterInput);
  }

  const listEl = document.createElement("div");
  listEl.className = "bili-episodes-grid";
  section.appendChild(listEl);

  const currentEpId = String(extra?.ep_id || "");
  const currentBvid = String(extra?.bvid || "");
  const currentVideoPage = Number(extra?.page || 1);

  const isCurrentEpisode = (ep) => {
    if (currentEpId && ep.epId) return String(ep.epId) === currentEpId;
    if (currentBvid && ep.bvid) {
      if (ep.bvid !== currentBvid) return false;
      if (ep.page > 0) return ep.page === currentVideoPage;
      return true;
    }
    return !col && ep.page > 0 && ep.page === currentVideoPage;
  };

  const matchesSearch = (ep) => {
    if (!searchQuery) return true;
    const hay = `${ep.title} ${ep.part} ${ep.section} ${ep.bvid} ${ep.epId} ${ep.author}`.toLowerCase();
    return hay.includes(searchQuery);
  };

  const getVisibleIndices = () => {
    const out = [];
    episodes.forEach((ep, idx) => {
      if (matchesSearch(ep)) out.push(idx);
    });
    return out;
  };

  let batchBusy = false;
  const syncSelectionSummary = () => {
    const count = selectedIndices.size;
    const engineEnabled = streamCtx
      ? streamCtx.isEngineEnabled()
      : checkDownloadEngineEnabled(options.biliDownloadConfig);
    selCountSpan.textContent = `已选 ${count} 项`;
    btnBatchSubmit.disabled = batchBusy || count === 0 || !engineEnabled;
    btnBatchSubmit.title = engineEnabled ? "" : DISABLED_BATCH_HINT;
    btnBatchSubmit.textContent = count > 0 ? `批量提交高速下载 (${count})` : "批量提交高速下载";
  };
  syncSelectionSummary();
  streamCtx?.onConfigChange?.(syncSelectionSummary);

  const createEpisodeRow = (ep, idx) => {
    const active = isCurrentEpisode(ep);
    const checked = selectedIndices.has(idx);

    const item = document.createElement("div");
    item.className = `bili-ep-item${active ? " is-active" : ""}${checked ? " is-checked" : ""}`;

    const cbWrap = document.createElement("label");
    cbWrap.className = "bili-ep-check";
    cbWrap.title = "勾选以批量高速下载";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = checked;
    cb.addEventListener("change", () => {
      if (cb.checked) selectedIndices.add(idx);
      else selectedIndices.delete(idx);
      item.classList.toggle("is-checked", cb.checked);
      syncSelectionSummary();
    });
    cbWrap.appendChild(cb);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bili-ep-main";

    const isMultiP = Boolean(!col && ep.part && ep.bvid && ep.bvid === currentBvid && ep.page > 0);
    const displayTitle = isMultiP
      ? `P${ep.page} ${ep.part}`
      : ep.title || ep.part || `第 ${ep.index} 集`;

    const topLine = document.createElement("div");
    topLine.className = "bili-ep-title";
    topLine.textContent = displayTitle;
    topLine.title = displayTitle;

    const metaLine = document.createElement("div");
    metaLine.className = "bili-ep-meta";
    const metaParts = [];
    if (!isMultiP) metaParts.push(`#${ep.index}`);
    if (ep.section) metaParts.push(ep.section);
    if (ep.durationFormat && ep.durationFormat !== "00:00:00") metaParts.push(ep.durationFormat);
    if (ep.bvid && (Boolean(col) || ep.bvid !== currentBvid)) metaParts.push(ep.bvid);
    metaLine.textContent = metaParts.join(" · ");

    btn.append(topLine, metaLine);

    if (ep.badge) {
      const epBadge = document.createElement("span");
      epBadge.className = "badge badge-warn bili-ep-badge";
      epBadge.textContent = ep.badge;
      btn.appendChild(epBadge);
    }

    btn.addEventListener("click", () => {
      if (typeof options.onReparseWithParams !== "function") return;
      if (isMultiP) {
        options.onReparseWithParams({ p: String(ep.page) });
      } else if (ep.url) {
        options.onReparseWithParams({ url: ep.url });
      } else if (ep.page > 0) {
        options.onReparseWithParams({ p: String(ep.page) });
      }
    });

    item.append(cbWrap, btn);
    return item;
  };

  const renderList = () => {
    listEl.replaceChildren();
    const visible = getVisibleIndices();
    if (visible.length === 0) {
      const empty = document.createElement("p");
      empty.className = "bili-ep-empty";
      empty.textContent = "未找到匹配的分集条目";
      listEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const idx of visible) {
      frag.appendChild(createEpisodeRow(episodes[idx], idx));
    }
    listEl.appendChild(frag);
  };

  // Append newly paginated rows in-place without resetting scroll position, checkboxes, filter, or <video>
  const appendNewEpisodeRowsInPlace = (startIdx) => {
    const newMatches = [];
    for (let idx = startIdx; idx < episodes.length; idx++) {
      if (matchesSearch(episodes[idx])) {
        newMatches.push(idx);
      }
    }
    if (newMatches.length === 0) return;
    const emptyPlaceholder = listEl.querySelector(".bili-ep-empty");
    if (emptyPlaceholder) {
      emptyPlaceholder.remove();
    }
    const frag = document.createDocumentFragment();
    for (const idx of newMatches) {
      frag.appendChild(createEpisodeRow(episodes[idx], idx));
    }
    listEl.appendChild(frag);
  };

  btnSelectAll.addEventListener("click", () => {
    for (const idx of getVisibleIndices()) {
      selectedIndices.add(idx);
    }
    syncSelectionSummary();
    renderList();
  });

  btnInvert.addEventListener("click", () => {
    for (const idx of getVisibleIndices()) {
      if (selectedIndices.has(idx)) selectedIndices.delete(idx);
      else selectedIndices.add(idx);
    }
    syncSelectionSummary();
    renderList();
  });

  btnClear.addEventListener("click", () => {
    selectedIndices.clear();
    syncSelectionSummary();
    renderList();
  });

  btnBatchSubmit.addEventListener("click", async () => {
    const engineEnabled = streamCtx
      ? streamCtx.isEngineEnabled()
      : checkDownloadEngineEnabled(options.biliDownloadConfig);
    if (!engineEnabled) {
      showToast(DISABLED_BATCH_HINT, "error");
      return;
    }

    const urls = [...selectedIndices]
      .sort((a, b) => a - b)
      .map((idx) => episodes[idx]?.url)
      .filter((u) => typeof u === "string" && u.trim() !== "");

    if (urls.length === 0) {
      showToast("所选分集缺少可下载的链接地址", "error");
      return;
    }

    const baseOpts =
      typeof streamCtx?.getEngineOptions === "function"
        ? streamCtx.getEngineOptions()
        : buildPayloadOptionsFromPrefs(
            loadPrefsSafe(),
            streamCtx?.getLiveConfig?.() || options.biliDownloadConfig,
            streamCtx
          );

    batchBusy = true;
    syncSelectionSummary();
    try {
      await enqueueBilibiliTask({ ...baseOpts, urls }, options);
    } finally {
      batchBusy = false;
      syncSelectionSummary();
    }
  });

  renderList();

  // In-Place Multi-Page Collection Pagination Footer (.bili-ep-pagination)
  if (showPaginationBar) {
    const pageBar = document.createElement("div");
    pageBar.className = "bili-ep-pagination";

    const pageInfo = document.createElement("span");
    pageInfo.className = "bili-ep-page-info";

    const pageActions = document.createElement("div");
    pageActions.className = "bili-ep-page-actions download-actions-row";

    const btnLoadNext = document.createElement("button");
    btnLoadNext.type = "button";
    btnLoadNext.className = "btn btn-secondary btn-xs";
    btnLoadNext.textContent = "加载下一页";

    const btnLoadAll = document.createElement("button");
    btnLoadAll.type = "button";
    btnLoadAll.className = "btn btn-subtle btn-xs";
    btnLoadAll.textContent = "加载全部剩余";

    pageActions.append(btnLoadNext, btnLoadAll);
    pageBar.append(pageInfo, pageActions);
    section.appendChild(pageBar);

    let isFetchingSingle = false;
    let isLoadingAll = false;
    let stopLoadAllRequested = false;
    let activeAbortCtrl = null;

    if (typeof registerDispose === "function") {
      registerDispose(() => {
        stopLoadAllRequested = true;
        if (activeAbortCtrl) {
          try {
            activeAbortCtrl.abort();
          } catch {
            // ignore
          }
          activeAbortCtrl = null;
        }
      });
    }

    const getRemainingEstimatedPages = () => {
      const remItems = Math.max(0, totalCount - episodes.length);
      if (remItems <= 0) return hasMore ? 1 : 0;
      return Math.ceil(remItems / pageSize);
    };

    const syncPaginationUI = () => {
      updateCountBadge();
      const dispTotal = Math.max(episodes.length, totalCount);
      pageInfo.textContent = hasMore
        ? `已加载 ${episodes.length} / 共 ${dispTotal} 项（第 ${currentPage} 页）`
        : `已加载全部 ${episodes.length} 项（共 ${currentPage} 页）`;

      btnLoadNext.hidden = !hasMore;
      btnLoadNext.disabled = isFetchingSingle || isLoadingAll || !hasMore;
      btnLoadNext.textContent = isFetchingSingle
        ? `加载第 ${currentPage + 1} 页...`
        : "加载下一页";

      const remPages = getRemainingEstimatedPages();
      if (isLoadingAll) {
        btnLoadAll.hidden = false;
        btnLoadAll.disabled = false;
        btnLoadAll.textContent = "停止加载";
        btnLoadAll.classList.add("btn-danger-ghost");
        btnLoadAll.classList.remove("btn-subtle");
      } else {
        btnLoadAll.hidden = !hasMore || remPages <= 1;
        btnLoadAll.disabled = isFetchingSingle || !hasMore;
        btnLoadAll.textContent = "加载全部剩余";
        btnLoadAll.classList.remove("btn-danger-ghost");
        btnLoadAll.classList.add("btn-subtle");
      }
    };

    const fetchNextCollectionPage = async (signal) => {
      const targetBody = resolveCollectionPaginationTarget(extra, options.sourceUrl);
      if (!targetBody) {
        showToast("无法识别当前合集的原始链接，无法继续翻页", "error");
        return { ok: false, added: 0 };
      }

      const nextPage = currentPage + 1;
      const res = await apiRequest("/api/v1/parse/bilibili", {
        method: "POST",
        body: {
          ...targetBody,
          pn: String(nextPage),
          ps: String(pageSize),
        },
        signal,
      });

      if (!res.ok) {
        showToast(res.msg || `加载第 ${nextPage} 页分集失败`, "error");
        return { ok: false, added: 0 };
      }

      const nextMedia = res.data && !Array.isArray(res.data) ? res.data : {};
      const nextExtra =
        nextMedia.extra && typeof nextMedia.extra === "object" ? nextMedia.extra : {};
      const nextCol =
        nextExtra.collection && typeof nextExtra.collection === "object"
          ? nextExtra.collection
          : null;
      const incoming = normalizeBilibiliEpisodes(nextExtra);

      const startIdx = episodes.length;
      let added = 0;
      for (const ep of incoming) {
        const idKeys = getEpisodeIdentityKeys(ep);
        if (idKeys.length > 0 && idKeys.some((k) => seenKeys.has(k))) {
          continue;
        }
        for (const k of idKeys) seenKeys.add(k);
        episodes.push({
          ...ep,
          index: episodes.length + 1,
        });
        added++;
      }

      currentPage = Math.max(nextPage, Number(nextCol?.page) || nextPage);
      const reportedTotal = Number(nextCol?.total) || Number(nextExtra.total_episodes) || 0;
      if (reportedTotal > 0) {
        totalCount = Math.max(episodes.length, reportedTotal);
      } else {
        totalCount = Math.max(totalCount, episodes.length);
      }

      const explicitNextMore =
        nextCol && typeof nextCol.has_more === "boolean"
          ? nextCol.has_more
          : typeof nextExtra.has_more === "boolean"
            ? nextExtra.has_more
            : null;

      if (incoming.length === 0 || explicitNextMore === false) {
        hasMore = false;
        totalCount = episodes.length;
      } else if (explicitNextMore === true) {
        hasMore = true;
      } else {
        hasMore = episodes.length < totalCount && added > 0;
      }

      if (added > 0) {
        appendNewEpisodeRowsInPlace(startIdx);
      }
      syncPaginationUI();
      return { ok: true, added };
    };

    btnLoadNext.addEventListener("click", async () => {
      if (isFetchingSingle || isLoadingAll || !hasMore) return;
      isFetchingSingle = true;
      activeAbortCtrl = new AbortController();
      syncPaginationUI();
      try {
        await fetchNextCollectionPage(activeAbortCtrl.signal);
      } catch (err) {
        if (err?.name !== "AbortError") {
          showToast(err?.message || "翻页请求异常", "error");
        }
      } finally {
        activeAbortCtrl = null;
        isFetchingSingle = false;
        syncPaginationUI();
      }
    });

    btnLoadAll.addEventListener("click", async () => {
      if (isLoadingAll) {
        stopLoadAllRequested = true;
        if (activeAbortCtrl) {
          try {
            activeAbortCtrl.abort();
          } catch {
            // ignore
          }
        }
        return;
      }
      if (isFetchingSingle || !hasMore) return;

      isLoadingAll = true;
      stopLoadAllRequested = false;
      syncPaginationUI();

      let pagesLoaded = 0;
      let itemsAdded = 0;

      try {
        while (
          hasMore &&
          !stopLoadAllRequested &&
          pagesLoaded < MAX_LOAD_ALL_PAGES &&
          itemsAdded < MAX_LOAD_ALL_ITEMS
        ) {
          activeAbortCtrl = new AbortController();
          const result = await fetchNextCollectionPage(activeAbortCtrl.signal);
          if (!result.ok) break;
          pagesLoaded++;
          itemsAdded += result.added;
          if (result.added === 0 && !hasMore) break;
        }

        if (stopLoadAllRequested) {
          showToast(`已停止连续加载（当前共 ${episodes.length} 项）`, "info");
        } else if (!hasMore) {
          showToast(`已加载全部 ${episodes.length} 项合集内容`, "success");
        } else if (pagesLoaded >= MAX_LOAD_ALL_PAGES || itemsAdded >= MAX_LOAD_ALL_ITEMS) {
          showToast(
            `单次已连续加载 ${pagesLoaded} 页（新增 ${itemsAdded} 项），可继续点击加载剩余分集`,
            "info"
          );
        }
      } catch (err) {
        if (err?.name === "AbortError") {
          showToast(`已停止连续加载（当前共 ${episodes.length} 项）`, "info");
        } else {
          showToast(err?.message || "连续加载分集异常", "error");
        }
      } finally {
        activeAbortCtrl = null;
        isLoadingAll = false;
        stopLoadAllRequested = false;
        syncPaginationUI();
      }
    });

    syncPaginationUI();
  }

  return section;
}
