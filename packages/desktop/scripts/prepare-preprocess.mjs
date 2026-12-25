import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';

const desktop = fileURLToPath(new URL('../', import.meta.url));
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const skillSource = join(workspace, '.claude/skills/product-preprocess');
const staging = join(desktop, 'native/preprocess');
const stagedSkill = join(staging, 'skills/product-preprocess');
const stagedReports = join(staging, 'reports');
const reports = [
  'doudian-category-tree',
  'doudian-category-properties',
  'doudian-category-qualification',
];

const skipDirectory = new Set(['__pycache__', 'eval']);
const skipFile = /^(test_.*\.py|.*\.pyc|canonical\.schema\.v2\.draft\.json)$/;

function keep(source) {
  const rel = relative(skillSource, source);
  if (!rel) return true;
  const parts = rel.split(/[\\/]/);
  if (parts.some((part) => skipDirectory.has(part))) return false;
  return !skipFile.test(parts.at(-1));
}

await rm(staging, { recursive: true, force: true });
await mkdir(stagedSkill, { recursive: true });
await mkdir(stagedReports, { recursive: true });
await cp(skillSource, stagedSkill, { recursive: true, force: true, filter: keep });

for (const name of reports) {
  const plain = join(workspace, 'reports', `${name}.json`);
  const compressed = join(workspace, 'reports', `${name}.json.gz`);
  if (existsSync(plain)) {
    await writeFile(join(stagedReports, `${name}.json.gz`), gzipSync(await readFile(plain), { level: 9 }));
  } else if (existsSync(compressed)) {
    await writeFile(join(stagedReports, `${name}.json.gz`), await readFile(compressed));
  } else {
    throw new Error(`缺少类目采集产物 reports/${name}.json(.gz)：先跑 doudian-category-schema 采集 book，或执行 pnpm reports:compress`);
  }
}

process.stdout.write(`预处理脚本与类目数据已准备：${relative(workspace, staging)}\n`);
