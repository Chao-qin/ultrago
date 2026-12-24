import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateRecordData } from '@bcp/shared';
import type { SchemaRecordRow } from './types';
import { snapshotFields, shopProfile } from './shop-profile';

const snapshot = { shopId: '42', shopName: '示例店', status: '正常营业', sourceUrl: 'https://example.org', capturedAt: '2026-12-24T10:00:00Z', serviceMobile: '4000000000' };
const row = { schemaName: 'doudian-shop-profile', schemaVersion: 1, schemaErrors: '[]', data: JSON.stringify(snapshot) } as SchemaRecordRow;

test('a snapshot supplies identity only and never invents a shipping choice', () => {
  const fields = snapshotFields(row)!;
  assert.deepEqual(fields, { profileId: '42', shopName: '示例店', serviceMobile: '4000000000' });
  for (const id of [NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => shopProfile({ ...fields, freightTemplateId: id }));
  const schema = JSON.parse(readFileSync(new URL('../../../../../.claude/skills/product-preprocess/shop-profile.schema.json', import.meta.url), 'utf8'));
  for (const id of [0, 123]) {
    const data = shopProfile({ ...fields, freightTemplateId: id });
    assert.equal(validateRecordData(schema, data).ok, true);
    assert.equal(data.listing.commit, false);
    assert.equal(data.shipping.freightTemplateId, id);
  }
  assert.throws(() => shopProfile({ ...fields, freightTemplateId: 0, serviceMobile: 'TODO-service-phone' }));
});

test('failed or partial captures cannot become store options', () => {
  for (const patch of [{ schemaVersion: 2 }, { data: null }, { data: '{"ok":false}' }, { schemaErrors: '["failed"]' }]) {
    assert.equal(snapshotFields({ ...row, ...patch }), undefined);
  }
});
