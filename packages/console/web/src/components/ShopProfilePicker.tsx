import { Alert, Button, Form, Input, InputNumber, Modal, Select, Typography } from 'antd';
import { DatabaseOutlined } from '@ant-design/icons';
import { useState } from 'react';
import { JsonValueInput } from './typed-value-input';
import { getValue } from '../lib/record-editor-model';
import { api } from '../lib/api';
import { parseRecordData, recordVerdict } from '../lib/schema-record-options';
import { shopProfile, snapshotFields, type ShopFields } from '../lib/shop-profile';

type Choice = { id: string; label: string; data?: object; fields?: ReturnType<typeof snapshotFields> };

async function loadChoices(version?: number) {
  const [profiles, snapshots, policies] = await Promise.all(['shop-profile', 'doudian-shop-profile', 'product-preprocess-config'].map(schemaName => api.listSchemaRecords({ schemaName })));
  const choices: Choice[] = [];
  for (const row of profiles) {
    if ((version && row.schemaVersion !== version) || recordVerdict(row) === 'violated') continue;
    const parsed = parseRecordData(row);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue;
    const data = parsed.value as Record<string, unknown>;
    if (typeof data.profileId !== 'string' || /^TODO/i.test(data.profileId)) continue;
    choices.push({ id: row.id, label: `${data.shopName || data.profileId} · ${data.profileId} · ${row.createdAt.slice(0, 10)}`, data });
  }
  // Older installations may only have a shop embedded in a policy.
  for (const row of policies) {
    const parsed = parseRecordData(row);
    if (!parsed.ok || recordVerdict(row) === 'violated') continue;
    const data = getValue(parsed.value, ['shopProfile']);
    const id = getValue(data, ['profileId']);
    const phone = getValue(data, ['listing', 'serviceMobile']);
    if (!data || typeof data !== 'object' || typeof id !== 'string' || typeof phone !== 'string'
      || !id.trim() || !phone.trim() || /^TODO/i.test(id.trim()) || /^TODO/i.test(phone.trim())) continue;
    choices.push({ id: row.id, label: `${getValue(data, ['shopName']) || id} · ${id} · 来自旧策略`, data });
  }
  for (const row of snapshots) {
    const fields = snapshotFields(row);
    if (fields) choices.push({ id: row.id, label: `${fields.shopName} · ${fields.profileId} · ${new Date(row.createdAt).toLocaleString()}`, fields });
  }
  return choices;
}

export function ShopProfilePicker({ fieldPath, version }: { fieldPath: (string | number)[]; version?: number }) {
  const parent = Form.useFormInstance();
  const [form] = Form.useForm<ShopFields & { shipping: 'free' | 'template' }>();
  const [open, setOpen] = useState(false);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [selected, setSelected] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const choice = choices.find(c => c.id === selected);
  const creating = selected === 'manual' || !!choice?.fields;

  async function show() {
    setError('');
    setSelected(undefined);
    setChoices([]);
    setLoading(true);
    setOpen(true);
    try { setChoices(await loadChoices(version)); }
    catch { setError('读取店铺存档失败，请重新打开。'); }
    finally { setLoading(false); }
  }

  async function submit() {
    if (saving) return;
    if (choice?.data) {
      parent.setFieldValue(fieldPath, choice.data);
      setOpen(false);
      return;
    }
    if (!creating) return;
    setSaving(true);
    setError('');
    try {
      const values = await form.validateFields();
      if (values.shipping === 'template' && !(values.freightTemplateId > 0)) throw new Error('请填写大于 0 的运费模板 ID');
      const data = shopProfile({ ...values, freightTemplateId: values.shipping === 'free' ? 0 : values.freightTemplateId });
      await api.createSchemaRecord({ schemaName: 'shop-profile', schemaVersion: 2, data });
      parent.setFieldValue(fieldPath, data);
      setOpen(false);
    } catch (e) {
      if (e instanceof Error) setError(e.message);
    } finally { setSaving(false); }
  }

  return <>
    <Button type="link" size="small" icon={<DatabaseOutlined />} onClick={e => { e.stopPropagation(); void show(); }}>选择店铺</Button>
    <Modal title="店铺发布配置" open={open} destroyOnHidden confirmLoading={saving} okText={creating ? '保存并填入' : '填入配置'}
      okButtonProps={{ disabled: !selected || loading }} onOk={() => void submit()} onCancel={() => { if (!saving) setOpen(false); }}>
      <Form form={form} component={false} layout="vertical" preserve={false} disabled={saving}>
        {error && <Alert type="error" showIcon message={error} />}
        <Form.Item label="店铺" extra={!loading && !choices.length && !error ? '暂无存档。请运行 doudian-shopprofile 采集店铺资料，或手动填写。' : null}>
          <Select aria-label="选择店铺来源" showSearch optionFilterProp="label" placeholder="选择发布配置或采集快照" value={selected} loading={loading} disabled={loading || saving}
            onChange={id => {
              setError('');
              setSelected(id);
              form.resetFields();
              form.setFieldsValue(choices.find(c => c.id === id)?.fields ?? {});
            }}
            options={[
              { label: '已保存的配置', options: choices.filter(c => c.data).map(c => ({ value: c.id, label: c.label })) },
              { label: '采集快照 · 待补全', options: choices.filter(c => c.fields).map(c => ({ value: c.id, label: c.label })) },
              { value: 'manual', label: '手动新建店铺配置' },
            ]} />
        </Form.Item>
        {creating && <>
          <Form.Item name="profileId" label="店铺 ID" rules={[{ required: true, whitespace: true }]}><Input readOnly={!!choice?.fields} /></Form.Item>
          <Form.Item name="shopName" label="店铺名称" rules={[{ required: true, whitespace: true }]}><Input /></Form.Item>
          <Form.Item name="serviceMobile" label="客服电话" rules={[{ required: true, whitespace: true }]}><Input /></Form.Item>
          <Form.Item name="shipping" label="运费" rules={[{ required: true }]}>
            <Select placeholder="请选择运费方式" options={[{ value: 'template', label: '使用运费模板' }, { value: 'free', label: '包邮' }]} />
          </Form.Item>
          <Form.Item noStyle shouldUpdate>{() => form.getFieldValue('shipping') === 'template' &&
            <Form.Item name="freightTemplateId" label="运费模板 ID" rules={[{ required: true }]}>
              <InputNumber min={1} precision={0} style={{ width: '100%' }} />
            </Form.Item>}
          </Form.Item>
          <Typography.Text type="secondary">普通商品，48 小时发货，仅保存草稿。填入后可调整。</Typography.Text>
        </>}
      </Form>
    </Modal>
  </>;
}

export function PublishingInput({ value, onChange, strategy }: {
  value?: unknown; onChange?: (v: unknown) => void; strategy?: boolean;
}) {
  const id = getValue(value, [strategy ? 'configId' : 'profileId']);
  const name = getValue(value, ['shopName']);
  const freight = getValue(value, ['shipping', 'freightTemplateId']);
  const commit = getValue(value, ['listing', 'commit']);
  const selected = typeof id === 'string' && id.trim();
  const summary = strategy
    ? selected || (value ? '自定义策略' : '使用默认策略')
    : selected ? [typeof name === 'string' && name ? name : id,
      freight === 0 ? '包邮' : typeof freight === 'number' ? `运费模板 ${freight}` : '待填写运费',
      commit === true ? '保存并提审' : commit === false ? '仅存草稿' : '待确认发布方式'].join(' · ')
      : '请选择店铺或从采集快照新建';
  return <div>
    <Typography.Text strong={!!selected} type={commit === true ? 'warning' : undefined}>{summary}</Typography.Text>
    <details style={{ marginTop: 6 }}>
      <summary style={{ cursor: 'pointer', color: 'var(--c-ink-2)', fontSize: 12 }}>查看或编辑 JSON</summary>
      <JsonValueInput value={value} onChange={onChange} expected="object" />
    </details>
  </div>;
}
