const { contextBridge, ipcRenderer, webFrame } = require('electron');

// The traffic lights keep their native size under page zoom, so the titlebar's
// clearance for them (--noa-titlebar-inset) must not shrink when zoomed out.
// Zooming changes the CSS viewport, which fires resize.
const syncZoomFactor = () => {
  document.documentElement.style.setProperty('--noa-zoom-factor', String(webFrame.getZoomFactor()));
};
window.addEventListener('DOMContentLoaded', syncZoomFactor);
window.addEventListener('resize', syncZoomFactor);

contextBridge.exposeInMainWorld('noaDesktop', {
  appInfo: {
    getVersion: () => ipcRenderer.invoke('app-info:get-version'),
  },
  appUpdater: {
    checkForUpdates: () => ipcRenderer.invoke('app-updater:check'),
    quitAndInstall: () => ipcRenderer.invoke('app-updater:quit-and-install'),
    openDownloadUrl: (url) => ipcRenderer.invoke('app-updater:open-download-url', url),
    getStatus: () => ipcRenderer.invoke('app-updater:get-status'),
    onStatusChange: (listener) => {
      const handler = (_event, status) => listener(status);
      ipcRenderer.on('app-updater:status', handler);
      return () => ipcRenderer.removeListener('app-updater:status', handler);
    },
  },
  appearance: {
    setSidebarTranslucency: (enabled, fallbackColor, themeSource) => (
      ipcRenderer.invoke('window:set-sidebar-translucency', enabled, fallbackColor, themeSource)
    ),
  },
  zoom: {
    get: () => ipcRenderer.invoke('zoom:get'),
    set: (percent) => ipcRenderer.invoke('zoom:set', percent),
    onChange: (listener) => {
      const handler = () => listener();
      ipcRenderer.on('zoom:changed', handler);
      return () => ipcRenderer.removeListener('zoom:changed', handler);
    },
  },
  capture: {
    capturePage: () => ipcRenderer.invoke('capture:page'),
    copyImage: (dataUrl) => ipcRenderer.invoke('capture:copy-image', dataUrl),
    saveImage: (dataUrl) => ipcRenderer.invoke('capture:save-image', dataUrl),
    onRequest: (listener) => {
      const handler = () => listener();
      ipcRenderer.on('capture:request', handler);
      return () => ipcRenderer.removeListener('capture:request', handler);
    },
  },
  lifecycle: {
    onBeforeQuit: (listener) => {
      const handler = async () => {
        try {
          await listener();
          ipcRenderer.send('app:save-complete', true);
        } catch {
          ipcRenderer.send('app:save-complete', false);
        }
      };
      ipcRenderer.on('app:before-quit', handler);
      ipcRenderer.send('app:save-ready');
      return () => ipcRenderer.removeListener('app:before-quit', handler);
    },
  },
});
