import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, Drawer, Empty, Input, message, Modal, Progress, Tooltip, Typography, theme } from 'antd';
import './DownloadCenter.css';
import { CheckCircleFilled, CloseCircleOutlined, DownloadOutlined, EyeOutlined, FolderOpenOutlined, InfoCircleOutlined, LinkOutlined, ReloadOutlined, SearchOutlined, UpOutlined, DownOutlined } from '@ant-design/icons';
import { browserDownloadHistory, downloadsChanged, type DownloadEntry, type DownloadHistory, type DownloadPreview } from '../lib/downloads';

const labels = { in_progress: '下载中', complete: '已完成', interrupted: '下载失败', submitted: '已交给浏览器' };
const sources = { chrome: 'Chrome 任务', model: '本机模型 · Ollama 管理', desktop: '工作台', browser: '浏览器' };
const desktopFilters = ['全部', '下载中', '已完成', '未完成'] as const;
const browserFilters = ['全部', '已提交'] as const;

function stateOf(entry: DownloadEntry) {
  if (entry.missing) return '文件已移走或删除';
  if (entry.state === 'interrupted' && /已取消|USER_CANCELED|cancelled/i.test(entry.error ?? '')) return '已取消';
  return labels[entry.state];
}

function displayName(name: string) {
  const match = /^([a-f0-9]{16})-step-result-[a-f0-9-]{36}-([a-f0-9-]{36})(.*\.json)$/i.exec(name);
  return match ? `步骤结果 · ${match[1].slice(0, 6)}…${match[2].slice(-6)}${match[3]}` : name;
}

function dateLabel(time: number) {
  const date = new Date(time);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return '今天';
  today.setDate(today.getDate() - 1);
  return date.toDateString() === today.toDateString() ? '昨天' : date.toLocaleDateString('zh-CN');
}

export function DownloadCenter() {
  const { token } = theme.useToken();
  const filters = window.desktopDownloads ? desktopFilters : browserFilters;
  const [filter, setFilter] = useState<typeof desktopFilters[number] | typeof browserFilters[number]>('全部');
  const [readError, setReadError] = useState(false);
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(() => params.get('downloads') === '1');
  const [notifications, holder] = message.useMessage();
  const [history, setHistory] = useState<DownloadHistory>({ items: [] });
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<(DownloadPreview & { name: string })>();

  async function refresh() {
    try {
      setHistory(window.desktopDownloads ? await window.desktopDownloads('list') : { items: browserDownloadHistory() });
      setReadError(false);
    } catch {
      setReadError(true);
    }
  }

  useEffect(() => {
    const notify = () => {
      void notifications.open({ type: 'info', content: <span>已请求下载 <Button size='small' type='link' onClick={() => { reset(); setOpen(true); }}>查看下载</Button></span> });
    };
    window.addEventListener(downloadsChanged, notify);
    return () => window.removeEventListener(downloadsChanged, notify);
  }, [notifications]);

  useEffect(() => {
    if (!open) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2_500);
    const handle = () => void refresh();
    window.addEventListener(downloadsChanged, handle);
    return () => { window.clearInterval(timer); window.removeEventListener(downloadsChanged, handle); };
  }, [open]);

  async function act(action: 'open' | 'reveal' | 'preview' | 'cancel' | 'retry' | 'modelSettings', entry: DownloadEntry) {
    if (!window.desktopDownloads) return;
    setError('');
    try {
      if (action === 'preview') setPreview({ name: entry.name, ...await window.desktopDownloads('preview', entry.id) });
      else await window.desktopDownloads(action, entry.id);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请重试。');
    }
  }

  const query = search.trim().toLowerCase();
  const matches = history.items.filter(entry => !query || [entry.name, displayName(entry.name), entry.path, stateOf(entry), sources[entry.kind], entry.error]
    .some(value => value?.toLowerCase().includes(query)));
  const bucket = (item: DownloadEntry) => item.missing ? '未完成' : item.state === 'submitted' ? '已提交' : item.state === 'complete' ? '已完成' : item.state === 'in_progress' ? '下载中' : '未完成';
  const entries = matches.filter(item => filter === '全部' || bucket(item) === filter).sort((a, b) => b.started - a.started);
  function reset() { setSearch(''); setFilter('全部'); }
  return <>
    {holder}
    <Tooltip title='下载与文件'>
      <Button type='text' icon={<DownloadOutlined />} aria-label='下载与文件' onClick={() => { setError(''); setOpen(true); }} />
    </Tooltip>
    <Drawer title='下载与文件' open={open} onClose={() => {
      setOpen(false);
      if (params.has('downloads')) {
        const next = new URLSearchParams(params);
        next.delete('downloads');
        setParams(next, { replace: true });
      }
    }} size={660} styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column' } }}
      extra={<Tooltip title="刷新"><Button type="text" aria-label="刷新" icon={<ReloadOutlined />} onClick={() => void refresh()} /></Tooltip>}>
      <div className="dl-center" style={{ '--dl-line': token.colorBorderSecondary, '--dl-sub': token.colorTextSecondary,
        '--dl-surface': token.colorFillQuaternary, '--dl-accent': token.colorText, '--dl-good': token.colorSuccessText,
        '--dl-bad': token.colorErrorText, '--dl-link': token.colorLink } as React.CSSProperties}>
        <div className="dl-tools">
          <Input aria-label="搜索下载" prefix={<SearchOutlined />} placeholder="搜索文件名、路径或来源" allowClear value={search} onChange={event => setSearch(event.target.value)} />
          <div className="dl-filters" role="group" aria-label="筛选下载">
            {filters.map(f => <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f}
              <span>{f === '全部' ? matches.length : matches.filter(item => bucket(item) === f).length}</span></button>)}
          </div>
        </div>
        {readError && <Alert type="error" showIcon message="无法读取下载记录，请刷新重试。" />}
        {error && <Alert type="error" showIcon message={error} closable onClose={() => setError('')} />}
        <div className="dl-scroll">
          {!entries.length && !readError && <Empty description={query || filter !== '全部' ? '没有符合条件的下载' : '暂无下载记录'}>
            {(query || filter !== '全部') && <Button onClick={reset}>清除筛选</Button>}
          </Empty>}
          {entries.map((entry, index) => {
            const state = stateOf(entry);
            const title = displayName(entry.name);
            const day = dateLabel(entry.started);
            const type = entry.kind === 'model' ? 'AI' : entry.name.match(/\.([a-z0-9]{1,5})$/i)?.[1].toUpperCase() ?? 'FILE';
            const ok = state === '已完成';
            const failed = state === '下载失败' || entry.missing;
            const total = entry.total ?? 0;
            const canShow = ok && entry.kind !== 'model' && entry.kind !== 'browser';
            const source = entry.source?.startsWith('#/') ? entry.source : undefined;
            return <div key={entry.id}>
              {(!index || day !== dateLabel(entries[index - 1].started)) && <h3 className="dl-day">{day}</h3>}
              <article className="dl-entry">
                <svg className="dl-file" width="40" height="46" viewBox="0 0 40 46" aria-hidden="true" data-type={type}>
                  <path d="M8 2h16l12 12v25q0 5-5 5H8q-5 0-5-5V7q0-5 5-5Z" fill="currentColor" opacity=".11"/>
                  <path d="M24 2v8q0 4 4 4h8Z" fill="currentColor" opacity=".35"/>
                  <text x="20" y="32" textAnchor="middle" fill="currentColor" fontSize={type.length > 4 ? 9 : 11} fontWeight="700">{type}</text>
                </svg>
                <div className="dl-body">
                  {entry.path || title !== entry.name || entry.name.length > 20 ? <details>
                    <summary title={entry.name}><strong>{title}</strong><DownOutlined className="dl-down"/><UpOutlined className="dl-up"/></summary>
                    <div className="dl-info">
                      {title !== entry.name && <div>原文件名　<Typography.Text copyable>{entry.name}</Typography.Text></div>}
                      {entry.path && <div>保存位置　<Typography.Text copyable>{entry.path}</Typography.Text></div>}
                      {!entry.path && title === entry.name && <div>文件名　<Typography.Text copyable>{entry.name}</Typography.Text></div>}
                    </div>
                  </details> : <strong className="dl-name">{title}</strong>}
                  <div className="dl-meta">
                    <span style={{ color: ok ? 'var(--dl-good)' : failed ? 'var(--dl-bad)' : undefined }}>
                      {ok ? <CheckCircleFilled /> : failed ? <CloseCircleOutlined /> : null} {state}
                    </span>
                    <span>{sources[entry.kind]}</span>
                    <time>{new Date(entry.started).toLocaleTimeString('zh-CN', {hour12:false})}</time>
                    {source && <a aria-label="回到来源" title="回到来源" href={source} onClick={() => setOpen(false)}><LinkOutlined /> 回到来源</a>}
                  </div>
                  {entry.error && entry.error !== state && <div className="dl-error">{entry.error}</div>}
                  {entry.state === 'in_progress' && total > 0 && <Progress size="small" percent={Math.min(100, Math.round(100 * (entry.received ?? 0) / total))} />}
                </div>
                <div className="dl-actions">
                  {entry.canPreview && <Button type="text" icon={<EyeOutlined />} onClick={() => void act('preview', entry)}>预览</Button>}
                  {entry.canOpen && <Button onClick={() => void act('open', entry)}>打开文件</Button>}
                  {canShow && <Tooltip title="在文件夹中显示"><Button type="text" aria-label="在文件夹中显示" icon={<FolderOpenOutlined />} onClick={() => void act('reveal', entry)} /></Tooltip>}
                  {entry.state === 'in_progress' && entry.canCancel && <Button onClick={() => void act('cancel', entry)}>取消</Button>}
                  {(entry.state === 'interrupted' || entry.missing) && entry.canRetry && <Button icon={<ReloadOutlined />} onClick={() => void act('retry', entry)}>{entry.kind === 'chrome' ? '继续下载' : '重新下载'}</Button>}
                  {entry.kind === 'model' && <Button onClick={() => void act('modelSettings', entry)}>查看模型设置</Button>}
                </div>
              </article>
            </div>;
          })}
        </div>
        {(!window.desktopDownloads || history.warning) && <div className="dl-note" role="status"><InfoCircleOutlined />
          {window.desktopDownloads ? history.warning : '在浏览器的「下载内容」中查看进度和保存位置。'}
          {history.warning && <Button type="link" size="small" onClick={() => void refresh()}>重试</Button>}
        </div>}
      </div>
    </Drawer>
    <Modal title={<span style={{ overflowWrap: 'anywhere' }}>{preview?.name}</span>} open={!!preview} footer={null} onCancel={() => setPreview(undefined)}>
      {preview?.image && <img src={preview.image} alt={preview.name} style={{ display: 'block', maxWidth: '100%', margin: 'auto' }} />}
      {preview?.text !== undefined && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview.text}</pre>}
    </Modal>
  </>;
}
