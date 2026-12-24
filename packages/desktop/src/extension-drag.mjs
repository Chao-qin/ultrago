import { BrowserWindow, ipcMain, nativeImage, screen } from 'electron';
import { fileURLToPath } from 'node:url';

let panel;

export function closeExtensionDrag() {
  if (panel && !panel.isDestroyed()) panel.destroy();
}

export async function showExtensionDrag(folder, iconPath, coordinator, owner) {
  if (panel && !panel.isDestroyed()) {
    panel.show();
    return;
  }
  const area = screen.getDisplayMatching(owner.getBounds()).workArea;
  const guide = new BrowserWindow({
    width: 336, height: 192, useContentSize: true, x: area.x + 24, y: area.y + Math.round((area.height - 204) / 2),
    show: false, alwaysOnTop: true, resizable: false, minimizable: false,
    maximizable: false, autoHideMenuBar: true, title: 'UltraGo · 安装扩展',
    webPreferences: { sandbox: true, contextIsolation: true, preload: fileURLToPath(new URL('./extension-drag-preload.cjs', import.meta.url)) },
  });
  panel = guide;
  if (process.platform === 'darwin') {
    guide.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  const start = (event) => {
    if (event.sender !== guide.webContents || event.senderFrame !== guide.webContents.mainFrame) return;
    guide.webContents.startDrag({ file: folder, icon: nativeImage.createFromPath(iconPath).resize({ width: 48 }) });
  };
  const close = () => { if (!guide.isDestroyed()) guide.destroy(); };
  const initial = new Set(coordinator.browsers.filter((item) => item.kind === 'chrome' && item.ready).map((item) => item.instanceId));
  const alreadyConnected = coordinator.snapshot?.().browserReady;
  const check = () => {
    const connected = coordinator.browsers.filter((item) => item.kind === 'chrome' && item.ready);
    for (const id of initial) {
      if (!connected.some((item) => item.instanceId === id)) initial.delete(id);
    }
    if (connected.some((item) => !initial.has(item.instanceId)) || (!alreadyConnected && coordinator.snapshot?.().browserReady)) close();
  };
  ipcMain.on('extension:drag', start);
  coordinator.on('change', check);
  owner.once('closed', close);
  owner.once('hide', close);
  owner.webContents.once('did-start-navigation', close);
  guide.webContents.on('will-navigate', (event) => event.preventDefault());
  guide.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  guide.once('closed', () => {
    panel = undefined;
    ipcMain.off('extension:drag', start);
    coordinator.off('change', check);
    owner.off('closed', close);
    owner.off('hide', close);
    if (!owner.isDestroyed()) owner.webContents.off('did-start-navigation', close);
  });
  try {
    await guide.loadURL(new URL('../ui/extension-drag.html', import.meta.url).href);
    if (!guide.isDestroyed()) guide.showInactive();
  } catch (error) {
    close();
    throw error;
  }
}
