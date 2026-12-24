import { BrowserWindow, ipcMain, nativeImage, screen } from 'electron';
import { fileURLToPath } from 'node:url';

let panel;

export async function showExtensionDrag(folder, iconPath, coordinator, owner) {
  if (panel && !panel.isDestroyed()) {
    panel.show();
    return;
  }
  const area = screen.getDisplayMatching(owner.getBounds()).workArea;
  const guide = new BrowserWindow({
    width: 320, height: 204, x: area.x + 24, y: area.y + Math.round((area.height - 204) / 2),
    show: false, alwaysOnTop: true, resizable: false, minimizable: false,
    maximizable: false, autoHideMenuBar: true, title: 'UltraGo · 安装扩展',
    webPreferences: { sandbox: true, contextIsolation: true, preload: fileURLToPath(new URL('./extension-drag-preload.cjs', import.meta.url)) },
  });
  panel = guide;
  const start = (event) => {
    if (event.sender !== guide.webContents || event.senderFrame !== guide.webContents.mainFrame) return;
    guide.webContents.startDrag({ file: folder, icon: nativeImage.createFromPath(iconPath).resize({ width: 48 }) });
  };
  const close = () => { if (!guide.isDestroyed()) guide.destroy(); };
  const initial = new Set(coordinator.browsers.filter((item) => item.ready).map((item) => item.instanceId));
  const check = () => {
    if (coordinator.browsers.some((item) => item.kind === 'chrome' && item.ready && !initial.has(item.instanceId))) close();
  };
  ipcMain.on('extension:drag', start);
  coordinator.on('change', check);
  owner.once('closed', close);
  guide.webContents.on('will-navigate', (event) => event.preventDefault());
  guide.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  guide.once('closed', () => {
    panel = undefined;
    ipcMain.off('extension:drag', start);
    coordinator.off('change', check);
    owner.off('closed', close);
  });
  try {
    await guide.loadURL(new URL('../ui/extension-drag.html', import.meta.url).href);
    if (!guide.isDestroyed()) guide.showInactive();
  } catch (error) {
    close();
    throw error;
  }
}
