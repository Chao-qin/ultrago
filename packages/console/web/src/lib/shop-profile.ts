import { getValue } from './record-editor-model';
import type { SchemaRecordRow } from './types';
import { parseRecordData, recordVerdict } from './schema-record-options';

export type ShopFields = { profileId: string; shopName: string; serviceMobile: string; freightTemplateId: number };

export function snapshotFields(row: SchemaRecordRow) {
  if (row.schemaName !== 'doudian-shop-profile' || row.schemaVersion !== 1 || recordVerdict(row) === 'violated') return;
  const parsed = parseRecordData(row);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return;
  const data = parsed.value as Record<string, unknown>;
  const text = (key: string) => typeof data[key] === 'string' ? data[key].trim() : '';
  if (!text('shopId') || !text('shopName') || !text('status') || !text('capturedAt') || !text('sourceUrl')) return;
  return { profileId: text('shopId'), shopName: text('shopName'), serviceMobile: text('serviceMobile') };
}

export function shopProfile(fields: ShopFields) {
  const { freightTemplateId } = fields;
  if (!Number.isSafeInteger(freightTemplateId) || freightTemplateId < 0) throw new Error('请选择包邮或填写有效的运费模板 ID');
  const profileId = fields.profileId.trim();
  const serviceMobile = fields.serviceMobile.trim();
  if (!profileId || !serviceMobile || [profileId, serviceMobile].some(v => /^TODO/i.test(v))) throw new Error('请填写真实店铺 ID 和客服电话');
  return {
    profileId, shopName: fields.shopName.trim(),
    listing: { productType: 0, reduceType: 1, commit: false, serviceMobile, startSaleType: 1, pickupMethod: '0' },
    shipping: { freightTemplateId, presellType: 0, deliveryDelayDay: 2 },
  };
}

export function savedShopLabel(data: unknown) {
  const id = getValue(data, ['profileId']);
  const phone = getValue(data, ['listing', 'serviceMobile']);
  const freight = getValue(data, ['shipping', 'freightTemplateId']);
  const commit = getValue(data, ['listing', 'commit']);
  const name = getValue(data, ['shopName']);
  if ([id, phone].some(v => typeof v !== 'string' || !v.trim() || /^TODO/i.test(v.trim()))
    || typeof freight !== 'number' || !Number.isSafeInteger(freight) || freight < 0 || typeof commit !== 'boolean') return;
  return [typeof name === 'string' && name ? name : null, id, freight === 0 ? '包邮' : `运费模板 ${freight}`,
    commit ? '保存并提审' : '仅存草稿'].filter(Boolean).join(' · ');
}
