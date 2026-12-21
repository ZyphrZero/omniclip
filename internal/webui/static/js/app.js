// Main application bootstrapper for the OmniClip web studio.

import {
  apiRequest,
  clearCredentials,
  hasConfiguredCredentials,
  loadCredentials,
  onUnauthorized,
  saveCredentials,
} from "./api.js";
import {
  detectBilibiliSubtypeLabel,
  detectPlatformHint,
  getPlatformLabel,
  isBareBilibiliId,
  showToast,
} from "./platforms.js";
import { disposeMediaWithin, renderMediaResultCard } from "./media-renderer.js";
import { initBatchAndHomeControllers, openDetailModalWithMedia } from "./batch-home.js";
import { initAuthController, openAuthForPlatform } from "./auth-modal.js";
import { initBilibiliDownloadsController } from "./bilibili-downloads.js";

const THEME_STORAGE_KEY = "sv_studio_theme";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "summary",
  "video[controls]",
  "audio[controls]",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

const VIDEO_QUALITY_PLATFORMS = ["bilibili", "xiaohongshu", "douyin", "weibo", "toutiao"];
const CODEC_PLATFORMS = ["bilibili", "xiaohongshu"];
const BILIBILI_ONLY_PLATFORMS = ["bilibili"];
const XHS_ONLY_PLATFORMS = ["xiaohongshu"];
const COMMENT_PLATFORMS = ["douyin", "xiaohongshu"];
const NETEASE_ONLY_PLATFORMS = ["netease"];
const DOUBAO_ONLY_PLATFORMS = ["doubao"];
const QR_AUTH_PLATFORMS = new Set(["bilibili", "douyin", "xiaohongshu"]);

function initTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(THEME_STORAGE_KEY);
  } catch {
    saved = null;
  }
  const prefersLight = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches;
  const initial = saved === "light" || saved === "dark" ? saved : prefersLight ? "light" : "dark";
  applyTheme(initial);

  document.getElementById("btnToggleTheme")?.addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") || "dark";
    const next = current === "dark" ? "light" : "dark";
    applyTheme(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  });
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const useEl = document.querySelector("#themeIcon use");
  if (useEl) {
    useEl.setAttribute("href", theme === "dark" ? "#i-sun" : "#i-moon");
  }
}

function safeDisposeMedia(root) {
  if (!root || typeof disposeMediaWithin !== "function") return;
  try {
    disposeMediaWithin(root);
  } catch {
    // ignore media disposal errors
  }
}

function isHiddenInClosedDetails(el, stopAt) {
  let node = el;
  while (node && node !== stopAt) {
    const details = node.parentElement?.closest("details");
    if (!details) break;
    if (!details.open) {
      const summary = Array.from(details.children).find(
        (child) => child.tagName && child.tagName.toLowerCase() === "summary"
      );
      if (!summary || !summary.contains(el)) {
        return true;
      }
    }
    node = details;
  }
  return false;
}

function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hidden || el.closest("[hidden], [inert]")) return false;
    if (isHiddenInClosedDetails(el, container)) return false;
    if (typeof window.getComputedStyle === "function" && window.getComputedStyle(el).visibility === "hidden") {
      return false;
    }
    return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
  });
}

function parseDataPlatformsAttr(el) {
  const raw = el?.getAttribute("data-platforms") || "";
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function platformMatchesScope(effectivePlat, allowedList) {
  if (!effectivePlat || effectivePlat === "auto") return true;
  return allowedList.includes(effectivePlat);
}

document.addEventListener("DOMContentLoaded", () => {
  initTheme();

  // --- Tab Navigation (Single ARIA Tablist + Keyboard Nav + History Sync + Event Bus) ---
  const tabButtons = Array.from(document.querySelectorAll(".nav-tab[data-tab]"));
  const panels = {
    single: document.getElementById("panel-single"),
    batch: document.getElementById("panel-batch"),
    downloads: document.getElementById("panel-downloads"),
    douyinhome: document.getElementById("panel-douyinhome"),
    auth: document.getElementById("panel-auth"),
  };

  let authCtrl = null;
  let biliDownloadsCtrl = null;
  let currentTab = "single";

  function switchTab(tabName, { updateUrl = true, focusTab = false } = {}) {
    if (!tabName || !panels[tabName]) return;
    const prevTab = currentTab;
    const changed = tabName !== prevTab;
    if (changed && panels[prevTab]) {
      safeDisposeMedia(panels[prevTab]);
    }

    currentTab = tabName;
    for (const btn of tabButtons) {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
      btn.setAttribute("tabindex", active ? "0" : "-1");
      if (active) {
        if (focusTab) btn.focus({ preventScroll: true });
        if (changed) btn.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
    for (const [key, panel] of Object.entries(panels)) {
      if (!panel) continue;
      panel.hidden = key !== tabName;
      panel.classList.toggle("is-active", key === tabName);
    }
    if (changed) window.scrollTo({ top: 0 });

    if (updateUrl) {
      try {
        const url = new URL(window.location.href);
        if (tabName === "single") url.searchParams.delete("tab");
        else url.searchParams.set("tab", tabName);
        const nextUrl = url.pathname + url.search + url.hash;
        const currUrl = window.location.pathname + window.location.search + window.location.hash;
        if (nextUrl !== currUrl) {
          if (changed) {
            window.history.pushState({ tab: tabName }, "", nextUrl);
          } else {
            window.history.replaceState({ tab: tabName }, "", nextUrl);
          }
        }
      } catch {
        // ignore
      }
    }

    if (tabName === "auth" && authCtrl) {
      authCtrl.refreshAllSessions();
    }
    if (biliDownloadsCtrl) {
      biliDownloadsCtrl.setTabActive(tabName === "downloads");
    }
  }

  tabButtons.forEach((btn, idx) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    btn.addEventListener("keydown", (e) => {
      if (tabButtons.length === 0) return;
      let nextIdx = -1;
      if (e.key === "ArrowDown" || e.key === "ArrowRight") {
        nextIdx = (idx + 1) % tabButtons.length;
      } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
        nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      } else if (e.key === "Home") {
        nextIdx = 0;
      } else if (e.key === "End") {
        nextIdx = tabButtons.length - 1;
      }
      if (nextIdx >= 0) {
        e.preventDefault();
        const targetBtn = tabButtons[nextIdx];
        if (targetBtn?.dataset.tab) {
          switchTab(targetBtn.dataset.tab, { focusTab: true });
        }
      }
    });
  });

  window.addEventListener("popstate", () => {
    const tabFromUrl = new URLSearchParams(window.location.search).get("tab") || "single";
    const resolvedTab = panels[tabFromUrl] ? tabFromUrl : "single";
    switchTab(resolvedTab, { updateUrl: false });
  });

  window.addEventListener("studio:switch-tab", (e) => {
    const targetTab = e.detail?.tab;
    if (targetTab && panels[targetTab]) {
      switchTab(targetTab);
    }
  });

  // --- Modal Helpers (Focus Trap + Escape Close + Trigger Focus Restoration + Media Cleanup) ---
  const credentialsModal = document.getElementById("credentialsModal");
  const detailModal = document.getElementById("detailModal");
  const lightboxModal = document.getElementById("lightboxModal");
  const authAlertBanner = document.getElementById("authAlertBanner");

  const modalTriggers = new Map();

  function rememberModalTrigger(modalEl, explicitTrigger = null) {
    if (!modalEl) return;
    const candidate = explicitTrigger || document.activeElement;
    if (
      candidate instanceof HTMLElement &&
      candidate !== document.body &&
      candidate !== document.documentElement &&
      !modalEl.contains(candidate)
    ) {
      modalTriggers.set(modalEl, candidate);
    }
  }

  function restoreModalTriggerFocus(modalEl) {
    const triggerEl = modalTriggers.get(modalEl);
    modalTriggers.delete(modalEl);
    if (triggerEl && triggerEl.isConnected && !triggerEl.closest("[hidden]")) {
      requestAnimationFrame(() => {
        try {
          triggerEl.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      });
    }
  }

  function openModal(modalEl, initialFocusEl = null) {
    if (!modalEl) return;
    if (modalEl.hidden) {
      rememberModalTrigger(modalEl);
      modalEl.hidden = false;
    }
    requestAnimationFrame(() => {
      const target = initialFocusEl && !initialFocusEl.hidden ? initialFocusEl : getFocusableElements(modalEl)[0];
      target?.focus({ preventScroll: true });
    });
  }

  function closeModal(modalEl) {
    if (!modalEl || modalEl.hidden) return;
    if (modalEl === detailModal) {
      safeDisposeMedia(detailModal);
    }
    modalEl.hidden = true;
    restoreModalTriggerFocus(modalEl);
  }

  // Also observe direct `.hidden = true` mutations on detailModal/credentialsModal from external modules
  [detailModal, credentialsModal].forEach((modalEl) => {
    if (!modalEl || typeof MutationObserver === "undefined") return;
    let wasOpen = !modalEl.hidden;
    const obs = new MutationObserver(() => {
      const isOpen = !modalEl.hidden;
      if (wasOpen && !isOpen) {
        if (modalEl === detailModal) {
          safeDisposeMedia(detailModal);
        }
        if (modalTriggers.has(modalEl)) {
          restoreModalTriggerFocus(modalEl);
        }
      }
      wasOpen = isOpen;
    });
    obs.observe(modalEl, { attributes: true, attributeFilter: ["hidden"] });
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-close-modal");
      const target = id ? document.getElementById(id) : null;
      if (target) closeModal(target);
    });
  });

  [credentialsModal, detailModal].forEach((backdrop) => {
    backdrop?.addEventListener("click", (e) => {
      if (e.target === backdrop) closeModal(backdrop);
    });
  });

  function getTopmostActiveModal() {
    if (lightboxModal && !lightboxModal.hidden) return lightboxModal;
    if (detailModal && !detailModal.hidden) return detailModal;
    if (credentialsModal && !credentialsModal.hidden) return credentialsModal;
    return null;
  }

  document.addEventListener("keydown", (e) => {
    const activeModal = getTopmostActiveModal();
    if (!activeModal) return;

    if (e.key === "Escape") {
      // Lightbox handles its own Escape listener in media-renderer.js
      if (activeModal === lightboxModal) return;
      e.preventDefault();
      closeModal(activeModal);
      return;
    }

    if (e.key === "Tab") {
      const focusables = getFocusableElements(activeModal);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const activeEl = document.activeElement;
      if (e.shiftKey) {
        if (activeEl === first || !activeModal.contains(activeEl)) {
          e.preventDefault();
          last.focus();
        }
      } else if (activeEl === last || !activeModal.contains(activeEl)) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  // --- Credentials & API Key Modal ---
  const inputApiKey = document.getElementById("inputApiKey");
  const inputPlatformCookie = document.getElementById("inputPlatformCookie");
  const inputRednoteCookie = document.getElementById("inputRednoteCookie");
  const inputTokenSupplement = document.getElementById("inputTokenSupplement");
  const credStatusBadge = document.getElementById("credStatusBadge");

  function syncCredButtonBadge() {
    if (credStatusBadge) credStatusBadge.hidden = !hasConfiguredCredentials();
  }

  function openCredentialsModal() {
    const c = loadCredentials();
    if (inputApiKey) inputApiKey.value = c.apiKey;
    if (inputPlatformCookie) inputPlatformCookie.value = c.platformCookie;
    if (inputRednoteCookie) inputRednoteCookie.value = c.rednoteCookie;
    if (inputTokenSupplement) inputTokenSupplement.value = c.tokenSupplement;
    openModal(credentialsModal, inputApiKey);
  }

  document.getElementById("btnOpenCredentials")?.addEventListener("click", openCredentialsModal);
  document.getElementById("btnBannerEnterKey")?.addEventListener("click", openCredentialsModal);

  document.getElementById("btnSaveCredentials")?.addEventListener("click", async () => {
    saveCredentials({
      apiKey: inputApiKey?.value || "",
      platformCookie: inputPlatformCookie?.value || "",
      rednoteCookie: inputRednoteCookie?.value || "",
      tokenSupplement: inputTokenSupplement?.value || "",
    });
    syncCredButtonBadge();
    closeModal(credentialsModal);
    if (authAlertBanner) authAlertBanner.hidden = true;
    showToast("访问密钥与请求凭证已在当前会话生效", "success");
    await bootstrapServerMetadata();
    authCtrl?.refreshAllSessions();
    biliDownloadsCtrl?.refreshConfig();
    biliDownloadsCtrl?.refreshTasks({ silent: true });
  });

  document.getElementById("btnClearCredentials")?.addEventListener("click", () => {
    clearCredentials();
    if (inputApiKey) inputApiKey.value = "";
    if (inputPlatformCookie) inputPlatformCookie.value = "";
    if (inputRednoteCookie) inputRednoteCookie.value = "";
    if (inputTokenSupplement) inputTokenSupplement.value = "";
    syncCredButtonBadge();
    showToast("已清除当前标签页暂存的所有密钥与凭证", "info");
  });

  onUnauthorized(() => {
    if (authAlertBanner) authAlertBanner.hidden = false;
    const healthPill = document.getElementById("healthPill");
    const healthText = document.getElementById("healthText");
    if (healthPill) healthPill.className = "health-pill is-warn";
    if (healthText) healthText.textContent = "需输入 API Key";
  });

  syncCredButtonBadge();

  // --- Sub-Controllers ---
  authCtrl = initAuthController({
    onNavigateTab: switchTab,
  });
  biliDownloadsCtrl = initBilibiliDownloadsController({
    onNavigateTab: switchTab,
  });

  const handleSubmitBilibiliDownload = async (payload, opts = {}) => {
    if (detailModal && !detailModal.hidden && opts.navigateToTab === true) {
      closeModal(detailModal);
    }
    return biliDownloadsCtrl.submitDownloadTask(payload, opts);
  };

  initBatchAndHomeControllers({
    openWorkDetailModal: (media, opts) => {
      rememberModalTrigger(detailModal);
      openDetailModalWithMedia(media, {
        ...opts,
        biliDownloadConfig: biliDownloadsCtrl.getConfig(),
        onSubmitBilibiliDownload: handleSubmitBilibiliDownload,
        onNavigateTab: (tab) => {
          closeModal(detailModal);
          switchTab(tab);
        },
      });
      requestAnimationFrame(() => {
        const closeBtn = detailModal?.querySelector('[data-close-modal="detailModal"]');
        (closeBtn || getFocusableElements(detailModal)[0])?.focus({ preventScroll: true });
      });
    },
    onNavigateTab: switchTab,
  });

  // --- Single Work Parse Controller ---
  const singlePlatformSelect = document.getElementById("singlePlatformSelect");
  const singleInput = document.getElementById("singleInput");
  const btnPasteSingle = document.getElementById("btnPasteSingle");
  const btnClearSingle = document.getElementById("btnClearSingle");
  const btnToggleAdvanced = document.getElementById("btnToggleAdvanced");
  const advancedOptionsPanel = document.getElementById("advancedOptionsPanel");
  const advActiveBadge = document.getElementById("advActiveBadge");
  const advPlatformHintText = document.getElementById("advPlatformHintText");
  const btnToggleShowAllAdv = document.getElementById("btnToggleShowAllAdv");
  const detectedPlatformHint = document.getElementById("detectedPlatformHint");
  const routeMismatchHint = document.getElementById("routeMismatchHint");
  const routeMismatchText = document.getElementById("routeMismatchText");
  const btnFixRouteAuto = document.getElementById("btnFixRouteAuto");
  const btnSubmitSingle = document.getElementById("btnSubmitSingle");
  const singleResultArea = document.getElementById("singleResultArea");
  const platformChipsBar = document.getElementById("platformChipsBar");

  // Advanced option elements
  const optIncludeComments = document.getElementById("optIncludeComments");
  const optCommentPages = document.getElementById("optCommentPages");
  const optNeteaseLevel = document.getElementById("optNeteaseLevel");
  const optBiliPage = document.getElementById("optBiliPage");
  const optQuality = document.getElementById("optQuality");
  const optCodec = document.getElementById("optCodec");
  const optStreamFormat = document.getElementById("optStreamFormat");
  const optImageFormat = document.getElementById("optImageFormat");
  const optDoubaoMode = document.getElementById("optDoubaoMode");
  const optProbeSize = document.getElementById("optProbeSize");
  const optInitialState = document.getElementById("optInitialState");
  const optCommentsData = document.getElementById("optCommentsData");

  const scopedAdvBlocks = advancedOptionsPanel
    ? Array.from(advancedOptionsPanel.querySelectorAll("[data-platforms]"))
    : [];

  let showAllAdvParams = false;
  let lastTrackedSingleInput = (singleInput?.value || "").trim();

  const sessionHistory = [];
  const historyBar = document.getElementById("historyBar");
  const historyList = document.getElementById("historyList");
  const btnClearHistory = document.getElementById("btnClearHistory");

  function resolveEffectiveSinglePlatform(rawText = singleInput?.value || "") {
    const selectedPlat = singlePlatformSelect?.value || "auto";
    const trimmed = String(rawText || "").trim();
    const detected = detectPlatformHint(trimmed);
    if (selectedPlat !== "auto") {
      return { selectedPlat, detected, effectivePlat: selectedPlat };
    }
    if (detected) {
      return { selectedPlat, detected, effectivePlat: detected === "douyinhome" ? "douyin" : detected };
    }
    if (!trimmed && optInitialState?.value.trim()) {
      return { selectedPlat, detected: null, effectivePlat: "xiaohongshu" };
    }
    return { selectedPlat, detected: null, effectivePlat: "auto" };
  }

  function syncAdvActiveBadge() {
    const { effectivePlat } = resolveEffectiveSinglePlatform();
    const active = Boolean(
      (platformMatchesScope(effectivePlat, COMMENT_PLATFORMS) &&
        (optIncludeComments?.checked || optCommentPages?.value || optCommentsData?.value.trim())) ||
        (platformMatchesScope(effectivePlat, NETEASE_ONLY_PLATFORMS) && optNeteaseLevel?.value) ||
        (platformMatchesScope(effectivePlat, BILIBILI_ONLY_PLATFORMS) &&
          (optBiliPage?.value || (optStreamFormat?.value && optStreamFormat.value !== "auto"))) ||
        (platformMatchesScope(effectivePlat, VIDEO_QUALITY_PLATFORMS) &&
          optQuality?.value &&
          optQuality.value !== "auto") ||
        (platformMatchesScope(effectivePlat, CODEC_PLATFORMS) && optCodec?.value) ||
        (platformMatchesScope(effectivePlat, XHS_ONLY_PLATFORMS) &&
          (optImageFormat?.value || optProbeSize?.checked || optInitialState?.value.trim())) ||
        (platformMatchesScope(effectivePlat, DOUBAO_ONLY_PLATFORMS) && optDoubaoMode?.value)
    );
    if (advActiveBadge) advActiveBadge.hidden = !active;
  }

  function syncContextualAdvancedBlocks() {
    const { effectivePlat } = resolveEffectiveSinglePlatform();
    const isScoped = effectivePlat !== "auto";

    let visibleGroupCount = 0;
    for (const block of scopedAdvBlocks) {
      const allowed = parseDataPlatformsAttr(block);
      const matches = !isScoped || showAllAdvParams || allowed.includes(effectivePlat);
      block.hidden = !matches;
      if (matches && block.classList.contains("adv-group")) {
        visibleGroupCount++;
      }
    }

    if (btnToggleShowAllAdv) {
      btnToggleShowAllAdv.hidden = !isScoped;
      btnToggleShowAllAdv.textContent = showAllAdvParams ? "仅显示当前平台参数" : "显示全部平台参数";
    }

    if (advPlatformHintText) {
      if (!isScoped) {
        advPlatformHintText.textContent = "粘贴链接或选择目标平台后将自动筛选对应参数";
      } else if (showAllAdvParams) {
        advPlatformHintText.textContent = `当前显示全部平台参数（发送请求时仍仅携带「${getPlatformLabel(effectivePlat)}」有效参数，防止跨平台串参）`;
      } else if (visibleGroupCount === 0) {
        advPlatformHintText.textContent = `「${getPlatformLabel(effectivePlat)}」无需额外专属参数，默认自动提取最高可用无水印画质`;
      } else {
        advPlatformHintText.textContent = `已按「${getPlatformLabel(effectivePlat)}」筛选可用参数，其他平台无关参数已自动隐藏并隔离`;
      }
    }
  }

  function syncRouteMismatchHint() {
    if (!routeMismatchHint || !routeMismatchText) return;
    const text = (singleInput?.value || "").trim();
    const selectedPlat = singlePlatformSelect?.value || "auto";
    const detected = detectPlatformHint(text);

    if (!detected || selectedPlat === "auto" || selectedPlat === detected) {
      routeMismatchHint.hidden = true;
      return;
    }

    routeMismatchHint.hidden = false;
    if (detected === "douyinhome") {
      routeMismatchText.textContent = `当前链接识别为「抖音用户主页」，而解析路由固定为「${getPlatformLabel(selectedPlat)}」`;
    } else {
      routeMismatchText.textContent = `当前链接识别为「${getPlatformLabel(detected)}」，与手动选定的路由「${getPlatformLabel(selectedPlat)}」不一致`;
    }
  }

  function syncPlatformChipsSelection() {
    if (!platformChipsBar) return;
    const val = singlePlatformSelect?.value || "auto";
    platformChipsBar.querySelectorAll(".plat-chip[data-plat]").forEach((el) => {
      el.classList.toggle("is-selected", el.dataset.plat === val);
    });
  }

  function updateDetectedHint() {
    const text = singleInput?.value || "";
    const detected = detectPlatformHint(text);
    if (detectedPlatformHint) {
      if (!detected) {
        detectedPlatformHint.hidden = true;
      } else {
        detectedPlatformHint.hidden = false;
        if (detected === "douyinhome") {
          detectedPlatformHint.textContent = "已识别：抖音用户主页 → 建议切换至「抖音主页」批量提取";
        } else if (detected === "bilibili") {
          const subtype = detectBilibiliSubtypeLabel(text);
          detectedPlatformHint.textContent = subtype
            ? `已识别：${getPlatformLabel(detected)} · ${subtype}`
            : `已识别：${getPlatformLabel(detected)}`;
        } else {
          detectedPlatformHint.textContent = `已识别：${getPlatformLabel(detected)}`;
        }
      }
    }
    syncRouteMismatchHint();
    syncContextualAdvancedBlocks();
    syncAdvActiveBadge();
  }

  function handleManualSingleInputEdit() {
    const trimmed = (singleInput?.value || "").trim();
    if (trimmed !== lastTrackedSingleInput) {
      lastTrackedSingleInput = trimmed;
      if (optBiliPage && optBiliPage.value) {
        optBiliPage.value = "";
      }
    }
    updateDetectedHint();
  }

  btnFixRouteAuto?.addEventListener("click", () => {
    if (singlePlatformSelect) {
      singlePlatformSelect.value = "auto";
    }
    syncPlatformChipsSelection();
    updateDetectedHint();
  });

  btnToggleShowAllAdv?.addEventListener("click", () => {
    showAllAdvParams = !showAllAdvParams;
    syncContextualAdvancedBlocks();
  });

  [
    optIncludeComments,
    optCommentPages,
    optNeteaseLevel,
    optBiliPage,
    optQuality,
    optCodec,
    optStreamFormat,
    optImageFormat,
    optDoubaoMode,
    optProbeSize,
    optInitialState,
    optCommentsData,
  ].forEach((el) => {
    el?.addEventListener("change", () => {
      syncContextualAdvancedBlocks();
      syncAdvActiveBadge();
    });
    el?.addEventListener("input", () => {
      syncContextualAdvancedBlocks();
      syncAdvActiveBadge();
    });
  });

  btnToggleAdvanced?.addEventListener("click", () => {
    if (!advancedOptionsPanel) return;
    const nextHidden = !advancedOptionsPanel.hidden;
    advancedOptionsPanel.hidden = nextHidden;
    btnToggleAdvanced.setAttribute("aria-expanded", String(!nextHidden));
  });

  singleInput?.addEventListener("input", handleManualSingleInputEdit);

  singlePlatformSelect?.addEventListener("change", () => {
    syncPlatformChipsSelection();
    updateDetectedHint();
  });

  singleInput?.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      executeSingleParse();
    }
  });

  btnPasteSingle?.addEventListener("click", async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) {
        if (singleInput) singleInput.value = clip.trim();
        handleManualSingleInputEdit();
      } else {
        showToast("剪贴板为空", "info");
      }
    } catch {
      showToast("浏览器未授权读取剪贴板，请使用 Ctrl+V 手动粘贴", "error");
    }
  });

  btnClearSingle?.addEventListener("click", () => {
    if (singleInput) singleInput.value = "";
    handleManualSingleInputEdit();
    safeDisposeMedia(singleResultArea);
    singleResultArea?.replaceChildren();
  });

  function collectSingleRequestPayload(overrideParams = {}) {
    const rawInput = (singleInput?.value || "").trim();
    const { selectedPlat, effectivePlat } = resolveEffectiveSinglePlatform(rawInput);
    const body = {};

    if (rawInput) {
      // Pass `url` so both share text extraction and bare ID platforms (e.g. Bilibili BV / NetEase numeric ID) work seamlessly
      body.url = rawInput;
      if (selectedPlat !== "auto" && !/https?:\/\//i.test(rawInput)) {
        body.id = rawInput;
      }
    }

    // Strict platform-scoped option inclusion prevents cross-platform parameter leakage (e.g. stale `p=3` or `quality=1080p` hitting NetEase)
    if (platformMatchesScope(effectivePlat, COMMENT_PLATFORMS)) {
      if (optIncludeComments?.checked) body.include_comments = "1";
      if (optCommentPages?.value) body.comment_max_pages = String(optCommentPages.value).trim();
      if (optCommentsData?.value.trim()) body.comments_data = optCommentsData.value.trim();
    }

    if (platformMatchesScope(effectivePlat, VIDEO_QUALITY_PLATFORMS)) {
      if (optQuality?.value && optQuality.value !== "auto") body.quality = optQuality.value;
    }

    if (platformMatchesScope(effectivePlat, CODEC_PLATFORMS)) {
      if (optCodec?.value) body.codec = optCodec.value;
    }

    if (platformMatchesScope(effectivePlat, BILIBILI_ONLY_PLATFORMS)) {
      if (optBiliPage?.value) body.p = String(optBiliPage.value).trim();
      if (optStreamFormat?.value && optStreamFormat.value !== "auto") body.format = optStreamFormat.value;
    }

    if (platformMatchesScope(effectivePlat, XHS_ONLY_PLATFORMS)) {
      if (optImageFormat?.value) body.image_format = optImageFormat.value;
      if (optProbeSize?.checked) body.probe_size = "1";
      if (optInitialState?.value.trim()) body.initial_state = optInitialState.value.trim();
    }

    if (platformMatchesScope(effectivePlat, NETEASE_ONLY_PLATFORMS)) {
      if (optNeteaseLevel?.value) body.level = optNeteaseLevel.value;
    }

    if (platformMatchesScope(effectivePlat, DOUBAO_ONLY_PLATFORMS)) {
      if (optDoubaoMode?.value) body.mode = optDoubaoMode.value;
    }

    Object.assign(body, overrideParams);
    return { selectedPlat, effectivePlat, rawInput, body };
  }

  async function executeSingleParse(overrideParams = {}) {
    const { selectedPlat, effectivePlat, rawInput, body } = collectSingleRequestPayload(overrideParams);

    if (!rawInput && !body.initial_state) {
      showToast("请先粘贴分享口令、作品链接或作品 ID", "error");
      singleInput?.focus();
      return;
    }

    // If user pasted a Douyin user profile homepage URL in auto mode, route smoothly to Douyin Home
    const effectiveInput = String(body.url || rawInput || "").trim();
    const hinted = detectPlatformHint(effectiveInput);
    if (selectedPlat === "auto" && hinted === "douyinhome") {
      const dyHomeInput = document.getElementById("dyHomeInput");
      if (dyHomeInput) dyHomeInput.value = rawInput;
      switchTab("douyinhome");
      document.getElementById("btnSubmitDyHome")?.click();
      return;
    }

    // Bare Bilibili IDs (BV/av/ep/ss/md/ml) are not URLs, so route directly to `/api/v1/parse/bilibili` with `id`.
    const isBareBiliAuto = selectedPlat === "auto" && hinted === "bilibili" && isBareBilibiliId(effectiveInput);
    if (isBareBiliAuto) {
      body.id = effectiveInput;
    }

    const endpoint =
      selectedPlat === "auto"
        ? isBareBiliAuto
          ? "/api/v1/parse/bilibili"
          : "/api/v1/parse"
        : `/api/v1/parse/${encodeURIComponent(selectedPlat)}`;

    if (btnSubmitSingle) btnSubmitSingle.disabled = true;
    renderLoadingState(
      body.include_comments === "1"
        ? "正在解析无水印媒体并提取评论区数据（评论提取最长约需 15~55 秒）..."
        : "正在提取无水印原画直链与元数据..."
    );

    try {
      const res = await apiRequest(endpoint, {
        method: "POST",
        body,
      });

      if (!res.ok) {
        renderErrorState(res.code, res.msg, {
          platform: effectivePlat,
          isServerApiKeyUnauthorized: Boolean(res.isServerApiKeyUnauthorized),
        });
        return;
      }

      const resolvedPlatform = selectedPlat !== "auto" ? selectedPlat : hinted || effectivePlat || "auto";

      // If user parsed douyinhome explicitly or got array data
      if (Array.isArray(res.data)) {
        safeDisposeMedia(singleResultArea);
        singleResultArea.replaceChildren();
        const card = document.createElement("div");
        card.className = "card composer-card";
        const p = document.createElement("p");
        p.textContent = `解析成功，共返回 ${res.data.length} 条集合记录。`;
        card.appendChild(p);
        singleResultArea.appendChild(card);
        return;
      }

      displaySingleMediaResult(res.data, res.raw, resolvedPlatform, rawInput);
      pushSessionHistory({
        title: res.data?.title || res.data?.desc || getPlatformLabel(resolvedPlatform),
        media: res.data,
        raw: res.raw,
        platform: resolvedPlatform,
        input: rawInput,
      });
    } catch (err) {
      renderErrorState(500, err.message || "网络请求异常，请检查后端服务是否运行", {
        platform: effectivePlat,
      });
    } finally {
      if (btnSubmitSingle) btnSubmitSingle.disabled = false;
    }
  }

  function displaySingleMediaResult(media, rawResponse, platform, rawInput) {
    safeDisposeMedia(singleResultArea);
    singleResultArea.replaceChildren(
      renderMediaResultCard(media, {
        rawResponse,
        platform,
        sourceUrl: rawInput,
        biliDownloadConfig: biliDownloadsCtrl?.getConfig(),
        onNavigateTab: switchTab,
        onSubmitBilibiliDownload: handleSubmitBilibiliDownload,
        onReparseWithParams: (extraParams = {}) => {
          if (extraParams.url) {
            if (singleInput) {
              singleInput.value = extraParams.url;
              lastTrackedSingleInput = extraParams.url.trim();
            }
            if (optBiliPage) optBiliPage.value = extraParams.p ? String(extraParams.p) : "";
          } else {
            if (rawInput && singleInput) {
              singleInput.value = rawInput;
              lastTrackedSingleInput = rawInput.trim();
            }
            if (extraParams.p && optBiliPage) optBiliPage.value = String(extraParams.p);
          }
          if (extraParams.level && optNeteaseLevel) optNeteaseLevel.value = extraParams.level;
          if (extraParams.quality && optQuality) {
            const hasOpt = Array.from(optQuality.options).some((o) => o.value === extraParams.quality);
            if (hasOpt) optQuality.value = extraParams.quality;
          }
          if (extraParams.codec && optCodec) optCodec.value = extraParams.codec;
          if (extraParams.format && optStreamFormat) optStreamFormat.value = extraParams.format;
          updateDetectedHint();
          executeSingleParse(extraParams);
        },
      })
    );
  }

  function renderLoadingState(message) {
    safeDisposeMedia(singleResultArea);
    singleResultArea.replaceChildren();
    const box = document.createElement("div");
    box.className = "loading-card";
    const sp = document.createElement("div");
    sp.className = "spinner";
    const txt = document.createElement("p");
    txt.style.margin = "0";
    txt.style.color = "var(--text-secondary)";
    txt.textContent = message;
    box.append(sp, txt);
    singleResultArea.appendChild(box);
  }

  function renderErrorState(code, msg, { platform = "auto", isServerApiKeyUnauthorized = false } = {}) {
    safeDisposeMedia(singleResultArea);
    singleResultArea.replaceChildren();
    const box = document.createElement("div");
    box.className = "error-card";
    const title = document.createElement("h3");
    title.style.margin = "0 0 6px";
    title.textContent = `解析未成功 (状态码 ${code})`;
    const desc = document.createElement("p");
    desc.style.margin = "0 0 14px";
    desc.style.color = "var(--text-secondary)";
    desc.textContent = msg || "请核对分享链接是否有效或稍后重试";
    box.append(title, desc);

    if (code === 401) {
      const actions = document.createElement("div");
      actions.className = "download-actions-row";
      actions.style.justifyContent = "center";

      if (!isServerApiKeyUnauthorized && QR_AUTH_PLATFORMS.has(platform)) {
        const qrBtn = document.createElement("button");
        qrBtn.type = "button";
        qrBtn.className = "btn btn-primary btn-sm";
        qrBtn.textContent = `前往${getPlatformLabel(platform)}扫码登录`;
        qrBtn.addEventListener("click", () => {
          openAuthForPlatform(platform, {
            autoStartQR: true,
            returnTab: "single",
            onLoginSuccess: () => executeSingleParse(),
          });
        });
        actions.appendChild(qrBtn);
      }

      const credBtn = document.createElement("button");
      credBtn.type = "button";
      credBtn.className =
        !isServerApiKeyUnauthorized && QR_AUTH_PLATFORMS.has(platform)
          ? "btn btn-secondary btn-sm"
          : "btn btn-primary btn-sm";
      credBtn.textContent = "配置 API Key 或平台登录凭证";
      credBtn.addEventListener("click", openCredentialsModal);
      actions.appendChild(credBtn);

      box.appendChild(actions);
    }

    singleResultArea.appendChild(box);
  }

  function pushSessionHistory(entry) {
    const existingIdx = sessionHistory.findIndex((h) => h.input && h.input === entry.input && h.title === entry.title);
    if (existingIdx >= 0) {
      sessionHistory.splice(existingIdx, 1);
    }
    sessionHistory.unshift(entry);
    if (sessionHistory.length > 12) sessionHistory.pop();
    renderHistoryBar();
  }

  function renderHistoryBar() {
    if (!historyBar || !historyList) return;
    if (sessionHistory.length === 0) {
      historyBar.hidden = true;
      return;
    }
    historyBar.hidden = false;
    historyList.replaceChildren();

    for (const item of sessionHistory) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "history-chip";
      chip.textContent = `[${getPlatformLabel(item.platform)}] ${item.title}`;
      chip.title = item.title;
      chip.addEventListener("click", () => {
        if (singleInput && item.input) {
          singleInput.value = item.input;
          handleManualSingleInputEdit();
        }
        displaySingleMediaResult(item.media, item.raw, item.platform, item.input);
      });
      historyList.appendChild(chip);
    }
  }

  btnClearHistory?.addEventListener("click", () => {
    sessionHistory.length = 0;
    renderHistoryBar();
  });

  btnSubmitSingle?.addEventListener("click", () => executeSingleParse());

  // --- Server Health & Platform Discovery Bootstrap ---
  async function bootstrapServerMetadata() {
    const healthPill = document.getElementById("healthPill");
    const healthText = document.getElementById("healthText");

    try {
      const healthRes = await apiRequest("/healthz", { includePlatformCreds: false });
      if (healthRes.ok) {
        if (healthPill) healthPill.className = "health-pill is-ok";
        if (healthText) {
          healthText.textContent = `服务在线 · ${healthRes.data?.platforms ?? 13} 平台`;
        }
      }
    } catch {
      if (healthPill) healthPill.className = "health-pill is-err";
      if (healthText) healthText.textContent = "服务离线";
      return;
    }

    try {
      const platRes = await apiRequest("/api/v1/platforms", { includePlatformCreds: false });
      if (platRes.ok && Array.isArray(platRes.data?.platforms)) {
        if (authAlertBanner) authAlertBanner.hidden = true;
        renderPlatformChips(platRes.data.platforms);
      }
    } catch {
      // handled by unauthorized listener if 401
    }
  }

  function renderPlatformChips(platforms) {
    if (!platformChipsBar) return;
    platformChipsBar.replaceChildren();

    const allChip = document.createElement("button");
    allChip.type = "button";
    allChip.className = "plat-chip is-selected";
    allChip.dataset.plat = "auto";
    allChip.textContent = "✨ 自动识别 (全部 13 平台)";
    platformChipsBar.appendChild(allChip);

    for (const p of platforms) {
      if (p.name === "douyinhome") {
        const homeChip = document.createElement("button");
        homeChip.type = "button";
        homeChip.className = "plat-chip";
        homeChip.textContent = `${p.label || "抖音主页"} ↗`;
        homeChip.title = "点击切换到抖音主页批量提取工作台";
        homeChip.addEventListener("click", () => switchTab("douyinhome"));
        platformChipsBar.appendChild(homeChip);
        continue;
      }

      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "plat-chip";
      chip.dataset.plat = p.name;
      chip.textContent = p.label || getPlatformLabel(p.name);
      if (Array.isArray(p.domains) && p.domains.length) {
        chip.title = `支持域名: ${p.domains.join(", ")}`;
      }
      platformChipsBar.appendChild(chip);
    }

    platformChipsBar.querySelectorAll(".plat-chip[data-plat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.plat || "auto";
        if (singlePlatformSelect) singlePlatformSelect.value = val;
        syncPlatformChipsSelection();
        updateDetectedHint();
      });
    });

    syncPlatformChipsSelection();
  }

  // Initialize contextual hints on load
  updateDetectedHint();

  // Deep link: `/ui?tab=batch|downloads|douyinhome|auth` opens the matching module directly
  const initialTab = new URLSearchParams(window.location.search).get("tab");
  if (initialTab && initialTab !== "single" && panels[initialTab]) {
    switchTab(initialTab, { updateUrl: false });
  }

  // Initial probe
  bootstrapServerMetadata();
  if (initialTab !== "auth") authCtrl.refreshAllSessions();
  if (initialTab !== "downloads") {
    biliDownloadsCtrl.refreshConfig();
    biliDownloadsCtrl.refreshTasks({ silent: true });
  }
});
