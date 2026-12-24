export interface DownloadEntry {
  id: string;
  name: string;
  kind: 'desktop' | 'chrome' | 'browser' | 'model';
  state: 'in_progress' | 'complete' | 'interrupted' | 'submitted';
  started: number;
  received?: number;
  total?: number;
  source?: string;
  path?: string;
  error?: string;
  missing?: boolean;
  canRetry?: boolean;
  canCancel?: boolean;
  canOpen?: boolean;
  canPreview?: boolean;
}
export interface DownloadHistory {
  items: DownloadEntry[];
  warning?: string;
}
export interface DownloadPreview { text?: string; image?: string }

declare global {
  interface Window {
    desktopDownloads?: {
      (action: 'list'): Promise<DownloadHistory>;
      (action: 'preview', id: string): Promise<DownloadPreview>;
      (action: 'open' | 'reveal' | 'cancel' | 'retry' | 'modelSettings', id: string): Promise<void>;
    };
  }
}

const storageKey = 'ultrago.download-history';
export const downloadsChanged = 'ultrago:downloads-changed';

export function browserDownloadHistory(): DownloadEntry[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(entries) ? entries : [];
  } catch { return []; }
}

export function downloadFile(url: string, name = '') {
  const target = new URL(url, window.location.href);
  if (!['https:', 'http:', 'blob:'].includes(target.protocol)) return;
  if (!window.desktopDownloads) {
    const history = browserDownloadHistory();
    const entry: DownloadEntry = {
      id: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`, name: name || target.pathname.split('/').pop() || '下载文件',
      kind: 'browser', state: 'submitted', started: Date.now(), source: window.location.hash,
    };
    try { localStorage.setItem(storageKey, JSON.stringify([entry, ...history].slice(0, 500))); } catch { /* Browser storage can be disabled. */ }
  }
  const link = document.createElement('a');
  link.href = target.href;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.dispatchEvent(new Event(downloadsChanged));
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  try { downloadFile(url, name); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 1_000); }
}
