import {
  api,
  connectEvents,
  escapeHtml,
  getReportParsed,
  parseIsoMs,
  formatCountdown,
  formatClockHms,
  formatGiB,
  buildTmuxAttachCommand,
  copyToClipboard,
} from './api.js';
import { GanttTimeline, computeLiveStagePct, comparePanesByCudaAsc } from './gantt.js';
import {
  applyStatePatch,
  advanceUnchangedTelemetryEtimes,
} from './state_delta.js';
import {
  AUTO_QUERY_OPTIONS,
  computeKpis,
  buildUrgentSidebarParts,
  renderUrgentStrip,
  getAutoQueryOption,
  renderAutoQueryMenuHtml,
  renderServerToc,
  renderAssistantTerminalShell,
  renderAssistantTerminalHeader,
  renderAssistantTerminalOverlay,
  renderServersSection,
  renderGpuOverviewPopover,
  renderGpuPopover,
  renderDetailDrawer,
  renderServersModal,
  renderSettingsModal,
} from './components.js';
import {
  getLang,
  setLang,
  t,
  applyDomI18n,
  localizeBackendMessage,
} from './i18n.js';
import {
  applyModifiersToData,
  clampTerminalFontSize,
  clearTerminalModifiers,
  formatActiveModifiersLabel,
  formatFontSizeLabel,
  getDefaultTerminalFontSize,
  hasActiveModifiers,
  isLikelyImageFile,
  parseTerminalFontSizeInput,
} from './terminal_helpers.js';

const NOTIFY_STORAGE_KEY = 'trainpulse_notify_enabled';
const THEME_STORAGE_KEY = 'training_pulse_theme';
const SIDEBAR_STORAGE_KEY = 'training_pulse_sidebar_collapsed';
const TOC_STORAGE_KEY = 'training_pulse_toc_collapsed';
const GANTT_CUSTOM_ORDER_KEY = 'training_pulse_gantt_custom_order';
const TERM_SIZE_STORAGE_KEY = 'training_pulse_term_size';
const TERM_THEME_STORAGE_KEY = 'training_pulse_term_theme_v1';
const DESKTOP_TERM_FONT_STORAGE_KEY = 'training_pulse_term_font_desktop_v1';
const MOBILE_TERM_FONT_STORAGE_KEY = 'training_pulse_term_font_mobile_v1';
const COMPACT_STATE_CACHE_KEY = 'training_pulse_compact_state_v1';
const HIDDEN_SSE_PAUSE_DELAY_MS = 15000;

const TERM_DEFAULT_WIDTH = 580;
const TERM_DEFAULT_HEIGHT = 520;
const TERM_LARGE_WIDTH = 920;
const TERM_LARGE_HEIGHT = 680;
const TERM_MIN_WIDTH = 400;
const TERM_MOBILE_MIN_WIDTH = 300;
const TERM_MAX_WIDTH = 1160;
const TERM_MIN_HEIGHT = 320;
const TERM_MOBILE_MIN_HEIGHT = 260;

function isMobileViewport() {
  return typeof window !== 'undefined' && window.innerWidth <= 640;
}

function isCoarsePointerDevice() {
  if (typeof window === 'undefined') return false;
  return Boolean(window.matchMedia?.('(pointer: coarse)')?.matches) || isMobileViewport();
}

const mobileVpTracker = { width: 0, maxH: 0 };

function readVisualViewportMetrics() {
  if (typeof window === 'undefined') {
    return { width: 1024, height: 768, offsetTop: 0, kbOpen: false };
  }
  const vv = window.visualViewport;
  const width = Math.round(vv?.width || window.innerWidth || 0);
  const height = Math.max(180, Math.round(vv?.height || window.innerHeight || 0));
  const offsetTop = Math.max(0, Math.round(vv?.offsetTop || 0));
  // Only reset baseline max height when viewport width genuinely changes (rotation/resize),
  // NEVER when a tall soft keyboard shrinks portrait height below width.
  if (mobileVpTracker.width === 0 || Math.abs(mobileVpTracker.width - width) > 40) {
    mobileVpTracker.width = width;
    mobileVpTracker.maxH = Math.max(height, window.innerHeight || 0);
  } else if (height > mobileVpTracker.maxH) {
    mobileVpTracker.maxH = height;
  }
  const refMax = Math.max(mobileVpTracker.maxH, window.innerHeight || 0);
  const kbOpen =
    isMobileViewport() &&
    height > 0 &&
    refMax - height > 110;
  return { width, height, offsetTop, kbOpen };
}

function readInitialTerminalTheme() {
  try {
    const raw = localStorage.getItem(TERM_THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark') return raw;
  } catch {
    /* ignore */
  }
  return 'dark';
}

function readInitialTerminalFontSize() {
  const mobile = isCoarsePointerDevice();
  const fallback = getDefaultTerminalFontSize(mobile);
  try {
    const key = mobile ? MOBILE_TERM_FONT_STORAGE_KEY : DESKTOP_TERM_FONT_STORAGE_KEY;
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) {
        return clampTerminalFontSize(parsed, fallback);
      }
    }
  } catch {
    /* ignore */
  }
  return fallback;
}

function readInitialTerminalSize() {
  const mobile = isMobileViewport();
  try {
    const raw = localStorage.getItem(TERM_SIZE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const w = Number(parsed?.width);
      const h = Number(parsed?.height);
      const minW = mobile ? TERM_MOBILE_MIN_WIDTH : TERM_MIN_WIDTH;
      const minH = mobile ? TERM_MOBILE_MIN_HEIGHT : TERM_MIN_HEIGHT;
      if (
        Number.isFinite(w) &&
        w >= minW &&
        w <= TERM_MAX_WIDTH &&
        Number.isFinite(h) &&
        h >= minH
      ) {
        return { width: Math.round(w), height: Math.round(h) };
      }
    }
  } catch {
    /* ignore */
  }
  if (mobile) {
    return {
      width: Math.max(TERM_MOBILE_MIN_WIDTH, window.innerWidth - 24),
      height: Math.max(TERM_MOBILE_MIN_HEIGHT, Math.min(440, window.innerHeight - 130)),
    };
  }
  return { width: TERM_DEFAULT_WIDTH, height: TERM_DEFAULT_HEIGHT };
}

const initialTermSize = readInitialTerminalSize();

function readInitialTocCollapsed() {
  try {
    const saved = localStorage.getItem(TOC_STORAGE_KEY);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch {
    /* ignore */
  }
  return typeof window !== 'undefined' ? window.innerWidth < 1240 : false;
}

const dom = {
  sseDot: document.getElementById('sse-dot'),
  sseLabel: document.getElementById('sse-label'),
  lastPollTime: document.getElementById('last-poll-time'),
  kpiServers: document.getElementById('kpi-servers'),
  kpiGpus: document.getElementById('kpi-gpus'),
  kpiGpuTrigger: document.getElementById('kpi-gpu-trigger'),
  kpiTasks: document.getElementById('kpi-tasks'),
  kpiInterventions: document.getElementById('kpi-interventions'),
  kpiInterventionsWrap: document.getElementById('kpi-interventions-wrap'),

  btnRefreshAll: document.getElementById('btn-refresh-all'),
  btnSendAll: document.getElementById('btn-send-all'),
  btnManageServers: document.getElementById('btn-manage-servers'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  langToggle: document.getElementById('lang-toggle'),
  themeToggle: document.getElementById('theme-toggle'),
  btnNotifyToggle: document.getElementById('btn-notify-toggle'),
  notifyDot: document.getElementById('notify-dot'),

  urgentSidebar: document.getElementById('urgent-sidebar'),
  serverToc: document.getElementById('server-toc'),
  ganttMount: document.getElementById('gantt-mount'),
  ganttZoomGroup: document.getElementById('gantt-zoom-group'),
  btnGanttGroupByServer: document.getElementById('btn-gantt-group-by-server'),
  btnGanttNow: document.getElementById('btn-gantt-now'),
  serversSection: document.getElementById('servers-section'),

  floatingTooltip: document.getElementById('floating-tooltip'),
  gpuPopover: document.getElementById('gpu-popover'),
  gpuOverviewPopover: document.getElementById('gpu-overview-popover'),
  uiSelectMenu: document.getElementById('ui-select-menu'),
  drawerBackdrop: document.getElementById('drawer-backdrop'),
  detailDrawer: document.getElementById('detail-drawer'),
  assistantDrawer: document.getElementById('assistant-drawer'),
  aiFabBtn: document.getElementById('ai-fab-btn'),
  aiFabDot: document.getElementById('ai-fab-dot'),
  modalBackdrop: document.getElementById('modal-backdrop'),
  serversModal: document.getElementById('servers-modal'),
  settingsModal: document.getElementById('settings-modal'),
  toastStack: document.getElementById('toast-stack'),
};

let appState = {
  rev: 0,
  bootId: '',
  now: new Date().toISOString(),
  config: {
    pollIntervalSec: 15,
    alertLeadMinutes: 60,
    defaultPromptTemplate: '',
    promptTemplate: '',
    servers: [],
    pinnedPanes: [],
  },
  sshConfigHosts: [],
  telemetry: {},
  reports: {},
  queryStatus: {},
  interventionStates: {},
  alerts: [],
  handledAlerts: [],
  assistant: {
    activeSessionId: null,
    autoResume: true,
    sessions: [],
    running: { active: false, sessionId: null, statusText: '', liveText: '', toolSteps: [] },
  },
};

const appSync = {
  rev: 0,
  bootId: '',
  resyncPromise: null,
  persistTimer: null,
  eventsClient: null,
  clockTimer: null,
  hiddenPauseTimer: null,
};

const paneDetailCache = new Map(); // paneKey -> { previewLines, rawText, collectedAt, reportFinishedAt }
const discoveryCache = { hosts: null, loading: false };

const ui = {
  sseStatus: 'connecting',
  queueTab: 'pending',
  highlightedPaneKey: null,
  sidebarCollapsed: localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1',
  tocCollapsed: readInitialTocCollapsed(),
  activeTocId: 'gantt-section',
  queryMode: 'readonly',
  ganttCustomOrder: localStorage.getItem(GANTT_CUSTOM_ORDER_KEY) === '1',
  assistantOpen: false,
  assistantShowResume: false,
  localConversations: [],
  assistantResumeInput: '',
  terminalShellMounted: false,
  terminalWidth: initialTermSize.width,
  terminalHeight: initialTermSize.height,
  terminalFullscreen: false,
  terminalTheme: readInitialTerminalTheme(),
  terminalFontSize: readInitialTerminalFontSize(),
  terminalEditingFont: false,
  terminalFontDraft: '',
  terminalSkipFontBlurCommit: false,
  terminalMobileMenuOpen: false,
  terminalSelectMode: false,
  terminalSelectionCount: 0,
  terminalSelectionHandles: null,
  terminalIsAtBottom: true,
  terminalHasUnseenOutput: false,
  terminalModifiers: clearTerminalModifiers(),
  terminalMoreKeysOpen: false,
  terminalUploadingImage: false,
  terminalComposerDrafts: new Map(),
  terminalWsStatus: 'idle',
  terminalWsDetail: '',
  terminalConversationId: null,
  terminalSessionName: 'trainmon_site_ai',
  terminalBusyAction: '',
  terminalCloseTimer: null,
  terminalDims: { cols: 100, rows: 36 },
  expandedTraceKeys: new Set(),
  drawerAccordionState: new Set(),
  draggedHost: null,
  justDraggedUntil: 0,
  scrollSpyPending: false,
  drawerPaneKey: null,
  activeModal: null, // 'servers' | 'settings' | null
  serversModalState: {
    selectedHost: 'ALL',
    onlyAi: true,
    search: '',
  },
  gpuPopoverRef: null, // { host, gpuIdx, anchorRect }
  gpuOverviewOpen: false,
  gpuOverviewPinned: false,
  gpuOverviewCloseTimer: null,
  queueTabAnimTimer: null,
  selectMenu: null, // { paneKey, value, triggerEl, focusedIndex }
  notifyEnabled: localStorage.getItem(NOTIFY_STORAGE_KEY) === '1',
  notifiedAlertIds: new Set(),
  initialAlertsHydrated: false,
  initialEnterPlayed: false,
  freshReportPaneKeys: new Set(),
  activeQueryAllBatch: null, // { total, paneKeys: Set<string>, startedByUser, startedAtMs, apiSettled, seenAnyRunning }
  activeHostBatches: new Map(), // host -> { total, paneKeys: Set<string>, startedByUser, startedAtMs, apiSettled, seenAnyRunning }
  batchGraceTimer: null,
  themeTransitionTimer: null,
  renderScheduled: false,
};

const gantt = new GanttTimeline(dom.ganttMount, dom.floatingTooltip, {
  onSelectTask(paneKey, { focusIntervention } = {}) {
    openDrawer(paneKey, { focusIntervention });
  },
  onQueryPane(paneKey, mode) {
    triggerQueryPane(paneKey, mode || ui.queryMode);
  },
  onReorderPanes(info) {
    applyPaneReorder(info);
  },
});

// Lazy-loaded xterm.js + FitAddon + SiteTerminalController:
// Zero bytes of xterm (~548 KB raw) are downloaded until the user opens the AI Terminal drawer.
function loadStylesheetOnce(href) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`link[rel="stylesheet"][data-lazy-href="${CSS.escape(href)}"]`);
    if (existing) {
      resolve();
      return;
    }
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.lazyHref = href;
    link.onload = () => resolve();
    link.onerror = () => reject(new Error(`Failed to load stylesheet: ${href}`));
    document.head.appendChild(link);
  });
}

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-lazy-src="${CSS.escape(src)}"]`);
    if (existing) {
      if (existing.dataset.loaded === '1') {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error(`Failed to load script: ${src}`)), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = false;
    script.dataset.lazySrc = src;
    script.onload = () => {
      script.dataset.loaded = '1';
      resolve();
    };
    script.onerror = () => reject(new Error(`Failed to load script: ${src}`));
    document.head.appendChild(script);
  });
}

function resolveVendorAssetUrl(rawPath) {
  const map = typeof window !== 'undefined' && window.__ASSET_URLS ? window.__ASSET_URLS : null;
  return (map && map[rawPath]) || rawPath;
}

let siteTerminalInstance = null;
let siteTerminalLoadPromise = null;
let siteTerminalPendingMountEl = null;

const siteTerminal = {
  async ensureLoaded() {
    if (siteTerminalInstance) return siteTerminalInstance;
    if (siteTerminalLoadPromise) return siteTerminalLoadPromise;

    siteTerminalLoadPromise = (async () => {
      const cssUrl = resolveVendorAssetUrl('/vendor/xterm/xterm.css');
      const xtermUrl = resolveVendorAssetUrl('/vendor/xterm/xterm.js');
      const fitUrl = resolveVendorAssetUrl('/vendor/xterm/addon-fit.js');

      const cssPromise = loadStylesheetOnce(cssUrl);
      const modPromise = import('./terminal.js');
      if (typeof window.Terminal !== 'function') {
        await loadScriptOnce(xtermUrl);
      }
      if (typeof window.FitAddon?.FitAddon !== 'function' && typeof window.FitAddon !== 'function') {
        await loadScriptOnce(fitUrl);
      }
      const [, { SiteTerminalController }] = await Promise.all([cssPromise, modPromise]);

      const instance = new SiteTerminalController({
        onStatus(status, detail = '') {
          const prevConnected = ui.terminalWsStatus === 'connected';
          ui.terminalWsStatus = status;
          ui.terminalWsDetail = detail;
          if (status === 'connected' && ui.terminalBusyAction) {
            ui.terminalBusyAction = '';
          }
          refreshAssistantTerminalUi({ preserveInputFocus: true });
          if (prevConnected !== (status === 'connected')) {
            syncAiFabUi();
          }
        },
        onMeta(meta) {
          let changed = false;
          const prevSessionKey = getTerminalComposerSessionKey();
          if (meta.conversationId && meta.conversationId !== ui.terminalConversationId) {
            ui.terminalConversationId = meta.conversationId;
            changed = true;
          }
          if (meta.sessionName && meta.sessionName !== ui.terminalSessionName) {
            ui.terminalSessionName = meta.sessionName;
            changed = true;
          }
          if (changed) {
            const nextSessionKey = getTerminalComposerSessionKey();
            if (prevSessionKey !== nextSessionKey) {
              restoreTerminalComposerDraftForSession(nextSessionKey);
            }
            refreshAssistantTerminalUi({ preserveInputFocus: true });
          }
        },
        onResize(cols, rows) {
          ui.terminalDims = { cols, rows };
          syncAssistantTerminalDimsDom(cols, rows);
        },
        onFontSizeChange(size) {
          if (ui.terminalFontSize !== size) {
            ui.terminalFontSize = size;
            if (!ui.terminalEditingFont) {
              refreshAssistantTerminalUi({ preserveInputFocus: true });
            }
          }
        },
        onThemeChange(mode) {
          ui.terminalTheme = mode;
          syncAssistantDrawerThemeClass();
          refreshAssistantTerminalUi({ preserveInputFocus: true });
        },
        onSelectModeChange(active) {
          ui.terminalSelectMode = Boolean(active);
          syncAssistantKeybarDom();
          syncAssistantSelectionHudDom();
          syncAssistantScrollBottomDom();
        },
        onSelectionHudChange({ active, selectedCount, handles }) {
          ui.terminalSelectMode = Boolean(active);
          ui.terminalSelectionCount = Number(selectedCount) || 0;
          ui.terminalSelectionHandles = handles || null;
          syncAssistantSelectionHudDom();
        },
        onScrollStateChange({ isAtBottom, hasUnseenOutput }) {
          ui.terminalIsAtBottom = Boolean(isAtBottom);
          ui.terminalHasUnseenOutput = Boolean(hasUnseenOutput);
          syncAssistantScrollBottomDom();
        },
        onModifiersChange(mods) {
          ui.terminalModifiers = mods ? { ...mods } : clearTerminalModifiers();
          syncAssistantKeybarDom();
        },
        onUploadStateChange(uploading) {
          ui.terminalUploadingImage = Boolean(uploading);
          syncAssistantKeybarDom();
        },
        onError(message) {
          if (message) showToast(t('toast.terminalHint', { msg: localizeBackendMessage(message) }), 'warn');
        },
      });

      siteTerminalInstance = instance;
      if (siteTerminalPendingMountEl && siteTerminalPendingMountEl.isConnected) {
        instance.mount(siteTerminalPendingMountEl);
      }
      return instance;
    })().catch((err) => {
      siteTerminalLoadPromise = null;
      throw err;
    });

    return siteTerminalLoadPromise;
  },
  mount(el) {
    siteTerminalPendingMountEl = el;
    return siteTerminalInstance ? siteTerminalInstance.mount(el) : false;
  },
  fit() {
    return siteTerminalInstance ? siteTerminalInstance.fit() : false;
  },
  focus() {
    siteTerminalInstance?.focus();
  },
  connect(opts) {
    siteTerminalInstance?.connect(opts);
  },
  disconnect() {
    siteTerminalInstance?.disconnect();
  },
  reconnect(opts) {
    siteTerminalInstance?.reconnect(opts);
  },
  sendText(str) {
    return siteTerminalInstance ? siteTerminalInstance.sendText(str) : false;
  },
  setFontSize(nextSize, opts) {
    if (siteTerminalInstance) {
      return siteTerminalInstance.setFontSize(nextSize, opts);
    }
    const fallback = getDefaultTerminalFontSize(isCoarsePointerDevice());
    const resolved =
      typeof nextSize === 'function'
        ? clampTerminalFontSize(nextSize(ui.terminalFontSize), fallback)
        : clampTerminalFontSize(nextSize, fallback);
    ui.terminalFontSize = resolved;
    try {
      localStorage.setItem(
        isCoarsePointerDevice() ? MOBILE_TERM_FONT_STORAGE_KEY : DESKTOP_TERM_FONT_STORAGE_KEY,
        String(resolved),
      );
    } catch {
      /* ignore */
    }
    return resolved;
  },
  toggleThemeMode() {
    if (siteTerminalInstance) {
      return siteTerminalInstance.toggleThemeMode();
    }
    const next = ui.terminalTheme === 'dark' ? 'light' : 'dark';
    ui.terminalTheme = next;
    try {
      localStorage.setItem(TERM_THEME_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
    syncAssistantDrawerThemeClass();
    return next;
  },
  toggleModifier(mod) {
    if (siteTerminalInstance) return siteTerminalInstance.toggleModifier(mod);
    return ui.terminalModifiers;
  },
  clearModifiers() {
    if (siteTerminalInstance) return siteTerminalInstance.clearModifiers();
    ui.terminalModifiers = clearTerminalModifiers();
    return ui.terminalModifiers;
  },
  sendSpecialKey(key) {
    return siteTerminalInstance ? siteTerminalInstance.sendSpecialKey(key) : false;
  },
  sendRawSequence(seq) {
    return siteTerminalInstance ? siteTerminalInstance.sendRawSequence(seq) : false;
  },
  sendComposerText(text, submit = true) {
    return siteTerminalInstance ? siteTerminalInstance.sendComposerText(text, submit) : false;
  },
  toggleSelectMode() {
    return siteTerminalInstance ? siteTerminalInstance.toggleSelectMode() : false;
  },
  exitSelectMode(opts) {
    siteTerminalInstance?.exitSelectMode(opts);
  },
  isSelectMode() {
    return Boolean(siteTerminalInstance?.isSelectMode());
  },
  copyInPlaceSelection() {
    return siteTerminalInstance ? siteTerminalInstance.copyInPlaceSelection() : Promise.resolve(false);
  },
  selectCurrentLineInPlace() {
    return siteTerminalInstance ? siteTerminalInstance.selectCurrentLineInPlace() : false;
  },
  dragSelectionHandle(which, clientX, clientY) {
    siteTerminalInstance?.dragSelectionHandle(which, clientX, clientY);
  },
  endSelectionHandleDrag() {
    siteTerminalInstance?.endSelectionHandleDrag();
  },
  scrollToBottom() {
    siteTerminalInstance?.scrollToBottom();
  },
  uploadImages(files) {
    return siteTerminalInstance ? siteTerminalInstance.uploadImages(files) : Promise.resolve({ uploaded: 0, failed: 0 });
  },
  isConnected() {
    return Boolean(siteTerminalInstance?.isConnected());
  },
  getDimensions() {
    return siteTerminalInstance ? siteTerminalInstance.getDimensions() : { cols: 100, rows: 36 };
  },
};

function showToast(message, tone = 'neutral', durationMs = 3200) {
  const el = document.createElement('div');
  const dotCls =
    tone === 'ok'
      ? 'dot-ok'
      : tone === 'warn'
        ? 'dot-warn'
        : tone === 'danger'
          ? 'dot-danger'
          : 'dot-info';
  el.className = `toast ${tone !== 'neutral' ? `is-${tone}` : ''}`;
  el.innerHTML = `<span class="status-dot ${dotCls}"></span><span>${escapeHtml(message)}</span>`;
  dom.toastStack.appendChild(el);
  setTimeout(() => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 190);
  }, durationMs);
}

function getNotifyPermission() {
  if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

function updateNotifyButtonUi() {
  const perm = getNotifyPermission();
  const active = ui.notifyEnabled && perm === 'granted';
  dom.btnNotifyToggle.classList.toggle('is-active', active);
  dom.btnNotifyToggle.setAttribute('aria-pressed', active ? 'true' : 'false');
  dom.notifyDot.hidden = !active;
  dom.btnNotifyToggle.title =
    perm === 'unsupported'
      ? t('topbar.notifyUnsupported')
      : perm === 'denied'
        ? t('topbar.notifyDenied')
        : active
          ? t('topbar.notifyEnabledTitle')
          : t('topbar.notifyDisabledTitle');
}

async function toggleNotifications() {
  const perm = getNotifyPermission();
  if (perm === 'unsupported') {
    showToast(t('toast.notifyUnsupported'), 'warn');
    return;
  }
  if (ui.notifyEnabled && perm === 'granted') {
    ui.notifyEnabled = false;
    localStorage.setItem(NOTIFY_STORAGE_KEY, '0');
    updateNotifyButtonUi();
    showToast(t('toast.notifyDisabled'));
    if (ui.activeModal === 'settings') renderActiveModal();
    return;
  }

  let nextPerm = perm;
  if (perm !== 'granted') {
    try {
      nextPerm = await Notification.requestPermission();
    } catch {
      nextPerm = 'denied';
    }
  }

  if (nextPerm === 'granted') {
    ui.notifyEnabled = true;
    localStorage.setItem(NOTIFY_STORAGE_KEY, '1');
    updateNotifyButtonUi();
    showToast(t('toast.notifyEnabled'), 'ok');
  } else {
    ui.notifyEnabled = false;
    localStorage.setItem(NOTIFY_STORAGE_KEY, '0');
    updateNotifyButtonUi();
    showToast(t('toast.notifyDenied'), 'warn');
  }
  if (ui.activeModal === 'settings') renderActiveModal();
}

function sendTestNotification() {
  if (getNotifyPermission() !== 'granted') {
    showToast(t('toast.notifyGrantFirst'), 'warn');
    return;
  }
  try {
    new Notification(t('notify.testTitle'), {
      body: t('notify.testBody'),
      tag: 'trainpulse-test',
    });
    showToast(t('toast.notifyTestSent'), 'ok');
  } catch (err) {
    showToast(t('toast.notifyTestFailed', { error: err.message }), 'danger');
  }
}

function processAlertNotifications(alerts = [], { isInitial = false } = {}) {
  if (!Array.isArray(alerts)) return;
  const activeIds = new Set();

  for (const al of alerts) {
    const key =
      al.id ||
      `${al.type || 'alert'}::${al.paneKey || al.host || ''}::${al.etaIso || ''}`;
    activeIds.add(key);

    if (isInitial) {
      ui.notifiedAlertIds.add(key);
      continue;
    }

    if (ui.notifiedAlertIds.has(key)) continue;
    ui.notifiedAlertIds.add(key);

    if (!ui.notifyEnabled || getNotifyPermission() !== 'granted') continue;

    const knownNotifyTypes = new Set(['task_failed', 'intervention', 'completed', 'completion', 'host_down']);
    const titleKey = knownNotifyTypes.has(al.type) ? `notify.${al.type}` : 'notify.default';
    const title = `Training Pulse · ${t(titleKey)}`;
    const body = [
      al.host,
      localizeBackendMessage(al.title) || al.paneKey,
      localizeBackendMessage(al.reason || al.message),
    ]
      .filter(Boolean)
      .join(' — ');

    try {
      const n = new Notification(title, { body, tag: key });
      n.onclick = () => {
        window.focus();
        if (al.paneKey) openDrawer(al.paneKey, { focusIntervention: al.type === 'intervention' });
      };
    } catch {
      /* ignore notification runtime failures */
    }
  }

  // Prune cleared alerts so future re-occurrences can notify again
  for (const oldKey of Array.from(ui.notifiedAlertIds)) {
    if (!activeIds.has(oldKey)) ui.notifiedAlertIds.delete(oldKey);
  }
}

// ============================================================================
// State Merging & Rendering Pipeline
// ============================================================================

function readCachedCompactState() {
  try {
    const raw = localStorage.getItem(COMPACT_STATE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed
      && typeof parsed === 'object'
      && Number.isInteger(parsed.rev)
      && parsed.rev > 0
      && typeof parsed.bootId === 'string'
      && parsed.bootId
      && parsed.state
      && typeof parsed.state === 'object'
    ) {
      return parsed;
    }
  } catch {
    /* ignore storage errors */
  }
  return null;
}

function persistStateCacheNow() {
  clearTimeout(appSync.persistTimer);
  appSync.persistTimer = null;
  if (!appSync.bootId || !Number.isInteger(appSync.rev) || appSync.rev <= 0) return;
  try {
    localStorage.setItem(
      COMPACT_STATE_CACHE_KEY,
      JSON.stringify({
        rev: appSync.rev,
        bootId: appSync.bootId,
        state: appState,
      }),
    );
  } catch {
    /* ignore quota/private-mode storage errors */
  }
}

function schedulePersistStateCache() {
  if (appSync.persistTimer !== null) return;
  appSync.persistTimer = setTimeout(() => {
    persistStateCacheNow();
  }, 1500);
}

function mergeFullState(next) {
  if (!next || typeof next !== 'object') return;
  appState = {
    ...appState,
    ...next,
    config: { ...appState.config, ...(next.config || {}) },
    telemetry: next.telemetry || appState.telemetry,
    reports: next.reports || appState.reports,
    queryStatus: next.queryStatus || appState.queryStatus,
    interventionStates: next.interventionStates || appState.interventionStates,
    alerts: Array.isArray(next.alerts) ? next.alerts : appState.alerts,
    handledAlerts: Array.isArray(next.handledAlerts) ? next.handledAlerts : appState.handledAlerts,
    assistant: next.assistant ? { ...appState.assistant, ...next.assistant } : appState.assistant,
  };
  if (Number.isInteger(next.rev) && next.rev > 0) {
    appSync.rev = next.rev;
  }
  if (typeof next.bootId === 'string' && next.bootId) {
    appSync.bootId = next.bootId;
  }
  schedulePersistStateCache();
  processAlertNotifications(appState.alerts, { isInitial: !ui.initialAlertsHydrated });
  ui.initialAlertsHydrated = true;
  syncQueryAllButtonUi(Date.now());
  scheduleRender();
}

function buildDrawerState(paneKey) {
  const cached = paneKey ? paneDetailCache.get(paneKey) : null;
  if (!cached) return appState;

  const pin = (appState.config?.pinnedPanes || []).find((p) => p.paneKey === paneKey);
  const host = pin?.host || String(paneKey).split('::')[0];
  const target = pin?.target || '';

  let nextTelemetry = appState.telemetry;
  const hostTel = appState.telemetry?.[host];
  if (hostTel && Array.isArray(cached.previewLines)) {
    const existingPanes = Array.isArray(hostTel.panes) ? hostTel.panes : [];
    const idx = existingPanes.findIndex((p) => p.paneKey === paneKey || (target && p.target === target));
    let nextPanes;
    if (idx >= 0) {
      nextPanes = existingPanes.slice();
      nextPanes[idx] = { ...existingPanes[idx], previewLines: cached.previewLines };
    } else {
      nextPanes = [
        ...existingPanes,
        { paneKey, target, previewLines: cached.previewLines },
      ];
    }
    nextTelemetry = {
      ...appState.telemetry,
      [host]: { ...hostTel, panes: nextPanes },
    };
  }

  let nextReports = appState.reports;
  if (typeof cached.rawText === 'string' && appState.reports?.[paneKey]) {
    nextReports = {
      ...appState.reports,
      [paneKey]: { ...appState.reports[paneKey], rawText: cached.rawText },
    };
  }

  if (nextTelemetry === appState.telemetry && nextReports === appState.reports) {
    return appState;
  }
  return {
    ...appState,
    telemetry: nextTelemetry,
    reports: nextReports,
  };
}

function buildServersModalState() {
  if (!discoveryCache.hosts) return appState;
  const nextTelemetry = { ...appState.telemetry };
  for (const [host, disc] of Object.entries(discoveryCache.hosts)) {
    const base = nextTelemetry[host] || { host, reachable: disc.reachable, gpus: [], disks: [] };
    nextTelemetry[host] = {
      ...base,
      panes: Array.isArray(disc.panes) ? disc.panes : (base.panes || []),
      paneCount: Array.isArray(disc.panes) ? disc.panes.length : (base.paneCount || 0),
    };
  }
  return { ...appState, telemetry: nextTelemetry };
}

async function fetchPaneDetail(paneKey) {
  if (!paneKey) return null;
  try {
    const res = await api.getPaneDetail(paneKey);
    if (res && res.ok) {
      paneDetailCache.set(paneKey, {
        previewLines: Array.isArray(res.previewLines) ? res.previewLines : [],
        rawText: typeof res.rawText === 'string' ? res.rawText : '',
        collectedAt: res.collectedAt || null,
        reportFinishedAt: res.reportFinishedAt || null,
      });
      if (ui.drawerPaneKey === paneKey && dom.detailDrawer.classList.contains('is-open')) {
        const activeId = document.activeElement?.id;
        const isTyping = activeId === 'drawer-ack-note' || activeId === 'drawer-pane-label';
        if (!isTyping) {
          const scrollTop = dom.detailDrawer.querySelector('.drawer-body')?.scrollTop || 0;
          dom.detailDrawer.innerHTML = renderDetailDrawer(paneKey, buildDrawerState(paneKey), Date.now(), {
            queryMode: ui.queryMode,
            openAccordions: ui.drawerAccordionState,
          });
          const nextBody = dom.detailDrawer.querySelector('.drawer-body');
          if (nextBody) nextBody.scrollTop = scrollTop;
        }
      }
      return res;
    }
  } catch {
    /* ignore transient detail fetch errors */
  }
  return null;
}

async function fetchPanesDiscovery() {
  if (discoveryCache.loading) return;
  discoveryCache.loading = true;
  try {
    const res = await api.getPanesDiscovery();
    if (res && res.ok && res.hosts && typeof res.hosts === 'object') {
      discoveryCache.hosts = res.hosts;
      if (ui.activeModal === 'servers' && !dom.serversModal.hidden) {
        const activeId = document.activeElement?.id;
        const isTyping =
          activeId === 'add-host-input'
          || activeId === 'add-host-label'
          || activeId === 'modal-pane-search';
        if (!isTyping) {
          renderActiveModal();
        }
      }
    }
  } catch {
    /* ignore transient discovery fetch errors */
  } finally {
    discoveryCache.loading = false;
  }
}

function scheduleRender() {
  if (ui.renderScheduled) return;
  ui.renderScheduled = true;
  requestAnimationFrame(() => {
    ui.renderScheduled = false;
    renderAll();
  });
}

function updateSseBadge() {
  if (ui.sseStatus === 'connected') {
    dom.sseDot.className = 'status-dot dot-ok';
    dom.sseLabel.textContent = t('topbar.sseConnected');
  } else if (ui.sseStatus === 'connecting') {
    dom.sseDot.className = 'status-dot dot-warn';
    dom.sseLabel.textContent = t('topbar.sseConnecting');
  } else {
    dom.sseDot.className = 'status-dot dot-danger';
    dom.sseLabel.textContent = t('topbar.sseDisconnected');
  }
}

function renderTopbar(nowMs) {
  updateSseBadge();
  updateNotifyButtonUi();

  const kpi = computeKpis(appState, nowMs);
  dom.kpiServers.textContent = `${kpi.onlineServers}/${kpi.totalServers}`;
  dom.kpiGpus.textContent = `${kpi.activeGpus}/${kpi.totalGpus}`;
  dom.kpiTasks.textContent = String(kpi.trackedTasks);
  dom.kpiInterventions.textContent = String(kpi.pendingInterventions);

  dom.kpiInterventionsWrap.classList.toggle('is-alert', kpi.pendingInterventions > 0 && !kpi.hasCritical);
  dom.kpiInterventionsWrap.classList.toggle('is-danger', kpi.hasCritical);

  dom.lastPollTime.textContent = t('topbar.pollTime', {
    time: kpi.latestCollectedMs ? formatClockHms(kpi.latestCollectedMs) : '--:--:--',
  });

  syncQueryAllButtonUi(nowMs);
}

function getEnabledPinnedPaneKeys(host = undefined) {
  const enabledHosts = new Set(
    (appState.config?.servers || [])
      .filter((s) => s.enabled !== false)
      .map((s) => s.host)
  );
  return (appState.config?.pinnedPanes || [])
    .filter((p) => enabledHosts.has(p.host) && (!host || p.host === host))
    .map((p) => p.paneKey);
}

function scheduleBatchGraceCheck() {
  clearTimeout(ui.batchGraceTimer);
  ui.batchGraceTimer = setTimeout(() => {
    ui.batchGraceTimer = null;
    syncQueryAllButtonUi(Date.now());
    if (ui.activeHostBatches.size > 0) {
      reconcileHostBatches(Date.now());
      scheduleRender();
    }
  }, 1600);
}

function reconcileHostBatches(nowMs = Date.now()) {
  if (!ui.activeHostBatches || ui.activeHostBatches.size === 0) return;
  for (const [host, batch] of ui.activeHostBatches.entries()) {
    const runningInBatch = [...batch.paneKeys].filter(
      (k) => appState.queryStatus?.[k]?.state === 'running'
    ).length;
    if (runningInBatch > 0) {
      batch.seenAnyRunning = true;
      continue;
    }
    const withinGrace =
      !batch.apiSettled || (!batch.seenAnyRunning && nowMs - batch.startedAtMs < 1500);
    if (!withinGrace) {
      const notifyDone = Boolean(batch.startedByUser && batch.seenAnyRunning);
      ui.activeHostBatches.delete(host);
      if (notifyDone) {
        showToast(t('toast.hostQueryAllDone', { host }), 'ok');
      }
    }
  }
}

function computeQueryAllButtonState(nowMs = Date.now()) {
  const enabledKeys = getEnabledPinnedPaneKeys();
  const pinnedTotal = enabledKeys.length;
  const liveRunningCount = enabledKeys.filter(
    (k) => appState.queryStatus?.[k]?.state === 'running'
  ).length;

  const batch = ui.activeQueryAllBatch;
  if (batch) {
    const runningInBatch = [...batch.paneKeys].filter(
      (k) => appState.queryStatus?.[k]?.state === 'running'
    ).length;
    if (runningInBatch > 0) {
      batch.seenAnyRunning = true;
      return {
        busy: true,
        remaining: runningInBatch,
        total: Math.max(batch.total, runningInBatch),
      };
    }
    const withinGrace =
      !batch.apiSettled || (!batch.seenAnyRunning && nowMs - batch.startedAtMs < 1500);
    if (withinGrace) {
      return {
        busy: true,
        remaining: batch.total,
        total: batch.total,
      };
    }
    const notifyDone = Boolean(batch.startedByUser && batch.seenAnyRunning);
    ui.activeQueryAllBatch = null;
    if (notifyDone) {
      showToast(t('toast.queryAllDone'), 'ok');
    }
  }

  // Multi-tab / reload sync: reflect disabled grey state if another tab triggered a batch
  if (
    pinnedTotal > 0 &&
    (liveRunningCount >= 2 || liveRunningCount >= pinnedTotal)
  ) {
    return {
      busy: true,
      remaining: liveRunningCount,
      total: pinnedTotal,
    };
  }

  return {
    busy: false,
    remaining: 0,
    total: pinnedTotal,
  };
}

function syncQueryAllButtonUi(nowMs = Date.now()) {
  reconcileHostBatches(nowMs);
  const btn = dom.btnSendAll;
  if (!btn) return;
  const st = computeQueryAllButtonState(nowMs);
  const labelEl = btn.querySelector('.btn-send-all-label') || btn.querySelector('span');
  if (st.busy) {
    btn.disabled = true;
    btn.classList.add('is-busy-disabled');
    btn.setAttribute('aria-busy', 'true');
    btn.title = t('topbar.queryAllBusyTitle', { remaining: st.remaining, total: st.total });
    if (labelEl) labelEl.textContent = t('topbar.queryAllBusy', { remaining: st.remaining, total: st.total });
  } else {
    btn.disabled = false;
    btn.classList.remove('is-busy-disabled');
    btn.removeAttribute('aria-busy');
    btn.title = t('topbar.queryAllTitle');
    if (labelEl) labelEl.textContent = t('topbar.queryAll');
  }
}

function triggerFreshReportFlash(paneKey) {
  if (!paneKey) return;
  ui.freshReportPaneKeys.add(paneKey);
  setTimeout(() => {
    ui.freshReportPaneKeys.delete(paneKey);
    const card = dom.serversSection.querySelector(
      `.task-card[data-pane-key="${CSS.escape(paneKey)}"]`
    );
    card?.classList.remove('report-fresh-flash');
  }, 1700);
}

function patchHostTelemetryInPlace(host, prevTel, nextTel) {
  if (!host || !prevTel || !nextTel) return false;
  if (Boolean(prevTel.reachable) !== Boolean(nextTel.reachable)) return false;
  const prevGpus = Array.isArray(prevTel.gpus) ? prevTel.gpus : [];
  const nextGpus = Array.isArray(nextTel.gpus) ? nextTel.gpus : [];
  if (prevGpus.length !== nextGpus.length || nextGpus.length === 0) return false;
  const prevDisks = Array.isArray(prevTel.disks) ? prevTel.disks : [];
  const nextDisks = Array.isArray(nextTel.disks) ? nextTel.disks : [];
  if (prevDisks.length !== nextDisks.length) return false;

  const band = dom.serversSection.querySelector(
    `.server-band[data-server-host="${CSS.escape(host)}"]`
  );
  if (!band) return false;

  // Glide GPU bar widths & numeric readouts smoothly in place (zero DOM flicker!)
  const isSingleGpu = nextGpus.length === 1;
  for (const g of nextGpus) {
    const cell = band.querySelector(`.gpu-cell[data-gpu-idx="${g.index}"]`);
    if (!cell) return false;
    const util = Number.isFinite(g.utilPct) ? Math.round(g.utilPct) : 0;
    const memPct =
      g.memTotalMiB > 0 ? Math.min(100, Math.round((g.memUsedMiB / g.memTotalMiB) * 100)) : 0;

    const utilEl = cell.querySelector('.gpu-util');
    if (utilEl) {
      utilEl.textContent = `${util}%`;
      utilEl.classList.toggle('is-idle', util < 5);
    }
    const vramEl = cell.querySelector('.gpu-vram');
    if (vramEl) {
      vramEl.textContent = isSingleGpu
        ? `${formatGiB(g.memUsedMiB)}/${formatGiB(g.memTotalMiB)} GiB`
        : `${formatGiB(g.memUsedMiB)}/${formatGiB(g.memTotalMiB)}G`;
    }
    const tempEl = cell.querySelector('.gpu-temp');
    if (tempEl) {
      tempEl.textContent = isSingleGpu
        ? `${g.tempC ?? '--'}°C · ${Math.round(g.powerW || 0)}W`
        : `${g.tempC ?? '--'}°C`;
      tempEl.classList.toggle('is-hot', (g.tempC || 0) >= 80);
    }

    const utilBar = cell.querySelector('.mini-bar-fill[data-bar="util"]');
    if (utilBar) {
      utilBar.style.width = `${util}%`;
    }
    const vramBar = cell.querySelector('.mini-bar-fill[data-bar="vram"]');
    if (vramBar) {
      vramBar.style.width = `${memPct}%`;
    }

    // Also update live util% on bound GPU chips inside task cards on this host
    const chips = band.querySelectorAll(
      `.gpu-chip[data-gpu-chip="${CSS.escape(`${host}::${g.index}`)}"]`
    );
    for (const chip of chips) {
      chip.textContent = `GPU ${g.index} · ${util}%`;
    }
  }

  renderTopbar(Date.now());
  if (ui.gpuPopoverRef?.host === host && !dom.gpuPopover.hidden) {
    refreshGpuPopoverContent();
  }
  if (ui.gpuOverviewOpen && dom.gpuOverviewPopover && !dom.gpuOverviewPopover.hidden) {
    refreshGpuOverviewContent();
  }
  return true;
}

function syncUrgentSidebar(nowMs = Date.now(), { animateSwitch = false, prevTab = null, forceRebuild = false } = {}) {
  if (!dom.urgentSidebar) return;
  dom.urgentSidebar.classList.toggle('is-collapsed', ui.sidebarCollapsed);

  const tabsBar = dom.urgentSidebar.querySelector('.queue-tabs-bar');
  const bodyEl = dom.urgentSidebar.querySelector('#urgent-sidebar-body');

  if (forceRebuild || !tabsBar || !bodyEl) {
    dom.urgentSidebar.innerHTML = renderUrgentStrip(
      appState,
      {
        queueTab: ui.queueTab,
        highlightedPaneKey: ui.highlightedPaneKey,
        collapsed: ui.sidebarCollapsed,
      },
      nowMs
    );
    return;
  }

  // Patch existing sidebar nodes IN PLACE so .queue-tabs-bar and its sliding .queue-tab-thumb
  // are NEVER destroyed or recreated on tab clicks or SSE refreshes (#167).
  const parts = buildUrgentSidebarParts(
    appState,
    {
      queueTab: ui.queueTab,
      highlightedPaneKey: ui.highlightedPaneKey,
      collapsed: ui.sidebarCollapsed,
    },
    nowMs
  );

  const expandedEl = dom.urgentSidebar.querySelector('.sidebar-expanded-inner');
  const railEl = dom.urgentSidebar.querySelector('.sidebar-collapsed-rail');
  if (expandedEl) expandedEl.setAttribute('aria-hidden', ui.sidebarCollapsed ? 'true' : 'false');
  if (railEl) {
    railEl.setAttribute('aria-hidden', ui.sidebarCollapsed ? 'false' : 'true');
    railEl.setAttribute('tabindex', ui.sidebarCollapsed ? '0' : '-1');
    const railBtn = railEl.querySelector('.sidebar-toggle-btn');
    if (railBtn) railBtn.setAttribute('tabindex', ui.sidebarCollapsed ? '0' : '-1');
  }

  const headDot = dom.urgentSidebar.querySelector('[data-urgent-head-dot]');
  if (headDot) headDot.className = `status-dot ${parts.headDotCls}`;

  const headCount = dom.urgentSidebar.querySelector('[data-urgent-head-count]');
  if (headCount) {
    headCount.className = `pill ${parts.countPillCls} tabular-nums`;
    headCount.textContent = String(parts.activeCount);
  }

  const railCount = dom.urgentSidebar.querySelector('[data-urgent-rail-count]');
  if (railCount) {
    railCount.className = `pill ${parts.countPillCls} sidebar-rail-count tabular-nums`;
    railCount.textContent = String(parts.activeCount);
  }

  tabsBar.dataset.activeTab = parts.activeTabKey;
  for (const btn of tabsBar.querySelectorAll('.queue-tab-btn[data-queue-tab]')) {
    const isThisActive = btn.dataset.queueTab === parts.activeTabKey;
    btn.classList.toggle('is-active', isThisActive);
    btn.setAttribute('aria-selected', isThisActive ? 'true' : 'false');
  }
  const pendingCountEl = tabsBar.querySelector('[data-count-tab="pending"]');
  if (pendingCountEl) pendingCountEl.textContent = String(parts.activeCount);
  const handledCountEl = tabsBar.querySelector('[data-count-tab="handled"]');
  if (handledCountEl) handledCountEl.textContent = String(parts.mutedCount);

  bodyEl.innerHTML = parts.bodyHtml;

  if (animateSwitch) {
    clearTimeout(ui.queueTabAnimTimer);
    bodyEl.classList.remove('is-tab-switching', 'is-dir-right', 'is-dir-left');
    void bodyEl.offsetWidth;
    const dirCls = prevTab === 'handled' && parts.activeTabKey === 'pending' ? 'is-dir-left' : 'is-dir-right';
    bodyEl.classList.add('is-tab-switching', dirCls);
    ui.queueTabAnimTimer = setTimeout(() => {
      bodyEl.classList.remove('is-tab-switching', 'is-dir-right', 'is-dir-left');
      ui.queueTabAnimTimer = null;
    }, 220);
  }
}

function renderUrgentSidebarOnly(opts = {}) {
  syncUrgentSidebar(Date.now(), opts);
}

function renderAll() {
  const nowMs = Date.now();
  renderTopbar(nowMs);
  syncUrgentSidebar(nowMs);
  syncGanttGroupBtn();
  gantt.render(appState, nowMs, {
    highlightedPaneKey: ui.highlightedPaneKey,
    queryMode: ui.queryMode,
    customOrder: ui.ganttCustomOrder,
  });
  dom.serversSection.innerHTML = renderServersSection(appState, nowMs, {
    freshPaneKeys: ui.freshReportPaneKeys,
    queryMode: ui.queryMode,
    expandedTraceKeys: ui.expandedTraceKeys,
    activeHostBatches: ui.activeHostBatches,
  });
  rebindOpenAutoQueryTrigger();
  if (dom.serverToc) {
    dom.serverToc.classList.toggle('is-collapsed', ui.tocCollapsed);
    dom.serverToc.innerHTML = renderServerToc(appState, {
      collapsed: ui.tocCollapsed,
      activeSectionId: ui.activeTocId,
    });
  }
  syncAiFabUi();

  // Keep open terminal widget header synced without ever disturbing #site-terminal-mount
  if (ui.assistantOpen && dom.assistantDrawer?.classList.contains('is-open')) {
    refreshAssistantTerminalUi({ preserveInputFocus: true });
  }

  // One-time initial entrance stagger ONLY on first hydrated render (never on 15s SSE refreshes)
  if (!ui.initialEnterPlayed && (appState.config?.servers?.length || 0) > 0) {
    ui.initialEnterPlayed = true;
    const mainEl = document.querySelector('.console-main');
    if (mainEl) {
      mainEl.classList.add('is-initial-enter');
      setTimeout(() => mainEl.classList.remove('is-initial-enter'), 650);
    }
  }

  // Refresh open GPU popovers if live telemetry changed
  if (ui.gpuPopoverRef && !dom.gpuPopover.hidden) {
    refreshGpuPopoverContent();
  }
  if (ui.gpuOverviewOpen && dom.gpuOverviewPopover && !dom.gpuOverviewPopover.hidden) {
    refreshGpuOverviewContent();
  }

  // Refresh open Detail Drawer while preserving active text inputs
  if (ui.drawerPaneKey && dom.detailDrawer.classList.contains('is-open')) {
    const activeId = document.activeElement?.id;
    const isTypingInDrawer =
      activeId === 'drawer-ack-note' || activeId === 'drawer-pane-label';
    if (!isTypingInDrawer) {
      const scrollTop = dom.detailDrawer.querySelector('.drawer-body')?.scrollTop || 0;
      dom.detailDrawer.innerHTML = renderDetailDrawer(ui.drawerPaneKey, buildDrawerState(ui.drawerPaneKey), nowMs, {
        queryMode: ui.queryMode,
        openAccordions: ui.drawerAccordionState,
      });
      const nextBody = dom.detailDrawer.querySelector('.drawer-body');
      if (nextBody) nextBody.scrollTop = scrollTop;
    }
  }

  // Refresh Servers Discovery modal if open (and not mid-typing)
  if (ui.activeModal === 'servers' && !dom.serversModal.hidden) {
    const activeId = document.activeElement?.id;
    const isTypingInModal =
      activeId === 'add-host-input' ||
      activeId === 'add-host-label' ||
      activeId === 'modal-pane-search';
    if (!isTypingInModal) {
      renderActiveModal();
    }
  }
}

function tickLiveClocks() {
  const nowMs = Date.now();
  gantt.tickNow(nowMs);

  // Sync Task Card steppers & KPI progress in lockstep with Gantt NOW hairline (#205)
  for (const fillEl of document.querySelectorAll('[data-live-stage-fill][data-start-ms][data-end-ms]')) {
    const startMs = Number(fillEl.dataset.startMs);
    const endMs = Number(fillEl.dataset.endMs);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      const pct = computeLiveStagePct({ status: 'running' }, { startMs, endMs }, nowMs);
      fillEl.style.width = `${pct.toFixed(2)}%`;
    }
  }

  for (const pctEl of document.querySelectorAll(
    '[data-live-stage-pct][data-start-ms][data-end-ms], [data-live-kpi-pct][data-start-ms][data-end-ms]'
  )) {
    const startMs = Number(pctEl.dataset.startMs);
    const endMs = Number(pctEl.dataset.endMs);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      const pct = computeLiveStagePct({ status: 'running' }, { startMs, endMs }, nowMs);
      pctEl.textContent = `${Math.round(pct)}%`;
    }
  }

  for (const stepEl of document.querySelectorAll(
    '[data-live-kpi-step][data-total-steps][data-start-ms][data-end-ms]'
  )) {
    const totalSteps = Number(stepEl.dataset.totalSteps);
    const baseStep = Number(stepEl.dataset.baseStep) || 0;
    const unit = stepEl.dataset.unit || '';
    const unitSuffix = unit ? ` ${unit}` : '';
    const reportTsMs = Number(stepEl.dataset.reportTsMs);
    const startMs = Number(stepEl.dataset.startMs);
    const endMs = Number(stepEl.dataset.endMs);
    if (
      Number.isFinite(totalSteps) &&
      totalSteps > 0 &&
      Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      endMs > startMs
    ) {
      const pct = computeLiveStagePct({ status: 'running' }, { startMs, endMs }, nowMs);
      const snapPct = (baseStep / totalSteps) * 100;
      const isStale = Number.isFinite(reportTsMs) && reportTsMs > 0 && nowMs - reportTsMs > 2 * 60 * 1000;
      if (isStale && pct > snapPct + 1) {
        const projStep = Math.max(baseStep, Math.min(totalSteps, Math.round((pct / 100) * totalSteps)));
        stepEl.textContent = `~${projStep} / ${totalSteps}${unitSuffix}`;
      } else {
        stepEl.textContent = `${baseStep} / ${totalSteps}${unitSuffix}`;
      }
    }
  }

  const countdownNodes = document.querySelectorAll('[data-countdown-iso]');
  for (const el of countdownNodes) {
    const iso = el.dataset.countdownIso;
    const prefix = el.dataset.countdownPrefix || '';
    const cd = formatCountdown(iso, nowMs);
    el.textContent = cd.isOverdue ? cd.text : `${prefix}${cd.text}`;
    if (el.classList.contains('task-eta-pill')) {
      el.classList.toggle('is-overdue', Boolean(cd.isOverdue));
    }
  }

  const elapsedNodes = document.querySelectorAll('[data-elapsed-iso]');
  for (const el of elapsedNodes) {
    const startedMs = parseIsoMs(el.dataset.elapsedIso);
    if (startedMs !== null) {
      el.textContent = `${Math.max(0, Math.floor((nowMs - startedMs) / 1000))}s`;
    }
  }
}

// ============================================================================
// GPU Popover, Detail Drawer & Modals
// ============================================================================

function openGpuPopover(host, gpuIdx, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  ui.gpuPopoverRef = { host, gpuIdx: Number(gpuIdx), anchorRect: rect };
  refreshGpuPopoverContent();
  dom.gpuPopover.hidden = false;

  const popRect = dom.gpuPopover.getBoundingClientRect();
  const pad = 12;
  let left = rect.left;
  let top = rect.bottom + 6;
  if (left + popRect.width + pad > window.innerWidth) {
    left = window.innerWidth - popRect.width - pad;
  }
  left = Math.max(pad, left);
  if (top + popRect.height + pad > window.innerHeight) {
    const aboveTop = rect.top - popRect.height - 6;
    top = aboveTop >= pad ? aboveTop : window.innerHeight - popRect.height - pad;
  }
  top = Math.max(pad, top);
  dom.gpuPopover.style.left = `${Math.round(left)}px`;
  dom.gpuPopover.style.top = `${Math.round(top)}px`;
}

function refreshGpuPopoverContent() {
  if (!ui.gpuPopoverRef) return;
  const { host, gpuIdx } = ui.gpuPopoverRef;
  const tel = appState.telemetry?.[host];
  const gpu = tel?.gpus?.find((g) => g.index === gpuIdx);
  if (!gpu) {
    closeGpuPopover();
    return;
  }

  const boundTasks = [];
  const taskFailedPaneKeys = new Set(
    (appState.alerts || []).filter((a) => a.type === 'task_failed').map((a) => a.paneKey)
  );
  let hasFailedTask = false;

  for (const pin of appState.config?.pinnedPanes || []) {
    if (pin.host !== host) continue;
    const parsed = getReportParsed(appState.reports?.[pin.paneKey]);
    if (Array.isArray(parsed?.gpu_indices) && parsed.gpu_indices.includes(gpuIdx)) {
      boundTasks.push({
        paneKey: pin.paneKey,
        taskName: parsed.task_name || pin.label || pin.target,
      });
      if (taskFailedPaneKeys.has(pin.paneKey) || parsed?.status === 'failed') {
        hasFailedTask = true;
      }
    }
  }

  const prevScrollTop = dom.gpuPopover.querySelector('.gpu-popover-body')?.scrollTop || 0;
  dom.gpuPopover.innerHTML = renderGpuPopover({ host, gpu, boundTasks, hasFailedTask });
  const nextBody = dom.gpuPopover.querySelector('.gpu-popover-body');
  if (nextBody && prevScrollTop > 0) nextBody.scrollTop = prevScrollTop;
}

function closeGpuPopover() {
  ui.gpuPopoverRef = null;
  dom.gpuPopover.hidden = true;
}

// ============================================================================
// Custom Styled & Animated Auto-Query Frequency Dropdown (#167 / #169)
// ============================================================================

function ensureUiSelectMenuEl() {
  if (!dom.uiSelectMenu) {
    let el = document.getElementById('ui-select-menu');
    if (!el) {
      el = document.createElement('div');
      el.id = 'ui-select-menu';
      el.className = 'ui-select-menu';
      el.setAttribute('role', 'listbox');
      el.setAttribute('aria-label', t('autoQuery.header'));
      el.setAttribute('aria-hidden', 'true');
      document.body.appendChild(el);
    }
    dom.uiSelectMenu = el;
  }
  return dom.uiSelectMenu;
}

function setAutoQueryMenuFocus(index) {
  const menu = ensureUiSelectMenuEl();
  if (!ui.selectMenu) return;
  const opts = menu.querySelectorAll('.ui-select-option');
  if (opts.length === 0) return;
  const clamped = Math.max(0, Math.min(opts.length - 1, index));
  ui.selectMenu.focusedIndex = clamped;
  opts.forEach((opt, i) => {
    opt.classList.toggle('is-focused', i === clamped);
  });
}

function positionAutoQueryMenu(triggerEl, menu) {
  if (!triggerEl || !menu) return;
  const rect = triggerEl.getBoundingClientRect();
  const menuW = Math.max(202, menu.offsetWidth || 208);
  const menuH = menu.offsetHeight || 196;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = 8;

  const spaceBelow = vh - rect.bottom;
  const shouldFlip = spaceBelow < menuH + 16 && rect.top > menuH + 16;

  let top = shouldFlip ? rect.top - menuH - 6 : rect.bottom + 6;
  top = Math.max(pad, Math.min(vh - menuH - pad, top));

  let left = rect.left;
  if (left + menuW > vw - pad) {
    left = rect.right - menuW;
  }
  left = Math.max(pad, Math.min(vw - menuW - pad, left));

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.classList.toggle('is-flipped', shouldFlip);
}

function openAutoQueryMenu(triggerEl) {
  if (!triggerEl) return;
  const paneKey = triggerEl.dataset.paneKey;
  if (!paneKey) return;

  // Toggle close if clicking the already open trigger
  if (ui.selectMenu && ui.selectMenu.paneKey === paneKey) {
    closeAutoQueryMenu();
    return;
  }

  // Close any previously open trigger cleanly
  if (ui.selectMenu?.triggerEl) {
    ui.selectMenu.triggerEl.classList.remove('is-open');
    ui.selectMenu.triggerEl.setAttribute('aria-expanded', 'false');
  }

  const menu = ensureUiSelectMenuEl();
  const currentValue = Number(triggerEl.dataset.value) || 0;
  const selectedIdx = Math.max(
    0,
    AUTO_QUERY_OPTIONS.findIndex((o) => o.value === currentValue)
  );

  // Reset closed state first so switching directly between triggers replays entrance scale+fade
  menu.classList.remove('is-open');
  menu.innerHTML = renderAutoQueryMenuHtml(currentValue);
  positionAutoQueryMenu(triggerEl, menu);

  // Force style flush so transform-origin (normal vs flipped) locks before .is-open animates
  void menu.offsetWidth;
  menu.classList.add('is-open');
  menu.setAttribute('aria-hidden', 'false');

  triggerEl.classList.add('is-open');
  triggerEl.setAttribute('aria-expanded', 'true');

  ui.selectMenu = {
    paneKey,
    value: currentValue,
    triggerEl,
    focusedIndex: selectedIdx,
  };
  setAutoQueryMenuFocus(selectedIdx);
}

function closeAutoQueryMenu({ restoreFocus = false } = {}) {
  const prevTrigger = ui.selectMenu?.triggerEl || null;
  ui.selectMenu = null;
  const menu = dom.uiSelectMenu || document.getElementById('ui-select-menu');
  if (menu) {
    menu.classList.remove('is-open');
    menu.setAttribute('aria-hidden', 'true');
  }
  for (const el of document.querySelectorAll('.ui-select-trigger.is-open')) {
    el.classList.remove('is-open');
    el.setAttribute('aria-expanded', 'false');
  }
  if (restoreFocus && prevTrigger && prevTrigger.isConnected) {
    prevTrigger.focus();
  }
}

function rebindOpenAutoQueryTrigger() {
  if (!ui.selectMenu) return;
  const pk = ui.selectMenu.paneKey;
  const escPk = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(pk) : pk.replace(/"/g, '\\"');
  const nextTrigger = dom.serversSection?.querySelector(
    `.ui-select-trigger[data-pane-key="${escPk}"]`
  );
  if (!nextTrigger) {
    closeAutoQueryMenu();
    return;
  }
  nextTrigger.classList.add('is-open');
  nextTrigger.setAttribute('aria-expanded', 'true');
  ui.selectMenu.triggerEl = nextTrigger;
}

async function commitAutoQuerySelection(nextValue) {
  if (!ui.selectMenu) return;
  const { paneKey, value: prevValue, triggerEl } = ui.selectMenu;
  const autoQueryMinutes = Number(nextValue) || 0;
  const opt = getAutoQueryOption(autoQueryMinutes);

  // Optimistic trigger visual feedback right away
  if (triggerEl && triggerEl.isConnected) {
    triggerEl.dataset.value = String(autoQueryMinutes);
    triggerEl.classList.toggle('is-scheduled', autoQueryMinutes > 0);
    const valEl = triggerEl.querySelector('.ui-select-val');
    if (valEl) valEl.textContent = opt.shortLabel;
  }

  closeAutoQueryMenu();
  if (autoQueryMinutes === prevValue) return;

  try {
    const res = await api.updatePane({ paneKey, autoQueryMinutes });
    if (!applyMutationResponse(res)) await fetchAndMergeState();
    showToast(
      autoQueryMinutes > 0
        ? t('toast.autoQuerySet', { hours: autoQueryMinutes / 60 })
        : t('toast.autoQueryManual'),
      'ok'
    );
  } catch (err) {
    await fetchAndMergeState();
    showToast(t('toast.autoQueryFailed', { error: err.message }), 'danger');
  }
}

function positionGpuOverviewPopover() {
  if (!dom.kpiGpuTrigger || !dom.gpuOverviewPopover || dom.gpuOverviewPopover.hidden) return;
  const triggerRect = dom.kpiGpuTrigger.getBoundingClientRect();
  const popRect = dom.gpuOverviewPopover.getBoundingClientRect();
  const pad = 12;
  let left = triggerRect.left + triggerRect.width / 2 - popRect.width / 2;
  const maxLeft = Math.max(pad, window.innerWidth - popRect.width - pad);
  left = Math.max(pad, Math.min(maxLeft, left));

  let top = triggerRect.bottom + 8;
  const maxTop = Math.max(pad, window.innerHeight - popRect.height - pad);
  top = Math.max(pad, Math.min(maxTop, top));

  dom.gpuOverviewPopover.style.left = `${Math.round(left)}px`;
  dom.gpuOverviewPopover.style.top = `${Math.round(top)}px`;
}

function refreshGpuOverviewContent() {
  if (!dom.gpuOverviewPopover) return;
  const prevScroll = dom.gpuOverviewPopover.querySelector('.gov-body')?.scrollTop || 0;
  dom.gpuOverviewPopover.innerHTML = renderGpuOverviewPopover(appState, Date.now());
  const nextBody = dom.gpuOverviewPopover.querySelector('.gov-body');
  if (nextBody && prevScroll > 0) nextBody.scrollTop = prevScroll;
}

function openGpuOverviewPopover({ pinned = false } = {}) {
  if (!dom.gpuOverviewPopover || !dom.kpiGpuTrigger) return;
  clearTimeout(ui.gpuOverviewCloseTimer);
  ui.gpuOverviewCloseTimer = null;
  closeGpuPopover();
  if (pinned) ui.gpuOverviewPinned = true;
  ui.gpuOverviewOpen = true;
  dom.kpiGpuTrigger.classList.add('is-open');
  dom.kpiGpuTrigger.setAttribute('aria-expanded', 'true');
  refreshGpuOverviewContent();
  dom.gpuOverviewPopover.hidden = false;
  positionGpuOverviewPopover();
}

function closeGpuOverviewPopover() {
  clearTimeout(ui.gpuOverviewCloseTimer);
  ui.gpuOverviewCloseTimer = null;
  ui.gpuOverviewOpen = false;
  ui.gpuOverviewPinned = false;
  if (dom.gpuOverviewPopover) dom.gpuOverviewPopover.hidden = true;
  if (dom.kpiGpuTrigger) {
    dom.kpiGpuTrigger.classList.remove('is-open');
    dom.kpiGpuTrigger.setAttribute('aria-expanded', 'false');
  }
}

function scheduleCloseGpuOverviewPopover() {
  if (ui.gpuOverviewPinned) return;
  clearTimeout(ui.gpuOverviewCloseTimer);
  ui.gpuOverviewCloseTimer = setTimeout(() => {
    if (!ui.gpuOverviewPinned) closeGpuOverviewPopover();
  }, 150);
}

function syncAiFabUi() {
  if (dom.aiFabBtn) {
    dom.aiFabBtn.classList.toggle('is-open', ui.assistantOpen);
    dom.aiFabBtn.setAttribute('aria-expanded', ui.assistantOpen ? 'true' : 'false');
    dom.aiFabBtn.title = ui.assistantOpen
      ? t('assistant.fabOpenTitle')
      : t('assistant.title');
  }
  if (dom.aiFabDot) {
    dom.aiFabDot.hidden = ui.terminalWsStatus !== 'connected';
  }
}

function refreshServerTocUi() {
  if (!dom.serverToc) return;
  dom.serverToc.classList.toggle('is-collapsed', ui.tocCollapsed);
  dom.serverToc.innerHTML = renderServerToc(appState, {
    collapsed: ui.tocCollapsed,
    activeSectionId: ui.activeTocId,
  });
}

function clampTerminalSize(widthPx, heightPx) {
  const mobile = isMobileViewport();
  const horizMargin = mobile ? 24 : 44;
  const vertMargin = mobile ? 104 : 110;
  const minWidthFloor = mobile ? TERM_MOBILE_MIN_WIDTH : TERM_MIN_WIDTH;
  const minHeightFloor = mobile ? TERM_MOBILE_MIN_HEIGHT : TERM_MIN_HEIGHT;

  const maxW = Math.min(TERM_MAX_WIDTH, Math.max(minWidthFloor, window.innerWidth - horizMargin));
  const minW = Math.min(minWidthFloor, maxW);
  const defaultW = mobile ? maxW : TERM_DEFAULT_WIDTH;
  const width = Math.max(minW, Math.min(maxW, Math.round(Number(widthPx) || defaultW)));

  const maxH = Math.max(minHeightFloor, window.innerHeight - vertMargin);
  const minH = Math.min(minHeightFloor, maxH);
  const defaultH = mobile ? Math.min(440, maxH) : TERM_DEFAULT_HEIGHT;
  const height = Math.max(minH, Math.min(maxH, Math.round(Number(heightPx) || defaultH)));

  return { width, height };
}

function isTerminalLargeNow() {
  if (isMobileViewport()) {
    return ui.terminalHeight >= Math.min(560, window.innerHeight - 180);
  }
  return ui.terminalWidth >= 780 || ui.terminalHeight >= 620;
}

function getTerminalComposerSessionKey() {
  return ui.terminalConversationId || ui.terminalSessionName || 'default';
}

function syncAssistantDrawerThemeClass() {
  if (!dom.assistantDrawer) return;
  const isLight = ui.terminalTheme === 'light';
  dom.assistantDrawer.classList.toggle('tp-term-dark', !isLight);
  dom.assistantDrawer.classList.toggle('tp-term-light', isLight);
}

function syncAssistantTerminalDimsDom(cols, rows) {
  if (!dom.assistantDrawer) return;
  const dimsText = `${cols}×${rows}`;
  for (const el of dom.assistantDrawer.querySelectorAll('[data-term-dims="true"]')) {
    el.textContent = dimsText;
  }
  const mobileDimsText = `${t('assistant.colsShort', { cols })} · ${dimsText}`;
  for (const el of dom.assistantDrawer.querySelectorAll('[data-term-dims-mobile="true"]')) {
    el.textContent = mobileDimsText;
  }
}

function syncComposerTextareaHeight() {
  const ta = dom.assistantDrawer?.querySelector('#site-term-composer-input');
  if (!ta) return;
  const minH = 32;
  const maxH = 108;
  if (!ta.value) {
    ta.style.height = `${minH}px`;
    ta.style.overflowY = 'hidden';
    return;
  }
  ta.style.overflowY = 'hidden';
  ta.style.height = `${minH}px`;
  const scrollH = ta.scrollHeight;
  const nextH = Math.max(minH, Math.min(scrollH, maxH));
  ta.style.height = `${nextH}px`;
  ta.style.overflowY = scrollH > maxH ? 'auto' : 'hidden';
}

function getCurrentComposerDraft() {
  const ta = dom.assistantDrawer?.querySelector('#site-term-composer-input');
  if (ta) return ta.value;
  return ui.terminalComposerDrafts.get(getTerminalComposerSessionKey()) || '';
}

function setCurrentComposerDraft(nextVal) {
  const key = getTerminalComposerSessionKey();
  const str = String(nextVal ?? '');
  if (str) {
    if (ui.terminalComposerDrafts.size > 32) {
      const firstKey = ui.terminalComposerDrafts.keys().next().value;
      if (firstKey !== undefined) ui.terminalComposerDrafts.delete(firstKey);
    }
    ui.terminalComposerDrafts.set(key, str);
  } else {
    ui.terminalComposerDrafts.delete(key);
  }
  const ta = dom.assistantDrawer?.querySelector('#site-term-composer-input');
  if (ta && ta.value !== str) {
    ta.value = str;
  }
  syncComposerTextareaHeight();
  syncAssistantKeybarDom();
}

function restoreTerminalComposerDraftForSession(sessionKey) {
  const ta = dom.assistantDrawer?.querySelector('#site-term-composer-input');
  if (!ta) return;
  const saved = ui.terminalComposerDrafts.get(sessionKey) || '';
  if (ta.value !== saved) {
    ta.value = saved;
    syncComposerTextareaHeight();
    syncAssistantKeybarDom();
  }
}

function syncAssistantKeybarDom() {
  const keybar = dom.assistantDrawer?.querySelector('[data-mobile-keybar="true"]');
  if (!keybar) return;

  const mods = ui.terminalModifiers || clearTerminalModifiers();
  const anyModArmed = hasActiveModifiers(mods);
  const armedLabel = anyModArmed ? formatActiveModifiersLabel(mods) : '';
  const trayOpen = ui.terminalMoreKeysOpen || anyModArmed;
  const draft = getCurrentComposerDraft();
  const hasDraft = draft.length > 0;

  keybar.setAttribute('aria-label', t('keybar.toolbarAria'));

  const keyAriaMap = [
    ['[data-keybar-key="esc"]', 'keybar.sendEsc'],
    ['[data-keybar-key="ctrl_c"]', 'keybar.sendCtrlC'],
    ['[data-keybar-key="tab"]', 'keybar.sendTab'],
    ['[data-keybar-key="alt_m"]', 'keybar.sendAltM'],
    ['[data-keybar-arrow="up"]', 'keybar.arrowUp'],
    ['[data-keybar-arrow="down"]', 'keybar.arrowDown'],
    ['[data-keybar-arrow="left"]', 'keybar.arrowLeft'],
    ['[data-keybar-arrow="right"]', 'keybar.arrowRight'],
  ];
  for (const [sel, i18nKey] of keyAriaMap) {
    const el = keybar.querySelector(sel);
    if (el) el.setAttribute('aria-label', t(i18nKey));
  }

  const tray = keybar.querySelector('[data-keybar-tray="true"]');
  if (tray) {
    const wasHidden = tray.hidden;
    tray.hidden = !trayOpen;
    tray.classList.toggle('is-open', trayOpen);
    if (wasHidden !== tray.hidden && ui.assistantOpen) {
      requestAnimationFrame(() => siteTerminal.fit());
    }
  }

  for (const mod of ['ctrl', 'alt', 'shift']) {
    const btn = keybar.querySelector(`[data-keybar-mod="${mod}"]`);
    if (!btn) continue;
    const active = Boolean(mods[mod]);
    btn.classList.toggle('is-mod-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    const modNameKey = mod === 'ctrl' ? 'keybar.modCtrl' : mod === 'alt' ? 'keybar.modAlt' : 'keybar.modShift';
    btn.setAttribute(
      'aria-label',
      active ? t('keybar.disableMod', { mod: t(modNameKey) }) : t('keybar.enableMod', { mod: t(modNameKey) }),
    );
    const dot = btn.querySelector('.term-keycap-dot');
    if (dot) dot.hidden = !active;
  }

  const armedRow = keybar.querySelector('[data-keybar-armed-row="true"]');
  if (armedRow) armedRow.hidden = !anyModArmed;
  const armedBadge = keybar.querySelector('[data-keybar-clear-mods="true"]');
  if (armedBadge) {
    armedBadge.title = t('keybar.clearModTitle');
    armedBadge.setAttribute('aria-label', t('keybar.clearModAria', { label: armedLabel }));
  }
  const armedText = keybar.querySelector('[data-keybar-armed-text="true"]');
  if (armedText) {
    armedText.innerHTML = `${escapeHtml(armedLabel)}+... <span class="term-keybar-armed-wait">${escapeHtml(t('keybar.waitingInput'))}</span>`;
  }

  const insertBtn = keybar.querySelector('[data-keybar-insert-only="true"]');
  if (insertBtn) {
    insertBtn.disabled = !hasDraft;
    insertBtn.textContent = t('keybar.composerInsertOnly');
    insertBtn.title = t('keybar.composerInsertOnlyTitle');
  }

  const selectBtn = keybar.querySelector('[data-keybar-select="true"]');
  if (selectBtn) {
    selectBtn.classList.toggle('is-select-active', ui.terminalSelectMode);
    selectBtn.setAttribute('aria-pressed', ui.terminalSelectMode ? 'true' : 'false');
    selectBtn.setAttribute(
      'aria-label',
      ui.terminalSelectMode ? t('keybar.exitSelect') : t('keybar.enterSelect'),
    );
    const lbl = selectBtn.querySelector('[data-keybar-select-label="true"]');
    if (lbl) lbl.textContent = t('keybar.select');
  }

  const moreBtn = keybar.querySelector('[data-keybar-more="true"]');
  if (moreBtn) {
    moreBtn.classList.toggle('is-mod-active', trayOpen);
    moreBtn.setAttribute('aria-expanded', trayOpen ? 'true' : 'false');
    const lbl = ui.terminalMoreKeysOpen ? t('keybar.hideMoreKeys') : t('keybar.moreKeys');
    moreBtn.title = lbl;
    moreBtn.setAttribute('aria-label', lbl);
    const dot = moreBtn.querySelector('[data-keybar-more-dot="true"]');
    if (dot) dot.hidden = !(anyModArmed && !ui.terminalMoreKeysOpen);
  }

  const uploadBtn = keybar.querySelector('[data-keybar-upload-image="true"]');
  if (uploadBtn) {
    uploadBtn.disabled = ui.terminalUploadingImage;
    uploadBtn.classList.toggle('is-uploading', ui.terminalUploadingImage);
    uploadBtn.title = t('keybar.uploadImageTitle');
    uploadBtn.setAttribute(
      'aria-label',
      ui.terminalUploadingImage ? t('keybar.uploadingImageAria') : t('keybar.uploadImageAria'),
    );
    const icon = uploadBtn.querySelector('[data-upload-icon="true"]');
    const spin = uploadBtn.querySelector('[data-upload-spinner="true"]');
    if (icon) icon.hidden = ui.terminalUploadingImage;
    if (spin) spin.hidden = !ui.terminalUploadingImage;
  }

  const ta = keybar.querySelector('#site-term-composer-input');
  if (ta) {
    ta.placeholder = anyModArmed
      ? t('keybar.composerArmedPlaceholder', { label: armedLabel })
      : t('keybar.composerPlaceholder');
  }

  const sendBtn = keybar.querySelector('[data-keybar-composer-send="true"]');
  if (sendBtn) {
    sendBtn.classList.toggle('has-draft', hasDraft);
    const aria = hasDraft ? t('keybar.composerSendAria') : t('keybar.composerEnterAria');
    sendBtn.title = aria;
    sendBtn.setAttribute('aria-label', aria);
    const arrow = sendBtn.querySelector('[data-send-arrow="true"]');
    const ret = sendBtn.querySelector('[data-send-enter="true"]');
    if (arrow) arrow.hidden = !hasDraft;
    if (ret) ret.hidden = hasDraft;
  }
}

function syncAssistantSelectionHudDom() {
  const hud = dom.assistantDrawer?.querySelector('#site-terminal-select-hud');
  if (!hud) return;
  hud.hidden = !ui.terminalSelectMode;
  if (!ui.terminalSelectMode) return;

  const count = ui.terminalSelectionCount;
  const countEl = hud.querySelector('[data-select-count-label="true"]');
  if (countEl) {
    countEl.textContent =
      count > 0 ? t('selectHud.selectedCount', { count }) : t('selectHud.dragToSelect');
  }
  const copyBtn = hud.querySelector('[data-action="assistant-select-copy"]');
  if (copyBtn) copyBtn.disabled = count <= 0;
  const copyLbl = hud.querySelector('[data-select-copy-label="true"]');
  if (copyLbl) copyLbl.textContent = t('selectHud.copy');
  const lineLbl = hud.querySelector('[data-select-line-label="true"]');
  if (lineLbl) lineLbl.textContent = t('selectHud.selectLine');
  const closeBtn = hud.querySelector('[data-action="assistant-select-close"]');
  if (closeBtn) {
    closeBtn.title = t('selectHud.exit');
    closeBtn.setAttribute('aria-label', t('selectHud.exit'));
  }

  const handles = ui.terminalSelectionHandles;
  for (const which of ['start', 'end']) {
    const el = hud.querySelector(`[data-select-handle="${which}"]`);
    if (!el) continue;
    const pt = handles?.[which];
    if (pt && pt.visible) {
      const safeX = which === 'start' ? Math.max(14, Math.round(pt.x)) : Math.max(8, Math.round(pt.x));
      const safeY = Math.round(pt.y);
      el.hidden = false;
      el.style.transform = `translate3d(${safeX}px, ${safeY}px, 0)`;
    } else {
      el.hidden = true;
    }
  }
}

function syncAssistantScrollBottomDom() {
  const btn = dom.assistantDrawer?.querySelector('#site-terminal-scroll-bottom');
  if (!btn) return;
  const show = !ui.terminalIsAtBottom && !ui.terminalSelectMode;
  btn.hidden = !show;
  btn.classList.toggle('has-unseen', ui.terminalHasUnseenOutput);
  const label = ui.terminalHasUnseenOutput
    ? t('assistant.newOutputScrollBottom')
    : t('assistant.scrollBottom');
  btn.title = label;
  btn.setAttribute('aria-label', label);
  const dot = btn.querySelector('#site-terminal-scroll-dot');
  if (dot) dot.hidden = !ui.terminalHasUnseenOutput;
}

function getTerminalHeaderProps() {
  return {
    wsStatus: ui.terminalWsStatus,
    wsDetail: ui.terminalWsDetail,
    conversationId: ui.terminalConversationId || appState.assistant?.terminalConversationId || null,
    sessionName: ui.terminalSessionName || 'trainmon_site_ai',
    showResumePicker: ui.assistantShowResume,
    localConversations: ui.localConversations,
    resumeInput: ui.assistantResumeInput,
    isWide: isTerminalLargeNow(),
    isFullscreen: ui.terminalFullscreen,
    termTheme: ui.terminalTheme,
    fontSize: ui.terminalFontSize,
    editingFontSize: ui.terminalEditingFont,
    fontDraft: ui.terminalFontDraft,
    dims: ui.terminalDims,
    showMobileMenu: ui.terminalMobileMenuOpen,
    modifiers: ui.terminalModifiers,
    selectMode: ui.terminalSelectMode,
    moreKeysOpen: ui.terminalMoreKeysOpen,
    uploadingImage: ui.terminalUploadingImage,
    hasDraft: getCurrentComposerDraft().length > 0,
    busyAction: ui.terminalBusyAction,
  };
}

function applyAssistantDrawerSize(widthPx, heightPx, persist = true) {
  const { width, height } = clampTerminalSize(widthPx, heightPx);
  ui.terminalWidth = width;
  ui.terminalHeight = height;
  if (persist) {
    try {
      localStorage.setItem(TERM_SIZE_STORAGE_KEY, JSON.stringify({ width, height }));
    } catch {
      /* ignore storage errors */
    }
  }
  syncAssistantDrawerViewport({ fitTerminal: false });
}

function syncAssistantDrawerViewport({ fitTerminal = true } = {}) {
  const drawer = dom.assistantDrawer;
  if (!drawer) return;

  const mobile = isMobileViewport();
  drawer.classList.toggle('is-fullscreen', ui.terminalFullscreen);
  document.body.classList.toggle('is-mobile-terminal-open', ui.assistantOpen && mobile);
  document.body.classList.toggle('is-terminal-fullscreen', ui.assistantOpen && !mobile && ui.terminalFullscreen);

  if (!mobile) {
    drawer.classList.remove('is-mobile-kb-open');
    drawer.style.top = '';
    drawer.style.left = '';
    drawer.style.bottom = '';
    drawer.style.right = '';
    if (ui.terminalFullscreen) {
      drawer.style.width = '';
      drawer.style.height = '';
    } else {
      const { width, height } = clampTerminalSize(ui.terminalWidth, ui.terminalHeight);
      drawer.style.width = `${width}px`;
      drawer.style.height = `${height}px`;
    }
    if (fitTerminal && ui.assistantOpen) {
      siteTerminal.fit();
    }
    return;
  }

  // Mobile (<= 640px): ALWAYS full-bleed edge-to-edge synced cleanly to visualViewport
  const vp = readVisualViewportMetrics();
  drawer.classList.toggle('is-mobile-kb-open', vp.kbOpen);
  if (ui.assistantOpen && window.visualViewport) {
    drawer.style.top = `${vp.offsetTop}px`;
    drawer.style.left = '0px';
    drawer.style.right = '0px';
    drawer.style.bottom = 'auto';
    drawer.style.width = '100vw';
    drawer.style.height = `${vp.height}px`;
  } else {
    drawer.style.top = '';
    drawer.style.left = '';
    drawer.style.right = '';
    drawer.style.bottom = '';
    drawer.style.width = '';
    drawer.style.height = '';
  }

  if (fitTerminal && ui.assistantOpen) {
    siteTerminal.fit();
  }
}

function bindAssistantTerminalInteractiveControls() {
  if (!dom.assistantDrawer) return;
  const keybar = dom.assistantDrawer.querySelector('[data-mobile-keybar="true"]');
  if (keybar && keybar.dataset.bound !== '1') {
    keybar.dataset.bound = '1';

    let arrowDelayTimer = null;
    let arrowRepeatTimer = null;
    let activeArrowPointerId = null;
    let lastArrowDownAt = 0;

    const stopArrowRepeat = () => {
      if (arrowDelayTimer !== null) {
        clearTimeout(arrowDelayTimer);
        arrowDelayTimer = null;
      }
      if (arrowRepeatTimer !== null) {
        clearInterval(arrowRepeatTimer);
        arrowRepeatTimer = null;
      }
      activeArrowPointerId = null;
      for (const b of keybar.querySelectorAll('[data-keybar-arrow].is-pressed')) {
        b.classList.remove('is-pressed');
      }
    };

    window.addEventListener('blur', stopArrowRepeat);
    document.addEventListener('visibilitychange', stopArrowRepeat);

    const preventFocusSteal = (ev) => {
      const btn = ev.target?.closest?.('button');
      if (!btn) return;
      // File picker button needs native click propagation without preventDefault blocking picker on iOS
      if (btn.matches('[data-keybar-upload-image="true"]')) {
        ev.stopPropagation();
        return;
      }
      ev.preventDefault();
    };

    keybar.addEventListener('pointerdown', (ev) => {
      const arrowBtn = ev.target?.closest?.('[data-keybar-arrow]');
      if (arrowBtn) {
        ev.preventDefault();
        if (ev.pointerType === 'mouse' && ev.button !== 0) return;
        const dir = arrowBtn.dataset.keybarArrow;
        stopArrowRepeat();
        lastArrowDownAt = performance.now();
        activeArrowPointerId = ev.pointerId;
        arrowBtn.classList.add('is-pressed');
        try {
          arrowBtn.setPointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
        siteTerminal.sendSpecialKey(dir);
        arrowDelayTimer = setTimeout(() => {
          arrowDelayTimer = null;
          arrowRepeatTimer = setInterval(() => {
            siteTerminal.sendSpecialKey(dir);
          }, 65);
        }, 350);
        return;
      }
      preventFocusSteal(ev);
    });

    const endArrowPointer = (ev) => {
      if (activeArrowPointerId !== null && ev.pointerId !== activeArrowPointerId) return;
      const arrowBtn = ev.target?.closest?.('[data-keybar-arrow]');
      try {
        if (arrowBtn?.hasPointerCapture?.(ev.pointerId)) {
          arrowBtn.releasePointerCapture(ev.pointerId);
        }
      } catch {
        /* ignore */
      }
      stopArrowRepeat();
    };
    keybar.addEventListener('pointerup', endArrowPointer);
    keybar.addEventListener('pointercancel', endArrowPointer);
    keybar.addEventListener('lostpointercapture', endArrowPointer);
    keybar.addEventListener('mousedown', preventFocusSteal);

    const sendComposerNow = (submit) => {
      const text = getCurrentComposerDraft();
      if (!text.length) {
        if (submit) siteTerminal.sendComposerText('', true);
        return;
      }
      setCurrentComposerDraft('');
      siteTerminal.sendComposerText(text, submit);
    };

    keybar.addEventListener('click', (ev) => {
      const btn = ev.target?.closest?.('button');
      if (!btn || btn.disabled) return;

      if (btn.dataset.keybarArrow) {
        if (performance.now() - lastArrowDownAt < 500) return;
        siteTerminal.sendSpecialKey(btn.dataset.keybarArrow);
        return;
      }
      if (btn.dataset.keybarKey) {
        siteTerminal.sendSpecialKey(btn.dataset.keybarKey);
        return;
      }
      if (btn.dataset.keybarMod) {
        siteTerminal.toggleModifier(btn.dataset.keybarMod);
        return;
      }
      if (btn.dataset.keybarClearMods) {
        siteTerminal.clearModifiers();
        return;
      }
      if (btn.dataset.keybarSelect) {
        siteTerminal.toggleSelectMode();
        return;
      }
      if (btn.dataset.keybarMore) {
        ui.terminalMoreKeysOpen = !ui.terminalMoreKeysOpen;
        syncAssistantKeybarDom();
        return;
      }
      if (btn.dataset.keybarInsertOnly) {
        sendComposerNow(false);
        return;
      }
      if (btn.dataset.keybarComposerSend) {
        sendComposerNow(true);
        return;
      }
      if (btn.dataset.keybarUploadImage) {
        const fileInput = keybar.querySelector('#site-term-image-input');
        if (fileInput) {
          fileInput.value = '';
          fileInput.click();
        }
      }
    });

    const fileInput = keybar.querySelector('#site-term-image-input');
    if (fileInput) {
      fileInput.addEventListener('change', () => {
        const files = Array.from(fileInput.files || []);
        fileInput.value = '';
        if (files.length > 0) {
          void siteTerminal.uploadImages(files);
        }
      });
    }

    const composerTa = keybar.querySelector('#site-term-composer-input');
    const composerBox = keybar.querySelector('[data-composer-box="true"]');
    if (composerTa) {
      let prevDraftLen = composerTa.value.length;
      composerTa.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      composerTa.addEventListener('mousedown', (ev) => ev.stopPropagation());
      composerTa.addEventListener('focus', () => {
        composerBox?.classList.add('is-focused');
      });
      composerTa.addEventListener('blur', () => {
        composerBox?.classList.remove('is-focused');
      });
      composerTa.addEventListener('input', () => {
        const nextVal = composerTa.value;
        const mods = ui.terminalModifiers;
        // When sticky Ctrl/Alt is armed and user types 1 char on empty composer, send chord directly
        if ((mods.ctrl || mods.alt) && prevDraftLen === 0 && nextVal.length === 1) {
          const applied = applyModifiersToData(nextVal, mods);
          if (applied.consumed) {
            siteTerminal.clearModifiers();
            siteTerminal.sendRawSequence(applied.data);
            prevDraftLen = 0;
            setCurrentComposerDraft('');
            return;
          }
        }
        prevDraftLen = nextVal.length;
        setCurrentComposerDraft(nextVal);
      });
      composerTa.addEventListener('keydown', (ev) => {
        if (ev.isComposing || ev.keyCode === 229) return;
        const isCoarse = Boolean(window.matchMedia?.('(pointer: coarse)')?.matches);
        if (!isCoarse && ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          prevDraftLen = 0;
          sendComposerNow(true);
        }
      });
      composerTa.addEventListener('paste', (ev) => {
        const items = Array.from(ev.clipboardData?.items || []);
        const imgs = [];
        for (const item of items) {
          if (item.kind === 'file' && item.type?.startsWith('image/')) {
            const f = item.getAsFile();
            if (f && isLikelyImageFile(f)) imgs.push(f);
          }
        }
        if (imgs.length > 0) {
          ev.preventDefault();
          void siteTerminal.uploadImages(imgs);
        }
      });
      if (typeof ResizeObserver !== 'undefined') {
        const taRo = new ResizeObserver(() => syncComposerTextareaHeight());
        taRo.observe(composerTa);
      }
      restoreTerminalComposerDraftForSession(getTerminalComposerSessionKey());
      syncComposerTextareaHeight();
    }
  }

  // Bind In-Place Selection HUD pill & native { passive: false } teardrop drag handles
  const selectHud = dom.assistantDrawer.querySelector('#site-terminal-select-hud');
  if (selectHud && selectHud.dataset.bound !== '1') {
    selectHud.dataset.bound = '1';
    const pill = selectHud.querySelector('[data-terminal-select-bar="true"]');
    if (pill) {
      pill.addEventListener('touchstart', (ev) => ev.stopPropagation(), { passive: true });
      pill.addEventListener('mousedown', (ev) => ev.preventDefault());
      pill.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    }

    for (const which of ['start', 'end']) {
      const handle = selectHud.querySelector(`[data-select-handle="${which}"]`);
      if (!handle) continue;

      handle.addEventListener(
        'touchstart',
        (ev) => {
          if (ev.touches.length !== 1) return;
          if (ev.cancelable) ev.preventDefault();
          ev.stopPropagation();
          siteTerminal.dragSelectionHandle(which, ev.touches[0].clientX, ev.touches[0].clientY);
        },
        { passive: false },
      );
      handle.addEventListener(
        'touchmove',
        (ev) => {
          if (ev.touches.length !== 1) return;
          if (ev.cancelable) ev.preventDefault();
          ev.stopPropagation();
          siteTerminal.dragSelectionHandle(which, ev.touches[0].clientX, ev.touches[0].clientY);
        },
        { passive: false },
      );
      handle.addEventListener(
        'touchend',
        (ev) => {
          if (ev.cancelable) ev.preventDefault();
          ev.stopPropagation();
          siteTerminal.endSelectionHandleDrag();
        },
        { passive: false },
      );
      handle.addEventListener(
        'touchcancel',
        (ev) => {
          ev.stopPropagation();
          siteTerminal.endSelectionHandleDrag();
        },
        { passive: true },
      );
      handle.addEventListener('pointerdown', (ev) => {
        if (ev.pointerType === 'touch') return;
        ev.preventDefault();
        ev.stopPropagation();
        try {
          handle.setPointerCapture(ev.pointerId);
        } catch {
          /* ignore */
        }
        siteTerminal.dragSelectionHandle(which, ev.clientX, ev.clientY);
      });
      handle.addEventListener('pointermove', (ev) => {
        if (ev.pointerType === 'touch' || ev.buttons === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        siteTerminal.dragSelectionHandle(which, ev.clientX, ev.clientY);
      });
      handle.addEventListener('pointerup', (ev) => {
        if (ev.pointerType === 'touch') return;
        ev.stopPropagation();
        siteTerminal.endSelectionHandleDrag();
      });
    }
  }
}

function startEditingTerminalFontSize() {
  ui.terminalSkipFontBlurCommit = false;
  ui.terminalEditingFont = true;
  ui.terminalFontDraft = formatFontSizeLabel(ui.terminalFontSize);
  refreshAssistantTerminalUi();
  requestAnimationFrame(() => {
    const inputs = dom.assistantDrawer?.querySelectorAll('[data-font-size-input="true"]') || [];
    for (const input of inputs) {
      if (input.offsetParent !== null) {
        input.focus();
        input.select();
        break;
      }
    }
  });
}

function commitTerminalFontSizeDraft(rawDraft) {
  const defaultSize = getDefaultTerminalFontSize(isCoarsePointerDevice());
  const parsed = parseTerminalFontSizeInput(rawDraft, defaultSize);
  ui.terminalEditingFont = false;
  if (parsed.kind === 'size') {
    ui.terminalFontSize = siteTerminal.setFontSize(parsed.value, { showHud: true });
  } else if (parsed.kind === 'reset') {
    ui.terminalFontSize = siteTerminal.setFontSize(defaultSize, { showHud: true });
  }
  refreshAssistantTerminalUi();
}

function cancelTerminalFontSizeEdit() {
  ui.terminalSkipFontBlurCommit = true;
  ui.terminalEditingFont = false;
  refreshAssistantTerminalUi();
}

function toggleAssistantFullscreen() {
  ui.terminalFullscreen = !ui.terminalFullscreen;
  ui.terminalMobileMenuOpen = false;
  syncAssistantDrawerViewport({ fitTerminal: true });
  refreshAssistantTerminalUi({ preserveInputFocus: true });
  setTimeout(() => {
    if (ui.assistantOpen) {
      syncAssistantDrawerViewport({ fitTerminal: true });
      if (!isCoarsePointerDevice()) siteTerminal.focus();
    }
  }, 160);
}

function bindAssistantResizeHandles() {
  if (!dom.assistantDrawer) return;
  const handles = dom.assistantDrawer.querySelectorAll('[data-resize-dir]');
  for (const handle of handles) {
    if (handle.dataset.bound === '1') continue;
    handle.dataset.bound = '1';
    const dir = handle.dataset.resizeDir; // 'w' | 'n' | 'nw'

    let dragging = false;
    let activePointerId = null;

    const onMove = (ev) => {
      if (!dragging || (activePointerId !== null && ev.pointerId !== activePointerId)) return;
      const mobile = isMobileViewport();
      const rightEdge = mobile ? 12 : 22;
      const bottomEdge = mobile ? 80 : 86;
      const nextWidth =
        dir === 'w' || dir === 'nw' ? window.innerWidth - rightEdge - ev.clientX : ui.terminalWidth;
      const nextHeight =
        dir === 'n' || dir === 'nw' ? window.innerHeight - bottomEdge - ev.clientY : ui.terminalHeight;
      applyAssistantDrawerSize(nextWidth, nextHeight, false);
    };

    const endDrag = (ev) => {
      if (!dragging || (activePointerId !== null && ev.pointerId !== activePointerId)) return;
      dragging = false;
      activePointerId = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      try {
        handle.releasePointerCapture?.(ev.pointerId);
      } catch {
        /* ignore */
      }
      dom.assistantDrawer.classList.remove('is-resizing', `is-resizing-${dir}`);
      document.body.classList.remove('is-resizing-drawer', `is-resizing-${dir}`);
      applyAssistantDrawerSize(ui.terminalWidth, ui.terminalHeight, true);
      refreshAssistantTerminalUi({ preserveInputFocus: true });
      siteTerminal.fit();
    };

    handle.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      ev.preventDefault();
      dragging = true;
      activePointerId = ev.pointerId;
      try {
        handle.setPointerCapture?.(ev.pointerId);
      } catch {
        /* ignore */
      }
      dom.assistantDrawer.classList.add('is-resizing', `is-resizing-${dir}`);
      document.body.classList.add('is-resizing-drawer', `is-resizing-${dir}`);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
    });
  }
}

function ensureAssistantTerminalShellMounted() {
  if (!dom.assistantDrawer) return;
  syncAssistantDrawerThemeClass();
  if (ui.terminalShellMounted && dom.assistantDrawer.querySelector('#site-terminal-mount')) {
    return;
  }
  dom.assistantDrawer.innerHTML = renderAssistantTerminalShell(getTerminalHeaderProps(), Date.now());
  bindAssistantResizeHandles();
  bindAssistantTerminalInteractiveControls();
  const mountEl = dom.assistantDrawer.querySelector('#site-terminal-mount');
  if (mountEl) {
    siteTerminal.mount(mountEl);
  }
  ui.terminalShellMounted = true;
}

function refreshAssistantTerminalUi({ preserveInputFocus = false } = {}) {
  if (!dom.assistantDrawer || !ui.terminalShellMounted) return;
  syncAssistantDrawerThemeClass();
  const headerSlot = dom.assistantDrawer.querySelector('#assistant-header-slot');
  const overlayEl = dom.assistantDrawer.querySelector('#site-terminal-overlay');
  const activeEl = document.activeElement;
  const activeId = activeEl?.id;

  const resumeEl = dom.assistantDrawer.querySelector('#assistant-resume-uuid');
  if (resumeEl) ui.assistantResumeInput = resumeEl.value;

  const isEditingHeaderInput =
    activeId === 'assistant-resume-uuid' || Boolean(activeEl?.matches?.('[data-font-size-input="true"]'));
  const shouldSkipHeader = preserveInputFocus && isEditingHeaderInput;
  if (headerSlot && !shouldSkipHeader) {
    headerSlot.innerHTML = renderAssistantTerminalHeader(getTerminalHeaderProps(), Date.now());
  }

  if (overlayEl) {
    const overlayHtml = renderAssistantTerminalOverlay({
      wsStatus: ui.terminalWsStatus,
      wsDetail: ui.terminalWsDetail,
      busyAction: ui.terminalBusyAction,
    });
    if (overlayHtml) {
      overlayEl.innerHTML = overlayHtml;
      overlayEl.hidden = false;
    } else {
      overlayEl.hidden = true;
      overlayEl.innerHTML = '';
    }
  }

  if (ui.terminalDims) {
    syncAssistantTerminalDimsDom(ui.terminalDims.cols, ui.terminalDims.rows);
  }
  syncAssistantKeybarDom();
  syncAssistantSelectionHudDom();
  syncAssistantScrollBottomDom();
}

async function fetchTerminalStatus() {
  try {
    const res = await api.getAssistantTerminalStatus();
    if (res && typeof res === 'object') {
      if (res.conversationId || res.savedConversationId) {
        ui.terminalConversationId = res.conversationId || res.savedConversationId;
      }
      if (res.sessionName) {
        ui.terminalSessionName = res.sessionName;
      }
      if (Array.isArray(res.localConversations)) {
        ui.localConversations = res.localConversations;
      }
      refreshAssistantTerminalUi({ preserveInputFocus: true });
      return res;
    }
  } catch {
    // Graceful fallback to legacy /api/assistant/state for localConversations list
    try {
      const legacy = await api.getAssistantState();
      if (Array.isArray(legacy?.localConversations)) {
        ui.localConversations = legacy.localConversations;
        refreshAssistantTerminalUi({ preserveInputFocus: true });
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

async function openAssistantDrawer() {
  clearTimeout(ui.terminalCloseTimer);
  ui.terminalCloseTimer = null;
  closeGpuPopover();
  closeGpuOverviewPopover();
  if (ui.drawerPaneKey) closeDrawer();
  ui.assistantOpen = true;
  applyAssistantDrawerSize(ui.terminalWidth, ui.terminalHeight, false);
  ensureAssistantTerminalShellMounted();
  const loadingText = t('assistant.loadingTerminal');
  if (!siteTerminalInstance) {
    ui.terminalBusyAction = loadingText;
  }
  refreshAssistantTerminalUi();
  if (dom.assistantDrawer) {
    dom.assistantDrawer.classList.add('is-open');
    dom.assistantDrawer.setAttribute('aria-hidden', 'false');
  }
  syncAiFabUi();

  fetchTerminalStatus();

  try {
    await siteTerminal.ensureLoaded();
    if (!ui.assistantOpen) return;
    if (ui.terminalBusyAction === loadingText) {
      ui.terminalBusyAction = '';
      refreshAssistantTerminalUi();
    }
    const mountEl = dom.assistantDrawer?.querySelector('#site-terminal-mount');
    if (mountEl) siteTerminal.mount(mountEl);
  } catch (err) {
    ui.terminalBusyAction = '';
    ui.terminalWsStatus = 'disconnected';
    ui.terminalWsDetail = err?.message || t('assistant.xtermLoadFailed');
    refreshAssistantTerminalUi();
    showToast(t('toast.terminalLoadFailed', { error: err?.message || err }), 'danger');
    return;
  }

  const shouldReset = !siteTerminal.isConnected();
  const coarse = isCoarsePointerDevice();
  requestAnimationFrame(() => {
    syncAssistantDrawerViewport({ fitTerminal: true });
    siteTerminal.connect({ reset: shouldReset });
    if (!coarse) siteTerminal.focus();
  });
  // Refit once the 220ms scale(0.95)->scale(1) transition settles so xterm cols/rows are exact
  setTimeout(() => {
    if (ui.assistantOpen) {
      syncAssistantDrawerViewport({ fitTerminal: true });
      if (!coarse) siteTerminal.focus();
    }
  }, 240);
}

function closeAssistantDrawer() {
  const resumeEl = dom.assistantDrawer?.querySelector('#assistant-resume-uuid');
  if (resumeEl) ui.assistantResumeInput = resumeEl.value;
  ui.assistantOpen = false;
  ui.assistantShowResume = false;
  ui.terminalMobileMenuOpen = false;
  ui.terminalEditingFont = false;
  ui.terminalFullscreen = false;
  document.body.classList.remove('is-mobile-terminal-open', 'is-terminal-fullscreen');
  if (dom.assistantDrawer) {
    dom.assistantDrawer.classList.remove('is-open', 'is-fullscreen', 'is-mobile-kb-open');
    dom.assistantDrawer.setAttribute('aria-hidden', 'true');
    dom.assistantDrawer.style.top = '';
    dom.assistantDrawer.style.left = '';
    dom.assistantDrawer.style.right = '';
    dom.assistantDrawer.style.bottom = '';
  }
  syncAiFabUi();

  // Wait for the 220ms fade-out transition before detaching WS so no disconnected badge flashes mid-fade
  clearTimeout(ui.terminalCloseTimer);
  ui.terminalCloseTimer = setTimeout(() => {
    if (!ui.assistantOpen) {
      siteTerminal.disconnect();
      syncAiFabUi();
    }
  }, 235);
}

async function handleTerminalSessionAction(action, conversationId = null) {
  const dims = siteTerminal.getDimensions();
  ui.terminalBusyAction =
    action === 'new' ? t('assistant.startingFresh') : t('assistant.resumingSession');
  refreshAssistantTerminalUi();

  try {
    const res = await api.controlAssistantTerminalSession({
      action,
      conversationId: conversationId || undefined,
      cols: dims.cols,
      rows: dims.rows,
    });
    if (action === 'new') {
      ui.terminalConversationId = res?.conversationId || null;
      ui.assistantShowResume = false;
      showToast(t('toast.termNewOk'), 'ok');
    } else if (action === 'resume') {
      ui.terminalConversationId = res?.conversationId || conversationId;
      ui.assistantShowResume = false;
      ui.assistantResumeInput = '';
      showToast(t('toast.termResumeOk', { id: String(conversationId).slice(0, 8) }), 'ok');
    }
    if (res?.sessionName) ui.terminalSessionName = res.sessionName;
    ui.terminalBusyAction = '';
    restoreTerminalComposerDraftForSession(getTerminalComposerSessionKey());
    refreshAssistantTerminalUi();
    requestAnimationFrame(() => {
      siteTerminal.fit();
      siteTerminal.reconnect({ reset: true });
      if (!isCoarsePointerDevice()) siteTerminal.focus();
    });
    setTimeout(() => {
      if (ui.assistantOpen) fetchTerminalStatus();
    }, 2500);
  } catch (err) {
    ui.terminalBusyAction = '';
    refreshAssistantTerminalUi();
    showToast(
      action === 'new'
        ? t('toast.termNewFailed', { error: err.message })
        : t('toast.termResumeFailed', { error: err.message }),
      'danger'
    );
  }
}

function toggleAssistantWideMode() {
  const isCurrentlyLarge = isTerminalLargeNow();
  let targetWidth;
  let targetHeight;
  if (isMobileViewport()) {
    targetWidth = window.innerWidth - 24;
    targetHeight = isCurrentlyLarge ? 360 : window.innerHeight - 110;
  } else {
    targetWidth = isCurrentlyLarge ? TERM_DEFAULT_WIDTH : TERM_LARGE_WIDTH;
    targetHeight = isCurrentlyLarge ? TERM_DEFAULT_HEIGHT : TERM_LARGE_HEIGHT;
  }
  applyAssistantDrawerSize(targetWidth, targetHeight, true);
  refreshAssistantTerminalUi({ preserveInputFocus: true });
  siteTerminal.fit();
  setTimeout(() => {
    if (ui.assistantOpen) {
      syncAssistantDrawerViewport({ fitTerminal: true });
      if (!isCoarsePointerDevice()) siteTerminal.focus();
    }
  }, 190);
}

async function restartAndReloadApp() {
  showToast(t('toast.restarting'), 'warn', 6000);
  try {
    await api.restartServer();
  } catch (err) {
    showToast(t('toast.restartFailed', { error: err.message }), 'danger');
    return;
  }
  setTimeout(async () => {
    for (let i = 0; i < 20; i++) {
      try {
        await api.checkHealth();
        window.location.reload();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 600));
      }
    }
    showToast(t('toast.restartTimeout'), 'warn', 5000);
  }, 1200);
}

function openDrawer(paneKey, { focusIntervention = false } = {}) {
  closeGpuPopover();
  closeGpuOverviewPopover();
  if (ui.assistantOpen) closeAssistantDrawer();
  ui.drawerPaneKey = paneKey;
  dom.detailDrawer.innerHTML = renderDetailDrawer(paneKey, buildDrawerState(paneKey), Date.now(), {
    queryMode: ui.queryMode,
    openAccordions: ui.drawerAccordionState,
  });
  dom.drawerBackdrop.classList.add('is-open');
  dom.drawerBackdrop.setAttribute('aria-hidden', 'false');
  dom.detailDrawer.classList.add('is-open');
  dom.detailDrawer.setAttribute('aria-hidden', 'false');
  fetchPaneDetail(paneKey);

  if (focusIntervention) {
    requestAnimationFrame(() => {
      const sec = dom.detailDrawer.querySelector('#drawer-intervention-sec');
      sec?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }
}

function closeDrawer() {
  ui.drawerPaneKey = null;
  dom.drawerBackdrop.classList.remove('is-open');
  dom.drawerBackdrop.setAttribute('aria-hidden', 'true');
  dom.detailDrawer.classList.remove('is-open');
  dom.detailDrawer.setAttribute('aria-hidden', 'true');
}

function openServersModal(preselectHost = 'ALL') {
  closeGpuPopover();
  ui.activeModal = 'servers';
  ui.serversModalState.selectedHost = preselectHost || 'ALL';
  dom.settingsModal.hidden = true;
  dom.modalBackdrop.hidden = false;
  dom.serversModal.hidden = false;
  renderActiveModal();
  fetchPanesDiscovery();
}

function openSettingsModal() {
  closeGpuPopover();
  ui.activeModal = 'settings';
  dom.serversModal.hidden = true;
  dom.modalBackdrop.hidden = false;
  dom.settingsModal.hidden = false;
  renderActiveModal();
}

function closeModals() {
  ui.activeModal = null;
  dom.modalBackdrop.hidden = true;
  dom.serversModal.hidden = true;
  dom.settingsModal.hidden = true;
}

function renderActiveModal() {
  if (ui.activeModal === 'servers') {
    dom.serversModal.innerHTML = renderServersModal(buildServersModalState(), ui.serversModalState);
  } else if (ui.activeModal === 'settings') {
    dom.settingsModal.innerHTML = renderSettingsModal(appState, {
      notifyPermission: getNotifyPermission(),
      notifyEnabled: ui.notifyEnabled,
    });
  }
}

// ============================================================================
// Actions & API Calls
// ============================================================================

async function triggerRefresh(host = '') {
  if (!host) dom.btnRefreshAll.classList.add('is-spinning');
  try {
    const res = await api.refreshTelemetry(host || undefined, { compact: true });
    if (res?.state) {
      mergeFullState(res.state);
    } else if (res?.telemetry) {
      if (host && res.telemetry.host) {
        appState.telemetry = { ...appState.telemetry, [host]: res.telemetry };
      } else {
        appState.telemetry = { ...appState.telemetry, ...res.telemetry };
      }
      if (Array.isArray(res.alerts)) {
        appState.alerts = res.alerts;
        processAlertNotifications(appState.alerts);
      }
      scheduleRender();
    } else if (
      res?.ok
      && Number.isInteger(res.rev)
      && (res.bootId !== appSync.bootId || res.rev > appSync.rev)
    ) {
      await fetchAndMergeState();
    }
    if (ui.activeModal === 'servers' && !dom.serversModal.hidden) {
      fetchPanesDiscovery();
    }
    if (ui.drawerPaneKey && dom.detailDrawer.classList.contains('is-open')) {
      fetchPaneDetail(ui.drawerPaneKey);
    }
    showToast(host ? t('toast.refreshedHost', { host }) : t('toast.refreshedAll'), 'ok');
  } catch (err) {
    showToast(t('toast.refreshFailed', { error: err.message }), 'danger');
  } finally {
    if (!host) dom.btnRefreshAll.classList.remove('is-spinning');
  }
}

async function triggerQueryPane(paneKey) {
  if (!paneKey) return;
  const mode = 'readonly';
  appState.queryStatus = {
    ...appState.queryStatus,
    [paneKey]: {
      state: 'running',
      mode,
      step: t('toast.queryStepHarvest'),
      startedAt: new Date().toISOString(),
    },
  };
  scheduleRender();
  showToast(t('toast.queryStarted', { paneKey }));

  try {
    const res = await api.queryPane({ paneKey, mode });
    if (res?.state) {
      mergeFullState(res.state);
    } else if (res?.queryStatus) {
      appState.queryStatus = { ...appState.queryStatus, [paneKey]: res.queryStatus };
      scheduleRender();
    }
  } catch (err) {
    if (err.status === 409 && err.payload?.queryStatus) {
      appState.queryStatus = { ...appState.queryStatus, [paneKey]: err.payload.queryStatus };
      scheduleRender();
      showToast(t('toast.queryAlreadyRunning', { paneKey }), 'warn');
      return;
    }
    appState.queryStatus = {
      ...appState.queryStatus,
      [paneKey]: { state: 'idle', mode, step: '', error: err.message },
    };
    scheduleRender();
    showToast(t('toast.queryFailed', { paneKey, error: localizeBackendMessage(err.message) }), 'danger', 5000);
  }
}

async function triggerQueryAll(host = undefined) {
  const mode = 'readonly';
  const nowMs = Date.now();
  const targets = getEnabledPinnedPaneKeys(host);

  if (!host) {
    // Anti-double-click guard: ignore click while batch is already locked or running (#221)
    if (ui.activeQueryAllBatch || computeQueryAllButtonState(nowMs).busy) {
      return;
    }
    if (targets.length === 0) {
      showToast(t('toast.noPinnedPanes'), 'warn');
      return;
    }
    ui.activeQueryAllBatch = {
      total: targets.length,
      paneKeys: new Set(targets),
      startedByUser: true,
      startedAtMs: nowMs,
      apiSettled: false,
      seenAnyRunning: false,
    };
    syncQueryAllButtonUi(nowMs);
    scheduleBatchGraceCheck();
  } else {
    const hostRunning = targets.filter((k) => appState.queryStatus?.[k]?.state === 'running').length;
    if (ui.activeHostBatches.has(host) || hostRunning > 0) {
      return;
    }
    if (targets.length === 0) {
      showToast(t('toast.hostNoPinnedPanes', { host }), 'warn');
      return;
    }
    ui.activeHostBatches.set(host, {
      total: targets.length,
      paneKeys: new Set(targets),
      startedByUser: true,
      startedAtMs: nowMs,
      apiSettled: false,
      seenAnyRunning: false,
    });
    scheduleRender();
    scheduleBatchGraceCheck();
  }

  try {
    const res = await api.queryAll({ mode, host });
    const startedKeys = Array.isArray(res?.queuedPaneKeys)
      ? res.queuedPaneKeys
      : Array.isArray(res?.started)
        ? res.started
        : Number(res?.started) > 0
          ? targets
          : [];

    if (res?.state) {
      mergeFullState(res.state);
    } else if (startedKeys.length > 0) {
      // Ensure started keys reflect running immediately even when server/mock omits full state
      const nextStatus = { ...(appState.queryStatus || {}) };
      const startedIso = new Date().toISOString();
      for (const k of startedKeys) {
        if (nextStatus[k]?.state !== 'running') {
          nextStatus[k] = {
            state: 'running',
            mode,
            step: t('toast.queryStepBatch'),
            startedAt: startedIso,
          };
        }
      }
      appState.queryStatus = nextStatus;
    }

    const activeBatch = host ? ui.activeHostBatches.get(host) : ui.activeQueryAllBatch;
    if (activeBatch) {
      activeBatch.apiSettled = true;
      const runningTargets = targets.filter((k) => appState.queryStatus?.[k]?.state === 'running');
      const trackedSet = new Set([...startedKeys, ...runningTargets]);
      if (trackedSet.size > 0) {
        activeBatch.paneKeys = trackedSet;
        activeBatch.total = trackedSet.size;
        if (runningTargets.length > 0) {
          activeBatch.seenAnyRunning = true;
        }
      } else {
        if (host) ui.activeHostBatches.delete(host);
        else ui.activeQueryAllBatch = null;
      }
    }

    const count = startedKeys.length;
    if (count === 0) {
      showToast(t('toast.batchNothingNew'), 'warn');
    } else {
      showToast(t('toast.batchStarted', { count, hostPart: host ? ` (${host})` : '' }), 'ok');
    }
    syncQueryAllButtonUi(Date.now());
    scheduleRender();
  } catch (err) {
    if (host) ui.activeHostBatches.delete(host);
    else ui.activeQueryAllBatch = null;
    syncQueryAllButtonUi(Date.now());
    scheduleRender();
    showToast(t('toast.batchFailed', { error: err.message }), 'danger');
  }
}

async function triggerAck(paneKey, status, snoozeMinutes, note, customToast = '') {
  try {
    const res = await api.ackIntervention({ paneKey, status, snoozeMinutes, note });
    if (res?.state) {
      mergeFullState(res.state);
    } else {
      if (res?.interventionState) {
        appState.interventionStates = {
          ...appState.interventionStates,
          [paneKey]: res.interventionState,
        };
      }
      if (Array.isArray(res?.alerts)) {
        appState.alerts = res.alerts;
      }
      if (Array.isArray(res?.handledAlerts)) {
        appState.handledAlerts = res.handledAlerts;
      }
      scheduleRender();
    }
    const label =
      customToast ||
      (status === 'handled'
        ? t('toast.ackHandled')
        : status === 'snoozed'
          ? t('toast.ackSnoozed', { minutes: snoozeMinutes })
          : t('toast.ackOpen'));
    showToast(label, 'ok');
  } catch (err) {
    showToast(t('toast.ackFailed', { error: err.message }), 'danger');
  }
}

function applyMutationResponse(res) {
  if (!res || typeof res !== 'object') return false;
  if (res.state) {
    mergeFullState(res.state);
    return true;
  }
  let patched = false;
  if (res.config && typeof res.config === 'object') {
    appState.config = { ...appState.config, ...res.config };
    patched = true;
  }
  if (Array.isArray(res.alerts)) {
    appState.alerts = res.alerts;
    processAlertNotifications(appState.alerts);
    patched = true;
  }
  if (Array.isArray(res.handledAlerts)) {
    appState.handledAlerts = res.handledAlerts;
    patched = true;
  }
  if (patched) scheduleRender();
  return patched;
}

function applyDeltaRecord(record, { silent = false } = {}) {
  if (!record || typeof record !== 'object' || !record.patch) return false;
  if (appSync.bootId && record.bootId && record.bootId !== appSync.bootId) {
    return false;
  }
  if (Number.isInteger(record.rev) && record.rev <= appSync.rev) {
    return true;
  }
  if (Number.isInteger(record.baseRev) && record.baseRev !== appSync.rev) {
    return false;
  }

  const prevState = appState;
  let nextState = applyStatePatch(prevState, record.patch);
  if (record.patch.telemetry) {
    nextState = {
      ...nextState,
      telemetry: advanceUnchangedTelemetryEtimes(
        prevState.telemetry,
        nextState.telemetry,
        record.patch.telemetry,
      ),
    };
  }
  if (Number.isInteger(record.rev)) nextState.rev = record.rev;
  if (record.bootId) nextState.bootId = record.bootId;
  if (record.now) nextState.now = record.now;

  appState = nextState;
  if (Number.isInteger(record.rev)) appSync.rev = record.rev;
  if (record.bootId) appSync.bootId = record.bootId;
  schedulePersistStateCache();

  if (appState.alerts !== prevState.alerts) {
    processAlertNotifications(appState.alerts, { isInitial: !ui.initialAlertsHydrated });
    ui.initialAlertsHydrated = true;
  }

  if (silent) return true;

  const hint = record.hint || null;

  if (hint?.type === 'report' && hint.paneKey) {
    const envelope = appState.reports?.[hint.paneKey];
    const parsed = getReportParsed(envelope);
    if (envelope?.ok === false) {
      showToast(
        t('toast.queryFailed', {
          paneKey: hint.paneKey,
          error: localizeBackendMessage(envelope.error, 'status.parseFailed'),
        }),
        'danger',
        5000
      );
    } else if (parsed) {
      triggerFreshReportFlash(hint.paneKey);
      showToast(t('toast.statusUpdated', { name: parsed.task_name || hint.paneKey }), 'ok');
    }
    if (ui.drawerPaneKey === hint.paneKey && dom.detailDrawer.classList.contains('is-open')) {
      fetchPaneDetail(hint.paneKey);
    }
  }

  if (hint?.type === 'assistant_state' || hint?.type === 'assistant_done') {
    const nextAssistant = appState.assistant;
    if (nextAssistant?.terminalConversationId && !ui.terminalConversationId) {
      ui.terminalConversationId = nextAssistant.terminalConversationId;
    }
    syncAiFabUi();
    if (ui.assistantOpen) refreshAssistantTerminalUi({ preserveInputFocus: true });
  }

  if (hint?.type === 'telemetry' && hint.host) {
    const host = hint.host;
    if (ui.drawerPaneKey && dom.detailDrawer.classList.contains('is-open')) {
      const drawerPin = (appState.config?.pinnedPanes || []).find((p) => p.paneKey === ui.drawerPaneKey);
      const drawerHost = drawerPin?.host || String(ui.drawerPaneKey).split('::')[0];
      if (drawerHost === host) {
        fetchPaneDetail(ui.drawerPaneKey);
      }
    }
    if (ui.activeModal === 'servers' && !dom.serversModal.hidden) {
      fetchPanesDiscovery();
    }

    const onlyTelemetryChanged =
      appState.alerts === prevState.alerts
      && appState.handledAlerts === prevState.handledAlerts
      && appState.config === prevState.config
      && appState.reports === prevState.reports
      && appState.queryStatus === prevState.queryStatus
      && appState.interventionStates === prevState.interventionStates
      && appState.assistant === prevState.assistant;

    const canPatchInPlace =
      onlyTelemetryChanged
      && !ui.drawerPaneKey
      && ui.activeModal !== 'servers';

    if (canPatchInPlace && patchHostTelemetryInPlace(host, prevState.telemetry?.[host], appState.telemetry?.[host])) {
      return true;
    }
  }

  syncQueryAllButtonUi(Date.now());
  scheduleRender();
  return true;
}

async function fetchAndMergeState({ allowCachedBootstrap = false, forceFull = false } = {}) {
  if (appSync.resyncPromise) return appSync.resyncPromise;

  const task = (async () => {
    try {
      let baseRev = appSync.rev;
      let baseBootId = appSync.bootId;
      let cachedEntry = null;

      if (!forceFull && allowCachedBootstrap && (!baseBootId || baseRev <= 0)) {
        cachedEntry = readCachedCompactState();
        if (cachedEntry) {
          baseRev = cachedEntry.rev;
          baseBootId = cachedEntry.bootId;
        }
      }

      if (!forceFull && baseBootId && Number.isInteger(baseRev) && baseRev > 0) {
        const res = await api.getCompactState({ sinceRev: baseRev, bootId: baseBootId });
        if (res?.unchanged) {
          if (cachedEntry) {
            mergeFullState({ ...cachedEntry.state, rev: res.rev, bootId: res.bootId });
          } else {
            appSync.rev = res.rev;
            appSync.bootId = res.bootId;
          }
          return;
        }
        if (res?.delta && Array.isArray(res.patches)) {
          if (cachedEntry) {
            appState = cachedEntry.state;
            appSync.rev = cachedEntry.rev;
            appSync.bootId = cachedEntry.bootId;
          }
          let allApplied = true;
          for (const rec of res.patches) {
            if (!applyDeltaRecord({ ...rec, bootId: res.bootId }, { silent: true })) {
              allApplied = false;
              break;
            }
          }
          if (allApplied) {
            processAlertNotifications(appState.alerts, { isInitial: !ui.initialAlertsHydrated });
            ui.initialAlertsHydrated = true;
            syncQueryAllButtonUi(Date.now());
            scheduleRender();
            return;
          }
        }
        if (res?.full && res.state) {
          mergeFullState(res.state);
          return;
        }
      }

      const data = await api.getCompactState();
      mergeFullState(data);
    } catch (err) {
      showToast(t('toast.fetchStateFailed', { error: err.message }), 'danger');
    } finally {
      appSync.resyncPromise = null;
    }
  })();

  appSync.resyncPromise = task;
  return task;
}

// ============================================================================
// Event Wiring (Topbar, Delegated Clicks, Inputs, Keyboard)
// ============================================================================

const ICON_THEME_SUN =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M12.6 3.4l-.9.9M4.3 11.7l-.9.9"/></svg>';
const ICON_THEME_MOON =
  '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 10.2A5.5 5.5 0 0 1 5.8 2.8a5.5 5.5 0 1 0 7.4 7.4Z"/></svg>';

function syncLangToggleUi() {
  if (!dom.langToggle) return;
  const current = getLang();
  const nextLabel = current === 'zh-CN' ? 'EN' : '中文';
  const tip = current === 'zh-CN' ? t('topbar.langEnTitle') : t('topbar.langZhTitle');
  dom.langToggle.textContent = nextLabel;
  dom.langToggle.title = tip;
  dom.langToggle.setAttribute('aria-label', tip);
}

function syncThemeToggleUi() {
  if (!dom.themeToggle) return;
  const isDark = document.documentElement.dataset.theme === 'dark';
  const tip = isDark ? t('topbar.themeLightTitle') : t('topbar.themeDarkTitle');
  dom.themeToggle.innerHTML = isDark ? ICON_THEME_SUN : ICON_THEME_MOON;
  dom.themeToggle.title = tip;
  dom.themeToggle.setAttribute('aria-label', tip);
}

function applyLanguage(lang, { persist = true, syncUrl = true, rerender = true } = {}) {
  setLang(lang, { persist, syncUrl });
  applyDomI18n();
  syncLangToggleUi();
  syncThemeToggleUi();
  if (dom.uiSelectMenu) {
    dom.uiSelectMenu.setAttribute('aria-label', t('autoQuery.header'));
  }
  if (ui.selectMenu) {
    closeAutoQueryMenu();
  }
  updateSseBadge();
  updateNotifyButtonUi();
  syncQueryAllButtonUi(Date.now());
  syncAiFabUi();

  // Refresh mounted terminal shell chrome without touching the live #site-terminal-mount PTY
  if (ui.terminalShellMounted && dom.assistantDrawer) {
    const resizeW = dom.assistantDrawer.querySelector('.win-resize-w');
    const resizeN = dom.assistantDrawer.querySelector('.win-resize-n');
    const resizeNW = dom.assistantDrawer.querySelector('.win-resize-nw');
    if (resizeW) {
      resizeW.setAttribute('aria-label', t('assistant.resizeW'));
      resizeW.title = t('assistant.resizeW');
    }
    if (resizeN) {
      resizeN.setAttribute('aria-label', t('assistant.resizeN'));
      resizeN.title = t('assistant.resizeN');
    }
    if (resizeNW) {
      resizeNW.setAttribute('aria-label', t('assistant.resizeNW'));
      resizeNW.title = t('assistant.resizeNW');
    }
    const mountEl = dom.assistantDrawer.querySelector('#site-terminal-mount');
    if (mountEl) mountEl.setAttribute('aria-label', t('assistant.mountAria'));
    const hintEl = dom.assistantDrawer.querySelector('.term-hint-text');
    if (hintEl) hintEl.textContent = t('assistant.footerHint');
    refreshAssistantTerminalUi({ preserveInputFocus: true });
  }

  if (rerender) {
    syncUrgentSidebar(Date.now(), { forceRebuild: true });
    renderAll();
    if (ui.activeModal) {
      renderActiveModal();
    }
  }
}

function applyTheme(theme, persist = true) {
  const next = theme === 'dark' ? 'dark' : 'light';
  const prev = document.documentElement.dataset.theme;
  if (persist && prev && prev !== next) {
    document.documentElement.classList.add('is-theme-transitioning');
    clearTimeout(ui.themeTransitionTimer);
    ui.themeTransitionTimer = setTimeout(() => {
      document.documentElement.classList.remove('is-theme-transitioning');
    }, 260);
  }
  document.documentElement.dataset.theme = next;
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* ignore storage errors */
    }
  }
  syncThemeToggleUi();
}

function toggleLeftSidebar() {
  ui.sidebarCollapsed = !ui.sidebarCollapsed;
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, ui.sidebarCollapsed ? '1' : '0');
  } catch {
    /* ignore */
  }
  if (dom.urgentSidebar) {
    dom.urgentSidebar.classList.toggle('is-collapsed', ui.sidebarCollapsed);
    const expanded = dom.urgentSidebar.querySelector('.sidebar-expanded-inner');
    const rail = dom.urgentSidebar.querySelector('.sidebar-collapsed-rail');
    if (expanded) expanded.setAttribute('aria-hidden', ui.sidebarCollapsed ? 'true' : 'false');
    if (rail) {
      rail.setAttribute('aria-hidden', ui.sidebarCollapsed ? 'false' : 'true');
      rail.setAttribute('tabindex', ui.sidebarCollapsed ? '0' : '-1');
      const railBtn = rail.querySelector('button');
      if (railBtn) railBtn.setAttribute('tabindex', ui.sidebarCollapsed ? '0' : '-1');
    }
  }
}

function toggleRightToc() {
  ui.tocCollapsed = !ui.tocCollapsed;
  try {
    localStorage.setItem(TOC_STORAGE_KEY, ui.tocCollapsed ? '1' : '0');
  } catch {
    /* ignore */
  }
  if (dom.serverToc) {
    dom.serverToc.classList.toggle('is-collapsed', ui.tocCollapsed);
    const expanded = dom.serverToc.querySelector('.toc-expanded-inner');
    const rail = dom.serverToc.querySelector('.toc-collapsed-rail');
    if (expanded) expanded.setAttribute('aria-hidden', ui.tocCollapsed ? 'true' : 'false');
    if (rail) {
      rail.setAttribute('aria-hidden', ui.tocCollapsed ? 'false' : 'true');
      for (const el of rail.querySelectorAll('[tabindex]')) {
        el.setAttribute('tabindex', ui.tocCollapsed ? '0' : '-1');
      }
    }
  }
}

function jumpToSection(targetId) {
  if (!targetId) return;
  const el = document.getElementById(targetId);
  if (!el) return;
  ui.activeTocId = targetId;
  syncTocActiveUi();
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el.classList.remove('is-jump-flash');
  void el.offsetWidth;
  el.classList.add('is-jump-flash');
  setTimeout(() => el.classList.remove('is-jump-flash'), 1150);
}

function syncTocActiveUi() {
  if (!dom.serverToc) return;
  for (const item of dom.serverToc.querySelectorAll('.toc-item[data-target-id]')) {
    item.classList.toggle('is-active', item.dataset.targetId === ui.activeTocId);
  }
}

function updateActiveTocOnScroll() {
  if (ui.scrollSpyPending) return;
  ui.scrollSpyPending = true;
  requestAnimationFrame(() => {
    ui.scrollSpyPending = false;
    const sections = [
      document.getElementById('gantt-section'),
      ...Array.from(dom.serversSection.querySelectorAll('.server-band[id]')),
    ].filter(Boolean);
    if (sections.length === 0) return;
    const threshold = 96;
    let currentId = sections[0].id;
    for (const sec of sections) {
      const rect = sec.getBoundingClientRect();
      if (rect.top <= threshold) {
        currentId = sec.id;
      } else {
        break;
      }
    }
    if (currentId !== ui.activeTocId) {
      ui.activeTocId = currentId;
      syncTocActiveUi();
    }
  });
}

function syncGanttGroupBtn() {
  if (dom.btnGanttGroupByServer) {
    dom.btnGanttGroupByServer.hidden = !ui.ganttCustomOrder;
  }
}

async function applyPaneReorder({ paneKeys }) {
  if (!Array.isArray(paneKeys) || paneKeys.length === 0) return;

  // Any explicit manual drag in Gantt enters custom order so user ordering is preserved
  // until they click "按服务器归组" to snap back to Server + CUDA ascending (#213).
  ui.ganttCustomOrder = true;
  try {
    localStorage.setItem(GANTT_CUSTOM_ORDER_KEY, '1');
  } catch {
    /* ignore */
  }

  const existing = Array.isArray(appState.config?.pinnedPanes)
    ? appState.config.pinnedPanes
    : [];
  const byKey = new Map(existing.map((p) => [p.paneKey, p]));
  const nextPinned = [];
  const used = new Set();
  for (const k of paneKeys) {
    if (byKey.has(k) && !used.has(k)) {
      nextPinned.push(byKey.get(k));
      used.add(k);
    }
  }
  for (const p of existing) {
    if (!used.has(p.paneKey)) nextPinned.push(p);
  }

  appState.config = { ...appState.config, pinnedPanes: nextPinned };
  syncGanttGroupBtn();
  scheduleRender();

  try {
    const res = await api.reorderPanes(nextPinned.map((p) => p.paneKey));
    if (Array.isArray(res?.pinnedPanes)) {
      appState.config = { ...appState.config, pinnedPanes: res.pinnedPanes };
      scheduleRender();
    }
    showToast(t('toast.timelineOrderSaved'), 'ok');
  } catch (err) {
    showToast(t('toast.timelineOrderFailed', { error: err.message }), 'danger');
    await fetchAndMergeState();
  }
}

async function resetGanttGroupByServer() {
  ui.ganttCustomOrder = false;
  try {
    localStorage.setItem(GANTT_CUSTOM_ORDER_KEY, '0');
  } catch {
    /* ignore */
  }
  syncGanttGroupBtn();

  const existing = Array.isArray(appState.config?.pinnedPanes)
    ? appState.config.pinnedPanes
    : [];
  const serverOrder = new Map(
    (appState.config?.servers || []).map((s, idx) => [s.host, idx])
  );
  const fallbackIndexMap = new Map(existing.map((p, idx) => [p.paneKey, idx]));
  const grouped = [...existing].sort((a, b) => {
    const ao = serverOrder.has(a.host) ? serverOrder.get(a.host) : 9999;
    const bo = serverOrder.has(b.host) ? serverOrder.get(b.host) : 9999;
    if (ao !== bo) return ao - bo;
    return comparePanesByCudaAsc(a, b, appState.reports, fallbackIndexMap);
  });

  appState.config = { ...appState.config, pinnedPanes: grouped };
  scheduleRender();

  try {
    const res = await api.reorderPanes(grouped.map((p) => p.paneKey));
    if (Array.isArray(res?.pinnedPanes)) {
      appState.config = { ...appState.config, pinnedPanes: res.pinnedPanes };
      scheduleRender();
    }
    showToast(t('toast.groupedByServer'), 'ok');
  } catch (err) {
    showToast(t('toast.groupByServerFailed', { error: err.message }), 'danger');
  }
}

async function applyServerReorder(draggedHost, targetHost, insertAfter) {
  if (!draggedHost || !targetHost || draggedHost === targetHost) return;
  const servers = Array.isArray(appState.config?.servers) ? [...appState.config.servers] : [];
  const fromIdx = servers.findIndex((s) => s.host === draggedHost);
  const toIdx = servers.findIndex((s) => s.host === targetHost);
  if (fromIdx === -1 || toIdx === -1) return;

  const [moved] = servers.splice(fromIdx, 1);
  let destIdx = servers.findIndex((s) => s.host === targetHost);
  if (insertAfter) destIdx += 1;
  servers.splice(destIdx, 0, moved);

  const hosts = servers.map((s) => s.host);
  appState.config = { ...appState.config, servers };
  scheduleRender();

  try {
    const res = await api.reorderServers(hosts);
    if (Array.isArray(res?.servers)) {
      appState.config = { ...appState.config, servers: res.servers };
      scheduleRender();
    }
    showToast(t('toast.serverOrderSaved'), 'ok');
  } catch (err) {
    showToast(t('toast.serverOrderFailed', { error: err.message }), 'danger');
    await fetchAndMergeState();
  }
}

dom.btnRefreshAll.addEventListener('click', () => triggerRefresh());
dom.btnSendAll.addEventListener('click', () => triggerQueryAll());
dom.btnManageServers.addEventListener('click', () => openServersModal('ALL'));
dom.btnOpenSettings.addEventListener('click', () => openSettingsModal());
dom.btnNotifyToggle.addEventListener('click', () => toggleNotifications());

if (dom.langToggle) {
  dom.langToggle.addEventListener('click', () => {
    const nextLang = getLang() === 'zh-CN' ? 'en' : 'zh-CN';
    applyLanguage(nextLang, { persist: true, syncUrl: true, rerender: true });
  });
}

if (dom.themeToggle) {
  dom.themeToggle.addEventListener('click', () => {
    const nextTheme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(nextTheme, true);
  });
}

function syncZoomButtons(zoomHours) {
  for (const b of dom.ganttZoomGroup.querySelectorAll('.seg-btn')) {
    b.classList.toggle('is-active', Number(b.dataset.zoom) === Number(zoomHours));
  }
}

function toggleUrgentHighlight(paneKey, etaIso = null) {
  if (!paneKey) return;
  if (ui.highlightedPaneKey === paneKey) {
    ui.highlightedPaneKey = null;
    for (const row of dom.urgentSidebar.querySelectorAll('.urgent-row[data-urgent-pane]')) {
      row.classList.remove('is-selected');
      row.setAttribute('aria-pressed', 'false');
    }
    gantt.setHighlightedPane(null);
    return;
  }

  ui.highlightedPaneKey = paneKey;
  for (const row of dom.urgentSidebar.querySelectorAll('.urgent-row[data-urgent-pane]')) {
    const match = row.dataset.urgentPane === paneKey;
    row.classList.toggle('is-selected', match);
    row.setAttribute('aria-pressed', match ? 'true' : 'false');
  }
  gantt.focusPane(paneKey, {
    etaIso,
    state: appState,
    nowMs: Date.now(),
    onZoomChanged: syncZoomButtons,
  });
}

dom.ganttZoomGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-zoom]');
  if (!btn) return;
  const nextZoom = Number(btn.dataset.zoom);
  syncZoomButtons(nextZoom);
  gantt.setZoom(nextZoom);
  gantt.render(appState, Date.now(), {
    highlightedPaneKey: ui.highlightedPaneKey,
    queryMode: ui.queryMode,
    customOrder: ui.ganttCustomOrder,
  });
});

// Right TOC HTML5 Drag-and-Drop Reordering
if (dom.serverToc) {
  const clearDropMarkers = () => {
    for (const el of dom.serverToc.querySelectorAll('.toc-server-item')) {
      el.classList.remove('is-drop-before', 'is-drop-after', 'is-dragging');
    }
  };

  dom.serverToc.addEventListener('dragstart', (e) => {
    const item = e.target.closest('.toc-server-item[data-toc-host]');
    if (!item) return;
    ui.draggedHost = item.dataset.tocHost;
    item.classList.add('is-dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', ui.draggedHost);
    }
  });

  dom.serverToc.addEventListener('dragover', (e) => {
    const item = e.target.closest('.toc-server-item[data-toc-host]');
    if (!item || !ui.draggedHost || item.dataset.tocHost === ui.draggedHost) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    const rect = item.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    for (const el of dom.serverToc.querySelectorAll('.toc-server-item')) {
      el.classList.remove('is-drop-before', 'is-drop-after');
    }
    item.classList.add(after ? 'is-drop-after' : 'is-drop-before');
  });

  dom.serverToc.addEventListener('dragleave', (e) => {
    const item = e.target.closest('.toc-server-item[data-toc-host]');
    if (item && !item.contains(e.relatedTarget)) {
      item.classList.remove('is-drop-before', 'is-drop-after');
    }
  });

  dom.serverToc.addEventListener('drop', (e) => {
    const item = e.target.closest('.toc-server-item[data-toc-host]');
    if (!item) return;
    e.preventDefault();
    const draggedHost = ui.draggedHost || e.dataTransfer?.getData('text/plain');
    const targetHost = item.dataset.tocHost;
    const after = item.classList.contains('is-drop-after');
    ui.justDraggedUntil = Date.now() + 260;
    ui.draggedHost = null;
    clearDropMarkers();
    applyServerReorder(draggedHost, targetHost, after);
  });

  dom.serverToc.addEventListener('dragend', () => {
    ui.justDraggedUntil = Date.now() + 180;
    ui.draggedHost = null;
    clearDropMarkers();
  });
}

dom.btnGanttNow.addEventListener('click', () => gantt.scrollToNow(true));
if (dom.btnGanttGroupByServer) {
  dom.btnGanttGroupByServer.addEventListener('click', () => resetGanttGroupByServer());
}

dom.drawerBackdrop.addEventListener('click', closeDrawer);
dom.modalBackdrop.addEventListener('click', closeModals);

// Topbar All-Host GPU Glance Popover: desktop hover + mobile/click toggle (#122)
if (dom.kpiGpuTrigger && dom.gpuOverviewPopover) {
  dom.kpiGpuTrigger.addEventListener('mouseenter', () => {
    openGpuOverviewPopover({ pinned: false });
  });
  dom.kpiGpuTrigger.addEventListener('mouseleave', () => {
    scheduleCloseGpuOverviewPopover();
  });
  dom.gpuOverviewPopover.addEventListener('mouseenter', () => {
    clearTimeout(ui.gpuOverviewCloseTimer);
    ui.gpuOverviewCloseTimer = null;
  });
  dom.gpuOverviewPopover.addEventListener('mouseleave', () => {
    scheduleCloseGpuOverviewPopover();
  });
  dom.kpiGpuTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (ui.gpuOverviewOpen && ui.gpuOverviewPinned) {
      closeGpuOverviewPopover();
    } else {
      openGpuOverviewPopover({ pinned: true });
    }
  });
  dom.kpiGpuTrigger.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (ui.gpuOverviewOpen) closeGpuOverviewPopover();
      else openGpuOverviewPopover({ pinned: true });
    }
  });
}

// Global delegated click handler
document.addEventListener('click', async (e) => {
  // Close custom animated auto-query dropdown when clicking outside
  if (
    ui.selectMenu &&
    !e.target.closest('#ui-select-menu') &&
    !e.target.closest('.ui-select-trigger')
  ) {
    closeAutoQueryMenu();
  }

  // Close All-Host GPU Glance popover when clicking outside
  if (
    ui.gpuOverviewOpen &&
    !e.target.closest('#gpu-overview-popover') &&
    !e.target.closest('#kpi-gpu-trigger')
  ) {
    closeGpuOverviewPopover();
  }

  // Close mobile terminal actions menu when clicking outside
  if (
    ui.terminalMobileMenuOpen &&
    !e.target.closest('#assistant-mobile-menu') &&
    !e.target.closest('[data-action="assistant-toggle-mobile-menu"]')
  ) {
    ui.terminalMobileMenuOpen = false;
    refreshAssistantTerminalUi({ preserveInputFocus: true });
  }

  // Close GPU popover when clicking outside
  if (
    !dom.gpuPopover.hidden &&
    !e.target.closest('#gpu-popover') &&
    !e.target.closest('[data-action="gpu-popover"]')
  ) {
    closeGpuPopover();
  }

  const trigger = e.target.closest('[data-action]');
  if (!trigger) {
    // Clicking a Right TOC server item smoothly jumps to that server section (unless just dragged)
    const tocServer = e.target.closest('.toc-server-item[data-target-id]');
    if (tocServer) {
      if (Date.now() > ui.justDraggedUntil) {
        jumpToSection(tocServer.dataset.targetId);
      }
      return;
    }

    // Clicking anywhere on a Left Priority Sidebar item (outside action buttons) highlights & focuses it in Gantt
    if (!e.target.closest('button, a, input, select')) {
      const urgentRow = e.target.closest('.urgent-row[data-urgent-pane]');
      if (urgentRow) {
        toggleUrgentHighlight(
          urgentRow.dataset.urgentPane,
          urgentRow.dataset.urgentEta || null
        );
      }
    }
    return;
  }
  const action = trigger.dataset.action;

  switch (action) {
    case 'toggle-sidebar': {
      toggleLeftSidebar();
      break;
    }
    case 'toggle-toc': {
      toggleRightToc();
      break;
    }
    case 'open-assistant-drawer': {
      e.stopPropagation();
      if (ui.assistantOpen) closeAssistantDrawer();
      else await openAssistantDrawer();
      break;
    }
    case 'close-assistant-drawer': {
      closeAssistantDrawer();
      break;
    }
    case 'assistant-toggle-wide': {
      toggleAssistantWideMode();
      break;
    }
    case 'assistant-toggle-fullscreen': {
      toggleAssistantFullscreen();
      break;
    }
    case 'assistant-toggle-term-theme': {
      ui.terminalMobileMenuOpen = false;
      ui.terminalTheme = siteTerminal.toggleThemeMode();
      refreshAssistantTerminalUi({ preserveInputFocus: true });
      break;
    }
    case 'assistant-toggle-mobile-menu': {
      e.stopPropagation();
      ui.terminalMobileMenuOpen = !ui.terminalMobileMenuOpen;
      refreshAssistantTerminalUi({ preserveInputFocus: true });
      break;
    }
    case 'assistant-font-dec': {
      if (ui.terminalEditingFont) {
        ui.terminalSkipFontBlurCommit = true;
        ui.terminalEditingFont = false;
      }
      ui.terminalFontSize = siteTerminal.setFontSize((prev) => prev - 1, { showHud: true });
      refreshAssistantTerminalUi();
      break;
    }
    case 'assistant-font-inc': {
      if (ui.terminalEditingFont) {
        ui.terminalSkipFontBlurCommit = true;
        ui.terminalEditingFont = false;
      }
      ui.terminalFontSize = siteTerminal.setFontSize((prev) => prev + 1, { showHud: true });
      refreshAssistantTerminalUi();
      break;
    }
    case 'assistant-font-edit': {
      e.stopPropagation();
      startEditingTerminalFontSize();
      break;
    }
    case 'assistant-select-copy': {
      void siteTerminal.copyInPlaceSelection();
      break;
    }
    case 'assistant-select-line': {
      siteTerminal.selectCurrentLineInPlace();
      break;
    }
    case 'assistant-select-close': {
      siteTerminal.exitSelectMode();
      break;
    }
    case 'assistant-scroll-bottom': {
      siteTerminal.scrollToBottom();
      break;
    }
    case 'assistant-term-model': {
      ui.terminalMobileMenuOpen = false;
      refreshAssistantTerminalUi({ preserveInputFocus: true });
      siteTerminal.sendText('/model\r');
      if (!isCoarsePointerDevice()) {
        siteTerminal.focus();
        requestAnimationFrame(() => siteTerminal.focus());
      }
      break;
    }
    case 'assistant-term-new': {
      ui.terminalMobileMenuOpen = false;
      await handleTerminalSessionAction('new');
      break;
    }
    case 'assistant-toggle-resume': {
      ui.terminalMobileMenuOpen = false;
      ui.assistantShowResume = !ui.assistantShowResume;
      refreshAssistantTerminalUi();
      requestAnimationFrame(() => siteTerminal.fit());
      if (ui.assistantShowResume) {
        await fetchTerminalStatus();
      }
      break;
    }
    case 'assistant-term-resume': {
      const uuid = dom.assistantDrawer?.querySelector('#assistant-resume-uuid')?.value?.trim() || '';
      if (!uuid) {
        showToast(t('toast.needConvUuid'), 'warn');
        return;
      }
      await handleTerminalSessionAction('resume', uuid);
      break;
    }
    case 'assistant-term-reconnect': {
      ui.terminalMobileMenuOpen = false;
      refreshAssistantTerminalUi({ preserveInputFocus: true });
      siteTerminal.reconnect({ reset: true });
      if (!isCoarsePointerDevice()) {
        requestAnimationFrame(() => siteTerminal.focus());
      }
      fetchTerminalStatus();
      break;
    }
    case 'assistant-reload-page': {
      ui.terminalMobileMenuOpen = false;
      window.location.reload();
      break;
    }
    case 'assistant-restart-reload': {
      ui.terminalMobileMenuOpen = false;
      await restartAndReloadApp();
      break;
    }
    case 'toc-jump': {
      jumpToSection(trigger.dataset.targetId);
      break;
    }
    case 'gpu-overview-jump': {
      const host = trigger.dataset.host;
      closeGpuOverviewPopover();
      if (host) jumpToSection(`server-sec-${host}`);
      break;
    }
    case 'queue-switch-tab': {
      const nextTab = trigger.dataset.queueTab === 'handled' ? 'handled' : 'pending';
      if (ui.queueTab !== nextTab) {
        const prevTab = ui.queueTab;
        ui.queueTab = nextTab;
        renderUrgentSidebarOnly({ animateSwitch: true, prevTab });
      }
      break;
    }
    case 'open-auto-query-menu': {
      e.stopPropagation();
      openAutoQueryMenu(trigger);
      break;
    }
    case 'select-auto-query-option': {
      e.stopPropagation();
      const val = Number(trigger.dataset.value) || 0;
      await commitAutoQuerySelection(val);
      break;
    }
    case 'queue-ack': {
      e.stopPropagation();
      const targetStatus = trigger.dataset.queueAck === 'open' ? 'open' : 'handled';
      const msg = targetStatus === 'handled' ? t('toast.ackMovedHandled') : t('toast.ackOpen');
      await triggerAck(trigger.dataset.paneKey, targetStatus, undefined, undefined, msg);
      break;
    }
    case 'toggle-accordion': {
      const accId = trigger.dataset.accordionId;
      if (!accId) break;
      const nextOpen = !ui.drawerAccordionState.has(accId);
      if (nextOpen) ui.drawerAccordionState.add(accId);
      else ui.drawerAccordionState.delete(accId);
      const accEl = trigger.closest('.ui-accordion');
      if (accEl) accEl.classList.toggle('is-open', nextOpen);
      trigger.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
      break;
    }
    case 'toggle-trace': {
      const pk = trigger.dataset.paneKey;
      if (pk) {
        const nextOpen = !ui.expandedTraceKeys.has(pk);
        if (nextOpen) ui.expandedTraceKeys.add(pk);
        else ui.expandedTraceKeys.delete(pk);
        const card = trigger.closest('.task-card');
        const escPk = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(pk) : pk.replace(/"/g, '\\"');
        const acc = card?.querySelector(`.trace-accordion[data-trace-pane="${escPk}"]`);
        if (acc) {
          acc.classList.toggle('is-open', nextOpen);
          for (const btn of card.querySelectorAll(`[data-action="toggle-trace"][data-pane-key="${escPk}"]`)) {
            btn.classList.toggle('is-open', nextOpen);
            btn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
            const lbl = btn.querySelector('.trace-toggle-label');
            if (lbl) {
              lbl.textContent = nextOpen
                ? t('task.traceCollapse')
                : btn.classList.contains('trace-inline-btn')
                  ? t('task.traceExpand')
                  : t('task.traceShow');
            }
          }
        } else {
          scheduleRender();
        }
      }
      break;
    }
    case 'refresh-host': {
      await triggerRefresh(trigger.dataset.host || '');
      break;
    }
    case 'query-host': {
      await triggerQueryAll(trigger.dataset.host);
      break;
    }
    case 'query-pane': {
      await triggerQueryPane(trigger.dataset.paneKey);
      break;
    }
    case 'copy-attach': {
      const cmd = buildTmuxAttachCommand(trigger.dataset.host, trigger.dataset.target);
      const ok = await copyToClipboard(cmd);
      showToast(ok ? t('toast.copiedCmd', { cmd }) : t('toast.copyFailedManual'), ok ? 'ok' : 'warn');
      break;
    }
    case 'copy-text': {
      const ok = await copyToClipboard(trigger.dataset.text || '');
      showToast(ok ? t('toast.copiedClipboard') : t('toast.copyFailed'), ok ? 'ok' : 'warn');
      break;
    }
    case 'copy-proc-cmd': {
      const cmd = trigger.dataset.cmd || '';
      const pid = trigger.dataset.pid || '';
      if (!cmd || cmd === '-') break;
      const ok = await copyToClipboard(cmd);
      if (ok) {
        trigger.classList.remove('is-copied');
        void trigger.offsetWidth;
        trigger.classList.add('is-copied');
        clearTimeout(trigger._copiedTimer);
        trigger._copiedTimer = setTimeout(() => {
          trigger.classList.remove('is-copied');
        }, 950);
      }
      showToast(
        ok
          ? pid
            ? t('toast.copiedProcPid', { pid })
            : t('toast.copiedProc')
          : t('toast.copyFailedManual'),
        ok ? 'ok' : 'warn'
      );
      break;
    }
    case 'ack-handled': {
      await triggerAck(trigger.dataset.paneKey, 'handled');
      break;
    }
    case 'ack-snooze': {
      await triggerAck(trigger.dataset.paneKey, 'snoozed', Number(trigger.dataset.minutes) || 30);
      break;
    }
    case 'ack-reopen': {
      await triggerAck(trigger.dataset.paneKey, 'open');
      break;
    }
    case 'drawer-ack': {
      const note = dom.detailDrawer.querySelector('#drawer-ack-note')?.value?.trim() || '';
      const mins = trigger.dataset.minutes ? Number(trigger.dataset.minutes) : undefined;
      await triggerAck(trigger.dataset.paneKey, trigger.dataset.status, mins, note);
      break;
    }
    case 'open-drawer': {
      openDrawer(trigger.dataset.paneKey, {
        focusIntervention: trigger.dataset.focusIntervention === '1',
      });
      break;
    }
    case 'close-drawer': {
      closeDrawer();
      break;
    }
    case 'gpu-popover': {
      const host = trigger.dataset.host;
      const idx = Number(trigger.dataset.gpuIdx);
      if (
        !dom.gpuPopover.hidden &&
        ui.gpuPopoverRef?.host === host &&
        ui.gpuPopoverRef?.gpuIdx === idx
      ) {
        closeGpuPopover();
      } else {
        openGpuPopover(host, idx, trigger);
      }
      break;
    }
    case 'close-gpu-popover': {
      closeGpuPopover();
      break;
    }
    case 'open-servers-modal': {
      openServersModal(trigger.dataset.host || 'ALL');
      break;
    }
    case 'close-modals': {
      closeModals();
      break;
    }
    case 'modal-select-host': {
      ui.serversModalState.selectedHost = trigger.dataset.host || 'ALL';
      renderActiveModal();
      break;
    }
    case 'modal-filter-ai': {
      ui.serversModalState.onlyAi = trigger.dataset.onlyAi === '1';
      renderActiveModal();
      break;
    }
    case 'add-server': {
      const selectVal = dom.serversModal.querySelector('#add-host-ssh-select')?.value?.trim() || '';
      const inputVal = dom.serversModal.querySelector('#add-host-input')?.value?.trim() || '';
      const label = dom.serversModal.querySelector('#add-host-label')?.value?.trim() || '';
      const host = inputVal || selectVal;
      if (!host) {
        showToast(t('toast.needSshHost'), 'warn');
        return;
      }
      try {
        const res = await api.addServer(host, label || undefined);
        if (!applyMutationResponse(res)) await fetchAndMergeState();
        ui.serversModalState.selectedHost = host;
        renderActiveModal();
        showToast(t('toast.hostAdded', { host }), 'ok');
      } catch (err) {
        showToast(t('toast.hostAddFailed', { error: err.message }), 'danger');
      }
      break;
    }
    case 'remove-server': {
      const host = trigger.dataset.host;
      if (!host) return;
      if (trigger.dataset.confirmed !== '1') {
        trigger.dataset.confirmed = '1';
        trigger.textContent = t('serversModal.confirmRemoveHost', { host });
        setTimeout(() => {
          if (trigger.isConnected && trigger.dataset.confirmed === '1') {
            trigger.dataset.confirmed = '0';
            trigger.textContent = t('serversModal.removeHost', { host });
          }
        }, 4000);
        return;
      }
      try {
        const res = await api.removeServer(host);
        if (appState.telemetry && host in appState.telemetry) {
          const nextTel = { ...appState.telemetry };
          delete nextTel[host];
          appState.telemetry = nextTel;
        }
        if (!applyMutationResponse(res)) await fetchAndMergeState();
        ui.serversModalState.selectedHost = 'ALL';
        renderActiveModal();
        showToast(t('toast.hostRemoved', { host }), 'ok');
      } catch (err) {
        showToast(t('toast.hostRemoveFailed', { error: err.message }), 'danger');
      }
      break;
    }
    case 'pin-pane': {
      const host = trigger.dataset.host;
      const target = trigger.dataset.target;
      const label = trigger.dataset.label || target;
      try {
        const res = await api.pinPane({ host, target, label, autoQueryMinutes: 0 });
        if (!applyMutationResponse(res)) await fetchAndMergeState();
        renderActiveModal();
        showToast(t('toast.panePinned', { host, target }), 'ok');
      } catch (err) {
        showToast(t('toast.panePinFailed', { error: err.message }), 'danger');
      }
      break;
    }
    case 'unpin-pane': {
      const paneKey = trigger.dataset.paneKey;
      if (!paneKey) return;
      try {
        const res = await api.unpinPane(paneKey);
        if (ui.drawerPaneKey === paneKey) closeDrawer();
        if (!applyMutationResponse(res)) await fetchAndMergeState();
        if (ui.activeModal === 'servers') renderActiveModal();
        showToast(t('toast.paneUnpinned', { paneKey }), 'ok');
      } catch (err) {
        showToast(t('toast.paneUnpinFailed', { error: err.message }), 'danger');
      }
      break;
    }
    case 'save-pane-meta': {
      const paneKey = trigger.dataset.paneKey;
      const label = dom.detailDrawer.querySelector('#drawer-pane-label')?.value?.trim() || '';
      const autoQueryMinutes = Number(dom.detailDrawer.querySelector('#drawer-pane-auto')?.value) || 0;
      try {
        const res = await api.updatePane({ paneKey, label, autoQueryMinutes });
        if (!applyMutationResponse(res)) await fetchAndMergeState();
        showToast(t('toast.paneSaved'), 'ok');
      } catch (err) {
        showToast(t('toast.saveFailed', { error: err.message }), 'danger');
      }
      break;
    }
    case 'toggle-notify': {
      await toggleNotifications();
      break;
    }
    case 'test-notify': {
      sendTestNotification();
      break;
    }
    case 'insert-placeholder': {
      const token = trigger.dataset.token || '';
      const ta = dom.settingsModal.querySelector('#set-prompt-template');
      if (!ta || !token) return;
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
      ta.focus();
      ta.setSelectionRange(start + token.length, start + token.length);
      break;
    }
    case 'reset-prompt': {
      try {
        const res = await api.resetPromptTemplate();
        if (!applyMutationResponse(res)) await fetchAndMergeState();
        renderActiveModal();
        showToast(t('toast.promptReset'), 'ok');
      } catch (err) {
        showToast(t('toast.promptResetFailed', { error: err.message }), 'danger');
      }
      break;
    }
    case 'save-settings': {
      const pollIntervalSec = Number(dom.settingsModal.querySelector('#set-poll-interval')?.value);
      const alertLeadMinutes = Number(dom.settingsModal.querySelector('#set-alert-lead')?.value);
      const promptTemplate = dom.settingsModal.querySelector('#set-prompt-template')?.value;
      try {
        const res = await api.updateSettings({
          pollIntervalSec: Number.isFinite(pollIntervalSec) ? pollIntervalSec : undefined,
          alertLeadMinutes: Number.isFinite(alertLeadMinutes) ? alertLeadMinutes : undefined,
          promptTemplate,
        });
        if (!applyMutationResponse(res)) await fetchAndMergeState();
        closeModals();
        showToast(t('toast.settingsSaved'), 'ok');
      } catch (err) {
        showToast(t('toast.settingsSaveFailed', { error: err.message }), 'danger');
      }
      break;
    }
  }
});

// Delegated change & input listeners
document.addEventListener('change', async (e) => {
  const autoSel = e.target.closest('[data-action="update-auto-query"]');
  if (autoSel) {
    const paneKey = autoSel.dataset.paneKey;
    const autoQueryMinutes = Number(autoSel.value) || 0;
    try {
      const res = await api.updatePane({ paneKey, autoQueryMinutes });
      if (!applyMutationResponse(res)) await fetchAndMergeState();
      showToast(
        autoQueryMinutes > 0
          ? t('toast.autoQuerySet', { hours: autoQueryMinutes / 60 })
          : t('toast.autoQueryManual'),
        'ok'
      );
    } catch (err) {
      showToast(t('toast.autoQueryFailed', { error: err.message }), 'danger');
    }
    return;
  }

  if (e.target.id === 'add-host-ssh-select' && e.target.value) {
    const input = dom.serversModal.querySelector('#add-host-input');
    if (input) input.value = e.target.value;
    return;
  }

  if (e.target.id === 'assistant-local-conv-select' && e.target.value) {
    const input = dom.assistantDrawer?.querySelector('#assistant-resume-uuid');
    if (input) {
      input.value = e.target.value;
      ui.assistantResumeInput = e.target.value;
    }
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'modal-pane-search') {
    const val = e.target.value;
    const pos = e.target.selectionStart;
    ui.serversModalState.search = val;
    renderActiveModal();
    const nextInput = dom.serversModal.querySelector('#modal-pane-search');
    if (nextInput) {
      nextInput.focus();
      if (pos !== null) nextInput.setSelectionRange(pos, pos);
    }
    return;
  }

  if (e.target.id === 'assistant-resume-uuid') {
    ui.assistantResumeInput = e.target.value;
    return;
  }

  if (e.target.matches?.('[data-font-size-input="true"]')) {
    ui.terminalFontDraft = e.target.value;
  }
});

document.addEventListener(
  'mousedown',
  (e) => {
    if (
      ui.terminalEditingFont &&
      e.target?.closest?.('[data-action="assistant-font-dec"], [data-action="assistant-font-inc"]')
    ) {
      ui.terminalSkipFontBlurCommit = true;
    }
  },
  true,
);

document.addEventListener(
  'blur',
  (e) => {
    if (e.target?.matches?.('[data-font-size-input="true"]')) {
      if (ui.terminalSkipFontBlurCommit) {
        ui.terminalSkipFontBlurCommit = false;
        return;
      }
      commitTerminalFontSizeDraft(e.target.value);
    }
  },
  true,
);

document.addEventListener('keydown', (e) => {
  if (e.target?.matches?.('[data-font-size-input="true"]')) {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      ui.terminalSkipFontBlurCommit = true;
      commitTerminalFontSizeDraft(e.target.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancelTerminalFontSizeEdit();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const cur = Number.parseFloat(String(e.target.value).replace(/\s*px$/i, '').trim());
      const base = Number.isFinite(cur) ? cur : ui.terminalFontSize;
      const defaultSize = getDefaultTerminalFontSize(isCoarsePointerDevice());
      const next = clampTerminalFontSize(base + (e.key === 'ArrowUp' ? 0.5 : -0.5), defaultSize);
      const formatted = formatFontSizeLabel(next);
      e.target.value = formatted;
      ui.terminalFontDraft = formatted;
    }
    return;
  }

  if (e.target?.id === 'assistant-resume-uuid' && e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    const uuid = e.target.value.trim();
    if (uuid) handleTerminalSessionAction('resume', uuid);
    return;
  }

  if (ui.selectMenu) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeAutoQueryMenu({ restoreFocus: true });
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const count = AUTO_QUERY_OPTIONS.length;
      if (count > 0) {
        let nextIdx = ui.selectMenu.focusedIndex ?? 0;
        if (e.key === 'ArrowDown') nextIdx = (nextIdx + 1) % count;
        else if (e.key === 'ArrowUp') nextIdx = (nextIdx - 1 + count) % count;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = count - 1;
        setAutoQueryMenuFocus(nextIdx);
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const idx = ui.selectMenu.focusedIndex ?? 0;
      const opt = AUTO_QUERY_OPTIONS[idx];
      if (opt) commitAutoQuerySelection(opt.value);
      return;
    }
  } else if (
    (e.key === 'ArrowDown' || e.key === 'ArrowUp') &&
    e.target?.matches?.('.ui-select-trigger[data-action="open-auto-query-menu"]')
  ) {
    e.preventDefault();
    openAutoQueryMenu(e.target);
    return;
  }

  if (e.key === 'Escape') {
    // Exit in-place touch selection mode cleanly on Esc
    if (ui.assistantOpen && siteTerminal.isSelectMode()) {
      e.preventDefault();
      siteTerminal.exitSelectMode();
      return;
    }
    // Never hijack Escape when the live xterm.js terminal or keybar is focused (e.g., closing agy /model menu)
    if (e.target?.closest?.('#site-terminal-mount, .xterm, #site-terminal-keybar-slot')) {
      return;
    }
    if (ui.gpuOverviewOpen) {
      closeGpuOverviewPopover();
    } else if (!dom.gpuPopover.hidden) {
      closeGpuPopover();
    } else if (ui.activeModal) {
      closeModals();
    } else if (ui.drawerPaneKey) {
      closeDrawer();
    } else if (ui.assistantOpen && ui.terminalMobileMenuOpen) {
      ui.terminalMobileMenuOpen = false;
      refreshAssistantTerminalUi({ preserveInputFocus: true });
    } else if (ui.assistantOpen && ui.assistantShowResume) {
      ui.assistantShowResume = false;
      refreshAssistantTerminalUi();
      requestAnimationFrame(() => {
        siteTerminal.fit();
        if (!isCoarsePointerDevice()) siteTerminal.focus();
      });
    } else if (ui.assistantOpen && ui.terminalFullscreen) {
      // NEVER hijack Escape to exit Fullscreen! Keep Esc for the terminal.
      return;
    } else if (ui.assistantOpen) {
      closeAssistantDrawer();
    } else if (ui.highlightedPaneKey) {
      ui.highlightedPaneKey = null;
      for (const row of dom.urgentSidebar.querySelectorAll('.urgent-row[data-urgent-pane]')) {
        row.classList.remove('is-selected');
        row.setAttribute('aria-pressed', 'false');
      }
      gantt.setHighlightedPane(null);
    }
    return;
  }

  if ((e.key === 'Enter' || e.key === ' ') && e.target?.matches?.('.urgent-row[data-urgent-pane]')) {
    e.preventDefault();
    toggleUrgentHighlight(
      e.target.dataset.urgentPane,
      e.target.dataset.urgentEta || null
    );
    return;
  }

  if ((e.key === 'Enter' || e.key === ' ') && e.target?.matches?.('.gpu-proc-row[data-action="copy-proc-cmd"]')) {
    e.preventDefault();
    e.target.click();
    return;
  }

  if ((e.key === 'Enter' || e.key === ' ') && e.target?.matches?.('.toc-server-item[data-target-id]')) {
    e.preventDefault();
    jumpToSection(e.target.dataset.targetId);
  }
});

window.addEventListener('scroll', updateActiveTocOnScroll, { passive: true });
window.addEventListener(
  'scroll',
  (e) => {
    if (ui.selectMenu && !e.target?.closest?.('#ui-select-menu')) {
      closeAutoQueryMenu();
    }
  },
  { passive: true, capture: true }
);

let windowResizeGanttTimer = null;

window.addEventListener('resize', () => {
  closeGpuPopover();
  if (ui.selectMenu) closeAutoQueryMenu();
  if (ui.gpuOverviewOpen) positionGpuOverviewPopover();
  if (ui.assistantOpen) {
    syncAssistantDrawerViewport({ fitTerminal: true });
  }
  clearTimeout(windowResizeGanttTimer);
  windowResizeGanttTimer = setTimeout(() => {
    // Only re-render Gantt if responsive rail breakpoint changed or viewport exceeds canvasWidth (#184)
    if (!gantt.needsResizeRender()) return;
    gantt.render(appState, Date.now(), {
      highlightedPaneKey: ui.highlightedPaneKey,
      queryMode: ui.queryMode,
      customOrder: ui.ganttCustomOrder,
    });
  }, 260);
});

if (typeof window !== 'undefined' && window.visualViewport) {
  let vvSyncRaf = null;
  const onVisualViewportChange = () => {
    if (!ui.assistantOpen || !isMobileViewport()) {
      readVisualViewportMetrics();
      return;
    }
    if (vvSyncRaf !== null) cancelAnimationFrame(vvSyncRaf);
    vvSyncRaf = requestAnimationFrame(() => {
      vvSyncRaf = null;
      if (ui.assistantOpen) {
        syncAssistantDrawerViewport({ fitTerminal: true });
      }
    });
  };
  window.visualViewport.addEventListener('resize', onVisualViewportChange);
  window.visualViewport.addEventListener('scroll', onVisualViewportChange);
  window.addEventListener('orientationchange', onVisualViewportChange);
}

// Sidebar collapse/expand smoothly widens/narrows #gantt-viewport at 60fps in CSS lockstep (#184).
// Only re-render if a breakpoint crossed or the widened viewport exceeds the existing canvas horizon.
if (typeof ResizeObserver !== 'undefined' && dom.ganttMount) {
  let lastGanttWidth = 0;
  let roDebounceTimer = null;
  const ganttRo = new ResizeObserver((entries) => {
    const w = Math.round(entries[0]?.contentRect?.width || 0);
    if (!w || Math.abs(w - lastGanttWidth) < 4) return;
    lastGanttWidth = w;
    if (!gantt.needsResizeRender()) return;
    clearTimeout(roDebounceTimer);
    roDebounceTimer = setTimeout(() => {
      if (!gantt.needsResizeRender()) return;
      gantt.render(appState, Date.now(), {
        highlightedPaneKey: ui.highlightedPaneKey,
        queryMode: ui.queryMode,
        customOrder: ui.ganttCustomOrder,
      });
    }, 270);
  });
  ganttRo.observe(dom.ganttMount);
}

// ============================================================================
// Bootstrap: Fetch Initial State + Connect SSE + 1s Live Ticker
// ============================================================================

function startClockTicker() {
  if (appSync.clockTimer !== null) return;
  appSync.clockTimer = setInterval(tickLiveClocks, 1000);
}

function stopClockTicker() {
  if (appSync.clockTimer === null) return;
  clearInterval(appSync.clockTimer);
  appSync.clockTimer = null;
}

function attachBackgroundVisibilityEfficiency() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopClockTicker();
      persistStateCacheNow();
      clearTimeout(appSync.hiddenPauseTimer);
      appSync.hiddenPauseTimer = setTimeout(() => {
        appSync.hiddenPauseTimer = null;
        if (document.visibilityState !== 'hidden') return;
        const keepAliveForDesktopNotify = ui.notifyEnabled && getNotifyPermission() === 'granted';
        if (!keepAliveForDesktopNotify) {
          appSync.eventsClient?.pause();
        }
      }, HIDDEN_SSE_PAUSE_DELAY_MS);
    } else {
      clearTimeout(appSync.hiddenPauseTimer);
      appSync.hiddenPauseTimer = null;
      tickLiveClocks();
      startClockTicker();
      if (appSync.eventsClient?.isPaused()) {
        ui.sseStatus = 'connecting';
        updateSseBadge();
        appSync.eventsClient.resume();
      }
    }
  });

  window.addEventListener('online', () => {
    if (document.visibilityState === 'visible') {
      appSync.eventsClient?.resume();
    }
  });

  window.addEventListener('pagehide', () => {
    persistStateCacheNow();
  });
}

async function init() {
  readVisualViewportMetrics();
  const initialTheme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  applyTheme(initialTheme, false);
  applyLanguage(getLang(), { persist: false, syncUrl: false, rerender: false });
  updateNotifyButtonUi();
  await fetchAndMergeState({ allowCachedBootstrap: true });

  appSync.eventsClient = connectEvents({
    mode: 'delta',
    getSyncParams() {
      return { sinceRev: appSync.rev, bootId: appSync.bootId };
    },
    onOpen() {
      ui.sseStatus = 'connected';
      updateSseBadge();
    },
    onError() {
      ui.sseStatus = 'disconnected';
      updateSseBadge();
    },
    onSync(payload) {
      if (!payload || typeof payload !== 'object') return;
      if (payload.bootId && appSync.bootId && payload.bootId !== appSync.bootId) {
        fetchAndMergeState({ forceFull: true });
        return;
      }
      if (Number.isInteger(payload.rev) && payload.rev !== appSync.rev) {
        fetchAndMergeState();
      }
    },
    onStateDelta(payload) {
      const applied = applyDeltaRecord(payload);
      if (!applied) {
        fetchAndMergeState();
      }
    },
    onState(payload) {
      mergeFullState(payload);
    },
    onTelemetry(payload) {
      if (!payload || typeof payload !== 'object') return;
      let patchedHost = null;
      let prevTel = null;
      let nextTel = null;

      if (payload.host && payload.telemetry) {
        patchedHost = payload.host;
        prevTel = appState.telemetry[patchedHost];
        nextTel = payload.telemetry;
        appState.telemetry = { ...appState.telemetry, [patchedHost]: nextTel };
      } else if (payload.host && ('gpus' in payload || 'reachable' in payload)) {
        patchedHost = payload.host;
        prevTel = appState.telemetry[patchedHost];
        nextTel = payload;
        appState.telemetry = { ...appState.telemetry, [patchedHost]: nextTel };
      } else {
        appState.telemetry = { ...appState.telemetry, ...payload };
      }

      let alertsChanged = false;
      if (Array.isArray(payload.alerts)) {
        const prevAlertSig = JSON.stringify((appState.alerts || []).map((a) => a.id));
        const nextAlertSig = JSON.stringify(payload.alerts.map((a) => a.id));
        alertsChanged = prevAlertSig !== nextAlertSig;
        appState.alerts = payload.alerts;
        processAlertNotifications(appState.alerts);
      }
      if (Array.isArray(payload.handledAlerts)) {
        const prevHandledSig = JSON.stringify((appState.handledAlerts || []).map((a) => a.id));
        const nextHandledSig = JSON.stringify(payload.handledAlerts.map((a) => a.id));
        if (prevHandledSig !== nextHandledSig) alertsChanged = true;
        appState.handledAlerts = payload.handledAlerts;
      }

      const canPatchInPlace =
        Boolean(patchedHost) &&
        !alertsChanged &&
        !ui.drawerPaneKey &&
        ui.activeModal !== 'servers';
      if (canPatchInPlace && patchHostTelemetryInPlace(patchedHost, prevTel, nextTel)) {
        return;
      }
      scheduleRender();
    },
    onQueryProgress(payload) {
      if (!payload || typeof payload !== 'object') return;
      const paneKey = payload.paneKey;
      if (!paneKey) return;
      const statusObj =
        (payload.queryStatus && typeof payload.queryStatus === 'object' && payload.queryStatus) ||
        (payload.status && typeof payload.status === 'object' && payload.status) ||
        payload;
      appState.queryStatus = {
        ...appState.queryStatus,
        [paneKey]: statusObj,
      };
      syncQueryAllButtonUi(Date.now());
      scheduleRender();
    },
    onReport(payload) {
      if (!payload || typeof payload !== 'object') return;
      const paneKey = payload.paneKey;
      if (!paneKey) return;
      const envelope = payload.report || payload.envelope || payload;
      appState.reports = {
        ...appState.reports,
        [paneKey]: envelope,
      };
      if (payload.queryStatus) {
        appState.queryStatus = { ...appState.queryStatus, [paneKey]: payload.queryStatus };
      } else {
        appState.queryStatus = {
          ...appState.queryStatus,
          [paneKey]: { state: 'idle', mode: envelope.mode || 'readonly', step: '' },
        };
      }
      if (Array.isArray(payload.alerts)) {
        appState.alerts = payload.alerts;
        processAlertNotifications(appState.alerts);
      }
      if (Array.isArray(payload.handledAlerts)) {
        appState.handledAlerts = payload.handledAlerts;
      }
      const parsed = getReportParsed(envelope);
      if (envelope?.ok === false) {
        showToast(
          t('toast.queryFailed', {
            paneKey,
            error: localizeBackendMessage(envelope.error, 'status.parseFailed'),
          }),
          'danger',
          5000
        );
      } else if (parsed) {
        triggerFreshReportFlash(paneKey);
        showToast(t('toast.statusUpdated', { name: parsed.task_name || paneKey }), 'ok');
      }
      syncQueryAllButtonUi(Date.now());
      scheduleRender();
    },
    onAlert(payload) {
      if (!payload) return;
      if (Array.isArray(payload)) {
        appState.alerts = payload;
      } else if (Array.isArray(payload.alerts)) {
        appState.alerts = payload.alerts;
        if (Array.isArray(payload.handledAlerts)) {
          appState.handledAlerts = payload.handledAlerts;
        }
      } else if (payload.type) {
        const next = (appState.alerts || []).filter((a) => a.id !== payload.id);
        next.push(payload);
        appState.alerts = next;
      }
      processAlertNotifications(appState.alerts);
      scheduleRender();
    },
    onAssistantState(payload) {
      if (!payload || typeof payload !== 'object') return;
      const nextAssistant = payload.assistant || payload;
      appState.assistant = { ...appState.assistant, ...nextAssistant };
      if (nextAssistant.terminalConversationId && !ui.terminalConversationId) {
        ui.terminalConversationId = nextAssistant.terminalConversationId;
      }
      syncAiFabUi();
      if (ui.assistantOpen) refreshAssistantTerminalUi({ preserveInputFocus: true });
    },
    onAssistantEvent(payload) {
      if (!payload || typeof payload !== 'object') return;
      const prevRun = appState.assistant?.running || {};
      appState.assistant = {
        ...appState.assistant,
        running: {
          ...prevRun,
          active: true,
          sessionId: payload.sessionId ?? prevRun.sessionId,
          statusText: payload.statusText ?? prevRun.statusText,
          liveText: payload.liveText ?? prevRun.liveText,
          toolSteps: Array.isArray(payload.toolSteps) ? payload.toolSteps : prevRun.toolSteps || [],
        },
      };
    },
    onAssistantDone(payload) {
      if (!payload || typeof payload !== 'object') return;
      if (payload.assistant) {
        appState.assistant = { ...appState.assistant, ...payload.assistant };
      } else {
        appState.assistant = {
          ...appState.assistant,
          running: { active: false, sessionId: null, statusText: '', liveText: '', toolSteps: [] },
        };
      }
      syncAiFabUi();
      if (ui.assistantOpen) {
        refreshAssistantTerminalUi({ preserveInputFocus: true });
      }
    },
  });

  attachBackgroundVisibilityEfficiency();
  if (document.visibilityState !== 'hidden') {
    startClockTicker();
  }
}

init();
