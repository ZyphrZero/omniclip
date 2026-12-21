// Dedicated Bilibili multi-threaded download queue controller (/api/v1/bilibili/downloads/*).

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
  showToast,
} from "./platforms.js";

const ACTIVE_POLL_MS = 1500;
const BACKGROUND_POLL_MS = 4500;
const MAX_BATCH_DOWNLOAD_URLS = 50;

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

export function initBilibiliDownloadsController({ onNavigateTab } = {}) {
  const capabilityBar = document.getElementById("biliDlCapabilityBar");
  const pollStatusEl = document.getElementById("biliDlPollStatus");
  const btnRefresh = document.getElementById("btnBiliDlRefresh");
  const navBadge = document.getElementById("navDownloadsBadge");

  // Quick enqueue form elements
  const quickUrlInput = document.getElementById("biliDlQuickUrl");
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
  let configUnavailableMsg = "";
  let quickFormTouched = false;

  let tasks = [];
  let summary = { total: 0, queued: 0, active: 0, paused: 0, completed: 0, failed: 0 };
  let activeFilter = "all";
  let isTabActive = false;
  let pollTimer = null;
  let fetchInFlight = false;

  // Preserved transient UI states across 1.5s refreshes
  const expandedWarnings = new Set();
  const busyTasks = new Set();
  let pendingDeleteId = "";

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
    const activeCount = countActiveTasks();
    if (navBadge) {
      navBadge.hidden = activeCount <= 0;
      navBadge.textContent = String(activeCount);
    }
  }

  function updatePollStatusLabel(state) {
    if (!pollStatusEl) return;
    if (state === "disabled") {
      pollStatusEl.className = "badge badge-warn";
      pollStatusEl.textContent = "下载引擎未启用";
    } else if (state === "polling") {
      pollStatusEl.className = "badge badge-accent";
      pollStatusEl.textContent = "实时同步中 · 1.5s";
    } else if (state === "paused_hidden") {
      pollStatusEl.className = "badge badge-neutral";
      pollStatusEl.textContent = "页面隐藏 · 已暂停轮询";
    } else {
      pollStatusEl.className = "badge badge-neutral";
      pollStatusEl.textContent = "空闲 · 无活动任务";
    }
  }

  function scheduleNextPoll() {
    stopPolling();
    if (configUnavailableMsg || serverConfig.enabled === false) {
      updatePollStatusLabel("disabled");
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
          ? "服务端 B 站高速下载引擎当前已关闭"
          : "无法获取 B 站高速下载引擎配置";
      const p = document.createElement("p");
      p.textContent =
        configUnavailableMsg ||
        "请在服务端配置 BILIBILI_DOWNLOAD_DIR 后刷新重试；单作品解析页仍可使用「即时流式下载（代理）」。";
      txtWrap.append(strong, p);
      content.append(iconWrap, txtWrap);
      banner.appendChild(content);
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
      muxBadge.title = "未检测到 FFmpeg：MP4 音视频混流由内置纯 Go fMP4 引擎完成；MKV、MP3 转码与内嵌封面需服务端安装 FFmpeg";
    }
    row.appendChild(muxBadge);

    const pills = [
      `并发下载 ${serverConfig.max_concurrency || 2}`,
      `并发混流 ${serverConfig.merge_concurrency || 1}`,
      `默认线程 ${serverConfig.default_threads || 4} (上限 ${serverConfig.max_threads || 10})`,
      `分片 ${serverConfig.chunk_size_mb || 4} MB`,
      serverConfig.speed_limit_kb > 0 ? `默认限速 ${serverConfig.speed_limit_kb} KB/s` : "默认不限速",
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

  function applyConfigDefaultsToQuickForm() {
    if (quickFormTouched) return;
    if (quickThreads) {
      quickThreads.max = String(serverConfig.max_threads || 10);
      quickThreads.value = String(serverConfig.default_threads || 4);
    }
    if (quickSpeedLimit) {
      quickSpeedLimit.value = String(serverConfig.speed_limit_kb || 0);
    }
    if (quickTemplate && serverConfig.default_filename_template) {
      quickTemplate.placeholder = serverConfig.default_filename_template;
    }
    if (quickCdnMirror) {
      quickCdnMirror.checked = serverConfig.cdn_mirror_fallback !== false;
    }
  }

  async function refreshConfig() {
    try {
      const res = await getBilibiliDownloadConfig();
      if (!res.ok) {
        if (res.httpStatus === 404 || res.code === 404) {
          configUnavailableMsg = "服务端未注册 /api/v1/bilibili/downloads/config 接口";
        } else {
          configUnavailableMsg = res.msg || `配置查询失败 (${res.code})`;
        }
        renderCapabilityBar();
        return serverConfig;
      }
      configUnavailableMsg = "";
      configLoaded = true;
      if (res.data && typeof res.data === "object") {
        serverConfig = { ...DEFAULT_CONFIG, ...res.data };
      }
      applyConfigDefaultsToQuickForm();
      renderCapabilityBar();
      return serverConfig;
    } catch (err) {
      configUnavailableMsg = err.message || "网络异常，无法连接下载引擎";
      renderCapabilityBar();
      return serverConfig;
    }
  }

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
      btn.setAttribute("aria-selected", String(isSelected));
      const countEl = btn.querySelector(".filter-count");
      if (countEl && key in counts) {
        countEl.textContent = String(counts[key]);
      }
    }
  }

  function getFilteredTasks() {
    if (activeFilter === "all") return tasks;
    if (activeFilter === "active") return tasks.filter((t) => isActiveStatus(t.status));
    return tasks.filter((t) => String(t.status || "").toLowerCase() === activeFilter);
  }

  function renderTaskList() {
    updateFilterCounts();
    syncNavBadge();

    if (!taskListEl) return;
    taskListEl.replaceChildren();

    const visible = getFilteredTasks();
    if (emptyStateEl) {
      emptyStateEl.hidden = visible.length > 0;
    }
    if (visible.length === 0) {
      return;
    }

    const frag = document.createDocumentFragment();
    for (const task of visible) {
      frag.appendChild(buildTaskCard(task));
    }
    taskListEl.appendChild(frag);
  }

  function buildTaskCard(task) {
    const taskId = String(task.id || "");
    const statusInfo = formatTaskStatus(task.status, task.stage);
    const isBusy = busyTasks.has(taskId);
    const isCompleted = String(task.status || "").toLowerCase() === "completed";
    const isPaused = String(task.status || "").toLowerCase() === "paused";
    const isFailed = String(task.status || "").toLowerCase() === "failed";

    const card = document.createElement("article");
    card.className = `card bili-task-card is-${String(task.status || "queued").toLowerCase()}`;
    card.dataset.taskId = taskId;

    // 1. Cover thumbnail (proxied for CSP `img-src 'self' data: blob:`)
    const coverWrap = document.createElement("div");
    coverWrap.className = "bili-task-cover";

    const makeFallbackCover = () => {
      const fb = document.createElement("div");
      fb.className = "bili-task-cover-fallback plat-bilibili";
      fb.textContent = "B";
      return fb;
    };

    if (isSafeHttpUrl(task.cover_url)) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = "";
      img.src = buildProxyUrl(task.cover_url, { platform: "bilibili", mediaType: "image" });
      img.addEventListener("error", () => {
        img.replaceWith(makeFallbackCover());
      });
      coverWrap.appendChild(img);
    } else {
      coverWrap.appendChild(makeFallbackCover());
    }

    if (task.content_type) {
      const typeTag = document.createElement("span");
      typeTag.className = "bili-task-cover-tag";
      typeTag.textContent = getBilibiliContentTypeLabel(task.content_type);
      coverWrap.appendChild(typeTag);
    }

    // 2. Main content column
    const main = document.createElement("div");
    main.className = "bili-task-main";

    // Header row: title + status pill
    const headRow = document.createElement("div");
    headRow.className = "bili-task-head";

    const titleBox = document.createElement("div");
    titleBox.className = "bili-task-title-wrap";

    const titleEl = document.createElement("h3");
    titleEl.className = "bili-task-title";
    titleEl.textContent = task.title || task.url || `任务 ${taskId}`;
    titleEl.title = titleEl.textContent;
    titleBox.appendChild(titleEl);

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

    if (metaParts.length > 0) {
      const subEl = document.createElement("div");
      subEl.className = "bili-task-sub";
      subEl.textContent = metaParts.join(" · ");
      titleBox.appendChild(subEl);
    }

    const statusPill = document.createElement("span");
    statusPill.className = `badge ${statusInfo.badgeClass}${statusInfo.active ? " is-live-pill" : ""}`;
    statusPill.textContent = statusInfo.text;

    headRow.append(titleBox, statusPill);
    main.appendChild(headRow);

    // Spec badges row
    const badgesRow = document.createElement("div");
    badgesRow.className = "bili-task-badges";

    const addBadge = (text, cls = "badge-neutral") => {
      if (!text) return;
      const b = document.createElement("span");
      b.className = `badge ${cls}`;
      b.textContent = text;
      badgesRow.appendChild(b);
    };

    if (task.quality) addBadge(task.quality, "badge-accent");
    else if (task.qn > 0) addBadge(`qn=${task.qn}`, "badge-accent");
    if (task.codec) addBadge(String(task.codec).toUpperCase());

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
      addBadge([modeLabel, fmtLabel].filter(Boolean).join(" · "));
    }

    const muxerLabel = getMuxerLabel(task.muxer);
    if (muxerLabel) addBadge(muxerLabel);
    if (task.threads > 0) addBadge(`${task.threads} 线程`);
    if (task.speed_limit_kb > 0) addBadge(`限速 ${task.speed_limit_kb} KB/s`);
    if (task.cdn_host) addBadge(`CDN: ${task.cdn_host}`);

    if (badgesRow.childElementCount > 0) {
      main.appendChild(badgesRow);
    }

    // Progress bar + live telemetry
    const progressWrap = document.createElement("div");
    progressWrap.className = "bili-task-progress";

    let pct = Number(task.progress);
    if (!Number.isFinite(pct) || pct < 0) pct = 0;
    if (isCompleted) pct = 100;
    if (pct > 100) pct = 100;

    const track = document.createElement("div");
    track.className = "progress-track bili-progress-track";
    const fill = document.createElement("div");
    fill.className = `progress-fill bili-progress-fill${
      statusInfo.active
        ? " is-animated"
        : isCompleted
          ? " is-completed"
          : isPaused
            ? " is-paused"
            : isFailed
              ? " is-failed"
              : ""
    }`;
    fill.style.width = `${pct.toFixed(1)}%`;
    track.appendChild(fill);

    const telemetry = document.createElement("div");
    telemetry.className = "bili-task-telemetry";

    const teleLeft = document.createElement("div");
    teleLeft.className = "bili-task-tele-group";

    const pctSpan = document.createElement("strong");
    pctSpan.className = "bili-task-pct";
    pctSpan.textContent = `${pct.toFixed(1)}%`;
    teleLeft.appendChild(pctSpan);

    const sizeSpan = document.createElement("span");
    if (isCompleted && task.output_size > 0) {
      sizeSpan.textContent = `成品大小 ${formatBytes(task.output_size)}`;
    } else if (task.total_bytes > 0) {
      sizeSpan.textContent = `${formatBytes(task.downloaded_bytes || 0)} / ${formatBytes(task.total_bytes)}`;
    } else if (task.downloaded_bytes > 0) {
      sizeSpan.textContent = `已下载 ${formatBytes(task.downloaded_bytes)}`;
    } else {
      sizeSpan.textContent = statusInfo.active ? "准备传输..." : "--";
    }
    teleLeft.appendChild(sizeSpan);

    const teleRight = document.createElement("div");
    teleRight.className = "bili-task-tele-group";

    if (statusInfo.active && Number(task.speed_bytes_per_sec) > 0) {
      const speedSpan = document.createElement("span");
      speedSpan.className = "bili-task-speed";
      speedSpan.textContent = formatSpeed(task.speed_bytes_per_sec);
      teleRight.appendChild(speedSpan);
    }
    if (statusInfo.active && Number(task.eta_seconds) > 0) {
      const etaSpan = document.createElement("span");
      etaSpan.textContent = `剩余 ${formatEta(task.eta_seconds)}`;
      teleRight.appendChild(etaSpan);
    }
    if (task.output_file && isCompleted) {
      const fileSpan = document.createElement("span");
      fileSpan.className = "bili-task-filename";
      fileSpan.textContent = task.output_file;
      fileSpan.title = task.output_file;
      teleRight.appendChild(fileSpan);
    }
    const ts = task.completed_at || task.updated_at || task.created_at;
    if (ts && !statusInfo.active) {
      const timeSpan = document.createElement("span");
      timeSpan.textContent = ts;
      teleRight.appendChild(timeSpan);
    }

    telemetry.append(teleLeft, teleRight);
    progressWrap.append(track, telemetry);
    main.appendChild(progressWrap);

    // Error banner
    if (task.error) {
      const errBox = document.createElement("div");
      errBox.className = "bili-task-error";
      errBox.appendChild(createIconSvg("i-alert", "icon-xs"));
      const errTxt = document.createElement("span");
      errTxt.textContent = String(task.error);
      errBox.appendChild(errTxt);
      main.appendChild(errBox);
    }

    // Collapsible warnings
    if (Array.isArray(task.warnings) && task.warnings.length > 0) {
      const warnDetails = document.createElement("details");
      warnDetails.className = "bili-task-warnings";
      if (expandedWarnings.has(taskId)) {
        warnDetails.open = true;
      }
      warnDetails.addEventListener("toggle", () => {
        if (warnDetails.open) expandedWarnings.add(taskId);
        else expandedWarnings.delete(taskId);
      });

      const summaryEl = document.createElement("summary");
      summaryEl.textContent = `⚠ 查看 ${task.warnings.length} 条运行提示 / 降级警告`;
      warnDetails.appendChild(summaryEl);

      const ul = document.createElement("ul");
      for (const w of task.warnings) {
        const li = document.createElement("li");
        li.textContent = String(w);
        ul.appendChild(li);
      }
      warnDetails.appendChild(ul);
      main.appendChild(warnDetails);
    }

    // Extra asset download chips
    if (Array.isArray(task.assets) && task.assets.length > 0) {
      const assetsWrap = document.createElement("div");
      assetsWrap.className = "bili-task-assets";

      const label = document.createElement("span");
      label.className = "bili-task-assets-label";
      label.textContent = "附加资源:";
      assetsWrap.appendChild(label);

      for (const asset of task.assets) {
        if (!asset || !asset.name) continue;
        const a = document.createElement("a");
        a.className = "bili-asset-chip";
        a.href = buildBilibiliDownloadFileUrl(taskId, asset.name);
        a.download = "";
        a.title = `下载 ${asset.name}`;
        a.appendChild(createIconSvg("i-file", "icon-xs"));

        const txt = document.createElement("span");
        const sizeStr = asset.size > 0 ? ` (${formatBytes(asset.size)})` : "";
        txt.textContent = `${getAssetKindLabel(asset.kind)} · ${asset.name}${sizeStr}`;
        a.appendChild(txt);
        assetsWrap.appendChild(a);
      }
      main.appendChild(assetsWrap);
    }

    // Action buttons row
    const actionsRow = document.createElement("div");
    actionsRow.className = "bili-task-actions";

    if (statusInfo.active) {
      const btnPause = document.createElement("button");
      btnPause.type = "button";
      btnPause.className = "btn btn-secondary btn-sm";
      btnPause.disabled = isBusy;
      btnPause.append(createIconSvg("i-pause", "icon-xs"));
      const sp = document.createElement("span");
      sp.textContent = "暂停";
      btnPause.appendChild(sp);
      btnPause.addEventListener("click", () => handlePauseTask(taskId));
      actionsRow.appendChild(btnPause);
    }

    if (isPaused || isFailed) {
      const btnResume = document.createElement("button");
      btnResume.type = "button";
      btnResume.className = "btn btn-primary btn-sm";
      btnResume.disabled = isBusy;
      btnResume.append(createIconSvg(isFailed ? "i-refresh" : "i-play", "icon-xs"));
      const sp = document.createElement("span");
      sp.textContent = isFailed ? "重试" : "恢复下载";
      btnResume.appendChild(sp);
      btnResume.addEventListener("click", () => handleResumeTask(taskId));
      actionsRow.appendChild(btnResume);
    }

    if (isCompleted && task.file_ready) {
      const btnDownload = document.createElement("a");
      btnDownload.className = "btn btn-primary btn-sm";
      btnDownload.href = buildBilibiliDownloadFileUrl(taskId);
      btnDownload.download = "";
      btnDownload.append(createIconSvg("i-download", "icon-xs"));
      const sp = document.createElement("span");
      sp.textContent = "下载成品";
      btnDownload.appendChild(sp);
      actionsRow.appendChild(btnDownload);
    }

    // Inline delete with delete_files=true|false choice
    if (pendingDeleteId === taskId) {
      const confirmGroup = document.createElement("div");
      confirmGroup.className = "bili-delete-confirm";

      const btnDelRecord = document.createElement("button");
      btnDelRecord.type = "button";
      btnDelRecord.className = "btn btn-secondary btn-xs";
      btnDelRecord.disabled = isBusy;
      btnDelRecord.textContent = "仅删记录";
      btnDelRecord.addEventListener("click", () => handleDeleteTask(taskId, false));

      const btnDelWithFiles = document.createElement("button");
      btnDelWithFiles.type = "button";
      btnDelWithFiles.className = "btn btn-danger-ghost btn-xs";
      btnDelWithFiles.disabled = isBusy;
      btnDelWithFiles.textContent = "删除并清文件";
      btnDelWithFiles.addEventListener("click", () => handleDeleteTask(taskId, true));

      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "btn btn-ghost btn-xs";
      btnCancel.textContent = "取消";
      btnCancel.addEventListener("click", () => {
        pendingDeleteId = "";
        renderTaskList();
      });

      confirmGroup.append(btnDelRecord, btnDelWithFiles, btnCancel);
      actionsRow.appendChild(confirmGroup);
    } else {
      const btnDelete = document.createElement("button");
      btnDelete.type = "button";
      btnDelete.className = "btn btn-danger-ghost btn-sm";
      btnDelete.disabled = isBusy;
      btnDelete.append(createIconSvg("i-trash", "icon-xs"));
      const sp = document.createElement("span");
      sp.textContent = "删除";
      btnDelete.appendChild(sp);
      btnDelete.addEventListener("click", () => {
        pendingDeleteId = taskId;
        renderTaskList();
      });
      actionsRow.appendChild(btnDelete);
    }

    main.appendChild(actionsRow);
    card.append(coverWrap, main);
    return card;
  }

  async function handlePauseTask(taskId) {
    busyTasks.add(taskId);
    renderTaskList();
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
    renderTaskList();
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
    renderTaskList();
    try {
      const res = await deleteBilibiliDownload(taskId, deleteFiles);
      if (!res.ok) {
        showToast(res.msg || "删除任务失败", "error");
        return;
      }
      pendingDeleteId = "";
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

  async function refreshTasks({ silent = false } = {}) {
    if (fetchInFlight) return;
    fetchInFlight = true;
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
      summary = d.summary && typeof d.summary === "object"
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
      fetchInFlight = false;
      if (btnRefresh) btnRefresh.disabled = false;
      scheduleNextPoll();
    }
  }

  async function submitDownloadTask(payload, { navigateToTab = true } = {}) {
    try {
      const batchUrls = Array.isArray(payload?.urls) ? payload.urls.filter((u) => typeof u === "string" && u.trim()) : null;
      const chunks = [];
      if (batchUrls && batchUrls.length > MAX_BATCH_DOWNLOAD_URLS) {
        for (let i = 0; i < batchUrls.length; i += MAX_BATCH_DOWNLOAD_URLS) {
          chunks.push({ ...payload, urls: batchUrls.slice(i, i + MAX_BATCH_DOWNLOAD_URLS) });
        }
      } else {
        chunks.push(payload);
      }

      const createdAll = [];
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
        createdAll.push(...chunkTasks);
      }

      if (createdAll.length === 0 && partialError) {
        showToast(partialError, "error");
        return lastRes || { ok: false, msg: partialError };
      }

      const count = createdAll.length || 1;
      if (partialError) {
        showToast(`已提交前 ${count} 个任务，后续批次失败：${partialError}`, "error");
      } else if (chunks.length > 1) {
        showToast(`已分 ${chunks.length} 批成功提交 ${count} 个 B 站高速下载任务到队列`, "success");
      } else {
        showToast(`已成功提交 ${count} 个 B 站高速下载任务到队列`, "success");
      }

      // Refresh queue immediately so live progress starts right away
      await refreshTasks({ silent: true });
      if (navigateToTab && typeof onNavigateTab === "function") {
        onNavigateTab("downloads");
      }
      if (partialError) {
        return {
          ...lastRes,
          ok: false,
          partial: true,
          data: { task: createdAll[0] || null, tasks: createdAll },
        };
      }
      return {
        ...lastRes,
        ok: true,
        data: { task: createdAll[0] || null, tasks: createdAll },
      };
    } catch (err) {
      showToast(err.message || "提交高速下载请求异常", "error");
      return { ok: false, msg: err.message || "网络异常" };
    }
  }

  function syncQuickModeControls() {
    if (!quickMode || !quickContainer) return;
    const isAudioOnly = quickMode.value === "audio_only";
    quickContainer.disabled = isAudioOnly;
  }

  async function handleQuickSubmit() {
    const raw = (quickUrlInput?.value || "").trim();
    if (!raw) {
      showToast("请先输入或粘贴 B 站视频 / 番剧 / 课堂 / 合集 / 收藏夹 / UP 空间链接或 BV/av/ep/ss 号", "error");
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

    if (btnQuickSubmit) btnQuickSubmit.disabled = true;
    try {
      const res = await submitDownloadTask(payload, { navigateToTab: false });
      if (res.ok && quickUrlInput) {
        quickUrlInput.value = "";
      }
    } finally {
      if (btnQuickSubmit) btnQuickSubmit.disabled = false;
    }
  }

  // Bindings
  [quickThreads, quickSpeedLimit, quickTemplate, quickCdnMirror].forEach((el) => {
    el?.addEventListener("change", () => {
      quickFormTouched = true;
    });
  });

  quickMode?.addEventListener("change", syncQuickModeControls);
  syncQuickModeControls();

  const bindExtraFormatToggle = (cb, sel) => {
    if (!cb || !sel) return;
    const sync = () => {
      sel.disabled = !cb.checked;
    };
    cb.addEventListener("change", sync);
    sync();
  };
  bindExtraFormatToggle(quickExtraSubtitles, quickExtraSubFmt);
  bindExtraFormatToggle(quickExtraDanmaku, quickExtraDanmakuFmt);
  bindExtraFormatToggle(quickExtraMetadata, quickExtraMetaFmt);

  btnQuickPaste?.addEventListener("click", async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip && quickUrlInput) {
        quickUrlInput.value = quickUrlInput.value
          ? `${quickUrlInput.value.trim()}\n${clip.trim()}`
          : clip.trim();
      } else {
        showToast("剪贴板为空", "info");
      }
    } catch {
      showToast("浏览器未授权读取剪贴板，请使用 Ctrl+V 手动粘贴", "error");
    }
  });

  btnQuickClear?.addEventListener("click", () => {
    if (quickUrlInput) quickUrlInput.value = "";
  });

  btnQuickSubmit?.addEventListener("click", handleQuickSubmit);
  quickUrlInput?.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      handleQuickSubmit();
    }
  });

  btnRefresh?.addEventListener("click", () => {
    refreshConfig();
    refreshTasks({ silent: false });
  });

  for (const btn of filterButtons) {
    btn.addEventListener("click", () => {
      activeFilter = btn.dataset.status || "all";
      renderTaskList();
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPolling();
      updatePollStatusLabel("paused_hidden");
    } else if (isTabActive || countActiveTasks() > 0) {
      refreshTasks({ silent: true });
    }
  });

  window.addEventListener("beforeunload", stopPolling);

  function setTabActive(active) {
    isTabActive = Boolean(active);
    if (isTabActive) {
      if (!configLoaded) {
        refreshConfig();
      }
      refreshTasks({ silent: true });
    } else {
      scheduleNextPoll();
    }
  }

  return {
    refreshConfig,
    refreshTasks,
    getConfig: () => ({ ...serverConfig }),
    submitDownloadTask,
    setTabActive,
    stopPolling,
  };
}
