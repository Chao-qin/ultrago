import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, Drawer, Empty, Input, List, message, Modal, Progress, Space, Tag, Tooltip } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import { browserDownloadHistory, downloadsChanged, type DownloadEntry, type DownloadHistory, type DownloadPreview } from '../lib/downloads';

const status = { in_progress: '下载中', complete: '已完成', interrupted: '失败或取消', submitted: '已交给浏览器' };

export function DownloadCenter() {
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
    } catch {
      setError('无法读取下载记录，请重试。');
    }
  }

  useEffect(() => {
    const notify = () => {
      void notifications.open({ type: 'info', content: <span>已请求下载 <Button size='small' type='link' onClick={() => setOpen(true)}>查看下载</Button></span> });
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
  const entries = history.items.filter((entry) => !query || [entry.name, entry.path, status[entry.state]].some((value) => value?.toLowerCase().includes(query)));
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
    }} size='large' extra={<Button onClick={() => void refresh()}>刷新</Button>}>
      <Space direction='vertical' size='middle' style={{ width: '100%' }}>
        <Input.Search aria-label='搜索下载' placeholder='搜索文件名、路径或状态' allowClear value={search} onChange={(event) => setSearch(event.target.value)} />
        {!window.desktopDownloads && <Alert type='info' showIcon message='浏览器负责保存文件。请从浏览器菜单打开「下载内容」，查看进度和保存位置。' />}
        {history.warning && <Alert type='warning' showIcon message={history.warning} />}
        {error && <Alert type='error' showIcon message={error} />}
        <List dataSource={entries} locale={{ emptyText: <Empty description={query ? '没有匹配的下载' : '暂无下载记录'} /> }}
          renderItem={(entry) => <List.Item key={entry.id}>
            <Space direction='vertical' style={{ width: '100%', overflowWrap: 'anywhere' }}>
              <div><Tag color={entry.state === 'interrupted' ? 'error' : entry.state === 'complete' ? 'success' : 'default'}>{entry.missing ? '文件已移走或删除' : status[entry.state]}</Tag><strong>{entry.name}</strong></div>
              <div>{entry.kind === 'chrome' ? 'Chrome 任务' : entry.kind === 'model' ? '本机模型 · Ollama 管理' : '工作台'} · {new Date(entry.started).toLocaleString()}</div>
              {entry.path && <div>{entry.path}</div>}
              {entry.error && <div>{entry.error}</div>}
              {entry.state === 'in_progress' && entry.total !== undefined && entry.total > 0 &&
                <Progress percent={Math.min(100, Math.round(100 * (entry.received ?? 0) / entry.total))} />}
              <Space wrap>
                {entry.canPreview && <Button size='small' onClick={() => void act('preview', entry)}>预览</Button>}
                {entry.canOpen && <Button size='small' onClick={() => void act('open', entry)}>打开文件</Button>}
                {entry.state === 'complete' && entry.kind !== 'model' && !entry.missing && <Button size='small' onClick={() => void act('reveal', entry)}>在文件夹中显示</Button>}
                {entry.state === 'in_progress' && entry.canCancel && <Button size='small' onClick={() => void act('cancel', entry)}>取消</Button>}
                {(entry.state === 'interrupted' || entry.missing) && entry.canRetry && <Button size='small' onClick={() => void act('retry', entry)}>{entry.kind === 'chrome' ? '继续下载' : '重新下载'}</Button>}
                {entry.kind === 'model' && <Button size='small' onClick={() => void act('modelSettings', entry)}>查看模型设置</Button>}
                {entry.source?.startsWith('#/') && <a href={entry.source} onClick={() => setOpen(false)}>回到来源</a>}
              </Space>
            </Space>
          </List.Item>} />
      </Space>
    </Drawer>
    <Modal title={preview?.name} open={!!preview} footer={null} onCancel={() => setPreview(undefined)}>
      {preview?.image && <img src={preview.image} alt={preview.name} style={{ display: 'block', maxWidth: '100%', margin: 'auto' }} />}
      {preview?.text !== undefined && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview.text}</pre>}
    </Modal>
  </>;
}
