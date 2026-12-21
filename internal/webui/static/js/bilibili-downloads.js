// Dedicated Bilibili multi-threaded download queue controller (/api/v1/bilibili/downloads/*).
// Implements keyed in-place DOM reconciliation (zero flicker / zero focus loss across 1.5s polls),
// bounded-concurrency batch queue operations, persistent Quick Enqueue preferences, and graceful
// read-only disabled mode when BILIBILI_DOWNLOAD_DIR=off.

import {
  buildBilibiliDownloadFileUrl,
  buildProxyUrl,
  createBilibiliDownload,
  deleteBilibiliDownload,
  getBilibiliDownloadConfig,
  isSafeHttpUrl,
  listBilibiliDownloads,
  pauseBilibiliDownload,
  resumeBilibiliDownload,
} from "./api.js";
import {
  formatBytes,
  formatEta,
  formatSpeed,
  getBilibiliContentTypeLabel,
  loadBiliDownloadPrefs,
  saveBiliDownloadPrefs,
  showToast,
} from "./platforms.js";

const ACTIVE_POLL_MS = 1500;
const BACKGROUND_POLL_MS = 4500;
const MAX_BATCH_DOWNLOAD_URLS = 50;
const BATCH_MUTATION_CONCURRENCY = 4;

const ACTIVE_STATUSES = new Set(["queued", "resolving", "downloading", "merging", "assets"]);

const DEFAULT_CONFIG = {
  enabled: true,
  ffmpeg_available: false,
  ffmpeg_version: "",
  mux_mode: "fmp4",
  default_threads: 4,
  max_threads: 10,
  chunk_size_mb: 4,
  max_concurrency: 2,
  merge_concurrency: 1,
  speed_limit_kb: 0,
  default_filename_template: "{title}<_P{page}_{part}>_{bvid}_{quality}",
  cdn_mirror_fallback: true,
};

const ASSET_KIND_LABELS = {
  cover: "封面",
  subtitle: "字幕",
  subtitles: "字幕",
  danmaku: "弹幕",
  chapter: "章节",
  chapters: "章节",
  metadata: "元数据",
  nfo: "NFO",
  json: "JSON",
};

const MODE_LABELS = {
  video_audio: "音视频合并",
  video_only: "仅视频",
  audio_only: "仅音频",
};

// Module-level shared state & active controller bridge for cross-module imports
// (`bilibili-card.js`, `batch-home.js`, `app.js`) without circular dependencies.
let moduleServerConfig = null;
let activeController = null;

/**
 * Reports whether the server-side Bilibili disk download manager is enabled.
 * Defaults to `true` prior to initial `/api/v1/bilibili/downloads/config` probe.
 */
export function isBilibiliDownloadEnabled() {
  return moduleServerConfig ? Boolean(moduleServerConfig.enabled) : true;
}

/**
 * Returns a shallow snapshot of the latest server download engine configuration.
 */
export function getBilibiliDownloadServerConfig() {
  return { ...(moduleServerConfig || DEFAULT_CONFIG) };
}

/**
 * Switches the workspace to the Bilibili High-Speed Downloads queue tab (`downloads`),
 * closing any covering detail modal first so the queue is immediately visible.
 */
export function openBilibiliDownloadsTab() {
  const detailModal = document.getElementById("detailModal");
  if (detailModal && !detailModal.hidden) {
    const closeBtn = detailModal.querySelector('[data-close-modal="detailModal"]');
    if (closeBtn) closeBtn.click();
    else detailModal.hidden = true;
  }

  if (typeof activeController?.onNavigateTab === "function") {
    activeController.onNavigateTab("downloads");
  } else {
    window.dispatchEvent(new CustomEvent("studio:switch-tab", { detail: { tab: "downloads" } }));
  }
}

/**
 * Updates active visibility state of the `downloads` tab for adaptive polling cadence.
 */
export function setBilibiliDownloadsTabActive(active) {
  activeController?.setTabActive(active);
}

/**
 * Submits one or more Bilibili download tasks (chunking >50 URLs automatically).
 * Defaults `options.navigateToTab` to `false`, emitting an actionable toast to open the queue.
 */
export async function submitDownloadTask(payload, options = {}) {
  if (activeController) {
    return activeController.submitDownloadTask(payload, options);
  }
  return executeSubmitDownloadTask(payload, options, null);
}

async function executeSubmitDownloadTask(payload, options = {}, onAfterEnqueue = null) {
  const navigateToTab = options?.navigateToTab === true;

  if (moduleServerConfig && moduleServerConfig.enabled === false) {
    const msg = "服务端已禁用 B 站本地落盘高速下载（BILIBILI_DOWNLOAD_DIR=off），请使用流式直下";
    showToast(msg, "error");
    return { ok: false, code: 500, msg };
  }

  try {
    const batchUrls = Array.isArray(payload?.urls)
      ? payload.urls.filter((u) => typeof u === "string" && u.trim())
      : null;
    const chunks = [];
    if (batchUrls && batchUrls.length > MAX_BATCH_DOWNLOAD_URLS) {
      for (let i = 0; i < batchUrls.length; i += MAX_BATCH_DOWNLOAD_URLS) {
        chunks.push({ ...payload, urls: batchUrls.slice(i, i + MAX_BATCH_DOWNLOAD_URLS) });
      }
    } else {
      chunks.push(payload);
    }

    const created = [];
    let lastRes = null;
    let partialError = "";

    for (let i = 0; i < chunks.length; i++) {
      const res = await createBilibiliDownload(chunks[i]);
      lastRes = res;
      if (!res.ok) {
        partialError = res.msg || "提交 B 站高速下载任务失败";
        break;
      }
      const chunkTasks = Array.isArray(res.data?.tasks)
        ? res.data.tasks
        : res.data?.task
          ? [res.data.task]
          : [];
      created.push(...chunkTasks);
    }

    if (created.length === 0 && partialError) {
      showToast(partialError, "error");
      return lastRes || { ok: false, msg: partialError };
    }

    const toastOpts = !navigateToTab
      ? {
          actionLabel: "查看下载队列 →",
          onAction: () => openBilibiliDownloadsTab(),
        }
      : undefined;

    if (partialError) {
      showToast(
        `已加入 ${created.length} 个高速下载任务，后续批次失败：${partialError}`,
        "error",
        toastOpts
      );
    } else {
      const count = created.length || 1;
      showToast(`已加入 ${count} 个高速下载任务`, "success", toastOpts);
    }

    if (typeof onAfterEnqueue === "function") {
      await onAfterEnqueue();
    }
    if (navigateToTab) {
      openBilibiliDownloadsTab();
    }

    if (partialError) {
      return {
        ...lastRes,
        ok: false,
        partial: true,
        data: { task: created[0] || null, tasks: created },
      };
    }
    return {
      ...lastRes,
      ok: true,
      data: { task: created[0] || null, tasks: created },
    };
  } catch (err) {
    showToast(err.message || "提交高速下载请求异常", "error");
    return { ok: false, msg: err.message || "网络异常" };
  }
}

function setTextIfChanged(el, nextText) {
  if (!el) return;
  const str = String(nextText ?? "");
  if (el.textContent !== str) {
    el.textContent = str;
  }
}

function setClassIfChanged(el, nextClass) {
  if (!el) return;
  if (el.className !== nextClass) {
    el.className = nextClass;
  }
}

function setHiddenIfChanged(el, nextHidden) {
  if (!el) return;
  const bool = Boolean(nextHidden);
  if (el.hidden !== bool) {
    el.hidden = bool;
  }
}

function setDisabledIfChanged(el, nextDisabled) {
  if (!el) return;
  const bool = Boolean(nextDisabled);
  if (el.disabled !== bool) {
    el.disabled = bool;
  }
}

function setAttrIfChanged(el, attr, val) {
  if (!el) return;
  const str = String(val ?? "");
  if (el.getAttribute(attr) !== str) {
    el.setAttribute(attr, str);
  }
}

function createIconSvg(symbolId, extraClass = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", extraClass ? `icon ${extraClass}` : "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

function isActiveStatus(status) {
  return ACTIVE_STATUSES.has(String(status || "").toLowerCase());
}

function formatTaskStatus(status, stage) {
  const st = String(status || "").toLowerCase();
  const sg = String(stage || "").toLowerCase();
  switch (st) {
    case "queued":
      return { text: "排队中", badgeClass: "badge-neutral", active: true };
    case "resolving":
      return { text: "解析流地址", badgeClass: "badge-accent", active: true };
    case "downloading":
      if (sg === "audio") return { text: "下载音频轨", badgeClass: "badge-accent", active: true };
      if (sg === "video") return { text: "下载视频轨", badgeClass: "badge-accent", active: true };
      return { text: "多线程下载中", badgeClass: "badge-accent", active: true };
    case "merging":
      return { text: "混流封装中", badgeClass: "badge-accent", active: true };
    case "assets":
      return { text: "处理附加资源", badgeClass: "badge-accent", active: true };
    case "paused":
      return { text: "已暂停", badgeClass: "badge-warn", active: false };
    case "completed":
      return { text: "已完成", badgeClass: "badge-success", active: false };
    case "failed":
      return { text: "失败", badgeClass: "badge-danger", active: false };
    default:
      return { text: st || "未知", badgeClass: "badge-neutral", active: false };
  }
}

function getAssetKindLabel(kind) {
  const key = String(kind || "").toLowerCase();
  return ASSET_KIND_LABELS[key] || (kind ? String(kind) : "附加文件");
}

function getMuxerLabel(muxer) {
  const m = String(muxer || "").toLowerCase();
  if (m === "ffmpeg") return "FFmpeg";
  if (m === "fmp4") return "纯 Go fMP4";
  if (m === "direct") return "原流直出";
  return muxer ? String(muxer) : "";
}

async function runBoundedBatch(items, concurrency, workerFn, onProgress) {
  const total = items.length;
  let nextIdx = 0;
  let done = 0;
  let okCount = 0;
  let failCount = 0;
  let lastErrMsg = "";

  const workerCount = Math.min(Math.max(1, concurrency), total);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= total) break;
      const item = items[idx];
      try {
        const res = await workerFn(item);
        if (res && res.ok) {
          okCount++;
        } else {
          failCount++;
          if (res?.msg) lastErrMsg = res.msg;
        }
      } catch (err) {
        failCount++;
        if (err?.message) lastErrMsg = err.message;
      } finally {
        done++;
        if (typeof onProgress === "function") {
          onProgress(done, total);
        }
      }
    }
  });

  await Promise.all(workers);
  return { total, okCount, failCount, lastErrMsg };
}

function safeLoadPrefs() {
  try {
    if (typeof loadBiliDownloadPrefs === "function") {
      const prefs = loadBiliDownloadPrefs();
      if (prefs && typeof prefs === "object") return prefs;
    }
  } catch {
    // ignore storage access failure
  }
  return {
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
}

function safeSavePrefs(partial) {
  try {
    if (typeof saveBiliDownloadPrefs === "function") {
      return saveBiliDownloadPrefs(partial);
    }
  } catch {
    // ignore storage quota errors
  }
  return null;
}

export function initBilibiliDownloadsController({ onNavigateTab } = {}) {
  const capabilityBar = document.getElementById("biliDlCapabilityBar");
  const pollStatusEl = document.getElementById("biliDlPollStatus");
  const btnRefresh = document.getElementById("btnBiliDlRefresh");
  const navBadge = document.getElementById("navDownloadsBadge");

  // Quick enqueue form elements
  const quickUrlInput = document.getElementById("biliDlQuickUrl");
  const quickCardEl =
    quickUrlInput?.closest(".bili-dl-quick-card") || document.querySelector(".bili-dl-quick-card");
  const quickHeadEl = quickCardEl?.querySelector(".bili-quick-head") || null;
  const quickQuality = document.getElementById("biliDlQuickQuality");
  const quickCodec = document.getElementById("biliDlQuickCodec");
  const quickMode = document.getElementById("biliDlQuickMode");
  const quickContainer = document.getElementById("biliDlQuickContainer");
  const quickAudioFormat = document.getElementById("biliDlQuickAudioFormat");
  const quickThreads = document.getElementById("biliDlQuickThreads");
  const quickSpeedLimit = document.getElementById("biliDlQuickSpeedLimit");
  const quickTemplate = document.getElementById("biliDlQuickTemplate");
  const quickCdnMirror = document.getElementById("biliDlQuickCdnMirror");
  const quickExtraCover = document.getElementById("biliDlQuickExtraCover");
  const quickExtraEmbedCover = document.getElementById("biliDlQuickExtraEmbedCover");
  const quickExtraSubtitles = document.getElementById("biliDlQuickExtraSubtitles");
  const quickExtraSubFmt = document.getElementById("biliDlQuickExtraSubFmt");
  const quickExtraDanmaku = document.getElementById("biliDlQuickExtraDanmaku");
  const quickExtraDanmakuFmt = document.getElementById("biliDlQuickExtraDanmakuFmt");
  const quickExtraChapters = document.getElementById("biliDlQuickExtraChapters");
  const quickExtraMetadata = document.getElementById("biliDlQuickExtraMetadata");
  const quickExtraMetaFmt = document.getElementById("biliDlQuickExtraMetaFmt");
  const btnQuickPaste = document.getElementById("btnBiliDlQuickPaste");
  const btnQuickClear = document.getElementById("btnBiliDlQuickClear");
  const btnQuickSubmit = document.getElementById("btnBiliDlQuickSubmit");

  // Filter & task list elements
  const filterButtons = Array.from(document.querySelectorAll(".bili-dl-filter-btn[data-status]"));
  const taskListEl = document.getElementById("biliDlTaskList");
  const emptyStateEl = document.getElementById("biliDlEmptyState");

  let serverConfig = { ...DEFAULT_CONFIG };
  let configLoaded = false;
  let configPromise = null;
  let configUnavailableMsg = "";

  let tasks = [];
  let summary = { total: 0, queued: 0, active: 0, paused: 0, completed: 0, failed: 0 };
  let activeFilter = "all";
  let isTabActive = false;
  let pollTimer = null;
  let inFlightRefreshPromise = null;
  let queuedRefreshAfterInFlight = false;
  let queuedRefreshNonSilent = false;

  // Keyed card reconciliation map & preserved transient UI states across 1.5s poll ticks
  const cardMap = new Map();
  const expandedWarnings = new Set();
  const busyTasks = new Set();
  let confirmingDeleteTaskId = "";

  // Batch queue toolbar state
  let confirmingBatchClear = false;
  let batchState = { running: false, kind: "", done: 0, total: 0 };

  // Quick Enqueue collapsible state
  let isQuickCollapsed = false;
  let quickBodyWrap = null;
  let quickToggleBtn = null;
  let quickToggleLabel = null;
  let quickAdvDetails = null;
  let quickAdvSummaryHint = null;
  let quickDisabledOverlay = null;
  let disabledEmptyEl = null;

  function navigateToSingleTab() {
    if (typeof onNavigateTab === "function") {
      onNavigateTab("single");
    } else {
      window.dispatchEvent(new CustomEvent("studio:switch-tab", { detail: { tab: "single" } }));
    }
  }

  function dispatchConfigEvent() {
    window.dispatchEvent(
      new CustomEvent("bili:dl-config", { detail: { ...serverConfig } })
    );
  }

  // ==================== Quick Enqueue Collapsible & Advanced Structure ====================
  function setupQuickEnqueueStructure() {
    if (!quickCardEl) return;

    // 1. Upgrade `<details>` into `.bili-quick-adv` containing container, audio_format, threads,
    // speed_limit_kb, filename_template, cdn_mirror_fallback, and extras.
    quickAdvDetails = quickCardEl.querySelector("details.bili-quick-more");
    if (quickAdvDetails) {
      quickAdvDetails.classList.add("bili-quick-adv");
      quickAdvSummaryHint = quickAdvDetails.querySelector(".summary-hint");
      const advGrid = quickAdvDetails.querySelector(".bili-dl-grid");
      const containerField = quickContainer?.closest(".form-field");
      const audioFmtField = quickAudioFormat?.closest(".form-field");
      if (advGrid) {
        const firstGridChild = advGrid.firstElementChild;
        if (containerField && containerField.parentElement !== advGrid) {
          advGrid.insertBefore(containerField, firstGridChild);
        }
        if (audioFmtField && audioFmtField.parentElement !== advGrid) {
          advGrid.insertBefore(audioFmtField, firstGridChild);
        }
      }
    }

    // 2. Wrap collapsible body controls under `.bili-quick-body` so header toggle & disabled notice remain accessible.
    quickBodyWrap = document.createElement("div");
    quickBodyWrap.id = "biliDlQuickBody";
    quickBodyWrap.className = "bili-quick-body";
    quickBodyWrap.style.display = "flex";
    quickBodyWrap.style.flexDirection = "column";
    quickBodyWrap.style.gap = "12px";

    const toMove = [];
    for (const child of Array.from(quickCardEl.children)) {
      if (child === quickHeadEl) continue;
      toMove.push(child);
    }
    for (const child of toMove) {
      quickBodyWrap.appendChild(child);
    }
    quickCardEl.appendChild(quickBodyWrap);

    // 3. Inject `.bili-quick-toggle-btn` in Quick Enqueue header.
    if (quickHeadEl) {
      quickToggleBtn = document.createElement("button");
      quickToggleBtn.type = "button";
      quickToggleBtn.className = "bili-quick-toggle-btn";
      quickToggleBtn.setAttribute("aria-controls", "biliDlQuickBody");
      quickToggleBtn.setAttribute("aria-expanded", "true");

      quickToggleLabel = document.createElement("span");
      quickToggleLabel.textContent = "收起";
      const caret = createIconSvg("i-chevron-down", "icon-xs disclosure-caret");
      quickToggleBtn.append(quickToggleLabel, caret);

      quickToggleBtn.addEventListener("click", () => {
        setQuickCollapsed(!isQuickCollapsed, { persist: true });
      });
      quickHeadEl.appendChild(quickToggleBtn);
    }

    // 4. Inject `.bili-disabled-overlay` read-only notice inside Quick Enqueue card (hidden when enabled).
    quickDisabledOverlay = document.createElement("div");
    quickDisabledOverlay.className = "bili-disabled-overlay";
    quickDisabledOverlay.hidden = true;

    const overlayContent = document.createElement("div");
    overlayContent.className = "alert-banner-content";
    const overlayIcon = document.createElement("span");
    overlayIcon.className = "alert-icon";
    overlayIcon.appendChild(createIconSvg("i-alert"));

    const overlayText = document.createElement("div");
    const overlayStrong = document.createElement("strong");
    overlayStrong.textContent = "只读模式：服务端已通过 BILIBILI_DOWNLOAD_DIR 关闭本地落盘高速下载";
    const overlayDesc = document.createElement("p");
    overlayDesc.textContent =
      "当前实例未启用服务端磁盘下载目录，快速入队表单已设为只读；你仍可在「单作品解析」中使用反防盗链流式直下。";
    overlayText.append(overlayStrong, overlayDesc);
    overlayContent.append(overlayIcon, overlayText);

    const btnGoSingle = document.createElement("button");
    btnGoSingle.type = "button";
    btnGoSingle.className = "btn btn-primary btn-sm";
    btnGoSingle.textContent = "前往单作品解析使用流式直下 →";
    btnGoSingle.addEventListener("click", navigateToSingleTab);

    quickDisabledOverlay.append(overlayContent, btnGoSingle);
    quickCardEl.insertBefore(quickDisabledOverlay, quickBodyWrap);
  }

  function setQuickCollapsed(collapsed, { persist = false } = {}) {
    isQuickCollapsed = Boolean(collapsed);
    if (quickCardEl) {
      quickCardEl.classList.toggle("is-collapsed", isQuickCollapsed);
    }
    if (quickBodyWrap) {
      quickBodyWrap.hidden = isQuickCollapsed;
    }
    if (quickToggleBtn) {
      quickToggleBtn.classList.toggle("is-collapsed", isQuickCollapsed);
      quickToggleBtn.setAttribute("aria-expanded", String(!isQuickCollapsed));
    }
    if (quickToggleLabel) {
      quickToggleLabel.textContent = isQuickCollapsed ? "展开快速入队" : "收起";
    }
    if (persist) {
      safeSavePrefs({ quick_collapsed: isQuickCollapsed });
    }
  }

  function updateQuickAdvSummaryHint() {
    if (!quickAdvSummaryHint) return;
    const modeVal = quickMode?.value || "video_audio";
    const fmtText =
      modeVal === "audio_only"
        ? (quickAudioFormat?.value === "mp3" ? "MP3" : "原音轨")
        : String(quickContainer?.value || "mp4").toUpperCase();
    const threadsVal = parseInt(quickThreads?.value || "", 10) || serverConfig.default_threads || 4;
    const speedVal = parseInt(quickSpeedLimit?.value || "", 10) || 0;
    const enabledExtras = [];
    if (quickExtraCover?.checked) enabledExtras.push("封面");
    if (quickExtraEmbedCover?.checked) enabledExtras.push("嵌封");
    if (quickExtraSubtitles?.checked) enabledExtras.push("字幕");
    if (quickExtraDanmaku?.checked) enabledExtras.push("弹幕");
    if (quickExtraChapters?.checked) enabledExtras.push("章节");
    if (quickExtraMetadata?.checked) enabledExtras.push("元数据");

    const parts = [
      fmtText,
      `${threadsVal} 线程`,
      speedVal > 0 ? `限速 ${speedVal} KB/s` : "不限速",
      quickCdnMirror?.checked !== false ? "CDN 回退" : "仅主源",
    ];
    if (enabledExtras.length > 0) {
      parts.push(`附件: ${enabledExtras.join("+")}`);
    }
    setTextIfChanged(quickAdvSummaryHint, parts.join(" · "));
  }

  function syncQuickDependentControls() {
    const engineDisabled = !isBilibiliDownloadEnabled();
    if (quickContainer && quickMode) {
      quickContainer.disabled = engineDisabled || quickMode.value === "audio_only";
    }
    if (quickExtraSubFmt && quickExtraSubtitles) {
      quickExtraSubFmt.disabled = engineDisabled || !quickExtraSubtitles.checked;
    }
    if (quickExtraDanmakuFmt && quickExtraDanmaku) {
      quickExtraDanmakuFmt.disabled = engineDisabled || !quickExtraDanmaku.checked;
    }
    if (quickExtraMetaFmt && quickExtraMetadata) {
      quickExtraMetaFmt.disabled = engineDisabled || !quickExtraMetadata.checked;
    }
  }

  function applySavedPrefsToQuickForm() {
    const prefs = safeLoadPrefs();

    if (quickMode && prefs.mode) {
      const ok = Array.from(quickMode.options).some((o) => o.value === prefs.mode);
      if (ok) quickMode.value = prefs.mode;
    }
    if (quickContainer && prefs.container) {
      const ok = Array.from(quickContainer.options).some((o) => o.value === prefs.container);
      if (ok) quickContainer.value = prefs.container;
    }
    if (quickAudioFormat && prefs.audio_format) {
      const ok = Array.from(quickAudioFormat.options).some((o) => o.value === prefs.audio_format);
      if (ok) quickAudioFormat.value = prefs.audio_format;
    }

    const maxThreads = serverConfig.max_threads || 10;
    const defaultThreads = serverConfig.default_threads || 4;
    if (quickThreads) {
      quickThreads.max = String(maxThreads);
      const savedThreads = Number(prefs.threads);
      quickThreads.value = String(
        Number.isFinite(savedThreads) && savedThreads >= 1
          ? Math.min(maxThreads, Math.round(savedThreads))
          : defaultThreads
      );
    }

    if (quickSpeedLimit) {
      const savedSpeed = Number(prefs.speed_limit_kb);
      const effectiveSpeed =
        Number.isFinite(savedSpeed) && savedSpeed > 0
          ? Math.round(savedSpeed)
          : Number(serverConfig.speed_limit_kb) || 0;
      quickSpeedLimit.value = String(effectiveSpeed);
    }

    if (quickTemplate) {
      quickTemplate.placeholder =
        serverConfig.default_filename_template || DEFAULT_CONFIG.default_filename_template;
      if (typeof prefs.filename_template === "string") {
        quickTemplate.value = prefs.filename_template;
      }
    }

    if (quickCdnMirror) {
      quickCdnMirror.checked =
        typeof prefs.cdn_mirror_fallback === "boolean"
          ? prefs.cdn_mirror_fallback
          : serverConfig.cdn_mirror_fallback !== false;
    }

    const ex = prefs.extras && typeof prefs.extras === "object" ? prefs.extras : {};
    if (quickExtraCover) quickExtraCover.checked = Boolean(ex.cover);
    if (quickExtraEmbedCover) quickExtraEmbedCover.checked = Boolean(ex.embed_cover);
    if (quickExtraSubtitles) quickExtraSubtitles.checked = Boolean(ex.subtitles);
    if (quickExtraSubFmt && ex.subtitle_format) {
      const ok = Array.from(quickExtraSubFmt.options).some((o) => o.value === ex.subtitle_format);
      if (ok) quickExtraSubFmt.value = ex.subtitle_format;
    }
    if (quickExtraDanmaku) quickExtraDanmaku.checked = Boolean(ex.danmaku);
    if (quickExtraDanmakuFmt && ex.danmaku_format) {
      const ok = Array.from(quickExtraDanmakuFmt.options).some((o) => o.value === ex.danmaku_format);
      if (ok) quickExtraDanmakuFmt.value = ex.danmaku_format;
    }
    if (quickExtraChapters) quickExtraChapters.checked = Boolean(ex.chapters);
    if (quickExtraMetadata) quickExtraMetadata.checked = Boolean(ex.metadata);
    if (quickExtraMetaFmt && ex.metadata_format) {
      const ok = Array.from(quickExtraMetaFmt.options).some((o) => o.value === ex.metadata_format);
      if (ok) quickExtraMetaFmt.value = ex.metadata_format;
    }

    setQuickCollapsed(Boolean(prefs.quick_collapsed), { persist: false });
    syncQuickDependentControls();
    updateQuickAdvSummaryHint();
  }

  function persistQuickPrefsFromForm() {
    const maxThreads = serverConfig.max_threads || 10;
    const rawThreads = parseInt(quickThreads?.value || "", 10);
    const threads =
      Number.isFinite(rawThreads) && rawThreads >= 1
        ? Math.min(maxThreads, Math.max(1, rawThreads))
        : 0;

    const rawSpeed = parseInt(quickSpeedLimit?.value || "", 10);
    const speedLimit = Number.isFinite(rawSpeed) && rawSpeed >= 0 ? rawSpeed : 0;

    safeSavePrefs({
      mode: quickMode?.value || "video_audio",
      container: quickContainer?.value || "mp4",
      audio_format: quickAudioFormat?.value || "original",
      threads,
      speed_limit_kb: speedLimit,
      filename_template: (quickTemplate?.value || "").trim(),
      cdn_mirror_fallback: quickCdnMirror ? quickCdnMirror.checked : true,
      quick_collapsed: isQuickCollapsed,
      extras: {
        cover: Boolean(quickExtraCover?.checked),
        embed_cover: Boolean(quickExtraEmbedCover?.checked),
        subtitles: Boolean(quickExtraSubtitles?.checked),
        subtitle_format: quickExtraSubFmt?.value || "srt",
        danmaku: Boolean(quickExtraDanmaku?.checked),
        danmaku_format: quickExtraDanmakuFmt?.value || "ass",
        chapters: Boolean(quickExtraChapters?.checked),
        metadata: Boolean(quickExtraMetadata?.checked),
        metadata_format: quickExtraMetaFmt?.value || "nfo",
      },
    });
    updateQuickAdvSummaryHint();
  }

  function syncDisabledModeUI() {
    const disabled = !isBilibiliDownloadEnabled();
    if (quickCardEl) {
      quickCardEl.classList.toggle("is-disabled", disabled);
    }
    setHiddenIfChanged(quickDisabledOverlay, !disabled);

    const allInputs = [
      quickUrlInput,
      quickQuality,
      quickCodec,
      quickMode,
      quickContainer,
      quickAudioFormat,
      quickThreads,
      quickSpeedLimit,
      quickTemplate,
      quickCdnMirror,
      quickExtraCover,
      quickExtraEmbedCover,
      quickExtraSubtitles,
      quickExtraSubFmt,
      quickExtraDanmaku,
      quickExtraDanmakuFmt,
      quickExtraChapters,
      quickExtraMetadata,
      quickExtraMetaFmt,
      btnQuickPaste,
      btnQuickClear,
      btnQuickSubmit,
    ];
    for (const ctrl of allInputs) {
      if (ctrl) ctrl.disabled = disabled;
    }
    for (const fBtn of filterButtons) {
      fBtn.disabled = disabled;
    }
    if (!disabled) {
      syncQuickDependentControls();
    }
  }

  // ==================== Batch Queue Operations Toolbar (.bili-queue-batch-bar) ====================
  const batchBarEl = document.createElement("div");
  batchBarEl.className = "bili-queue-batch-bar";
  batchBarEl.hidden = true;

  const batchStatusLabel = document.createElement("span");
  batchStatusLabel.className = "bili-batch-status";
  batchStatusLabel.textContent = "批量队列操作";

  const batchActionsWrap = document.createElement("div");
  batchActionsWrap.className = "bili-queue-batch-actions bili-batch-actions";

  const makeBatchBtn = (iconId, cls) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn ${cls} btn-sm`;
    btn.appendChild(createIconSvg(iconId, "icon-xs"));
    const labelSpan = document.createElement("span");
    btn.appendChild(labelSpan);
    return { btn, labelSpan };
  };

  const batchPauseCtrl = makeBatchBtn("i-pause", "btn-secondary");
  const batchResumeCtrl = makeBatchBtn("i-play", "btn-secondary");
  const batchRetryCtrl = makeBatchBtn("i-refresh", "btn-secondary");
  const batchClearCtrl = makeBatchBtn("i-trash", "btn-danger-ghost");

  const batchClearConfirmGroup = document.createElement("div");
  batchClearConfirmGroup.className = "bili-queue-batch-confirm bili-batch-confirm";
  batchClearConfirmGroup.hidden = true;

  const batchClearConfirmLabel = document.createElement("span");
  batchClearConfirmLabel.className = "bili-batch-confirm-label";

  const btnBatchClearRecordOnly = document.createElement("button");
  btnBatchClearRecordOnly.type = "button";
  btnBatchClearRecordOnly.className = "btn btn-secondary btn-xs";
  btnBatchClearRecordOnly.textContent = "仅移除记录";

  const btnBatchClearWithFiles = document.createElement("button");
  btnBatchClearWithFiles.type = "button";
  btnBatchClearWithFiles.className = "btn btn-danger-ghost btn-xs";
  btnBatchClearWithFiles.textContent = "移除并删本地文件";

  const btnBatchClearCancel = document.createElement("button");
  btnBatchClearCancel.type = "button";
  btnBatchClearCancel.className = "btn btn-ghost btn-xs";
  btnBatchClearCancel.textContent = "取消";

  batchClearConfirmGroup.append(
    batchClearConfirmLabel,
    btnBatchClearRecordOnly,
    btnBatchClearWithFiles,
    btnBatchClearCancel
  );

  batchActionsWrap.append(
    batchPauseCtrl.btn,
    batchResumeCtrl.btn,
    batchRetryCtrl.btn,
    batchClearCtrl.btn,
    batchClearConfirmGroup
  );
  batchBarEl.append(batchStatusLabel, batchActionsWrap);

  if (taskListEl && taskListEl.parentNode) {
    taskListEl.parentNode.insertBefore(batchBarEl, taskListEl);
  }

  function getBatchTargets() {
    const pausable = [];
    const paused = [];
    const failed = [];
    const completed = [];
    for (const t of tasks) {
      const st = String(t.status || "").toLowerCase();
      if (isActiveStatus(st)) pausable.push(t);
      else if (st === "paused") paused.push(t);
      else if (st === "failed") failed.push(t);
      else if (st === "completed") completed.push(t);
    }
    return { pausable, paused, failed, completed };
  }

  function renderBatchBar() {
    const shouldHide =
      tasks.length === 0 || !isBilibiliDownloadEnabled() || Boolean(configUnavailableMsg);
    setHiddenIfChanged(batchBarEl, shouldHide);
    if (shouldHide) {
      confirmingBatchClear = false;
      return;
    }

    const { pausable, paused, failed, completed } = getBatchTargets();
    if (completed.length === 0 && !batchState.running) {
      confirmingBatchClear = false;
    }

    const running = batchState.running;
    const progressTxt = `处理中 ${batchState.done}/${batchState.total}...`;

    setTextIfChanged(batchStatusLabel, running ? progressTxt : "批量队列操作");

    setTextIfChanged(
      batchPauseCtrl.labelSpan,
      running && batchState.kind === "pause" ? progressTxt : `全部暂停 (${pausable.length})`
    );
    setDisabledIfChanged(batchPauseCtrl.btn, running || pausable.length === 0);

    setTextIfChanged(
      batchResumeCtrl.labelSpan,
      running && batchState.kind === "resume" ? progressTxt : `全部恢复 (${paused.length})`
    );
    setDisabledIfChanged(batchResumeCtrl.btn, running || paused.length === 0);

    setTextIfChanged(
      batchRetryCtrl.labelSpan,
      running && batchState.kind === "retry" ? progressTxt : `重试失败 (${failed.length})`
    );
    setDisabledIfChanged(batchRetryCtrl.btn, running || failed.length === 0);

    const showConfirm = confirmingBatchClear || (running && batchState.kind === "clear");
    setHiddenIfChanged(batchClearCtrl.btn, showConfirm);
    setHiddenIfChanged(batchClearConfirmGroup, !showConfirm);

    setTextIfChanged(
      batchClearCtrl.labelSpan,
      `清空已完成 (${completed.length})`
    );
    setDisabledIfChanged(batchClearCtrl.btn, running || completed.length === 0);

    setTextIfChanged(
      batchClearConfirmLabel,
      running && batchState.kind === "clear"
        ? progressTxt
        : `清空 ${completed.length} 项已完成：`
    );
    setDisabledIfChanged(btnBatchClearRecordOnly, running);
    setDisabledIfChanged(btnBatchClearWithFiles, running);
    setDisabledIfChanged(btnBatchClearCancel, running);
  }

  async function executeBatchQueueAction(kind, targetTasks, workerFn, buildToastMessage) {
    if (batchState.running || !Array.isArray(targetTasks) || targetTasks.length === 0) return;

    stopPolling();
    const ids = targetTasks.map((t) => String(t.id || "")).filter(Boolean);
    for (const id of ids) busyTasks.add(id);

    batchState = { running: true, kind, done: 0, total: ids.length };
    renderBatchBar();
    syncBusyStateOnCards();

    try {
      const outcome = await runBoundedBatch(
        ids,
        BATCH_MUTATION_CONCURRENCY,
        workerFn,
        (done, total) => {
          batchState.done = done;
          batchState.total = total;
          renderBatchBar();
        }
      );

      const { msg, type } = buildToastMessage(outcome);
      showToast(msg, type);
    } finally {
      for (const id of ids) busyTasks.delete(id);
      batchState = { running: false, kind: "", done: 0, total: 0 };
      confirmingBatchClear = false;
      await refreshTasks({ silent: true });
    }
  }

  batchPauseCtrl.btn.addEventListener("click", () => {
    const { pausable } = getBatchTargets();
    executeBatchQueueAction(
      "pause",
      pausable,
      (id) => pauseBilibiliDownload(id),
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? { msg: `已批量暂停 ${okCount} 个下载任务`, type: "info" }
          : {
              msg: `批量暂停：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ""}`,
              type: "error",
            }
    );
  });

  batchResumeCtrl.btn.addEventListener("click", () => {
    const { paused } = getBatchTargets();
    executeBatchQueueAction(
      "resume",
      paused,
      (id) => resumeBilibiliDownload(id),
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? { msg: `已批量恢复 ${okCount} 个下载任务`, type: "success" }
          : {
              msg: `批量恢复：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ""}`,
              type: "error",
            }
    );
  });

  batchRetryCtrl.btn.addEventListener("click", () => {
    const { failed } = getBatchTargets();
    executeBatchQueueAction(
      "retry",
      failed,
      (id) => resumeBilibiliDownload(id),
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? { msg: `已重新入队 ${okCount} 个失败任务`, type: "success" }
          : {
              msg: `批量重试：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ""}`,
              type: "error",
            }
    );
  });

  batchClearCtrl.btn.addEventListener("click", () => {
    const { completed } = getBatchTargets();
    if (completed.length === 0 || batchState.running) return;
    confirmingBatchClear = true;
    renderBatchBar();
    btnBatchClearRecordOnly.focus();
  });

  btnBatchClearCancel.addEventListener("click", () => {
    if (batchState.running) return;
    confirmingBatchClear = false;
    renderBatchBar();
    batchClearCtrl.btn.focus();
  });

  const handleBatchClearConfirmed = (deleteFiles) => {
    const { completed } = getBatchTargets();
    executeBatchQueueAction(
      "clear",
      completed,
      async (id) => {
        const res = await deleteBilibiliDownload(id, deleteFiles);
        if (res && res.ok) {
          expandedWarnings.delete(id);
          if (confirmingDeleteTaskId === id) confirmingDeleteTaskId = "";
        }
        return res;
      },
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? {
              msg: deleteFiles
                ? `已清空 ${okCount} 个已完成任务并清理本地文件`
                : `已移除 ${okCount} 个已完成任务记录`,
              type: "success",
            }
          : {
              msg: `清空已完成：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ""}`,
              type: "error",
            }
    );
  };

  btnBatchClearRecordOnly.addEventListener("click", () => handleBatchClearConfirmed(false));
  btnBatchClearWithFiles.addEventListener("click", () => handleBatchClearConfirmed(true));

  // ==================== Polling & Capability Strip ====================
  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function countActiveTasks() {
    const fromSummary = (Number(summary.queued) || 0) + (Number(summary.active) || 0);
    if (fromSummary > 0) return fromSummary;
    return tasks.filter((t) => isActiveStatus(t.status)).length;
  }

  function syncNavBadge() {
    const activeCount = isBilibiliDownloadEnabled() ? countActiveTasks() : 0;
    if (navBadge) {
      setHiddenIfChanged(navBadge, activeCount <= 0);
      setTextIfChanged(navBadge, String(activeCount));
    }
  }

  function updatePollStatusLabel(state) {
    if (!pollStatusEl) return;
    if (state === "disabled") {
      setClassIfChanged(pollStatusEl, "badge badge-warn");
      setTextIfChanged(pollStatusEl, "下载引擎未启用");
    } else if (state === "polling") {
      setClassIfChanged(pollStatusEl, "badge badge-accent");
      setTextIfChanged(pollStatusEl, "实时同步中 · 1.5s");
    } else if (state === "paused_hidden") {
      setClassIfChanged(pollStatusEl, "badge badge-neutral");
      setTextIfChanged(pollStatusEl, "页面隐藏 · 已暂停轮询");
    } else {
      setClassIfChanged(pollStatusEl, "badge badge-neutral");
      setTextIfChanged(pollStatusEl, "空闲 · 无活动任务");
    }
  }

  function scheduleNextPoll() {
    stopPolling();
    if (configUnavailableMsg || !isBilibiliDownloadEnabled()) {
      updatePollStatusLabel("disabled");
      return;
    }
    if (batchState.running) {
      return;
    }
    if (document.hidden) {
      updatePollStatusLabel("paused_hidden");
      return;
    }
    const activeCount = countActiveTasks();
    if (activeCount > 0) {
      const delay = isTabActive ? ACTIVE_POLL_MS : BACKGROUND_POLL_MS;
      updatePollStatusLabel("polling");
      pollTimer = setTimeout(() => {
        refreshTasks({ silent: true });
      }, delay);
    } else {
      updatePollStatusLabel("idle");
    }
  }

  function renderCapabilityBar() {
    if (!capabilityBar) return;
    capabilityBar.replaceChildren();

    if (configUnavailableMsg || serverConfig.enabled === false) {
      const banner = document.createElement("div");
      banner.className = "alert-banner alert-warn";
      banner.style.marginBottom = "0";
      const content = document.createElement("div");
      content.className = "alert-banner-content";
      const iconWrap = document.createElement("span");
      iconWrap.className = "alert-icon";
      iconWrap.appendChild(createIconSvg("i-alert"));
      const txtWrap = document.createElement("div");
      const strong = document.createElement("strong");
      strong.textContent =
        serverConfig.enabled === false
          ? "服务端 B 站高速下载引擎当前已关闭 (BILIBILI_DOWNLOAD_DIR=off)"
          : "无法获取 B 站高速下载引擎配置";
      const p = document.createElement("p");
      p.textContent =
        configUnavailableMsg ||
        "当前服务端已禁用本地磁盘下载队列；如需无需落盘的即时下载，可前往单作品解析使用反防盗链流式直下。";
      txtWrap.append(strong, p);
      content.append(iconWrap, txtWrap);
      banner.appendChild(content);

      if (serverConfig.enabled === false) {
        const actionBtn = document.createElement("button");
        actionBtn.type = "button";
        actionBtn.className = "btn btn-secondary btn-sm";
        actionBtn.textContent = "前往单作品解析使用流式直下 →";
        actionBtn.addEventListener("click", navigateToSingleTab);
        banner.appendChild(actionBtn);
      }

      capabilityBar.appendChild(banner);
      return;
    }

    const row = document.createElement("div");
    row.className = "bili-cap-strip";

    const muxBadge = document.createElement("span");
    if (serverConfig.ffmpeg_available) {
      muxBadge.className = "badge badge-success";
      const ver = serverConfig.ffmpeg_version ? ` ${serverConfig.ffmpeg_version}` : "";
      muxBadge.textContent = `✓ FFmpeg${ver} · 全功能封装`;
      muxBadge.title = "支持 MP4/MKV 混流、MP3 转码、内嵌封面与章节元数据";
    } else {
      muxBadge.className = "badge badge-warn";
      muxBadge.textContent = "⚡ 纯 Go fMP4 降级模式";
      muxBadge.title =
        "未检测到 FFmpeg：MP4 音视频混流由内置纯 Go fMP4 引擎完成；MKV、MP3 转码与内嵌封面需服务端安装 FFmpeg";
    }
    row.appendChild(muxBadge);

    const pills = [
      `并发下载 ${serverConfig.max_concurrency || 2}`,
      `并发混流 ${serverConfig.merge_concurrency || 1}`,
      `默认线程 ${serverConfig.default_threads || 4} (上限 ${serverConfig.max_threads || 10})`,
      `分片 ${serverConfig.chunk_size_mb || 4} MB`,
      serverConfig.speed_limit_kb > 0
        ? `默认限速 ${serverConfig.speed_limit_kb} KB/s`
        : "默认不限速",
      `CDN 镜像回退: ${serverConfig.cdn_mirror_fallback ? "已开启" : "已关闭"}`,
    ];

    for (const label of pills) {
      const chip = document.createElement("span");
      chip.className = "badge badge-neutral";
      chip.textContent = label;
      row.appendChild(chip);
    }

    capabilityBar.appendChild(row);
  }

  async function refreshConfig() {
    if (configPromise) return configPromise;

    configPromise = (async () => {
      try {
        const res = await getBilibiliDownloadConfig();
        if (!res.ok) {
          if (res.httpStatus === 404 || res.code === 404) {
            configUnavailableMsg = "服务端未注册 /api/v1/bilibili/downloads/config 接口";
          } else {
            configUnavailableMsg = res.msg || `配置查询失败 (${res.code})`;
          }
          configLoaded = true;
          renderCapabilityBar();
          renderTaskList();
          scheduleNextPoll();
          return serverConfig;
        }

        configUnavailableMsg = "";
        configLoaded = true;
        if (res.data && typeof res.data === "object") {
          serverConfig = { ...DEFAULT_CONFIG, ...res.data };
        }
        moduleServerConfig = { ...serverConfig };

        if (!isBilibiliDownloadEnabled()) {
          stopPolling();
          tasks = [];
          summary = { total: 0, queued: 0, active: 0, paused: 0, completed: 0, failed: 0 };
        }

        applySavedPrefsToQuickForm();
        syncDisabledModeUI();
        renderCapabilityBar();
        renderTaskList();
        scheduleNextPoll();
        dispatchConfigEvent();
        return serverConfig;
      } catch (err) {
        configUnavailableMsg = err.message || "网络异常，无法连接下载引擎";
        configLoaded = true;
        renderCapabilityBar();
        renderTaskList();
        scheduleNextPoll();
        return serverConfig;
      } finally {
        configPromise = null;
      }
    })();

    return configPromise;
  }

  // ==================== Keyed In-Place Task List Reconciliation ====================
  function updateFilterCounts() {
    const activeCount = (Number(summary.queued) || 0) + (Number(summary.active) || 0);
    const counts = {
      all: Number(summary.total) || tasks.length,
      active: activeCount,
      paused: Number(summary.paused) || 0,
      completed: Number(summary.completed) || 0,
      failed: Number(summary.failed) || 0,
    };

    for (const btn of filterButtons) {
      const key = btn.dataset.status;
      const isSelected = key === activeFilter;
      btn.classList.toggle("is-active", isSelected);
      setAttrIfChanged(btn, "aria-selected", String(isSelected));
      const countEl = btn.querySelector(".filter-count");
      if (countEl && key in counts) {
        setTextIfChanged(countEl, String(counts[key]));
      }
    }
  }

  function getFilteredTasks() {
    if (activeFilter === "all") return tasks;
    if (activeFilter === "active") return tasks.filter((t) => isActiveStatus(t.status));
    return tasks.filter((t) => String(t.status || "").toLowerCase() === activeFilter);
  }

  function ensureDisabledEmptyState() {
    if (disabledEmptyEl) return disabledEmptyEl;
    disabledEmptyEl = document.createElement("div");
    disabledEmptyEl.className = "empty-state bili-disabled-empty";

    const title = document.createElement("p");
    title.className = "empty-state-title";
    title.textContent = "服务端本地落盘下载队列未启用";

    const desc = document.createElement("p");
    desc.className = "empty-state-desc";
    desc.textContent =
      "服务端已通过 BILIBILI_DOWNLOAD_DIR 关闭多线程磁盘下载，当前页面处于零轮询只读状态。你可前往「单作品解析」直接在线预览并流式直下有声 MP4。";

    const btnWrap = document.createElement("div");
    btnWrap.style.marginTop = "14px";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-primary btn-sm";
    btn.textContent = "前往单作品解析使用流式直下 →";
    btn.addEventListener("click", navigateToSingleTab);
    btnWrap.appendChild(btn);

    disabledEmptyEl.append(title, desc, btnWrap);
    return disabledEmptyEl;
  }

  function clearAllCardRecords() {
    for (const rec of cardMap.values()) {
      rec.el.remove();
    }
    cardMap.clear();
  }

  function renderTaskList() {
    updateFilterCounts();
    syncNavBadge();
    renderBatchBar();

    if (!taskListEl) return;

    // Disabled read-only empty state inside `taskListEl` (zero polling, zero duplicate empty states).
    if (!isBilibiliDownloadEnabled()) {
      clearAllCardRecords();
      setHiddenIfChanged(emptyStateEl, true);
      const disabledNode = ensureDisabledEmptyState();
      if (disabledNode.parentNode !== taskListEl) {
        taskListEl.replaceChildren(disabledNode);
      }
      return;
    }

    if (disabledEmptyEl && disabledEmptyEl.parentNode === taskListEl) {
      disabledEmptyEl.remove();
    }

    const visible = getFilteredTasks();
    setHiddenIfChanged(emptyStateEl, visible.length > 0);

    const visibleIds = new Set();
    for (const t of visible) {
      visibleIds.add(String(t.id || ""));
    }

    // 1. Remove cards no longer present in the filtered view.
    for (const [id, rec] of cardMap.entries()) {
      if (!visibleIds.has(id)) {
        rec.el.remove();
        cardMap.delete(id);
      }
    }

    // Reset `confirmingDeleteTaskId` only if that task was removed from the entire queue.
    if (
      confirmingDeleteTaskId &&
      !tasks.some((t) => String(t.id || "") === confirmingDeleteTaskId)
    ) {
      confirmingDeleteTaskId = "";
    }

    // 2. Patch existing cards in-place, create only new cards, and reorder ONLY when index differs.
    for (let i = 0; i < visible.length; i++) {
      const task = visible[i];
      const id = String(task.id || "");
      let rec = cardMap.get(id);
      if (!rec) {
        rec = createTaskCardRecord(task);
        cardMap.set(id, rec);
      } else {
        patchTaskCardRecord(rec, task);
      }
      if (taskListEl.children[i] !== rec.el) {
        taskListEl.insertBefore(rec.el, taskListEl.children[i] || null);
      }
    }
  }

  function makeFallbackCoverEl() {
    const fb = document.createElement("div");
    fb.className = "bili-task-cover-fallback plat-bilibili";
    fb.textContent = "B";
    return fb;
  }

  function createTaskCardRecord(task) {
    const taskId = String(task.id || "");

    const card = document.createElement("article");
    card.className = "card bili-task-card";
    card.dataset.taskId = taskId;

    // 1. Cover column
    const coverWrap = document.createElement("div");
    coverWrap.className = "bili-task-cover";

    const coverMediaEl = makeFallbackCoverEl();
    coverWrap.appendChild(coverMediaEl);

    const coverTagEl = document.createElement("span");
    coverTagEl.className = "bili-task-cover-tag";
    coverTagEl.hidden = true;
    coverWrap.appendChild(coverTagEl);

    // 2. Main content column
    const main = document.createElement("div");
    main.className = "bili-task-main";

    // Header row
    const headRow = document.createElement("div");
    headRow.className = "bili-task-head";

    const titleBox = document.createElement("div");
    titleBox.className = "bili-task-title-wrap";

    const titleEl = document.createElement("h3");
    titleEl.className = "bili-task-title";
    titleBox.appendChild(titleEl);

    const subEl = document.createElement("div");
    subEl.className = "bili-task-sub";
    subEl.hidden = true;
    titleBox.appendChild(subEl);

    const statusPill = document.createElement("span");
    statusPill.className = "badge badge-neutral";

    headRow.append(titleBox, statusPill);
    main.appendChild(headRow);

    // Spec badges row
    const badgesRow = document.createElement("div");
    badgesRow.className = "bili-task-badges";
    badgesRow.hidden = true;
    main.appendChild(badgesRow);

    // Progress bar + telemetry
    const progressWrap = document.createElement("div");
    progressWrap.className = "bili-task-progress";

    const trackEl = document.createElement("div");
    trackEl.className = "progress-track bili-progress-track";
    trackEl.setAttribute("role", "progressbar");
    trackEl.setAttribute("aria-valuemin", "0");
    trackEl.setAttribute("aria-valuemax", "100");
    trackEl.setAttribute("aria-valuenow", "0");

    const fillEl = document.createElement("div");
    fillEl.className = "progress-fill bili-progress-fill";
    fillEl.style.width = "0.0%";
    trackEl.appendChild(fillEl);

    const telemetry = document.createElement("div");
    telemetry.className = "bili-task-telemetry";

    const teleLeft = document.createElement("div");
    teleLeft.className = "bili-task-tele-group";

    const pctSpan = document.createElement("strong");
    pctSpan.className = "bili-task-pct";
    const sizeSpan = document.createElement("span");
    teleLeft.append(pctSpan, sizeSpan);

    const teleRight = document.createElement("div");
    teleRight.className = "bili-task-tele-group";

    const speedSpan = document.createElement("span");
    speedSpan.className = "bili-task-speed";
    speedSpan.hidden = true;

    const etaSpan = document.createElement("span");
    etaSpan.hidden = true;

    const fileSpan = document.createElement("span");
    fileSpan.className = "bili-task-filename";
    fileSpan.hidden = true;

    const timeSpan = document.createElement("span");
    timeSpan.hidden = true;

    teleRight.append(speedSpan, etaSpan, fileSpan, timeSpan);
    telemetry.append(teleLeft, teleRight);
    progressWrap.append(trackEl, telemetry);
    main.appendChild(progressWrap);

    // Error banner
    const errBox = document.createElement("div");
    errBox.className = "bili-task-error";
    errBox.hidden = true;
    errBox.appendChild(createIconSvg("i-alert", "icon-xs"));
    const errTxt = document.createElement("span");
    errBox.appendChild(errTxt);
    main.appendChild(errBox);

    // Collapsible warnings `<details>` (preserves native `details.open` across polls!)
    const warnDetails = document.createElement("details");
    warnDetails.className = "bili-task-warnings";
    warnDetails.hidden = true;
    if (expandedWarnings.has(taskId)) {
      warnDetails.open = true;
    }
    warnDetails.addEventListener("toggle", () => {
      if (warnDetails.open) expandedWarnings.add(taskId);
      else expandedWarnings.delete(taskId);
    });
    const warnSummary = document.createElement("summary");
    const warnList = document.createElement("ul");
    warnDetails.append(warnSummary, warnList);
    main.appendChild(warnDetails);

    // Extra asset download chips (diffed by `kind + ':' + name`)
    const assetsWrap = document.createElement("div");
    assetsWrap.className = "bili-task-assets";
    assetsWrap.hidden = true;
    const assetsLabel = document.createElement("span");
    assetsLabel.className = "bili-task-assets-label";
    assetsLabel.textContent = "附加资源:";
    assetsWrap.appendChild(assetsLabel);
    main.appendChild(assetsWrap);

    // Persistent action buttons row (preserves activeElement focus & mid-click events across polls!)
    const actionsRow = document.createElement("div");
    actionsRow.className = "bili-task-actions";

    const btnPause = document.createElement("button");
    btnPause.type = "button";
    btnPause.className = "btn btn-secondary btn-sm";
    btnPause.hidden = true;
    btnPause.appendChild(createIconSvg("i-pause", "icon-xs"));
    const pauseSpan = document.createElement("span");
    pauseSpan.textContent = "暂停";
    btnPause.appendChild(pauseSpan);
    btnPause.addEventListener("click", () => handlePauseTask(taskId));

    const btnResume = document.createElement("button");
    btnResume.type = "button";
    btnResume.className = "btn btn-primary btn-sm";
    btnResume.hidden = true;
    const resumeSvg = createIconSvg("i-play", "icon-xs");
    const resumeIconUse = resumeSvg.querySelector("use");
    const resumeLabel = document.createElement("span");
    resumeLabel.textContent = "恢复下载";
    btnResume.append(resumeSvg, resumeLabel);
    btnResume.addEventListener("click", () => handleResumeTask(taskId));

    const btnDownload = document.createElement("a");
    btnDownload.className = "btn btn-primary btn-sm";
    btnDownload.download = "";
    btnDownload.hidden = true;
    btnDownload.appendChild(createIconSvg("i-download", "icon-xs"));
    const dlSpan = document.createElement("span");
    dlSpan.textContent = "下载成品";
    btnDownload.appendChild(dlSpan);

    const btnDelete = document.createElement("button");
    btnDelete.type = "button";
    btnDelete.className = "btn btn-danger-ghost btn-sm";
    btnDelete.appendChild(createIconSvg("i-trash", "icon-xs"));
    const delSpan = document.createElement("span");
    delSpan.textContent = "删除";
    btnDelete.appendChild(delSpan);

    const confirmGroup = document.createElement("div");
    confirmGroup.className = "bili-delete-confirm";
    confirmGroup.hidden = true;

    const btnDelRecord = document.createElement("button");
    btnDelRecord.type = "button";
    btnDelRecord.className = "btn btn-secondary btn-xs";
    btnDelRecord.textContent = "仅删记录";
    btnDelRecord.addEventListener("click", () => handleDeleteTask(taskId, false));

    const btnDelWithFiles = document.createElement("button");
    btnDelWithFiles.type = "button";
    btnDelWithFiles.className = "btn btn-danger-ghost btn-xs";
    btnDelWithFiles.textContent = "删除并清文件";
    btnDelWithFiles.addEventListener("click", () => handleDeleteTask(taskId, true));

    const btnCancel = document.createElement("button");
    btnCancel.type = "button";
    btnCancel.className = "btn btn-ghost btn-xs";
    btnCancel.textContent = "取消";

    confirmGroup.append(btnDelRecord, btnDelWithFiles, btnCancel);
    actionsRow.append(btnPause, btnResume, btnDownload, btnDelete, confirmGroup);
    main.appendChild(actionsRow);
    card.append(coverWrap, main);

    const rec = {
      taskId,
      taskSnapshot: task,
      el: card,
      coverWrap,
      coverMediaEl,
      coverSrc: "",
      coverTagEl,
      titleEl,
      subEl,
      statusPill,
      badgesRow,
      badgeSig: "",
      trackEl,
      fillEl,
      pctSpan,
      sizeSpan,
      speedSpan,
      etaSpan,
      fileSpan,
      timeSpan,
      errBox,
      errTxt,
      warnDetails,
      warnSummary,
      warnList,
      warnSig: "",
      assetsWrap,
      assetMap: new Map(),
      btnPause,
      btnResume,
      resumeIconUse,
      resumeLabel,
      btnDownload,
      btnDelete,
      confirmGroup,
      btnDelRecord,
      btnDelWithFiles,
      btnCancel,
    };

    btnDelete.addEventListener("click", () => {
      const prevId = confirmingDeleteTaskId;
      confirmingDeleteTaskId = taskId;
      if (prevId && prevId !== taskId) {
        const prevRec = cardMap.get(prevId);
        if (prevRec) patchCardActions(prevRec, prevRec.taskSnapshot);
      }
      patchCardActions(rec, rec.taskSnapshot);
      btnDelRecord.focus();
    });

    btnCancel.addEventListener("click", () => {
      if (confirmingDeleteTaskId === taskId) {
        confirmingDeleteTaskId = "";
      }
      patchCardActions(rec, rec.taskSnapshot);
      btnDelete.focus();
    });

    patchTaskCardRecord(rec, task);
    return rec;
  }

  function patchCardCover(rec, task) {
    const nextProxySrc = isSafeHttpUrl(task.cover_url)
      ? buildProxyUrl(task.cover_url, { platform: "bilibili", mediaType: "image" })
      : "";

    if (nextProxySrc !== rec.coverSrc) {
      rec.coverSrc = nextProxySrc;
      if (nextProxySrc) {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.alt = "";
        img.src = nextProxySrc;
        img.addEventListener("error", () => {
          if (rec.coverMediaEl === img) {
            const fb = makeFallbackCoverEl();
            fb.classList.add("img-fallback-placeholder");
            img.replaceWith(fb);
            rec.coverMediaEl = fb;
          }
        });
        rec.coverMediaEl.replaceWith(img);
        rec.coverMediaEl = img;
      } else {
        const fb = makeFallbackCoverEl();
        rec.coverMediaEl.replaceWith(fb);
        rec.coverMediaEl = fb;
      }
    }

    if (task.content_type) {
      setHiddenIfChanged(rec.coverTagEl, false);
      setTextIfChanged(rec.coverTagEl, getBilibiliContentTypeLabel(task.content_type));
    } else {
      setHiddenIfChanged(rec.coverTagEl, true);
    }
  }

  function patchCardBadges(rec, task) {
    const items = [];
    const pushBadge = (text, cls = "badge-neutral") => {
      if (text) items.push({ text: String(text), cls });
    };

    if (task.quality) pushBadge(task.quality, "badge-accent");
    else if (task.qn > 0) pushBadge(`qn=${task.qn}`, "badge-accent");
    if (task.codec) pushBadge(String(task.codec).toUpperCase());

    const modeLabel = MODE_LABELS[task.mode] || task.mode || "";
    const fmtLabel =
      task.mode === "audio_only"
        ? task.audio_format === "mp3"
          ? "MP3"
          : "原音轨"
        : task.container
          ? String(task.container).toUpperCase()
          : "";
    if (modeLabel || fmtLabel) {
      pushBadge([modeLabel, fmtLabel].filter(Boolean).join(" · "));
    }

    const muxerLabel = getMuxerLabel(task.muxer);
    if (muxerLabel) pushBadge(muxerLabel);
    if (task.threads > 0) pushBadge(`${task.threads} 线程`);
    if (task.speed_limit_kb > 0) pushBadge(`限速 ${task.speed_limit_kb} KB/s`);
    if (task.cdn_host) pushBadge(`CDN: ${task.cdn_host}`);

    setHiddenIfChanged(rec.badgesRow, items.length === 0);
    const nextSig = items.map((b) => `${b.cls}:${b.text}`).join("|");
    if (nextSig === rec.badgeSig) return;
    rec.badgeSig = nextSig;

    while (rec.badgesRow.children.length > items.length) {
      rec.badgesRow.lastElementChild.remove();
    }
    for (let i = 0; i < items.length; i++) {
      let span = rec.badgesRow.children[i];
      if (!span) {
        span = document.createElement("span");
        rec.badgesRow.appendChild(span);
      }
      setClassIfChanged(span, `badge ${items[i].cls}`);
      setTextIfChanged(span, items[i].text);
    }
  }

  function patchCardWarnings(rec, task) {
    const warnings = Array.isArray(task.warnings) ? task.warnings.filter(Boolean) : [];
    if (warnings.length === 0) {
      setHiddenIfChanged(rec.warnDetails, true);
      rec.warnSig = "";
      return;
    }

    setHiddenIfChanged(rec.warnDetails, false);
    const nextSig = warnings.join("\u0000");
    if (nextSig === rec.warnSig) return;
    rec.warnSig = nextSig;

    setTextIfChanged(rec.warnSummary, `⚠ 查看 ${warnings.length} 条运行提示 / 降级警告`);
    while (rec.warnList.children.length > warnings.length) {
      rec.warnList.lastElementChild.remove();
    }
    for (let i = 0; i < warnings.length; i++) {
      let li = rec.warnList.children[i];
      if (!li) {
        li = document.createElement("li");
        rec.warnList.appendChild(li);
      }
      setTextIfChanged(li, String(warnings[i]));
    }
  }

  function patchCardAssets(rec, task) {
    const rawAssets = Array.isArray(task.assets) ? task.assets : [];
    const validAssets = [];
    const seenKeys = new Set();
    for (const a of rawAssets) {
      if (!a || !a.name) continue;
      const key = `${a.kind || ""}:${a.name}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      validAssets.push({ key, asset: a });
    }

    if (validAssets.length === 0) {
      setHiddenIfChanged(rec.assetsWrap, true);
      for (const chip of rec.assetMap.values()) {
        chip.el.remove();
      }
      rec.assetMap.clear();
      return;
    }

    setHiddenIfChanged(rec.assetsWrap, false);

    for (const [key, chip] of rec.assetMap.entries()) {
      if (!seenKeys.has(key)) {
        chip.el.remove();
        rec.assetMap.delete(key);
      }
    }

    for (let i = 0; i < validAssets.length; i++) {
      const { key, asset } = validAssets[i];
      const nextHref = buildBilibiliDownloadFileUrl(rec.taskId, asset.name);
      const sizeStr = asset.size > 0 ? ` (${formatBytes(asset.size)})` : "";
      const nextText = `${getAssetKindLabel(asset.kind)} · ${asset.name}${sizeStr}`;
      const nextTitle = `下载 ${asset.name}`;

      let chip = rec.assetMap.get(key);
      if (!chip) {
        const a = document.createElement("a");
        a.className = "bili-asset-chip";
        a.download = "";
        a.appendChild(createIconSvg("i-file", "icon-xs"));
        const txtEl = document.createElement("span");
        a.appendChild(txtEl);
        chip = { el: a, txtEl };
        rec.assetMap.set(key, chip);
      }

      setAttrIfChanged(chip.el, "href", nextHref);
      setAttrIfChanged(chip.el, "title", nextTitle);
      setTextIfChanged(chip.txtEl, nextText);

      // Index 0 in `rec.assetsWrap` is the static `附加资源:` label span.
      const domIdx = i + 1;
      if (rec.assetsWrap.children[domIdx] !== chip.el) {
        rec.assetsWrap.insertBefore(chip.el, rec.assetsWrap.children[domIdx] || null);
      }
    }
  }

  function patchCardActions(rec, task) {
    const statusInfo = formatTaskStatus(task.status, task.stage);
    const st = String(task.status || "").toLowerCase();
    const isCompleted = st === "completed";
    const isPaused = st === "paused";
    const isFailed = st === "failed";
    const isBusy = busyTasks.has(rec.taskId) || batchState.running;

    setHiddenIfChanged(rec.btnPause, !statusInfo.active);
    setDisabledIfChanged(rec.btnPause, isBusy);

    const canResumeOrRetry = isPaused || isFailed;
    setHiddenIfChanged(rec.btnResume, !canResumeOrRetry);
    setDisabledIfChanged(rec.btnResume, isBusy);
    if (canResumeOrRetry) {
      setAttrIfChanged(rec.resumeIconUse, "href", isFailed ? "#i-refresh" : "#i-play");
      setTextIfChanged(rec.resumeLabel, isFailed ? "重试" : "恢复下载");
    }

    const canDownload = isCompleted && Boolean(task.file_ready);
    setHiddenIfChanged(rec.btnDownload, !canDownload);
    if (canDownload) {
      setAttrIfChanged(rec.btnDownload, "href", buildBilibiliDownloadFileUrl(rec.taskId));
    }

    const isConfirming = confirmingDeleteTaskId === rec.taskId;
    setHiddenIfChanged(rec.btnDelete, isConfirming);
    setDisabledIfChanged(rec.btnDelete, isBusy);

    setHiddenIfChanged(rec.confirmGroup, !isConfirming);
    setDisabledIfChanged(rec.btnDelRecord, isBusy);
    setDisabledIfChanged(rec.btnDelWithFiles, isBusy);
    setDisabledIfChanged(rec.btnCancel, isBusy);
  }

  function patchTaskCardRecord(rec, task) {
    rec.taskSnapshot = task;
    const st = String(task.status || "queued").toLowerCase();
    const statusInfo = formatTaskStatus(task.status, task.stage);
    const isCompleted = st === "completed";
    const isPaused = st === "paused";
    const isFailed = st === "failed";

    setClassIfChanged(rec.el, `card bili-task-card is-${st}`);

    // 1. Cover
    patchCardCover(rec, task);

    // 2. Title & subtitle
    const nextTitle = task.title || task.url || `任务 ${rec.taskId}`;
    setTextIfChanged(rec.titleEl, nextTitle);
    setAttrIfChanged(rec.titleEl, "title", nextTitle);

    const metaParts = [];
    if (task.part && task.part !== task.title) {
      metaParts.push(task.page > 0 ? `P${task.page} · ${task.part}` : task.part);
    } else if (task.total_pages > 1 && task.page > 0) {
      metaParts.push(`P${task.page} / ${task.total_pages}`);
    }
    if (task.author) metaParts.push(`UP: ${task.author}`);
    if (task.bvid) metaParts.push(task.bvid);
    else if (task.ep_id) metaParts.push(`ep${task.ep_id}`);
    else if (task.aid) metaParts.push(`av${task.aid}`);

    const metaText = metaParts.join(" · ");
    setHiddenIfChanged(rec.subEl, !metaText);
    if (metaText) setTextIfChanged(rec.subEl, metaText);

    setClassIfChanged(
      rec.statusPill,
      `badge ${statusInfo.badgeClass}${statusInfo.active ? " is-live-pill" : ""}`
    );
    setTextIfChanged(rec.statusPill, statusInfo.text);
    setAttrIfChanged(rec.trackEl, "aria-label", `${nextTitle} 下载进度`);

    // 3. Spec badges
    patchCardBadges(rec, task);

    // 4. Progress bar & telemetry
    let pct = Number(task.progress);
    if (!Number.isFinite(pct) || pct < 0) pct = 0;
    if (isCompleted) pct = 100;
    if (pct > 100) pct = 100;
    const pctFixed = pct.toFixed(1);

    const fillMod = statusInfo.active
      ? " is-animated"
      : isCompleted
        ? " is-completed"
        : isPaused
          ? " is-paused"
          : isFailed
            ? " is-failed"
            : "";
    setClassIfChanged(rec.fillEl, `progress-fill bili-progress-fill${fillMod}`);
    const nextWidth = `${pctFixed}%`;
    if (rec.fillEl.style.width !== nextWidth) {
      rec.fillEl.style.width = nextWidth;
    }
    setAttrIfChanged(rec.trackEl, "aria-valuenow", pctFixed);

    setTextIfChanged(rec.pctSpan, nextWidth);

    let sizeText = "--";
    if (isCompleted && task.output_size > 0) {
      sizeText = `成品大小 ${formatBytes(task.output_size)}`;
    } else if (task.total_bytes > 0) {
      sizeText = `${formatBytes(task.downloaded_bytes || 0)} / ${formatBytes(task.total_bytes)}`;
    } else if (task.downloaded_bytes > 0) {
      sizeText = `已下载 ${formatBytes(task.downloaded_bytes)}`;
    } else if (statusInfo.active) {
      sizeText = "准备传输...";
    }
    setTextIfChanged(rec.sizeSpan, sizeText);

    const showSpeed = statusInfo.active && Number(task.speed_bytes_per_sec) > 0;
    setHiddenIfChanged(rec.speedSpan, !showSpeed);
    if (showSpeed) setTextIfChanged(rec.speedSpan, formatSpeed(task.speed_bytes_per_sec));

    const showEta = statusInfo.active && Number(task.eta_seconds) > 0;
    setHiddenIfChanged(rec.etaSpan, !showEta);
    if (showEta) setTextIfChanged(rec.etaSpan, `剩余 ${formatEta(task.eta_seconds)}`);

    const showFile = Boolean(task.output_file && isCompleted);
    setHiddenIfChanged(rec.fileSpan, !showFile);
    if (showFile) {
      setTextIfChanged(rec.fileSpan, task.output_file);
      setAttrIfChanged(rec.fileSpan, "title", task.output_file);
    }

    const ts = task.completed_at || task.updated_at || task.created_at;
    const showTime = Boolean(ts && !statusInfo.active);
    setHiddenIfChanged(rec.timeSpan, !showTime);
    if (showTime) setTextIfChanged(rec.timeSpan, ts);

    // 5. Error callout
    const hasError = Boolean(task.error);
    setHiddenIfChanged(rec.errBox, !hasError);
    if (hasError) setTextIfChanged(rec.errTxt, String(task.error));

    // 6. Warnings `<details>` & asset chips & action buttons
    patchCardWarnings(rec, task);
    patchCardAssets(rec, task);
    patchCardActions(rec, task);
  }

  function syncBusyStateOnCards() {
    for (const rec of cardMap.values()) {
      patchCardActions(rec, rec.taskSnapshot);
    }
  }

  // ==================== Single Task Mutations ====================
  async function handlePauseTask(taskId) {
    busyTasks.add(taskId);
    const rec = cardMap.get(taskId);
    if (rec) patchCardActions(rec, rec.taskSnapshot);
    try {
      const res = await pauseBilibiliDownload(taskId);
      if (!res.ok) {
        showToast(res.msg || "暂停任务失败", "error");
        return;
      }
      showToast("已暂停下载任务", "info");
    } catch (err) {
      showToast(err.message || "暂停请求异常", "error");
    } finally {
      busyTasks.delete(taskId);
      await refreshTasks({ silent: true });
    }
  }

  async function handleResumeTask(taskId) {
    busyTasks.add(taskId);
    const rec = cardMap.get(taskId);
    if (rec) patchCardActions(rec, rec.taskSnapshot);
    try {
      const res = await resumeBilibiliDownload(taskId);
      if (!res.ok) {
        showToast(res.msg || "恢复任务失败", "error");
        return;
      }
      showToast("已恢复 / 重新入队下载任务", "success");
    } catch (err) {
      showToast(err.message || "恢复请求异常", "error");
    } finally {
      busyTasks.delete(taskId);
      await refreshTasks({ silent: true });
    }
  }

  async function handleDeleteTask(taskId, deleteFiles) {
    busyTasks.add(taskId);
    const rec = cardMap.get(taskId);
    if (rec) patchCardActions(rec, rec.taskSnapshot);
    try {
      const res = await deleteBilibiliDownload(taskId, deleteFiles);
      if (!res.ok) {
        showToast(res.msg || "删除任务失败", "error");
        return;
      }
      if (confirmingDeleteTaskId === taskId) {
        confirmingDeleteTaskId = "";
      }
      expandedWarnings.delete(taskId);
      const removed = res.data?.files_removed;
      showToast(
        deleteFiles
          ? removed
            ? "已删除任务并清理本地文件"
            : "已删除任务记录"
          : "已移除任务记录",
        "success"
      );
    } catch (err) {
      showToast(err.message || "删除请求异常", "error");
    } finally {
      busyTasks.delete(taskId);
      await refreshTasks({ silent: true });
    }
  }

  // ==================== Queue Polling & Submission ====================
  async function performSingleRefreshTasks({ silent = false } = {}) {
    // Always await any in-flight or uninitialized config probe first so we NEVER hit
    // `GET /api/v1/bilibili/downloads` (HTTP 500) when `BILIBILI_DOWNLOAD_DIR=off`!
    if (configPromise) {
      await configPromise;
    } else if (!configLoaded) {
      await refreshConfig();
    }

    if (!isBilibiliDownloadEnabled() || configUnavailableMsg) {
      stopPolling();
      tasks = [];
      summary = { total: 0, queued: 0, active: 0, paused: 0, completed: 0, failed: 0 };
      renderTaskList();
      updatePollStatusLabel("disabled");
      return;
    }

    if (btnRefresh && !silent) btnRefresh.disabled = true;

    try {
      const res = await listBilibiliDownloads();
      if (!res.ok) {
        if (!silent) {
          showToast(res.msg || "获取下载任务列表失败", "error");
        }
        return;
      }
      const d = res.data || {};
      tasks = Array.isArray(d.tasks) ? d.tasks : [];
      summary =
        d.summary && typeof d.summary === "object"
          ? d.summary
          : {
              total: tasks.length,
              queued: tasks.filter((t) => t.status === "queued").length,
              active: tasks.filter((t) => isActiveStatus(t.status) && t.status !== "queued").length,
              paused: tasks.filter((t) => t.status === "paused").length,
              completed: tasks.filter((t) => t.status === "completed").length,
              failed: tasks.filter((t) => t.status === "failed").length,
            };
      renderTaskList();
    } catch (err) {
      if (!silent) {
        showToast(err.message || "获取下载队列失败", "error");
      }
    } finally {
      if (btnRefresh) btnRefresh.disabled = false;
      scheduleNextPoll();
    }
  }

  async function refreshTasks({ silent = false } = {}) {
    if (inFlightRefreshPromise) {
      queuedRefreshAfterInFlight = true;
      if (!silent) queuedRefreshNonSilent = true;
      return inFlightRefreshPromise;
    }

    let firstSilent = Boolean(silent);
    inFlightRefreshPromise = (async () => {
      do {
        const runSilent = firstSilent && !queuedRefreshNonSilent;
        firstSilent = true;
        queuedRefreshAfterInFlight = false;
        queuedRefreshNonSilent = false;
        await performSingleRefreshTasks({ silent: runSilent });
      } while (queuedRefreshAfterInFlight);
    })();

    try {
      await inFlightRefreshPromise;
    } finally {
      inFlightRefreshPromise = null;
    }
  }

  async function controllerSubmitDownloadTask(payload, options = {}) {
    return executeSubmitDownloadTask(payload, options, async () => {
      await refreshTasks({ silent: true });
    });
  }

  async function handleQuickSubmit() {
    if (!isBilibiliDownloadEnabled()) {
      showToast("服务端已禁用本地落盘高速下载，请前往单作品解析使用流式直下", "error");
      return;
    }

    const raw = (quickUrlInput?.value || "").trim();
    if (!raw) {
      showToast(
        "请先输入或粘贴 B 站视频 / 番剧 / 课堂 / 合集 / 收藏夹 / UP 空间链接或 BV/av/ep/ss 号",
        "error"
      );
      quickUrlInput?.focus();
      return;
    }

    const lines = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const payload = {
      mode: quickMode?.value || "video_audio",
      container: quickContainer?.value || "mp4",
      audio_format: quickAudioFormat?.value || "original",
      cdn_mirror_fallback: quickCdnMirror ? quickCdnMirror.checked : true,
      extras: {
        cover: Boolean(quickExtraCover?.checked),
        embed_cover: Boolean(quickExtraEmbedCover?.checked),
        subtitles: Boolean(quickExtraSubtitles?.checked),
        subtitle_format: quickExtraSubFmt?.value || "srt",
        danmaku: Boolean(quickExtraDanmaku?.checked),
        danmaku_format: quickExtraDanmakuFmt?.value || "ass",
        chapters: Boolean(quickExtraChapters?.checked),
        metadata: Boolean(quickExtraMetadata?.checked),
        metadata_format: quickExtraMetaFmt?.value || "nfo",
      },
    };

    if (lines.length > 1) {
      payload.urls = lines;
    } else {
      payload.url = lines[0];
    }

    if (quickQuality?.value && quickQuality.value !== "auto") {
      payload.quality = quickQuality.value;
    }
    if (quickCodec?.value) {
      payload.codec = quickCodec.value;
    }
    const maxThreads = serverConfig.max_threads || 10;
    const threadsNum = parseInt(quickThreads?.value || "", 10);
    if (Number.isFinite(threadsNum) && threadsNum >= 1) {
      payload.threads = Math.min(maxThreads, Math.max(1, threadsNum));
    }
    const speedNum = parseInt(quickSpeedLimit?.value || "", 10);
    if (Number.isFinite(speedNum) && speedNum >= 0) {
      payload.speed_limit_kb = speedNum;
    }
    const tmpl = (quickTemplate?.value || "").trim();
    if (tmpl) {
      payload.filename_template = tmpl;
    }

    persistQuickPrefsFromForm();

    if (btnQuickSubmit) btnQuickSubmit.disabled = true;
    try {
      const res = await controllerSubmitDownloadTask(payload, { navigateToTab: false });
      if (res.ok && quickUrlInput) {
        quickUrlInput.value = "";
      }
    } finally {
      if (btnQuickSubmit) btnQuickSubmit.disabled = !isBilibiliDownloadEnabled();
    }
  }

  // ==================== Event Listeners & Initialization ====================
  setupQuickEnqueueStructure();
  applySavedPrefsToQuickForm();

  const prefBoundElements = [
    quickMode,
    quickContainer,
    quickAudioFormat,
    quickThreads,
    quickSpeedLimit,
    quickTemplate,
    quickCdnMirror,
    quickExtraCover,
    quickExtraEmbedCover,
    quickExtraSubtitles,
    quickExtraSubFmt,
    quickExtraDanmaku,
    quickExtraDanmakuFmt,
    quickExtraChapters,
    quickExtraMetadata,
    quickExtraMetaFmt,
  ];
  for (const el of prefBoundElements) {
    el?.addEventListener("change", () => {
      syncQuickDependentControls();
      persistQuickPrefsFromForm();
    });
  }
  quickTemplate?.addEventListener("input", updateQuickAdvSummaryHint);

  btnQuickPaste?.addEventListener("click", async () => {
    if (!isBilibiliDownloadEnabled()) return;
    try {
      const clip = await navigator.clipboard.readText();
      if (clip && quickUrlInput) {
        quickUrlInput.value = quickUrlInput.value
          ? `${quickUrlInput.value.trim()}\n${clip.trim()}`
          : clip.trim();
        quickUrlInput.focus();
      } else {
        showToast("剪贴板为空", "info");
      }
    } catch {
      showToast("浏览器未授权读取剪贴板，请使用 Ctrl+V 手动粘贴", "error");
    }
  });

  btnQuickClear?.addEventListener("click", () => {
    if (!isBilibiliDownloadEnabled()) return;
    if (quickUrlInput) {
      quickUrlInput.value = "";
      quickUrlInput.focus();
    }
  });

  btnQuickSubmit?.addEventListener("click", handleQuickSubmit);
  quickUrlInput?.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      if (!isBilibiliDownloadEnabled() || btnQuickSubmit?.disabled) return;
      handleQuickSubmit();
    }
  });

  btnRefresh?.addEventListener("click", async () => {
    await refreshConfig();
    if (!isBilibiliDownloadEnabled()) {
      showToast("服务端高速下载引擎仍处于关闭状态 (BILIBILI_DOWNLOAD_DIR=off)", "info");
      return;
    }
    if (configUnavailableMsg) {
      showToast(configUnavailableMsg, "error");
      return;
    }
    await refreshTasks({ silent: false });
  });

  for (const btn of filterButtons) {
    btn.addEventListener("click", () => {
      if (!isBilibiliDownloadEnabled()) return;
      activeFilter = btn.dataset.status || "all";
      renderTaskList();
    });
  }

  // `Esc` cancels inline batch clear confirmation or inline single-card delete confirmation.
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !isTabActive) return;
    const lightbox = document.getElementById("lightboxModal");
    const detailModal = document.getElementById("detailModal");
    const credsModal = document.getElementById("credentialsModal");
    if (
      (lightbox && !lightbox.hidden) ||
      (detailModal && !detailModal.hidden) ||
      (credsModal && !credsModal.hidden)
    ) {
      return;
    }

    if (confirmingBatchClear && !batchState.running) {
      e.preventDefault();
      confirmingBatchClear = false;
      renderBatchBar();
      batchClearCtrl.btn.focus();
      return;
    }

    if (confirmingDeleteTaskId) {
      const targetId = confirmingDeleteTaskId;
      const rec = cardMap.get(targetId);
      if (rec && !busyTasks.has(targetId) && !batchState.running) {
        e.preventDefault();
        confirmingDeleteTaskId = "";
        patchCardActions(rec, rec.taskSnapshot);
        rec.btnDelete.focus();
      }
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPolling();
      if (isBilibiliDownloadEnabled() && !configUnavailableMsg) {
        updatePollStatusLabel("paused_hidden");
      }
    } else if (
      isBilibiliDownloadEnabled() &&
      !configUnavailableMsg &&
      (isTabActive || countActiveTasks() > 0)
    ) {
      refreshTasks({ silent: true });
    }
  });

  window.addEventListener("beforeunload", stopPolling);

  function setTabActive(active) {
    const nextActive = Boolean(active);
    const becameActive = nextActive && !isTabActive;
    isTabActive = nextActive;
    if (isTabActive) {
      if (becameActive) {
        applySavedPrefsToQuickForm();
      }
      refreshTasks({ silent: true });
    } else {
      scheduleNextPoll();
    }
  }

  const controller = {
    onNavigateTab,
    refreshConfig,
    refreshTasks,
    getConfig: () => ({ ...serverConfig }),
    isEnabled: isBilibiliDownloadEnabled,
    openTab: openBilibiliDownloadsTab,
    submitDownloadTask: controllerSubmitDownloadTask,
    setTabActive,
    stopPolling,
  };

  activeController = controller;
  return controller;
}

// Alias export for cross-module compatibility.
export const initBilibiliDownloads = initBilibiliDownloadsController;
