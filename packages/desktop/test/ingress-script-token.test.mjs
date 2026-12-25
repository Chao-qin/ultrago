import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createIngress } from '../src/ingress.mjs';

async function fixture() {
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
  });
  await new Promise((done) => upstream.listen(0, '127.0.0.1', done));
  const endpoint = `http://127.0.0.1:${upstream.address().port}`;
  const ingress = await createIngress({
    token: 'desktop-token', nativeToken: 'native-token', scriptToken: 'script-token',
    resolve: () => endpoint, discover: () => ({}), sample: '',
  });
  return { seen, upstream, ingress };
}

test('the script token opens only schema lookup, image upload and the LLM v1 surface', async (t) => {
  const { seen, upstream, ingress } = await fixture();
  t.after(async () => { await ingress.close(); await new Promise((done) => upstream.close(done)); });
  const request = (path, init = {}) => fetch(`${ingress.origin}${path}`, {
    ...init, headers: { Authorization: 'Bearer script-token', ...(init.headers || {}) },
  });
  assert.equal((await request('/api/schemas/by-name/canonical-product')).status, 200);
  assert.equal((await request('/api/files/upload?filename=a.jpg&subDir=products', { method: 'POST', body: 'x' })).status, 200);
  assert.equal((await request('/__bcp/llm/v1/models')).status, 200);
  assert.equal((await request('/__bcp/llm/v1/chat/completions', { method: 'POST', body: '{}' })).status, 200);
  assert.equal(seen.length, 4);
  assert.ok(seen.every((entry) => entry.authorization === 'Bearer desktop-token'), '上游只看到桌面端主令牌');
  assert.deepEqual(seen.map((entry) => entry.url), [
    '/api/schemas/by-name/canonical-product', '/api/files/upload?filename=a.jpg&subDir=products', '/v1/models', '/v1/chat/completions',
  ]);

  for (const [path, method] of [
    ['/api/flows', 'GET'], ['/api/schema-records', 'GET'], ['/api/schemas', 'POST'],
    ['/api/files/upload-local', 'POST'], ['/api/uploads', 'POST'], ['/__bcp/llm/admin/keys', 'GET'], ['/__bcp/backend/internal/browsers/status', 'GET'],
    ['/__desktop/status', 'GET'], ['/__desktop/mcp', 'GET'],
    ['/api/files/upload?filename=a.jpg', 'POST'],
    ['/api/files/upload?filename=a.jpg&subDir=other', 'POST'],
    ['/api/files/upload?filename=a.jpg&subDir=products&overwrite=true', 'POST'],
    ['/api/files/upload?filename=a.jpg&subDir=products&remoteName=../x.jpg', 'POST'],
    ['/api/files/upload?filename=a.jpg&subDir=products&message=x', 'POST'],
  ]) {
    const response = await request(path, { method, ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(response.status, 401, `${method} ${path} 应被拒绝`);
  }
  assert.equal(seen.length, 4, '被拒绝的请求到不了上游');

  const desktop = await fetch(`${ingress.origin}/api/flows`, { headers: { Authorization: 'Bearer desktop-token' } });
  assert.equal(desktop.status, 200, '桌面端主令牌保持完整权限');
});
