// Polymorphic 3.0 MediaData renderer: Video multi-bitrate, NetEase LRC bilingual player,
// High-res image gallery + Lightbox, interactive Live Photo cards, and Comment/Comment-Media tree.

import { buildProxyUrl, createBilibiliDownload, isSafeHttpUrl } from "./api.js";
import {
  buildSanitizedFilename,
  copyTextToClipboard,
  downloadBlobFile,
  formatCount,
  formatDuration,
  getBilibiliContentTypeLabel,
  getPlatformLabel,
  showToast,
} from "./platforms.js";
import { createJsonViewerElement } from "./json-viewer.js";

// --- Global Lightbox Controller ---
// Items are `{ image, video }`; a non-empty `video` marks a Live Photo that auto-plays inside the lightbox.
let lightboxState = { items: [], index: 0, platform: "auto", liveOn: true };
let lightboxBound = false;

function normalizeLightboxItem(it) {
  if (typeof it === "string") {
    return isSafeHttpUrl(it) ? { image: it, video: "" } : null;
  }
  if (it && typeof it === "object") {
    const image = isSafeHttpUrl(it.image) ? it.image : "";
    const video = isSafeHttpUrl(it.video) ? it.video : "";
    return image || video ? { image, video } : null;
  }
  return null;
}

function ensureLightboxBindings() {
  if (lightboxBound) return;
  lightboxBound = true;

  const modal = document.getElementById("lightboxModal");
  const closeBtn = document.getElementById("lightboxCloseBtn");
  const prevBtn = document.getElementById("lightboxPrevBtn");
  const nextBtn = document.getElementById("lightboxNextBtn");
  const liveToggle = document.getElementById("lightboxLiveToggle");

  if (!modal) return;

  closeBtn?.addEventListener("click", closeLightbox);
  prevBtn?.addEventListener("click", () => stepLightbox(-1));
  nextBtn?.addEventListener("click", () => stepLightbox(1));
  liveToggle?.addEventListener("click", () => {
    lightboxState.liveOn = !lightboxState.liveOn;
    updateLightboxView();
  });

  modal.addEventListener("click", (e) => {
    if (e.target === modal || e.target.classList.contains("lightbox-stage")) {
      closeLightbox();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (modal.hidden) return;
    if (e.key === "Escape") closeLightbox();
    if (e.key === "ArrowLeft") stepLightbox(-1);
    if (e.key === "ArrowRight") stepLightbox(1);
  });
}

/**
 * Opens the fullscreen viewer.
 * @param {Array<string|{image?: string, video?: string}>} items - image URLs, or Live Photo pairs
 */
export function openLightbox(items, startIndex = 0, platform = "auto") {
  ensureLightboxBindings();
  const valid = (items || []).map(normalizeLightboxItem).filter(Boolean);
  if (!valid.length) return;
  lightboxState = {
    items: valid,
    index: Math.max(0, Math.min(startIndex, valid.length - 1)),
    platform,
    liveOn: true,
  };
  const modal = document.getElementById("lightboxModal");
  if (modal) modal.hidden = false;
  updateLightboxView();
}

function stopLightboxVideo() {
  const video = document.getElementById("lightboxVideo");
  if (!video) return;
  video.pause();
  if (video.dataset.src) {
    video.removeAttribute("src");
    video.dataset.src = "";
    video.load();
  }
}

function closeLightbox() {
  stopLightboxVideo();
  const modal = document.getElementById("lightboxModal");
  if (modal) modal.hidden = true;
}

function stepLightbox(delta) {
  const len = lightboxState.items.length;
  if (len <= 1) return;
  lightboxState.index = (lightboxState.index + delta + len) % len;
  updateLightboxView();
}

function updateLightboxView() {
  const img = document.getElementById("lightboxImg");
  const video = document.getElementById("lightboxVideo");
  const counter = document.getElementById("lightboxCounter");
  const dlBtn = document.getElementById("lightboxDownloadBtn");
  const dlLabel = document.getElementById("lightboxDownloadLabel");
  const videoDlBtn = document.getElementById("lightboxVideoDownloadBtn");
  const liveToggle = document.getElementById("lightboxLiveToggle");
  const liveLabel = document.getElementById("lightboxLiveLabel");
  const prevBtn = document.getElementById("lightboxPrevBtn");
  const nextBtn = document.getElementById("lightboxNextBtn");

  const { platform } = lightboxState;
  const item = lightboxState.items[lightboxState.index];
  if (!item) return;
  const isLive = Boolean(item.video);
  // Video-only pairs always play; pairs with a still image follow the LIVE toggle
  const playLive = isLive && (lightboxState.liveOn || !item.image);

  if (img) {
    if (item.image) {
      img.src = buildProxyUrl(item.image, { platform, mediaType: "image" });
    } else {
      img.removeAttribute("src");
    }
    img.hidden = playLive || !item.image;
  }

  if (video) {
    if (playLive) {
      if (video.dataset.src !== item.video) {
        video.dataset.src = item.video;
        video.src = buildProxyUrl(item.video, { platform, mediaType: "video" });
      }
      if (item.image) {
        video.poster = buildProxyUrl(item.image, { platform, mediaType: "image" });
      } else {
        video.removeAttribute("poster");
      }
      video.hidden = false;
      video.muted = false;
      // Opened by a user click, so audible autoplay is usually allowed; fall back to muted if blocked
      video.play().catch(() => {
        video.muted = true;
        video.play().catch(() => {});
      });
    } else {
      video.hidden = true;
      stopLightboxVideo();
    }
  }

  if (counter) {
    counter.textContent = `${lightboxState.index + 1} / ${lightboxState.items.length}`;
  }
  if (dlBtn) {
    dlBtn.hidden = !item.image;
    if (item.image) {
      dlBtn.href = buildProxyUrl(item.image, { platform, mediaType: "image", download: true });
    }
    // For Live Photos the video download is the primary action
    dlBtn.classList.toggle("btn-primary", !isLive);
    dlBtn.classList.toggle("btn-ghost-light", isLive);
  }
  if (dlLabel) {
    dlLabel.textContent = isLive ? "下载静态图" : "下载无水印原图";
  }
  if (dlBtn) {
    // Keeps an accessible name when the text label is hidden on narrow screens
    dlBtn.title = isLive ? "下载静态图" : "下载无水印原图";
    dlBtn.setAttribute("aria-label", dlBtn.title);
  }
  if (videoDlBtn) {
    videoDlBtn.hidden = !isLive;
    if (isLive) {
      videoDlBtn.href = buildProxyUrl(item.video, { platform, mediaType: "video", download: true });
    }
  }
  if (liveToggle) {
    liveToggle.hidden = !(isLive && item.image);
    liveToggle.classList.toggle("is-on", playLive);
    liveToggle.setAttribute("aria-pressed", String(playLive));
  }
  if (liveLabel) {
    liveLabel.textContent = playLive ? "LIVE 播放中" : "静态图 · 点击播放 LIVE";
  }
  const multi = lightboxState.items.length > 1;
  if (prevBtn) prevBtn.hidden = !multi;
  if (nextBtn) nextBtn.hidden = !multi;
}

// --- LRC Bilingual Parser ---
function parseBilingualLyrics(lrcText, tlyricText) {
  const timeRegex = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

  const parseLines = (raw) => {
    const map = new Map();
    if (typeof raw !== "string" || !raw.trim()) return map;
    for (const row of raw.split(/\r?\n/)) {
      const times = [];
      let m;
      timeRegex.lastIndex = 0;
      while ((m = timeRegex.exec(row)) !== null) {
        const mins = Number(m[1]);
        const secs = Number(m[2]);
        const frac = m[3] ? Number(m[3].padEnd(3, "0")) / 1000 : 0;
        times.push(Math.round((mins * 60 + secs + frac) * 100) / 100);
      }
      const content = row.replace(timeRegex, "").trim();
      if (!times.length || !content) continue;
      for (const t of times) {
        const key = t.toFixed(2);
        map.set(key, { time: t, text: content });
      }
    }
    return map;
  };

  const mainMap = parseLines(lrcText);
  const transMap = parseLines(tlyricText);

  const merged = [];
  for (const [key, item] of mainMap.entries()) {
    const trans = transMap.get(key)?.text || "";
    merged.push({ time: item.time, text: item.text, trans });
  }
  merged.sort((a, b) => a.time - b.time);
  return merged;
}

/** Triggers browser downloads for same-origin proxy hrefs one by one to avoid being collapsed by the browser. */
export function triggerStaggeredDownloads(urls, intervalMs = 280) {
  urls.forEach((href, idx) => {
    setTimeout(() => {
      const a = document.createElement("a");
      a.href = href;
      a.download = "";
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, idx * intervalMs);
  });
}

function isNeteaseMusicPayload(media, platform) {
  if (platform === "netease") return true;
  const ex = media?.extra;
  if (!ex || typeof ex !== "object") return false;
  return typeof ex.level === "string" && (typeof ex.lyric === "string" || typeof ex.album === "string");
}

function isBilibiliPayload(media, platform) {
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
      ["ugc", "bangumi", "cheese", "space", "favlist", "season", "series"].includes(String(ex.content_type || "").toLowerCase())
  );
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

function buildMediaDownloadFilename(media, extra, qualityLabel = "", isBili = false) {
  if (isBili) {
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
  return buildSanitizedFilename([media?.title, qualityLabel || media?.quality], "media");
}

function normalizeBilibiliEpisodes(extra) {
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

/**
 * Renders a complete 3.0 MediaData card element.
 * @param {object} media - Normalized 3.0 MediaData object (`resp.data`)
 * @param {object} options - `{ rawResponse, platform, sourceUrl, biliDownloadConfig, onReparseWithParams, onNavigateTab, onSubmitBilibiliDownload }`
 */
export function renderMediaResultCard(media, options = {}) {
  const extra = media?.extra && typeof media.extra === "object" ? media.extra : {};
  const isBili = isBilibiliPayload(media, options.platform);
  const platform = isBili ? "bilibili" : options.platform || "auto";
  const isMusicWork = isNeteaseMusicPayload(media, platform);

  const card = document.createElement("article");
  card.className = "card media-result-card";

  // 1. Header: Author + Metadata + JSON toggle
  const header = document.createElement("div");
  header.className = "media-header";

  const authorRow = document.createElement("div");
  authorRow.className = "author-row";

  const authorName = media?.author?.name || (isMusicWork ? media?.music?.author : "") || "未知作者";
  const avatarUrl = media?.author?.avatar || "";

  if (isSafeHttpUrl(avatarUrl)) {
    const avatarImg = document.createElement("img");
    avatarImg.className = "author-avatar";
    avatarImg.alt = authorName;
    avatarImg.loading = "lazy";
    avatarImg.src = buildProxyUrl(avatarUrl, { platform, mediaType: "image" });
    avatarImg.addEventListener("error", () => {
      const fb = document.createElement("div");
      fb.className = "author-fallback";
      fb.textContent = authorName.slice(0, 1).toUpperCase();
      avatarImg.replaceWith(fb);
    });
    authorRow.appendChild(avatarImg);
  } else {
    const fb = document.createElement("div");
    fb.className = "author-fallback";
    fb.textContent = authorName.slice(0, 1).toUpperCase();
    authorRow.appendChild(fb);
  }

  const authorMeta = document.createElement("div");
  authorMeta.className = "author-meta";
  const h2 = document.createElement("h2");
  h2.textContent = authorName;

  const subRow = document.createElement("div");
  subRow.className = "author-sub";

  const typeBadge = document.createElement("span");
  typeBadge.className = "badge badge-accent";
  if (isMusicWork) {
    typeBadge.textContent = `音乐 · ${extra.level_label || extra.level || "高音质"}`;
  } else if (media.type === "live") {
    typeBadge.textContent = `实况 Live Photo (${(media.live_photo || []).length})`;
  } else if (media.type === "image") {
    typeBadge.textContent = `无水印图集 (${(media.images || []).length})`;
  } else {
    typeBadge.textContent = `无水印视频${media.quality ? ` · ${media.quality}` : ""}`;
  }
  subRow.appendChild(typeBadge);

  if (isBili && extra.content_type) {
    const ctBadge = document.createElement("span");
    ctBadge.className = "badge badge-bili";
    ctBadge.textContent = getBilibiliContentTypeLabel(extra.content_type);
    subRow.appendChild(ctBadge);
  }

  if (platform && platform !== "auto") {
    const platSpan = document.createElement("span");
    platSpan.textContent = getPlatformLabel(platform);
    subRow.appendChild(platSpan);
  }

  if (isBili && (extra.bvid || extra.ep_id)) {
    const idCode = document.createElement("code");
    idCode.textContent = extra.bvid || `ep${extra.ep_id}`;
    subRow.appendChild(idCode);
  }

  if (isBili && (extra.series_title || extra.collection?.title)) {
    const seriesSpan = document.createElement("span");
    seriesSpan.textContent = `所属: ${extra.collection?.title || extra.series_title}`;
    subRow.appendChild(seriesSpan);
  }

  if (media.publish_time) {
    const timeSpan = document.createElement("span");
    timeSpan.textContent = `发布于 ${media.publish_time}`;
    subRow.appendChild(timeSpan);
  }

  if (media?.author?.id) {
    const idSpan = document.createElement("span");
    idSpan.textContent = `ID: ${media.author.id}`;
    subRow.appendChild(idSpan);
  }

  authorMeta.append(h2, subRow);
  authorRow.appendChild(authorMeta);

  const headerActions = document.createElement("div");
  headerActions.className = "media-header-actions";

  let jsonPanelEl = null;
  if (options.rawResponse) {
    const btnToggleJson = document.createElement("button");
    btnToggleJson.type = "button";
    btnToggleJson.className = "btn btn-subtle btn-sm";
    btnToggleJson.textContent = "查看 3.0 原始 JSON";
    btnToggleJson.addEventListener("click", () => {
      if (!jsonPanelEl) {
        jsonPanelEl = createJsonViewerElement(options.rawResponse);
        card.appendChild(jsonPanelEl);
        btnToggleJson.textContent = "收起 3.0 原始 JSON";
      } else {
        jsonPanelEl.hidden = !jsonPanelEl.hidden;
        btnToggleJson.textContent = jsonPanelEl.hidden ? "查看 3.0 原始 JSON" : "收起 3.0 原始 JSON";
      }
    });
    headerActions.appendChild(btnToggleJson);
  }

  header.append(authorRow, headerActions);
  card.appendChild(header);

  // 1B. Bilibili VIP / High-Quality Unlock Hint
  if (isBili && extra.is_vip_required) {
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

    if (typeof options.onNavigateTab === "function") {
      const btnAuth = document.createElement("button");
      btnAuth.type = "button";
      btnAuth.className = "btn btn-primary btn-xs";
      btnAuth.textContent = "前往 B 站扫码登录";
      btnAuth.addEventListener("click", () => options.onNavigateTab("auth"));
      vipBanner.appendChild(btnAuth);
    }

    card.appendChild(vipBanner);
  }

  // 2. Title, Description & Copywriting Tags
  if (media.title || media.desc) {
    const copyBox = document.createElement("div");
    copyBox.className = "work-copy-box";

    if (media.title) {
      const titleEl = document.createElement("h3");
      titleEl.className = "work-title";
      titleEl.textContent = media.title;
      copyBox.appendChild(titleEl);
    }

    if (media.desc && media.desc !== media.title) {
      const descEl = document.createElement("p");
      descEl.className = "work-desc";
      descEl.textContent = media.desc;
      copyBox.appendChild(descEl);
    }

    const tags = Array.isArray(extra?.copywriting?.tags) ? extra.copywriting.tags : [];
    if (tags.length > 0) {
      const tagWrap = document.createElement("div");
      tagWrap.className = "tag-list";
      for (const tag of tags.slice(0, 18)) {
        const span = document.createElement("span");
        span.className = "hashtag";
        span.textContent = String(tag).startsWith("#") ? String(tag) : `#${tag}`;
        tagWrap.appendChild(span);
      }
      copyBox.appendChild(tagWrap);
    }

    const copyBtnRow = document.createElement("div");
    copyBtnRow.style.marginTop = "10px";
    const copyTextBtn = document.createElement("button");
    copyTextBtn.type = "button";
    copyTextBtn.className = "btn btn-ghost btn-xs";
    copyTextBtn.textContent = "复制标题与文案";
    copyTextBtn.addEventListener("click", async () => {
      const combined = [media.title, media.desc !== media.title ? media.desc : ""]
        .filter(Boolean)
        .join("\n\n");
      const ok = await copyTextToClipboard(combined);
      showToast(ok ? "已复制作品文案" : "复制失败", ok ? "success" : "error");
    });
    copyBtnRow.appendChild(copyTextBtn);
    copyBox.appendChild(copyBtnRow);

    card.appendChild(copyBox);
  }

  // 3. Statistics Strip (`extra.statistics`)
  if (extra.statistics && typeof extra.statistics === "object") {
    const statDefs = [
      ["play_count", "播放"],
      ["digg_count", "点赞"],
      ["comment_count", "评论"],
      ["collect_count", "收藏"],
      ["share_count", "分享"],
    ];
    const strip = document.createElement("div");
    strip.className = "stats-strip";
    for (const [key, label] of statDefs) {
      const formatted = formatCount(extra.statistics[key]);
      if (formatted !== null) {
        const item = document.createElement("div");
        item.className = "stat-item";
        const l = document.createElement("span");
        l.className = "stat-label";
        l.textContent = label;
        const v = document.createElement("span");
        v.className = "stat-val";
        v.textContent = formatted;
        item.append(l, v);
        strip.appendChild(item);
      }
    }
    if (strip.childElementCount > 0) {
      card.appendChild(strip);
    }
  }

  // 4A. NetEase Music Studio Renderer
  if (isMusicWork && isSafeHttpUrl(media.url)) {
    card.appendChild(buildMusicStudioSection(media, extra, options));
  }

  // Shared stream state bridge between Video Section, Bilibili Engine Panel, Episode Selector, and BGM Strip
  let bgmSyncCallback = null;
  const biliStreamContext = {
    selectedVideo: null,
    selectedAudio: null,
    getEngineOptions: null,
    onStreamSelectionChange: [],
  };

  // 4B. Video Multi-Quality Player Section
  if (!isMusicWork && isSafeHttpUrl(media.url)) {
    card.appendChild(
      buildVideoSection(media, extra, platform, {
        ...options,
        isBili,
        biliStreamContext,
        onAudioTrackChanged: (track) => {
          if (typeof bgmSyncCallback === "function") bgmSyncCallback(track);
        },
      })
    );
  }

  // 4B-2. Collapsible Bilibili High-Speed Download Engine Panel
  if (isBili && !isMusicWork) {
    card.appendChild(buildBilibiliDownloadEnginePanel(media, extra, options, biliStreamContext));
  }

  // 4B-3. Unified Bilibili Episode / Collection Selector
  if (isBili) {
    const episodes = normalizeBilibiliEpisodes(extra);
    if (episodes.length > 1 || Boolean(extra.collection)) {
      card.appendChild(buildBilibiliEpisodeSelector(episodes, extra, options, biliStreamContext));
    }
  }

  // 4C. Live Photo Gallery Section
  if (Array.isArray(media.live_photo) && media.live_photo.length > 0) {
    card.appendChild(buildLivePhotoSection(media.live_photo, platform));
  }

  // 4D. High-Res Image Gallery Section
  if (Array.isArray(media.images) && media.images.length > 0) {
    card.appendChild(buildImageGallerySection(media.images, platform));
  }

  // 5. Background Music / DASH Companion Audio Strip
  if (!isMusicWork && media.music && isSafeHttpUrl(media.music.url)) {
    const isDashAudio = extra.stream_mode === "dash" || (isBili && Array.isArray(extra.dash_audio) && extra.dash_audio.length > 0);
    const bgmObj = buildBgmStrip(media.music, platform, isDashAudio, media, extra);
    bgmSyncCallback = bgmObj.syncAudioTrack;
    card.appendChild(bgmObj.el);
  }

  // 6. Comments & Comment Media Section (`extra.comments`, `extra.comment_status`, `extra.media_items`)
  if (extra.comment_status || (Array.isArray(extra.comments) && extra.comments.length > 0)) {
    card.appendChild(buildCommentsSection(extra, platform, options));
  }

  return card;
}

function buildVideoSection(media, extra, platform, options) {
  const isBili = Boolean(options.isBili);
  const streamCtx = options.biliStreamContext || null;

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

  if (selectedAudio) {
    dashAudioEl = document.createElement("audio");
    dashAudioEl.preload = "auto";
    dashAudioEl.hidden = true;
    dashAudioEl.src = buildProxyUrl(selectedAudio.url, { platform, mediaType: "audio" });
    playerBox.appendChild(dashAudioEl);

    const syncAudioClock = (force = false) => {
      if (!dashAudioEl || Number.isNaN(videoEl.currentTime)) return;
      if (force || Math.abs((dashAudioEl.currentTime || 0) - videoEl.currentTime) > 0.25) {
        try {
          dashAudioEl.currentTime = videoEl.currentTime;
        } catch {
          // ignore before audio metadata loads
        }
      }
    };

    videoEl.addEventListener("play", () => {
      syncAudioClock(true);
      dashAudioEl.playbackRate = videoEl.playbackRate || 1;
      dashAudioEl.volume = videoEl.volume;
      dashAudioEl.muted = videoEl.muted;
      dashAudioEl.play().catch(() => {});
    });
    videoEl.addEventListener("pause", () => dashAudioEl.pause());
    videoEl.addEventListener("waiting", () => dashAudioEl.pause());
    videoEl.addEventListener("playing", () => {
      syncAudioClock(true);
      if (!videoEl.paused) dashAudioEl.play().catch(() => {});
    });
    videoEl.addEventListener("seeking", () => syncAudioClock(true));
    videoEl.addEventListener("seeked", () => {
      syncAudioClock(true);
      if (!videoEl.paused) dashAudioEl.play().catch(() => {});
    });
    videoEl.addEventListener("ratechange", () => {
      dashAudioEl.playbackRate = videoEl.playbackRate || 1;
    });
    videoEl.addEventListener("volumechange", () => {
      dashAudioEl.volume = videoEl.volume;
      dashAudioEl.muted = videoEl.muted;
    });
    videoEl.addEventListener("timeupdate", () => {
      if (!videoEl.paused) syncAudioClock(false);
    });
    videoEl.addEventListener("ended", () => dashAudioEl.pause());
  }

  const sidePanel = document.createElement("div");
  sidePanel.className = "stream-side-panel";

  // Build deduplicated video stream candidates list (combining extra.dash_video + video_backup + media.url)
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
    for (const dv of extra.dash_video) {
      pushStream(dv, false);
    }
  }
  if (Array.isArray(media.video_backup)) {
    for (const bk of media.video_backup) {
      pushStream(bk, false);
    }
  }

  let selectedVideo = streams[0] || {
    url: media.url,
    qn: 0,
    label: media.quality || "",
    codec: "",
    format: "mp4",
  };

  const notifyStreamContext = () => {
    if (!streamCtx) return;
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

  // Download & Direct Link Box
  const dlBox = document.createElement("div");
  dlBox.className = "side-box";

  const dlTitle = document.createElement("h4");
  dlTitle.className = "side-box-title";
  const durStr = formatDuration(media.duration);
  dlTitle.textContent = `无水印下载${durStr ? ` · 时长 ${durStr}` : ""}`;

  const dlActions = document.createElement("div");
  dlActions.className = "download-actions-col";

  const btnProxyDl = document.createElement("a");
  btnProxyDl.className = "btn btn-primary";
  btnProxyDl.download = "";

  const rowSecondary = document.createElement("div");
  rowSecondary.className = "download-actions-row";

  const btnCopyDirect = document.createElement("button");
  btnCopyDirect.type = "button";
  btnCopyDirect.className = "btn btn-secondary btn-sm";
  btnCopyDirect.style.flex = "1";
  btnCopyDirect.textContent = "复制原始视频直链";
  btnCopyDirect.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(selectedVideo.url);
    showToast(ok ? "已复制当前画质视频直链" : "复制失败", ok ? "success" : "error");
  });

  rowSecondary.appendChild(btnCopyDirect);

  if (isSafeHttpUrl(media.cover)) {
    const btnCoverDl = document.createElement("a");
    btnCoverDl.className = "btn btn-subtle btn-sm";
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

  const syncDownloadHref = () => {
    const fname = buildMediaDownloadFilename(media, extra, selectedVideo.label, isBili);
    btnProxyDl.href = buildProxyUrl(selectedVideo.url, {
      platform,
      mediaType: "video",
      audioUrl: selectedAudio?.url || undefined,
      filename: fname,
      download: true,
    });
    btnProxyDl.textContent = selectedAudio
      ? `流式下载当前画质有声 MP4 (${selectedVideo.label || "默认"})`
      : "下载当前画质无水印视频";
  };
  syncDownloadHref();

  dlActions.append(btnProxyDl, rowSecondary);
  dlBox.append(dlTitle, dlActions);
  sidePanel.appendChild(dlBox);

  // Quality / Video Stream Switcher Box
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
        syncDownloadHref();
        notifyStreamContext();
      });

      qList.appendChild(btn);
    });

    qBox.append(qHead, qList);

    // Available quality tiers discovery strip (re-fetch unlocked tiers / highlight VIP-locked tiers)
    if (isBili && Array.isArray(extra.available_qualities) && extra.available_qualities.length > 0) {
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
            const pill = document.createElement("span");
            pill.className = "bili-tier-pill is-locked";
            pill.textContent = `🔒 ${q.label || q.desc || `qn=${q.id}`}`;
            pill.title = "需登录 B 站账号或大会员权限方可解锁此清晰度";
            tierWrap.appendChild(pill);
          }
        }
        qBox.appendChild(tierWrap);
      }
    }

    sidePanel.appendChild(qBox);
  }

  // DASH Audio Track Switcher Box
  if (audioTracks.length > 0) {
    const aBox = document.createElement("div");
    aBox.className = "side-box";
    const aHead = document.createElement("h4");
    aHead.className = "side-box-title";
    aHead.textContent = `DASH 音轨选择 (${audioTracks.length})`;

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

        syncDownloadHref();
        notifyStreamContext();
        if (typeof options.onAudioTrackChanged === "function") {
          options.onAudioTrackChanged(tr);
        }
        showToast(`已切换音轨：${tr.label}`, "info");
      });

      aList.appendChild(btn);
    });

    aBox.append(aHead, aList);
    sidePanel.appendChild(aBox);
  }

  grid.append(playerBox, sidePanel);
  return grid;
}

function buildBilibiliDownloadEnginePanel(media, extra, options, streamCtx) {
  const cfg = options.biliDownloadConfig || {};
  const details = document.createElement("details");
  details.className = "bili-dl-panel";
  details.open = true;

  const summary = document.createElement("summary");
  summary.className = "bili-dl-panel-summary";

  const summaryLeft = document.createElement("div");
  summaryLeft.className = "bili-dl-summary-left";
  const badge = document.createElement("span");
  badge.className = "badge badge-bili";
  badge.textContent = "多线程引擎";
  const titleSpan = document.createElement("strong");
  titleSpan.textContent = "B 站高速下载";
  const streamSummary = document.createElement("span");
  streamSummary.className = "bili-dl-stream-summary";
  summaryLeft.append(badge, titleSpan, streamSummary);

  const summaryRight = document.createElement("span");
  summaryRight.className = "bili-dl-summary-hint";
  summaryRight.textContent = "展开 / 收起配置";

  summary.append(summaryLeft, summaryRight);
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "bili-dl-panel-body";

  // Helper to build labeled select/input fields safely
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
    for (const [val, text] of pairs) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      if (val === defaultVal) opt.selected = true;
      sel.appendChild(opt);
    }
    return sel;
  };

  const modeSelect = makeSelect(
    [
      ["video_audio", "音视频合并 (推荐)"],
      ["video_only", "仅视频 (无声)"],
      ["audio_only", "仅音频"],
    ],
    "video_audio"
  );

  const containerSelect = makeSelect(
    [
      ["mp4", "MP4 (通用兼容)"],
      ["mkv", "MKV (多轨/章节友好)"],
    ],
    "mp4"
  );

  const audioFormatSelect = makeSelect(
    [
      ["original", "原音轨 (无损直出)"],
      ["mp3", "转码 MP3 (需 FFmpeg)"],
    ],
    "original"
  );

  const maxThreads = Number(cfg.max_threads) || 10;
  const threadsInput = document.createElement("input");
  threadsInput.type = "number";
  threadsInput.className = "text-input";
  threadsInput.min = "1";
  threadsInput.max = String(maxThreads);
  threadsInput.value = String(cfg.default_threads || 4);

  const speedLimitInput = document.createElement("input");
  speedLimitInput.type = "number";
  speedLimitInput.className = "text-input";
  speedLimitInput.min = "0";
  speedLimitInput.step = "100";
  speedLimitInput.value = String(cfg.speed_limit_kb || 0);
  speedLimitInput.placeholder = "0 表示不限速";

  const templateInput = document.createElement("input");
  templateInput.type = "text";
  templateInput.className = "text-input";
  templateInput.placeholder = cfg.default_filename_template || "{title}<_P{page}_{part}>_{bvid}_{quality}";

  const controlsGrid = document.createElement("div");
  controlsGrid.className = "bili-dl-grid";
  controlsGrid.append(
    makeField("下载模式", modeSelect),
    makeField("封装容器", containerSelect),
    makeField("音频格式", audioFormatSelect),
    makeField(`并发线程 (1-${maxThreads})`, threadsInput),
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

  // CDN Mirror Fallback switch
  const cdnLabel = document.createElement("label");
  cdnLabel.className = "switch-field bili-cdn-switch";
  const cdnSwitch = document.createElement("input");
  cdnSwitch.type = "checkbox";
  cdnSwitch.className = "switch";
  cdnSwitch.checked = cfg.cdn_mirror_fallback !== false;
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
    cb.checked = defaultChecked;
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

  const exCover = makeExtraCheck("封面图", false);
  const exEmbedCover = makeExtraCheck("内嵌封面", false);
  const exSubtitles = makeExtraCheck(
    "字幕",
    false,
    [
      ["srt", "SRT"],
      ["ass", "ASS"],
      ["json", "JSON"],
    ],
    "srt"
  );
  const exDanmaku = makeExtraCheck(
    "弹幕",
    false,
    [
      ["ass", "ASS"],
      ["xml", "XML"],
    ],
    "ass"
  );
  const exChapters = makeExtraCheck("章节", false);
  const exMetadata = makeExtraCheck(
    "元数据",
    false,
    [
      ["nfo", "NFO"],
      ["json", "JSON"],
    ],
    "nfo"
  );

  extrasSection.append(extrasHeading, extrasGrid);

  // Dual Action Buttons
  const actionsBar = document.createElement("div");
  actionsBar.className = "bili-dl-actions";

  const btnSubmitEngine = document.createElement("button");
  btnSubmitEngine.type = "button";
  btnSubmitEngine.className = "btn btn-primary";
  btnSubmitEngine.textContent = "提交高速下载（多线程引擎）";

  const btnStreamProxy = document.createElement("a");
  btnStreamProxy.className = "btn btn-secondary";
  btnStreamProxy.download = "";
  btnStreamProxy.textContent = "即时流式下载（代理）";

  actionsBar.append(btnSubmitEngine, btnStreamProxy);

  const collectEngineOptions = () => {
    const sv = streamCtx?.selectedVideo;
    const sa = streamCtx?.selectedAudio;
    const opts = {
      mode: modeSelect.value || "video_audio",
      container: containerSelect.value || "mp4",
      audio_format: audioFormatSelect.value || "original",
      cdn_mirror_fallback: cdnSwitch.checked,
      extras: {
        cover: exCover.cb.checked,
        embed_cover: exEmbedCover.cb.checked,
        subtitles: exSubtitles.cb.checked,
        subtitle_format: exSubtitles.sel?.value || "srt",
        danmaku: exDanmaku.cb.checked,
        danmaku_format: exDanmaku.sel?.value || "ass",
        chapters: exChapters.cb.checked,
        metadata: exMetadata.cb.checked,
        metadata_format: exMetadata.sel?.value || "nfo",
      },
    };
    if (sv?.qn > 0) opts.qn = sv.qn;
    if (sv?.label) opts.quality = sv.label;
    if (sv?.codec) opts.codec = sv.codec;
    if (sa?.id > 0) opts.audio_id = sa.id;

    const tVal = parseInt(threadsInput.value, 10);
    if (Number.isFinite(tVal) && tVal >= 1) {
      opts.threads = Math.min(maxThreads, Math.max(1, tVal));
    }
    const sVal = parseInt(speedLimitInput.value, 10);
    if (Number.isFinite(sVal) && sVal >= 0) {
      opts.speed_limit_kb = sVal;
    }
    const tmpl = templateInput.value.trim();
    if (tmpl) {
      opts.filename_template = tmpl;
    }
    return opts;
  };

  if (streamCtx) {
    streamCtx.getEngineOptions = collectEngineOptions;
  }

  const syncProxyAndSummary = () => {
    const sv = streamCtx?.selectedVideo;
    const sa = streamCtx?.selectedAudio;
    const mode = modeSelect.value || "video_audio";
    containerSelect.disabled = mode === "audio_only";

    const parts = [];
    if (sv?.label) parts.push(sv.label);
    if (sv?.codec) parts.push(sv.codec.toUpperCase());
    if (sa?.label) parts.push(sa.label);
    streamSummary.textContent = parts.length ? parts.join(" · ") : "已就绪";

    const fname = buildMediaDownloadFilename(
      media,
      extra,
      mode === "audio_only" ? sa?.rawLabel || "audio" : sv?.label || "",
      true
    );

    if (mode === "audio_only" && sa?.url && isSafeHttpUrl(sa.url)) {
      btnStreamProxy.href = buildProxyUrl(sa.url, {
        platform: "bilibili",
        mediaType: "audio",
        filename: fname,
        download: true,
      });
      btnStreamProxy.textContent = "即时流式下载纯音频（代理）";
      btnStreamProxy.removeAttribute("aria-disabled");
    } else if (sv?.url && isSafeHttpUrl(sv.url)) {
      const includeAudio = mode === "video_audio" && sa?.url && isSafeHttpUrl(sa.url);
      btnStreamProxy.href = buildProxyUrl(sv.url, {
        platform: "bilibili",
        mediaType: "video",
        audioUrl: includeAudio ? sa.url : undefined,
        filename: fname,
        download: true,
      });
      btnStreamProxy.textContent =
        mode === "video_only"
          ? "即时流式下载纯视频（代理）"
          : includeAudio
            ? "即时流式下载有声 MP4（代理）"
            : "即时流式下载（代理）";
      btnStreamProxy.removeAttribute("aria-disabled");
    }
  };

  modeSelect.addEventListener("change", syncProxyAndSummary);
  if (streamCtx) {
    streamCtx.onStreamSelectionChange.push(syncProxyAndSummary);
  }
  syncProxyAndSummary();

  btnSubmitEngine.addEventListener("click", async () => {
    const targetUrl = resolveCanonicalBilibiliUrl(media, extra, options.sourceUrl);
    if (!targetUrl) {
      showToast("缺少有效的 B 站目标链接，无法提交下载任务", "error");
      return;
    }
    const payload = {
      url: targetUrl,
      ...collectEngineOptions(),
    };
    btnSubmitEngine.disabled = true;
    try {
      if (typeof options.onSubmitBilibiliDownload === "function") {
        await options.onSubmitBilibiliDownload(payload, { navigateToTab: true });
      } else {
        const res = await createBilibiliDownload(payload);
        if (!res.ok) {
          showToast(res.msg || "提交高速下载失败", "error");
        } else {
          showToast("已提交 B 站高速下载任务", "success");
          if (typeof options.onNavigateTab === "function") options.onNavigateTab("downloads");
        }
      }
    } finally {
      btnSubmitEngine.disabled = false;
    }
  });

  body.append(controlsGrid, templateRow, extrasSection, actionsBar);
  details.appendChild(body);
  return details;
}

function buildBilibiliEpisodeSelector(episodes, extra, options, streamCtx) {
  const section = document.createElement("section");
  section.className = "bili-episodes-section";

  const head = document.createElement("div");
  head.className = "bili-episodes-head";

  const titleWrap = document.createElement("div");
  titleWrap.className = "bili-episodes-title-wrap";

  const title = document.createElement("strong");
  const colTitle = extra.collection?.title || extra.series_title || extra.season?.title || "";
  const totalCount = extra.total_episodes || extra.collection?.total || episodes.length;
  title.textContent = colTitle
    ? `分集 / 合集选集 · 《${colTitle}》`
    : `分集 / 合集选集`;

  const countBadge = document.createElement("span");
  countBadge.className = "badge badge-neutral";
  countBadge.textContent =
    totalCount > episodes.length
      ? `当前 ${episodes.length} / 共 ${totalCount} 项`
      : `共 ${episodes.length} 项`;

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
  if (episodes.length > 12) {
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

  const currentEpId = String(extra.ep_id || "");
  const currentBvid = String(extra.bvid || "");
  const currentPage = Number(extra.page || 1);

  const isCurrentEpisode = (ep) => {
    if (currentEpId && ep.epId) return String(ep.epId) === currentEpId;
    if (currentBvid && ep.bvid) {
      if (ep.bvid !== currentBvid) return false;
      if (ep.page > 0) return ep.page === currentPage;
      return true;
    }
    return ep.page > 0 && ep.page === currentPage;
  };

  const getVisibleIndices = () => {
    const out = [];
    episodes.forEach((ep, idx) => {
      if (!searchQuery) {
        out.push(idx);
        return;
      }
      const hay = `${ep.title} ${ep.part} ${ep.section} ${ep.bvid} ${ep.epId}`.toLowerCase();
      if (hay.includes(searchQuery)) out.push(idx);
    });
    return out;
  };

  const syncSelectionSummary = () => {
    const count = selectedIndices.size;
    selCountSpan.textContent = `已选 ${count} 项`;
    btnBatchSubmit.disabled = count === 0;
    btnBatchSubmit.textContent = count > 0 ? `批量提交高速下载 (${count})` : "批量提交高速下载";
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
      const ep = episodes[idx];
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

      const isMultiP = Boolean(ep.part && ep.bvid && ep.bvid === currentBvid && ep.page > 0);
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
      if (ep.bvid && ep.bvid !== currentBvid) metaParts.push(ep.bvid);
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
      frag.appendChild(item);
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
        : { mode: "video_audio", container: "mp4", audio_format: "original", cdn_mirror_fallback: true };

    const payload = {
      ...baseOpts,
      urls,
    };

    btnBatchSubmit.disabled = true;
    try {
      if (typeof options.onSubmitBilibiliDownload === "function") {
        await options.onSubmitBilibiliDownload(payload, { navigateToTab: true });
      } else {
        const res = await createBilibiliDownload(payload);
        if (!res.ok) {
          showToast(res.msg || "批量提交高速下载失败", "error");
        } else {
          showToast(`已提交 ${urls.length} 集到 B 站高速下载队列`, "success");
          if (typeof options.onNavigateTab === "function") options.onNavigateTab("downloads");
        }
      }
    } finally {
      syncSelectionSummary();
    }
  });

  renderList();
  return section;
}

function buildMusicStudioSection(media, extra, options) {
  const studio = document.createElement("div");
  studio.className = "music-studio";

  const leftCol = document.createElement("div");
  leftCol.className = "music-cover-col";

  const coverUrl = media.cover || media?.music?.cover || "";
  if (isSafeHttpUrl(coverUrl)) {
    const vinyl = document.createElement("div");
    vinyl.className = "vinyl-wrap";
    const img = document.createElement("img");
    img.alt = media.title || "专辑封面";
    img.src = buildProxyUrl(coverUrl, { platform: "netease", mediaType: "image" });
    vinyl.appendChild(img);
    leftCol.appendChild(vinyl);
  }

  const metaLine = document.createElement("div");
  metaLine.className = "quality-sub";
  const metaParts = [];
  if (extra.album) metaParts.push(`专辑《${extra.album}》`);
  if (extra.br) metaParts.push(`${Math.round(Number(extra.br) / 1000)} kbps`);
  if (extra.encode_type) metaParts.push(String(extra.encode_type).toUpperCase());
  if (media.size_label) metaParts.push(media.size_label);
  metaLine.textContent = metaParts.join(" · ");
  leftCol.appendChild(metaLine);

  if (extra.is_trial) {
    const trialBadge = document.createElement("span");
    trialBadge.className = "badge badge-warn";
    trialBadge.textContent = "VIP 试听片段（配置网易云 Cookie 可解锁完整无损）";
    leftCol.appendChild(trialBadge);
  }

  const audioEl = document.createElement("audio");
  audioEl.controls = true;
  audioEl.className = "music-audio-el";
  audioEl.src = buildProxyUrl(media.url, { platform: "netease", mediaType: "audio" });
  leftCol.appendChild(audioEl);

  const actionRow = document.createElement("div");
  actionRow.className = "download-actions-row";
  actionRow.style.width = "100%";

  const dlAudioBtn = document.createElement("a");
  dlAudioBtn.className = "btn btn-primary btn-sm";
  dlAudioBtn.style.flex = "1";
  dlAudioBtn.href = buildProxyUrl(media.url, { platform: "netease", mediaType: "audio", download: true });
  dlAudioBtn.download = "";
  dlAudioBtn.textContent = "下载音频文件";

  const copyAudioBtn = document.createElement("button");
  copyAudioBtn.type = "button";
  copyAudioBtn.className = "btn btn-secondary btn-sm";
  copyAudioBtn.textContent = "复制直链";
  copyAudioBtn.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(media.url);
    showToast(ok ? "已复制音频直链" : "复制失败", ok ? "success" : "error");
  });

  actionRow.append(dlAudioBtn, copyAudioBtn);
  leftCol.appendChild(actionRow);

  // Quick level switcher
  if (typeof options.onReparseWithParams === "function") {
    const levelSelect = document.createElement("select");
    levelSelect.className = "select-input select-sm";
    const levels = [
      ["standard", "切换音质: 标准 (standard)"],
      ["exhigh", "切换音质: 极高 (exhigh)"],
      ["lossless", "切换音质: 无损 (lossless)"],
      ["hires", "切换音质: Hi-Res (hires)"],
      ["sky", "切换音质: 沉浸环绕声 (sky)"],
      ["jyeffect", "切换音质: 高清环绕声 (jyeffect)"],
      ["jymaster", "切换音质: 超清母带 (jymaster)"],
    ];
    for (const [val, text] of levels) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = text;
      if (val === extra.level) opt.selected = true;
      levelSelect.appendChild(opt);
    }
    levelSelect.addEventListener("change", () => {
      options.onReparseWithParams({ level: levelSelect.value });
    });
    leftCol.appendChild(levelSelect);
  }

  // Right Column: Synchronized Bilingual Lyrics
  const lyricsBox = document.createElement("div");
  lyricsBox.className = "lyrics-box";

  const lrcToolbar = document.createElement("div");
  lrcToolbar.className = "lyrics-toolbar";
  const lrcTitle = document.createElement("span");
  lrcTitle.textContent = extra.tlyric ? "双语同步歌词（点击任意歌词跳转播放）" : "同步滚动歌词";

  const lrcBtns = document.createElement("div");
  lrcBtns.className = "download-actions-row";
  if (extra.lyric) {
    const dlLrcBtn = document.createElement("button");
    dlLrcBtn.type = "button";
    dlLrcBtn.className = "btn btn-ghost btn-xs";
    dlLrcBtn.textContent = "下载 .lrc 歌词";
    dlLrcBtn.addEventListener("click", () => {
      const safeTitle = (media.title || "lyrics").replace(/[\\/:*?"<>|]/g, "_");
      downloadBlobFile(extra.lyric, `${safeTitle}.lrc`, "text/plain;charset=utf-8");
    });
    lrcBtns.appendChild(dlLrcBtn);
  }
  lrcToolbar.append(lrcTitle, lrcBtns);

  const lrcScroll = document.createElement("div");
  lrcScroll.className = "lyrics-scroll";

  const parsedLines = parseBilingualLyrics(extra.lyric, extra.tlyric);
  if (parsedLines.length === 0) {
    const emptyLrc = document.createElement("p");
    emptyLrc.style.color = "var(--text-muted)";
    emptyLrc.style.textAlign = "center";
    emptyLrc.style.marginTop = "90px";
    emptyLrc.textContent = extra.lyric ? extra.lyric : "纯音乐或暂无滚动歌词";
    lrcScroll.appendChild(emptyLrc);
  } else {
    const lineEls = parsedLines.map((item) => {
      const row = document.createElement("div");
      row.className = "lyric-line";
      row.textContent = item.text;
      if (item.trans) {
        const transSpan = document.createElement("span");
        transSpan.className = "lyric-trans";
        transSpan.textContent = item.trans;
        row.appendChild(transSpan);
      }
      row.addEventListener("click", () => {
        audioEl.currentTime = item.time;
        audioEl.play().catch(() => {});
      });
      lrcScroll.appendChild(row);
      return row;
    });

    let activeIdx = -1;
    audioEl.addEventListener("timeupdate", () => {
      const t = audioEl.currentTime;
      let idx = -1;
      for (let i = 0; i < parsedLines.length; i++) {
        if (t + 0.15 >= parsedLines[i].time) {
          idx = i;
        } else {
          break;
        }
      }
      if (idx !== activeIdx) {
        if (activeIdx >= 0 && lineEls[activeIdx]) {
          lineEls[activeIdx].classList.remove("is-current");
        }
        activeIdx = idx;
        if (activeIdx >= 0 && lineEls[activeIdx]) {
          const el = lineEls[activeIdx];
          el.classList.add("is-current");
          const targetTop = el.offsetTop - lrcScroll.clientHeight / 2 + el.clientHeight / 2;
          lrcScroll.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
        }
      }
    });
  }

  lyricsBox.append(lrcToolbar, lrcScroll);
  studio.append(leftCol, lyricsBox);
  return studio;
}

function buildImageGallerySection(images, platform) {
  const validImages = images.filter(isSafeHttpUrl);
  const wrap = document.createElement("div");

  const toolbar = document.createElement("div");
  toolbar.className = "gallery-toolbar";

  const title = document.createElement("strong");
  title.textContent = `无水印原图图集（共 ${validImages.length} 张，点击图片可全屏放大）`;

  const actions = document.createElement("div");
  actions.className = "download-actions-row";

  const btnDlAll = document.createElement("button");
  btnDlAll.type = "button";
  btnDlAll.className = "btn btn-primary btn-sm";
  btnDlAll.textContent = `批量下载全部 (${validImages.length})`;
  btnDlAll.addEventListener("click", () => {
    const dlHrefs = validImages.map((u) => buildProxyUrl(u, { platform, mediaType: "image", download: true }));
    triggerStaggeredDownloads(dlHrefs);
    showToast(`已触发 ${dlHrefs.length} 张无水印原图下载`, "info");
  });

  const btnCopyAll = document.createElement("button");
  btnCopyAll.type = "button";
  btnCopyAll.className = "btn btn-secondary btn-sm";
  btnCopyAll.textContent = "复制全部原图直链";
  btnCopyAll.addEventListener("click", async () => {
    const ok = await copyTextToClipboard(validImages.join("\n"));
    showToast(ok ? `已复制 ${validImages.length} 条原图直链` : "复制失败", ok ? "success" : "error");
  });

  actions.append(btnCopyAll, btnDlAll);
  toolbar.append(title, actions);

  const grid = document.createElement("div");
  grid.className = "gallery-grid";

  validImages.forEach((imgUrl, idx) => {
    const item = document.createElement("div");
    item.className = "gallery-item";

    const thumbWrap = document.createElement("div");
    thumbWrap.className = "gallery-thumb-wrap";
    thumbWrap.addEventListener("click", () => openLightbox(validImages, idx, platform));

    const badge = document.createElement("span");
    badge.className = "index-badge";
    badge.textContent = `#${idx + 1}`;

    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = `图集第 ${idx + 1} 张`;
    img.src = buildProxyUrl(imgUrl, { platform, mediaType: "image" });

    thumbWrap.append(badge, img);

    const foot = document.createElement("div");
    foot.className = "gallery-item-actions";

    const dlBtn = document.createElement("a");
    dlBtn.className = "btn btn-subtle btn-xs";
    dlBtn.style.flex = "1";
    dlBtn.href = buildProxyUrl(imgUrl, { platform, mediaType: "image", download: true });
    dlBtn.download = "";
    dlBtn.textContent = "下载原图";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-ghost btn-xs";
    copyBtn.textContent = "直链";
    copyBtn.addEventListener("click", async () => {
      const ok = await copyTextToClipboard(imgUrl);
      showToast(ok ? `已复制第 ${idx + 1} 张原图直链` : "复制失败", ok ? "success" : "error");
    });

    foot.append(dlBtn, copyBtn);
    item.append(thumbWrap, foot);
    grid.appendChild(item);
  });

  wrap.append(toolbar, grid);
  return wrap;
}

function buildLivePhotoSection(liveList, platform) {
  const validItems = liveList.filter((it) => it && (isSafeHttpUrl(it.image) || isSafeHttpUrl(it.video)));
  const wrap = document.createElement("div");

  const toolbar = document.createElement("div");
  toolbar.className = "gallery-toolbar";

  const title = document.createElement("strong");
  title.textContent = `实况 Live Photo（共 ${validItems.length} 组 · 悬停预览动态实况，点击放大播放）`;

  const actions = document.createElement("div");
  actions.className = "download-actions-row";

  const btnDlAllLive = document.createElement("button");
  btnDlAllLive.type = "button";
  btnDlAllLive.className = "btn btn-primary btn-sm";
  btnDlAllLive.textContent = "批量下载全部实况视频+原图";
  btnDlAllLive.addEventListener("click", () => {
    const hrefs = [];
    for (const pair of validItems) {
      if (isSafeHttpUrl(pair.image)) {
        hrefs.push(buildProxyUrl(pair.image, { platform, mediaType: "image", download: true }));
      }
      if (isSafeHttpUrl(pair.video)) {
        hrefs.push(buildProxyUrl(pair.video, { platform, mediaType: "video", download: true }));
      }
    }
    triggerStaggeredDownloads(hrefs);
    showToast(`已触发 ${hrefs.length} 个实况媒体文件下载`, "info");
  });

  actions.appendChild(btnDlAllLive);
  toolbar.append(title, actions);

  const grid = document.createElement("div");
  grid.className = "gallery-grid";

  // Lightbox receives full image+video pairs so the enlarged view plays the Live Photo
  const lightboxItems = validItems.map((it) => ({ image: it.image, video: it.video }));

  validItems.forEach((pair, idx) => {
    const cardEl = document.createElement("div");
    cardEl.className = "gallery-item";

    const thumbWrap = document.createElement("div");
    thumbWrap.className = "gallery-thumb-wrap";
    thumbWrap.title = "点击放大播放实况";

    const liveBadge = document.createElement("button");
    liveBadge.type = "button";
    liveBadge.className = "live-badge";
    liveBadge.textContent = "◉ LIVE";

    const idxBadge = document.createElement("span");
    idxBadge.className = "index-badge";
    idxBadge.textContent = `#${idx + 1}`;

    if (isSafeHttpUrl(pair.image)) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = `实况封面 #${idx + 1}`;
      img.src = buildProxyUrl(pair.image, { platform, mediaType: "image" });
      thumbWrap.appendChild(img);
    }

    let stopLive = () => {};
    let vidEl = null;
    if (isSafeHttpUrl(pair.video)) {
      vidEl = document.createElement("video");
      vidEl.muted = false;
      vidEl.loop = true;
      vidEl.playsInline = true;
      vidEl.preload = "none";
      thumbWrap.appendChild(vidEl);

      const startLive = () => {
        if (!vidEl.src) {
          vidEl.src = buildProxyUrl(pair.video, { platform, mediaType: "video" });
        }
        cardEl.classList.add("is-playing-live");
        vidEl.currentTime = 0;
        vidEl.play().catch(() => {
          vidEl.muted = true;
          vidEl.play().catch(() => {});
        });
      };

      stopLive = () => {
        cardEl.classList.remove("is-playing-live");
        vidEl.pause();
      };

      cardEl.addEventListener("mouseenter", startLive);
      cardEl.addEventListener("mouseleave", stopLive);
      liveBadge.addEventListener("click", (e) => {
        e.stopPropagation();
        if (cardEl.classList.contains("is-playing-live")) {
          stopLive();
        } else {
          startLive();
        }
      });
    }

    thumbWrap.append(liveBadge, idxBadge);
    thumbWrap.addEventListener("click", () => {
      // Stop the hover preview so its audio does not overlap the lightbox playback
      stopLive();
      openLightbox(lightboxItems, idx, platform);
    });

    const foot = document.createElement("div");
    foot.className = "gallery-item-actions";

    if (isSafeHttpUrl(pair.image)) {
      const dlImg = document.createElement("a");
      dlImg.className = "btn btn-subtle btn-xs";
      dlImg.style.flex = "1";
      dlImg.href = buildProxyUrl(pair.image, { platform, mediaType: "image", download: true });
      dlImg.download = "";
      dlImg.textContent = "静态图";
      foot.appendChild(dlImg);
    }

    if (isSafeHttpUrl(pair.video)) {
      const dlVid = document.createElement("a");
      dlVid.className = "btn btn-primary btn-xs";
      dlVid.style.flex = "1";
      dlVid.href = buildProxyUrl(pair.video, { platform, mediaType: "video", download: true });
      dlVid.download = "";
      dlVid.textContent = "实况视频";
      foot.appendChild(dlVid);
    }

    cardEl.append(thumbWrap, foot);
    grid.appendChild(cardEl);
  });

  wrap.append(toolbar, grid);
  return wrap;
}

function buildBgmStrip(music, platform, isDashAudio = false, media = null, extra = {}) {
  const bar = document.createElement("div");
  bar.className = "bgm-bar";

  const info = document.createElement("div");
  info.className = "bgm-info";
  const label = document.createElement("span");
  label.className = "badge badge-neutral";
  label.textContent = isDashAudio ? "DASH 音频轨" : "原声配乐";

  const name = document.createElement("span");
  name.textContent = [music.title, music.author].filter(Boolean).join(" - ") || (isDashAudio ? "配套独立音频流" : "作品背景音频");
  info.append(label, name);

  const controls = document.createElement("div");
  controls.className = "download-actions-row";
  controls.style.alignItems = "center";

  const audio = document.createElement("audio");
  audio.controls = true;
  audio.preload = "none";
  audio.src = buildProxyUrl(music.url, { platform, mediaType: "audio" });

  const dl = document.createElement("a");
  dl.className = "btn btn-subtle btn-xs";
  dl.href = buildProxyUrl(music.url, {
    platform,
    mediaType: "audio",
    filename: buildSanitizedFilename([music.title || media?.title, extra?.bvid, "audio"], "audio"),
    download: true,
  });
  dl.download = "";
  dl.textContent = isDashAudio ? "下载纯音频" : "下载配乐";

  controls.append(audio, dl);
  bar.append(info, controls);

  const syncAudioTrack = (track) => {
    if (!track || !isSafeHttpUrl(track.url)) return;
    audio.pause();
    audio.src = buildProxyUrl(track.url, { platform, mediaType: "audio" });
    dl.href = buildProxyUrl(track.url, {
      platform,
      mediaType: "audio",
      filename: buildSanitizedFilename([media?.title || music.title, extra?.bvid, track.rawLabel || "audio"], "audio"),
      download: true,
    });
    label.textContent = `DASH 音频轨 · ${track.label}`;
  };

  return { el: bar, syncAudioTrack };
}

function buildCommentsSection(extra, platform, options) {
  const section = document.createElement("section");
  section.className = "comments-section";

  const status = extra.comment_status || {};
  const comments = Array.isArray(extra.comments) ? extra.comments : [];
  const mediaItems = Array.isArray(extra.media_items) ? extra.media_items : [];

  const mediaById = new Map();
  for (const mi of mediaItems) {
    if (mi && mi.id) {
      mediaById.set(mi.id, mi);
    }
  }

  const head = document.createElement("div");
  head.className = "comments-head";

  const titleWrap = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = `评论与评论区媒体 (${comments.length} 条一级评论`;
  const mediaSummary = [];
  if (status.picture_count) mediaSummary.push(`${status.picture_count} 张评论图`);
  if (status.live_photo_count) mediaSummary.push(`${status.live_photo_count} 组评论实况`);
  title.textContent += mediaSummary.length ? ` · ${mediaSummary.join(" / ")})` : ")";
  titleWrap.appendChild(title);

  if (status.source) {
    const srcTag = document.createElement("span");
    srcTag.className = "badge badge-neutral";
    srcTag.style.marginLeft = "8px";
    srcTag.textContent = `来源: ${status.source}`;
    titleWrap.appendChild(srcTag);
  }

  const filterLabel = document.createElement("label");
  filterLabel.className = "checkbox-pill";
  filterLabel.style.height = "32px";
  const filterCheckbox = document.createElement("input");
  filterCheckbox.type = "checkbox";
  const filterSpan = document.createElement("span");
  filterSpan.textContent = "仅看带图 / 实况评论";
  filterLabel.append(filterCheckbox, filterSpan);

  head.append(titleWrap, filterLabel);
  section.appendChild(head);

  if (status.error_reason) {
    const warn = document.createElement("div");
    warn.className = "alert-banner alert-warn";
    const text = document.createElement("span");
    text.textContent = `评论提取提示：${status.error_reason}`;
    warn.appendChild(text);

    if (typeof options.onNavigateTab === "function") {
      const btnAuth = document.createElement("button");
      btnAuth.type = "button";
      btnAuth.className = "btn btn-primary btn-xs";
      btnAuth.textContent = "前往扫码登录";
      btnAuth.addEventListener("click", () => options.onNavigateTab("auth"));
      warn.appendChild(btnAuth);
    }
    section.appendChild(warn);
  }

  const listEl = document.createElement("div");
  listEl.className = "comment-list";

  const commentHasMedia = (c) => {
    if (Array.isArray(c.media_ids) && c.media_ids.some((id) => mediaById.has(id))) return true;
    if (Array.isArray(c.sub_comments)) {
      return c.sub_comments.some((sub) => Array.isArray(sub.media_ids) && sub.media_ids.some((id) => mediaById.has(id)));
    }
    return false;
  };

  const renderSingleComment = (cmt, isSub = false) => {
    const card = document.createElement("div");
    card.className = "comment-card";
    if (isSub) {
      card.style.padding = "9px 12px";
    }

    const top = document.createElement("div");
    top.className = "comment-top";

    const userBox = document.createElement("div");
    userBox.className = "comment-user";
    if (isSafeHttpUrl(cmt.avatar)) {
      const av = document.createElement("img");
      av.className = "comment-avatar";
      av.loading = "lazy";
      av.alt = "";
      av.src = buildProxyUrl(cmt.avatar, { platform, mediaType: "image" });
      userBox.appendChild(av);
    }
    const uName = document.createElement("span");
    uName.textContent = cmt.user_name || "匿名用户";
    userBox.appendChild(uName);

    const meta = document.createElement("span");
    meta.className = "comment-meta";
    const metaParts = [];
    if (cmt.ip_location) metaParts.push(cmt.ip_location);
    if (cmt.publish_time) metaParts.push(cmt.publish_time);
    if (cmt.like_count) metaParts.push(`👍 ${formatCount(cmt.like_count)}`);
    meta.textContent = metaParts.join(" · ");

    top.append(userBox, meta);

    const body = document.createElement("p");
    body.className = "comment-body";
    body.textContent = cmt.content || "";

    card.append(top, body);

    if (Array.isArray(cmt.media_ids) && cmt.media_ids.length > 0) {
      const mediaRow = document.createElement("div");
      mediaRow.className = "comment-media-row";

      for (const mid of cmt.media_ids) {
        const mi = mediaById.get(mid);
        if (!mi) continue;
        const imgUrl = mi.original_url || mi.preview_url || mi.image_candidates?.[0]?.url || "";
        const vidUrl = mi.video_candidates?.[0]?.url || "";

        const box = document.createElement("div");
        box.className = "comment-media-thumb";

        if (isSafeHttpUrl(imgUrl)) {
          const img = document.createElement("img");
          img.loading = "lazy";
          img.alt = "评论配图";
          img.src = buildProxyUrl(imgUrl, { platform, mediaType: "image" });
          img.style.cursor = "zoom-in";
          img.addEventListener("click", () =>
            openLightbox([{ image: imgUrl, video: isSafeHttpUrl(vidUrl) ? vidUrl : "" }], 0, platform)
          );
          box.appendChild(img);
        }

        if (isSafeHttpUrl(vidUrl)) {
          const badge = document.createElement("a");
          badge.className = "live-badge";
          badge.href = buildProxyUrl(vidUrl, { platform, mediaType: "video", download: true });
          badge.download = "";
          badge.title = "点击下载评论实况动态视频";
          badge.textContent = "LIVE ↓";
          box.appendChild(badge);
        }

        mediaRow.appendChild(box);
      }

      if (mediaRow.childElementCount > 0) {
        card.appendChild(mediaRow);
      }
    }

    if (!isSub && Array.isArray(cmt.sub_comments) && cmt.sub_comments.length > 0) {
      const subWrap = document.createElement("div");
      subWrap.className = "sub-comments";
      for (const sub of cmt.sub_comments) {
        subWrap.appendChild(renderSingleComment(sub, true));
      }
      card.appendChild(subWrap);
    }

    return card;
  };

  const renderFiltered = () => {
    listEl.replaceChildren();
    const onlyMedia = filterCheckbox.checked;
    const filtered = onlyMedia ? comments.filter(commentHasMedia) : comments;
    if (filtered.length === 0) {
      const empty = document.createElement("p");
      empty.style.color = "var(--text-muted)";
      empty.textContent = onlyMedia ? "当前评论列表中暂无带图片或实况的评论" : "暂无评论数据";
      listEl.appendChild(empty);
      return;
    }
    for (const c of filtered) {
      listEl.appendChild(renderSingleComment(c, false));
    }
  };

  filterCheckbox.addEventListener("change", renderFiltered);
  renderFiltered();
  section.appendChild(listEl);
  return section;
}
