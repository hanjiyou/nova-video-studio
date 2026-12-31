'use strict';
/**
 * Test-only Electron main bootstrap for source-mode Playwright E2E runs.
 * Loaded BEFORE desktop/main.cjs without modifying any production file.
 * Enforces strict loopback-only network containment (specific allowed ports + redirect guard),
 * default silent hidden window, isolated static frontend dir, fast poll interval,
 * and controlled dialog stubs.
 */
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { createNetworkGuard } = require('./network-guard.cjs');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');
const LOG_FILE = process.env.NOVA_E2E_CONTROL_LOG_FILE || '';
const DIALOG_QUEUE_FILE = process.env.NOVA_E2E_DIALOG_QUEUE_FILE || '';
const STATIC_DIR = process.env.NOVA_E2E_STATIC_DIR ? path.resolve(process.env.NOVA_E2E_STATIC_DIR) : '';
const SHOW_WINDOW = String(process.env.NOVA_E2E_SHOW_WINDOW || 'false').toLowerCase() === 'true';

function logSafeEvent(event) {
  if (!LOG_FILE) return;
  try {
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n');
  } catch {
    // Never fail app boot on diagnostic write.
  }
}

const guard = createNetworkGuard({
  opensosenOrigin: process.env.NOVA_E2E_OPENSOSEN_ORIGIN,
  toapisOrigin: process.env.NOVA_E2E_TOAPIS_ORIGIN,
  toapisCdnOrigin: process.env.NOVA_E2E_TOAPIS_CDN_ORIGIN,
  getBackendPort: () => process.env.PORT || null,
  onBlocked: logSafeEvent,
});

// 1. Wrap globalThis.fetch BEFORE desktop/main.cjs installs network policy.
const originalGlobalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = function e2eFetch(input, init) {
  return guard.guardedFetch(originalGlobalFetch, input, init);
};

// 2. Wrap electron.net.fetch, dialog stubs, and default silent hidden BrowserWindow BEFORE desktop/main.cjs loads.
const realElectron = require('electron');
if (realElectron.net && typeof realElectron.net.fetch === 'function') {
  const originalNetFetch = realElectron.net.fetch.bind(realElectron.net);
  realElectron.net.fetch = function e2eElectronNetFetch(input, init) {
    return guard.guardedFetch(originalNetFetch, input, init);
  };
}

if (!SHOW_WINDOW && realElectron.BrowserWindow) {
  const OriginalBrowserWindow = realElectron.BrowserWindow;
  class SilentBrowserWindow extends OriginalBrowserWindow {
    constructor(options = {}) {
      super({
        ...options,
        show: false,
        skipTaskbar: true,
        focusable: false,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          ...(options.webPreferences || {}),
          backgroundThrottling: false,
        },
      });
      logSafeEvent({
        type: 'window_created_silent',
        show: false,
        skipTaskbar: true,
        focusable: false,
        isVisible: this.isVisible(),
      });
    }
    show() {}
    showInactive() {}
    focus() {}
    restore() {}
    flashFrame() {}
  }
  const proxiedElectron = new Proxy(realElectron, {
    get(target, prop) {
      if (prop === 'BrowserWindow') return SilentBrowserWindow;
      return target[prop];
    },
  });
  const originalModuleLoad = Module._load;
  Module._load = function e2eModuleLoad(request, parent, isMain) {
    if (request === 'electron') return proxiedElectron;
    return originalModuleLoad.call(this, request, parent, isMain);
  };
}

function popDialogQueue() {
  if (!DIALOG_QUEUE_FILE || !fs.existsSync(DIALOG_QUEUE_FILE)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(DIALOG_QUEUE_FILE, 'utf8'));
    if (!Array.isArray(raw) || raw.length === 0) return null;
    const next = raw.shift();
    fs.writeFileSync(DIALOG_QUEUE_FILE, JSON.stringify(raw, null, 2));
    return next;
  } catch {
    return null;
  }
}

if (realElectron.dialog) {
  realElectron.dialog.showOpenDialog = async function e2eShowOpenDialog() {
    const next = popDialogQueue();
    logSafeEvent({ type: 'dialog_open_stub', count: Array.isArray(next) ? next.length : 0 });
    if (!Array.isArray(next) || next.length === 0) {
      return { canceled: true, filePaths: [] };
    }
    return { canceled: false, filePaths: next };
  };
  realElectron.dialog.showMessageBox = async function e2eShowMessageBox(winOrOpts, maybeOpts) {
    const opts = maybeOpts || winOrOpts || {};
    logSafeEvent({ type: 'dialog_message_stub', title: String(opts.title || '').slice(0, 64) });
    return { response: typeof opts.cancelId === 'number' ? opts.cancelId : 0, checkboxChecked: false };
  };
  realElectron.dialog.showMessageBoxSync = function e2eShowMessageBoxSync(winOrOpts, maybeOpts) {
    const opts = maybeOpts || winOrOpts || {};
    logSafeEvent({ type: 'dialog_message_sync_stub', title: String(opts.title || '').slice(0, 64) });
    return typeof opts.cancelId === 'number' ? opts.cancelId : 0;
  };
  realElectron.dialog.showErrorBox = function e2eShowErrorBox(title) {
    logSafeEvent({ type: 'dialog_error_stub', title: String(title || '').slice(0, 64) });
  };
}

// 3. Redirect ONLY server.js's exact STATIC_DIR path.join(backendDir, '..', 'frontend', 'out') to isolated build.
if (STATIC_DIR) {
  const originalJoin = path.join.bind(path);
  path.join = function e2ePathJoin(...args) {
    if (
      args.length === 4 &&
      path.resolve(String(args[0])) === BACKEND_DIR &&
      args[1] === '..' &&
      args[2] === 'frontend' &&
      args[3] === 'out'
    ) {
      return STATIC_DIR;
    }
    return originalJoin(...args);
  };
}

// 4. Patch download-worker allowlist for exact mapped synthetic origins (same pattern as desktop-http-runtime.cjs).
if (guard.allowedSyntheticOrigins.length > 0) {
  const workerMod = require(path.join(BACKEND_DIR, 'storage', 'download-worker.js'));
  const downloadErrors = require(path.join(BACKEND_DIR, 'storage', 'download-errors.js'));
  const originalCreateWorker = workerMod.createDownloadWorker;
  workerMod.createDownloadWorker = options =>
    originalCreateWorker({
      ...options,
      checkUrl: async url => {
        if (!guard.allowedSyntheticOrigins.includes(url.origin)) {
          logSafeEvent({ type: 'download_url_blocked', host: url.host });
          throw downloadErrors.failure('DOWNLOAD_FORBIDDEN');
        }
      },
    });
}

// 4b. Wrap desktop/session-policy.cjs in test mode so Chromium renderer subresources are ALSO restricted to own backend origin (plus data/blob/devtools).
const sessionPolicyMod = require(path.join(REPO_ROOT, 'desktop', 'session-policy.cjs'));
const originalCreateSessionPolicy = sessionPolicyMod.createSessionPolicy;
sessionPolicyMod.createSessionPolicy = function e2eCreateSessionPolicy(options) {
  const policy = originalCreateSessionPolicy(options);
  const originalBeforeRequest = policy.beforeRequest.bind(policy);
  const ownOrigin = options?.origin || '';
  policy.beforeRequest = function e2eBeforeRequest(details) {
    const baseDecision = originalBeforeRequest(details);
    if (baseDecision?.cancel) return baseDecision;
    try {
      const parsed = new URL(details.url);
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'devtools:') {
        return baseDecision;
      }
      if (sessionPolicyMod.isBackendTarget(details.url, ownOrigin)) {
        return baseDecision;
      }
      logSafeEvent({
        type: 'renderer_request_blocked',
        resourceType: details.resourceType || 'unknown',
        host: parsed.host || parsed.protocol,
      });
      return { cancel: true };
    } catch {
      return { cancel: true };
    }
  };
  return policy;
};

// 5. Speed up task poll interval in test runs without modifying production defaults.
const pollIntervalMs = Number(process.env.NOVA_E2E_POLL_INTERVAL_MS || 60);
if (Number.isInteger(pollIntervalMs) && pollIntervalMs > 0 && pollIntervalMs <= 5000) {
  const taskServiceMod = require(path.join(BACKEND_DIR, 'tasks', 'service.js'));
  const originalCreateTaskService = taskServiceMod.createTaskService;
  taskServiceMod.createTaskService = options =>
    originalCreateTaskService({
      ...options,
      policy: { ...(options.policy || {}), intervalMs: pollIntervalMs },
    });
}

logSafeEvent({
  type: 'e2e_bootstrap_ready',
  mappedOriginCount: guard.allowedSyntheticOrigins.length,
  hasStaticDir: Boolean(STATIC_DIR),
  silentWindow: !SHOW_WINDOW,
});

// 6. Boot the real unmodified production Electron main entry.
require(path.join(REPO_ROOT, 'desktop', 'main.cjs'));
