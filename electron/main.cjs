const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, shell, session } = require('electron');
const fs = require('fs/promises');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const { getReleasePageUrl, installMacUpdate } = require('./macUpdateInstaller.cjs');
const { resolveNavigationPolicy } = require('./navigationGuard.cjs');
const { isPermissionAllowed } = require('./permissionPolicy.cjs');
const { resolveSidebarWindowAppearance } = require('./windowBackground.cjs');
const { installSingleInstanceGuard } = require('./singleInstance.cjs');
const { installCloseGuard } = require('./closeGuard.cjs');
const { ZOOM_STEPS, toPercent, stepZoom } = require('./zoom.cjs');

const isDev = !app.isPackaged;
const isMac = process.platform === 'darwin';
// x centres the close button (14px) on the sidebar icon rail at 22px, so it
// stacks over the compose and folder icons; y centres the buttons in the 44px
// titlebar. Both are at zoom 1; setZoomPercent rescales them.
const TRAFFIC_LIGHT_POSITION = { x: 15, y: 15 };
const TRAFFIC_LIGHT_RADIUS = 7;
// Only this directory is in-app navigable over file: — see navigationGuard.
const BUNDLE_DIR = path.join(__dirname, '..', 'dist');

// Brief delay after scheduling the installer; app.quit still waits for saves.
function parseDelay(envVar, fallback) {
  const raw = Number(process.env[envVar]);
  if (!Number.isFinite(raw) || raw < 100) return fallback;
  return Math.min(raw, 10_000);
}
const MAC_POST_INSTALL_QUIT_DELAY_MS = parseDelay('NOA_MAC_INSTALL_QUIT_DELAY_MS', 400);

let win;
let updateState = { state: 'idle', message: '' };
let latestAvailableVersion = null;
let latestAvailableInfo = null;
let macInstallTask = null;
let downloadTask = null;

const isPrimaryInstance = installSingleInstanceGuard({
  app,
  getWindow: () => win,
  createWindow,
});

function emitUpdateStatus(payload) {
  updateState = payload;
  if (win && !win.isDestroyed()) {
    win.webContents.send('app-updater:status', payload);
  }
}

function classifyUpdaterIssue(message, fallbackReason = 'update-error') {
  const text = String(message || '').toLowerCase();
  if (text.includes('invalid release feed') || text.includes('no published versions')) {
    return 'feed-not-ready';
  }
  if (text.includes('network') || text.includes('timed out') || text.includes('econnreset') || text.includes('enotfound')) {
    return 'network-error';
  }
  if (isMac && (text.includes('signed') || text.includes('verify') || text.includes('code signature') || text.includes('enoent'))) {
    return 'mac-update-unavailable';
  }
  return fallbackReason;
}

const CHECK_TIMEOUT_MS = 30_000;
let checkTimeoutTimer = null;
function clearCheckTimeout() {
  if (checkTimeoutTimer) {
    clearTimeout(checkTimeoutTimer);
    checkTimeoutTimer = null;
  }
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.forceDevUpdateConfig = false;

  autoUpdater.on('checking-for-update', () => {
    emitUpdateStatus({ state: 'checking', message: 'Checking for updates...' });
    // If the network silently drops the request, the updater stays in 'checking' forever;
    // fire a synthetic error so the UI can recover.
    clearCheckTimeout();
    checkTimeoutTimer = setTimeout(() => {
      checkTimeoutTimer = null;
      if (updateState.state !== 'checking') return;
      emitUpdateStatus({
        state: 'error',
        reason: 'network-error',
        message: 'Update check timed out. Please check your connection and retry.',
      });
    }, CHECK_TIMEOUT_MS);
  });

  autoUpdater.on('update-available', (info) => {
    clearCheckTimeout();
    latestAvailableVersion = info?.version || latestAvailableVersion;
    latestAvailableInfo = info || null;
    emitUpdateStatus({
      state: 'available',
      version: info.version,
      message: `New version available: v${info.version}. Click "Download Update".`,
    });
  });

  autoUpdater.on('update-not-available', () => {
    clearCheckTimeout();
    latestAvailableVersion = null;
    latestAvailableInfo = null;
    emitUpdateStatus({ state: 'idle', message: `You're up to date (v${app.getVersion()}).` });
  });

  autoUpdater.on('download-progress', (progress) => {
    emitUpdateStatus({
      state: 'downloading',
      progress: Math.round(progress.percent || 0),
      message: `Downloading... ${Math.round(progress.percent || 0)}%`,
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    emitUpdateStatus({
      state: 'ready',
      version: info.version,
      progress: 100,
      message: `v${info.version} ready to install. Restart to apply.`,
    });
  });

  autoUpdater.on('error', (err) => {
    clearCheckTimeout();
    console.error('[updater] error', err);
    const reason = classifyUpdaterIssue(err?.message, 'update-error');

    emitUpdateStatus({
      state: 'error',
      reason,
      message:
        reason === 'feed-not-ready'
          ? 'Update feed is not ready yet. Please retry in a moment.'
          : reason === 'mac-update-unavailable'
            ? 'Automatic update could not complete on this macOS build. Please retry the download.'
            : 'Could not complete in-app update. Please retry.',
      downloadUrl: reason === 'mac-update-unavailable' ? getReleasePageUrl(updateState.version) : updateState.downloadUrl,
    });
  });
}

function buildMenu() {
  const template = [
    {
      label: 'Noa',
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Check for Updates',
          click: () => { void doCheckForUpdates(); },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    // Same items as the `viewMenu` role, but zoom goes through setZoomPercent so the
    // traffic lights can follow (roles ignore `click`).
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { label: 'Actual Size', accelerator: 'CommandOrControl+0', click: () => setZoomPercent(100) },
        { label: 'Zoom In', accelerator: 'CommandOrControl+Plus', click: () => setZoomPercent(stepZoom(getZoomPercent(), 1)) },
        { label: 'Zoom Out', accelerator: 'CommandOrControl+-', click: () => setZoomPercent(stepZoom(getZoomPercent(), -1)) },
        { type: 'separator' },
        // The renderer hides names first, then calls back into 'capture:page'.
        {
          label: 'Capture Window (Hide Names)',
          accelerator: 'CommandOrControl+Shift+S',
          click: () => { if (win && !win.isDestroyed()) win.webContents.send('capture:request'); },
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Only PNG data URLs from the capture dialog; anything else is refused rather than decoded.
function pngFromDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/png;base64,')) return null;
  const image = nativeImage.createFromDataURL(dataUrl);
  return image.isEmpty() ? null : image;
}

function getZoomPercent() {
  return !win || win.isDestroyed() ? 100 : toPercent(win.webContents.getZoomFactor());
}

function setZoomPercent(percent) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setZoomFactor(percent / 100);
  syncTrafficLights();
  win.webContents.send('zoom:changed');
}

// The traffic lights are native and ignore page zoom, while the titlebar scales
// with it. Scale the buttons' position about the close button's centre so they
// stay on the titlebar's centre line. Chromium remembers zoom per origin across
// windows and restarts, so this also runs on every page load.
function syncTrafficLights() {
  if (!isMac || !win || win.isDestroyed()) return;
  const factor = win.webContents.getZoomFactor();
  const scale = (v) => Math.max(0, Math.round((v + TRAFFIC_LIGHT_RADIUS) * factor - TRAFFIC_LIGHT_RADIUS));
  win.setWindowButtonPosition({ x: scale(TRAFFIC_LIGHT_POSITION.x), y: scale(TRAFFIC_LIGHT_POSITION.y) });
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.icns');
  win = new BrowserWindow({
    width: 1400,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: 'Noa',
    icon: iconPath,
    frame: false,
    // No `transparent`: with it, each Stage Manager switch back to Noa showed
    // ~0.45s of flat, material-less sidebar.
    // Pin the active material so focus changes don't swap to the pale inactive one.
    visualEffectState: 'active',
    hasShadow: true,
    // Light-theme default; the renderer re-syncs it via 'window:set-sidebar-translucency'.
    // macOS paints this at the edges during live resize, so a mismatch with the page shows as ghosting.
    backgroundColor: '#F9F9F7',
    // Shown on first paint, after the theme bootstrap has darkened the page; otherwise the light backdrop flashes on dark launches.
    show: false,
    titleBarStyle: 'hidden',
    trafficLightPosition: isMac ? TRAFFIC_LIGHT_POSITION : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  installCloseGuard({ app, win, ipcMain });

  // frame:false keeps native controls and rounded corners, but can hide the traffic lights on some macOS versions.
  if (typeof win.setWindowButtonVisibility === 'function') {
    win.setWindowButtonVisibility(true);
  }

  // External links open in the system browser, never inside the app shell —
  // a new in-app window would inherit the preload bridge.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (resolveNavigationPolicy(url, { isDev, bundleDir: BUNDLE_DIR }) === 'open-external') {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    const policy = resolveNavigationPolicy(url, { isDev, bundleDir: BUNDLE_DIR });
    if (policy === 'allow') return;
    event.preventDefault();
    if (policy === 'open-external') {
      void shell.openExternal(url);
    }
  });

  // A failed load never emits ready-to-show; show anyway so the window isn't left hidden.
  win.webContents.once('did-fail-load', () => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  });
  win.webContents.on('dom-ready', syncTrafficLights);
  win.once('ready-to-show', () => win.show());

  if (isDev) {
    void win.loadURL('http://127.0.0.1:3000');
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
}

async function doCheckForUpdates() {
  try {
    await autoUpdater.checkForUpdates();
  } catch (error) {
    console.error('[updater] check failed', error);
    emitUpdateStatus({
      state: 'error',
      reason: classifyUpdaterIssue(error?.message, 'check-failed'),
      message: 'Could not check for updates. Please check your connection and retry.',
    });
  }
}

// Grant only the permissions the renderer uses; deny everything else (see permissionPolicy.cjs).
function installPermissionHandlers() {
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => isPermissionAllowed(permission));
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isPermissionAllowed(permission));
  });
}

// Packaged file:// pages get their CSP as a build-time meta tag, since Chromium can't attach
// headers to file resources. This handler is dev-only: HMR needs loopback HTTP/WS and the
// React refresh transform injects inline/eval code.
function installDevCsp() {
  if (app.isPackaged) return;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self' http://127.0.0.1:3000 ws://127.0.0.1:3000",
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ');

    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp],
      },
    });
  });
}

if (isPrimaryInstance) app.whenReady().then(() => {
  installPermissionHandlers();
  installDevCsp();
  setupAutoUpdater();
  buildMenu();
  createWindow();

  ipcMain.handle('app-info:get-version', () => app.getVersion());
  ipcMain.handle('window:set-sidebar-translucency', (_event, enabled, fallbackColor, themeSource) => {
    const allowedThemeSources = new Set(['system', 'light', 'dark']);
    if (!allowedThemeSources.has(themeSource)) return false;
    const resolved = resolveSidebarWindowAppearance(enabled, fallbackColor, isMac);
    if (!resolved || !win || win.isDestroyed()) return false;
    nativeTheme.themeSource = themeSource;
    if (isMac) {
      win.setVibrancy(resolved.vibrancy, { animationDuration: 160 });
    }
    win.setBackgroundColor(resolved.backgroundColor);
    return true;
  });
  ipcMain.handle('zoom:get', () => ({ percent: getZoomPercent(), steps: ZOOM_STEPS }));
  ipcMain.handle('zoom:set', (event, percent) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !ZOOM_STEPS.includes(percent)) return false;
    setZoomPercent(percent);
    return true;
  });
  ipcMain.handle('capture:page', async (event) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return null;
    const image = await win.webContents.capturePage();
    return image.isEmpty() ? null : image.toDataURL();
  });
  ipcMain.handle('capture:copy-image', (event, dataUrl) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
    const image = pngFromDataUrl(dataUrl);
    if (!image) return false;
    clipboard.writeImage(image);
    return true;
  });
  ipcMain.handle('capture:save-image', async (event, dataUrl) => {
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return 'failed';
    const image = pngFromDataUrl(dataUrl);
    if (!image) return 'failed';
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath('desktop'), `Noa Screenshot ${stamp}.png`),
      filters: [{ name: 'PNG Image', extensions: ['png'] }],
    });
    if (canceled || !filePath) return 'canceled';
    await fs.writeFile(filePath, image.toPNG());
    return 'saved';
  });
  ipcMain.handle('app-updater:get-status', () => updateState);
  ipcMain.handle('app-updater:check', async () => {
    await doCheckForUpdates();
    return true;
  });
  ipcMain.handle('app-updater:quit-and-install', async () => {
    if (isDev) {
      return { ok: false, reason: 'dev-mode' };
    }

    if (isMac) {
      if (macInstallTask) {
        return { ok: true, reason: 'in-progress' };
      }

      const targetVersion = latestAvailableVersion || updateState.version || app.getVersion();
      const installInfo = latestAvailableInfo || { version: targetVersion };

      emitUpdateStatus({
        state: 'downloading',
        version: targetVersion,
        message: `Downloading v${targetVersion}...`,
      });

      macInstallTask = installMacUpdate({
        app,
        updateInfo: installInfo,
        onProgress: (percent) => {
          emitUpdateStatus({
            state: 'downloading',
            version: targetVersion,
            progress: percent,
            message: `Downloading... ${percent}%`,
          });
        },
      }).finally(() => {
        macInstallTask = null;
      });

      try {
        const result = await macInstallTask;
        emitUpdateStatus({
          state: 'downloaded',
          version: result.version,
          progress: 100,
          message: result.message,
        });
        setTimeout(() => app.quit(), MAC_POST_INSTALL_QUIT_DELAY_MS);
        return result;
      } catch (error) {
        console.error('[updater] mac install failed', error);
        emitUpdateStatus({
          state: 'error',
          version: targetVersion,
          downloadUrl: getReleasePageUrl(targetVersion),
          message: error?.message
            ? `Automatic update failed: ${error.message}`
            : 'Automatic update failed. Open the release page to try again.',
        });
        return {
          ok: false,
          reason: classifyUpdaterIssue(error?.message, 'download-failed'),
          message: error?.message || 'Unable to download and install the update right now.',
        };
      }
    }

    if (updateState.state === 'ready') {
      autoUpdater.quitAndInstall(false, true);
      return { ok: true };
    }

    if (updateState.state === 'available') {
      if (downloadTask) {
        return { ok: true, reason: 'in-progress' };
      }

      emitUpdateStatus({
        state: 'downloading',
        version: updateState.version,
        message: `Downloading v${updateState.version ?? ''}...`,
      });

      downloadTask = autoUpdater.downloadUpdate().finally(() => {
        downloadTask = null;
      });

      try {
        await downloadTask;
        return { ok: true };
      } catch (error) {
        console.error('[updater] download failed', error);
        emitUpdateStatus({
          state: 'error',
          version: updateState.version,
          downloadUrl: getReleasePageUrl(updateState.version),
          message: 'Download failed. Please retry.',
        });
        return {
          ok: false,
          reason: classifyUpdaterIssue(error?.message, 'download-failed'),
          message: error?.message || 'Unable to download update right now.',
        };
      }
    }

    emitUpdateStatus({
      state: 'error',
      message: 'No update is ready to install.',
    });
    return { ok: false, reason: 'not-ready', message: 'No update is ready to install.' };
  });

  ipcMain.handle('app-updater:open-download-url', async (_event, url) => {
    if (!url || typeof url !== 'string') return false;
    // Only trusted GitHub HTTPS URLs: a compromised renderer must not open arbitrary resources.
    let parsed;
    try { parsed = new URL(url); } catch { return false; }
    if (parsed.protocol !== 'https:') return false;
    const trustedHosts = ['github.com', 'objects.githubusercontent.com', 'releases.githubusercontent.com'];
    if (!trustedHosts.some(h => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) return false;
    await shell.openExternal(url);
    return true;
  });

  if (!isDev) {
    setTimeout(() => { void doCheckForUpdates(); }, 10_000);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

if (isPrimaryInstance) app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
