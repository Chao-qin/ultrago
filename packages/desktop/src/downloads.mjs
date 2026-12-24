import { randomUUID } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';

const textTypes = new Set(['.txt', '.json', '.jsonl', '.csv', '.tsv', '.log', '.md', '.xml', '.yaml', '.yml']);
const imageTypes = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.gif': 'gif' };
const openTypes = new Set([...textTypes, ...Object.keys(imageTypes), '.pdf', '.xlsx', '.docx', '.zip']);
const maxPreview = 2 * 1024 * 1024;

export function createDownloadHistory({ window, ipcMain, shell, dataDirectory, coordinator, openModels }) {
  const storage = join(dataDirectory, 'downloads.json');
  const entries = new Map();
  const active = new Map();
  let refreshing;
  try {
    for (const entry of JSON.parse(readFileSync(storage, 'utf8'))) {
      if (entry.state === 'in_progress' && entry.kind !== 'chrome') {
        entry.state = 'interrupted';
        entry.error = '客户端退出时下载尚未完成';
      }
      entries.set(entry.id, entry);
    }
  } catch { /* New profile or unreadable history. */ }

  function persist() {
    const recent = [...entries.values()].sort((a, b) => b.started - a.started);
    for (const entry of recent.slice(500)) if (!active.has(entry.id)) entries.delete(entry.id);
    writeFileSync(`${storage}.tmp`, JSON.stringify([...entries.values()]), { mode: 0o600 });
    renameSync(`${storage}.tmp`, storage);
  }

  function recordProgress(entry, item) {
    entry.path = item.getSavePath();
    entry.name = item.getFilename();
    entry.received = item.getReceivedBytes();
    entry.total = item.getTotalBytes();
  }

  function onDownload(_event, item, contents) {
    const origin = coordinator()?.ingress?.origin;
    if (contents !== window.webContents || !origin) return;
    const source = new URL(contents.getURL());
    if (source.origin !== origin) return;
    const entry = { id: randomUUID(), kind: 'desktop', state: 'in_progress', started: Date.now(), source: source.hash || source.pathname };
    try {
      const url = new URL(item.getURL());
      if (url.origin === origin && /^\/api\/(records|uploads)\//.test(url.pathname)) entry.retryPath = url.pathname + url.search;
    } catch { /* Generated data may not have a reusable request URL. */ }
    recordProgress(entry, item);
    entries.set(entry.id, entry);
    active.set(entry.id, item);
    try { persist(); } catch { /* A disk error does not interrupt the download. */ }
    item.on('updated', () => recordProgress(entry, item));
    item.once('done', (_done, state) => {
      active.delete(entry.id);
      recordProgress(entry, item);
      entry.state = state === 'completed' ? 'complete' : 'interrupted';
      if (state !== 'completed') entry.error = state === 'cancelled' ? '已取消' : '下载中断';
      try { persist(); } catch { /* The session can still show the result. */ }
    });
  }

  const downloadSession = window.webContents.session;
  downloadSession.on('will-download', onDownload);

  async function chromeDownloads(body) {
    const controller = coordinator();
    const backend = controller?.supervisor?.endpoints.backend?.internal;
    if (!backend || controller.phase !== 'ready') return null;
    const response = await fetch(`${backend}/internal/browsers/downloads`, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-BCP-Internal-Token': controller.token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) throw new Error('Chrome 下载状态暂不可用，请确认对应浏览器已连接');
    return response.json();
  }

  async function refreshChrome() {
    const profiles = await chromeDownloads();
    if (!profiles) return;
    let changed = false;
    for (const { instanceId, entries: downloads } of profiles) {
      if (!Array.isArray(downloads)) continue;
      for (const item of downloads) {
        const id = `chrome:${instanceId}:${item.id}`;
        const entry = { id, kind: 'chrome', instanceId, browserDownloadId: item.id, canResume: item.canResume, path: item.path, name: basename(item.path) || 'Chrome 下载',
          state: item.state, started: Date.parse(item.started) || 0, received: item.received, total: item.total, error: item.error,
          source: typeof item.sourceRunId === 'string' ? `#/runs/${encodeURIComponent(item.sourceRunId)}` : undefined };
        if (JSON.stringify(entries.get(id)) !== JSON.stringify(entry)) {
          entries.set(id, entry);
          changed = true;
        }
      }
    }
    if (changed) persist();
    return profiles.some((profile) => profile.entries === null) ? '部分 Chrome 下载状态暂不可用' : undefined;
  }

  async function fileInfo(entry) {
    if (entry?.state !== 'complete' || !entry.path || !isAbsolute(entry.path)) return null;
    const info = await lstat(entry.path).catch(() => null);
    return info?.isFile() ? info : null;
  }

  const refresh = () => {
    refreshing ??= refreshChrome().catch(() => 'Chrome 下载状态暂不可用').finally(() => { refreshing = undefined; });
    return refreshing;
  };
  const timer = setInterval(() => void refresh(), 15_000);
  timer.unref();

  ipcMain.handle('desktop:downloads', async (event, action, id) => {
    const origin = coordinator()?.ingress?.origin;
    if (!origin || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame ||
        new URL(event.senderFrame.url).origin !== origin) throw new Error('操作来源无效');
    if (action === 'list') {
      const warning = await refresh();
      const sorted = [...entries.values()].sort((a, b) => b.started - a.started);
      const items = await Promise.all(sorted.map(async ({ path, retryPath, ...entry }) => {
        const extension = extname(path ?? '').toLowerCase();
        const info = await fileInfo({ ...entry, path });
        return { ...entry, path, missing: entry.state === 'complete' && entry.kind !== 'model' && !info, canRetry: !!retryPath || !!entry.canResume, canCancel: active.has(entry.id) || entry.kind === 'chrome' && entry.state === 'in_progress',
          canOpen: !!info && openTypes.has(extension), canPreview: !!info && info.size <= maxPreview && (textTypes.has(extension) || !!imageTypes[extension]) };
      }));
      return { items, warning };
    }
    const entry = entries.get(id);
    if (!entry) throw new Error('下载记录已不存在');
    if (action === 'modelSettings' && entry.kind === 'model') { await openModels(); return; }
    if (entry.kind === 'chrome' && (action === 'cancel' || action === 'retry')) {
      const result = await chromeDownloads({ instanceId: entry.instanceId, id: entry.browserDownloadId, action });
      if (!result?.ok) throw new Error('Chrome 无法执行此操作，请确认浏览器已连接且下载仍可操作');
      if (refreshing) await refreshing;
      await refresh();
      return;
    }
    if (action === 'cancel' && active.has(id)) { active.get(id).cancel(); return; }
    if (action === 'retry' && entry.retryPath) {
      window.webContents.downloadURL(new URL(entry.retryPath, origin).href);
      return;
    }
    const info = await fileInfo(entry);
    if (!info) throw new Error('文件不存在或尚未下载完成');
    const extension = extname(entry.path).toLowerCase();
    if (action === 'reveal') { shell.showItemInFolder(entry.path); return; }
    if (action === 'open' && openTypes.has(extension)) {
      const error = await shell.openPath(entry.path);
      if (error) throw new Error('系统无法打开该文件，请在文件夹中查看');
      return;
    }
    if (action === 'preview' && info.size <= maxPreview && (textTypes.has(extension) || imageTypes[extension])) {
      const file = await open(entry.path, 'r');
      try {
        const buffer = Buffer.alloc(info.size);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const data = buffer.subarray(0, bytesRead);
        return imageTypes[extension] ? { image: `data:image/${imageTypes[extension]};base64,${data.toString('base64')}` } : { text: data.toString('utf8') };
      } finally { await file.close(); }
    }
    throw new Error('此文件不支持该操作');
  });
  function recordModel(entry) {
    const previous = entries.get(entry.id);
    entries.set(entry.id, entry);
    if (!previous || entry.state !== 'in_progress') {
      try { persist(); } catch { /* Keep the in-memory history available. */ }
    }
  }

  window.once('closed', () => {
    clearInterval(timer);
    downloadSession.removeListener('will-download', onDownload);
    ipcMain.removeHandler('desktop:downloads');
  });
  return { recordModel };
}
