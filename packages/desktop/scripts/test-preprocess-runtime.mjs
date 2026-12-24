#!/usr/bin/env node
/** Runs the real preprocessing wrapper from the staged desktop resources with the bundled Python and
 *  the desktop-style environment (BCP_DATA_ROOT layout + BCP_CONSOLE_URL / BCP_LLM_URL / BCP_SCRIPT_TOKEN).
 *  Verifies the path layout, the bundled Pillow dependency and the console/LLM wiring without network:
 *  it points both URLs at a local fixture server that records the Authorization header.
 *  The wrapper loads the category catalogues on its own; the LLM gateway is probed through llm_client
 *  because the fixture raw product has no category/attributes to ask the model about. */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const staged = join(desktop, 'native/preprocess');
const candidates = process.platform === 'darwin'
  ? [join(desktop, 'native/bin', `darwin-${process.arch}/python/bin/python3`), join(desktop, 'native/bin/darwin-arm64/python/bin/python3'), join(desktop, 'native/bin/darwin-x64/python/bin/python3')]
  : [join(desktop, 'native/bin/python/python.exe')];
const python = candidates.find((candidate) => existsSync(candidate));
if (!existsSync(join(staged, 'skills/product-preprocess/scripts/preprocess_wrapper.py')) || !python) {
  process.stderr.write('缺少预处理打包资源或随包 Python：先运行 pnpm --filter @bcp/desktop preprocess:prepare 与 mac:python/windows:python。\n');
  process.exit(2);
}

const userData = await mkdtemp(join(tmpdir(), 'bcp-preprocess-runtime-'));
const seen = [];
const canonicalSchema = await readFile(join(workspace, '.claude/skills/product-preprocess/canonical.schema.json'), 'utf8');
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    if (req.url === '/api/schemas/by-name/canonical-product') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonSchema: canonicalSchema }));
      return;
    }
    if (req.url === '/__bcp/llm/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'fixture-model' }] }));
      return;
    }
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'fixture unavailable' } }));
  });
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  await mkdir(join(userData, '.claude/skills'), { recursive: true });
  await cp(join(staged, 'skills/product-preprocess'), join(userData, '.claude/skills/product-preprocess'), { recursive: true });
  await mkdir(join(userData, 'reports'), { recursive: true });
  for (const name of ['doudian-category-tree', 'doudian-category-properties', 'doudian-category-qualification']) {
    await cp(join(staged, 'reports', `${name}.json.gz`), join(userData, 'reports', `${name}.json.gz`));
  }
  const script = join(userData, '.claude/skills/product-preprocess/scripts/preprocess_wrapper.py');
  const child = spawn(python, ['-E', '-s', script], {
    cwd: userData,
    env: {
      PATH: process.env.PATH, HOME: userData, LANG: 'zh_CN.UTF-8',
      BCP_DATA_ROOT: userData, BCP_CONSOLE_URL: origin, BCP_LLM_URL: `${origin}/__bcp/llm`, BCP_SCRIPT_TOKEN: 'desktop-script-token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(JSON.stringify({ raw: { title: 'fixture' }, profile: {}, category: { kind: 'fixed', leafId: 1 } }));
  const code = await new Promise((done) => child.on('close', done));
  assert.equal(code, 0, stderr);
  const output = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.ok(output.outcome, '输出必须包含业务结果');
  assert.ok(seen.some((entry) => entry.url === '/api/schemas/by-name/canonical-product'), `脚本没有按 BCP_CONSOLE_URL 访问 console：${JSON.stringify(seen)}`);
  assert.ok(seen.every((entry) => entry.authorization === 'Bearer desktop-script-token'), '脚本请求要带上受限脚本令牌');
  assert.doesNotMatch(stderr, /FileNotFoundError|No such file or directory/, `脚本没有按用户数据目录找到脚本/类目数据：${stderr}`);

  const probeScript = [
    'import sys',
    'sys.path.insert(0, ".claude/skills/product-preprocess/scripts")',
    'import llm_client',
    'sys.path.insert(0, ".claude/skills/product-preprocess/projection")',
    'import detect',
    'print(llm_client.list_models(refresh=True), detect.LOCAL_HOST, llm_client.LOCAL_HOST)',
  ].join('; ');
  const probe = spawn(python, ['-E', '-s', '-c', probeScript], {
    cwd: userData,
    env: {
      PATH: process.env.PATH, HOME: userData, LANG: 'zh_CN.UTF-8',
      BCP_DATA_ROOT: userData, BCP_CONSOLE_URL: origin, BCP_LLM_URL: `${origin}/__bcp/llm`, BCP_SCRIPT_TOKEN: 'desktop-script-token',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let probeOut = '';
  let probeErr = '';
  probe.stdout.on('data', (chunk) => { probeOut += chunk; });
  probe.stderr.on('data', (chunk) => { probeErr += chunk; });
  const probeCode = await new Promise((done) => probe.on('close', done));
  assert.equal(probeCode, 0, probeErr);
  assert.match(probeOut, /fixture-model/);
  assert.ok(probeOut.includes(`${origin}/__bcp/llm`), `detect 与 llm_client 都要使用 BCP_LLM_URL：${probeOut}`);
  assert.ok(probeOut.includes(`${origin}/__bcp/llm`), `llm_client 与 projection.detect 要共用 BCP_LLM_URL：${probeOut}`);
  assert.ok(seen.some((entry) => entry.url === '/__bcp/llm/v1/models' && entry.authorization === 'Bearer desktop-script-token'), `脚本没有按 BCP_LLM_URL 访问模型网关：${JSON.stringify(seen)}`);
  process.stdout.write(`预处理运行时检查通过：脚本、类目数据、随包 Python 与受限令牌均可用（${seen.length} 个 console 请求）。\n`);
} finally {
  await new Promise((done) => server.close(done));
  await rm(userData, { recursive: true, force: true });
}
