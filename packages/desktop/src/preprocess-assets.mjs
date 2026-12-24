import { access, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const CATEGORY_FILES = [
  'doudian-category-tree',
  'doudian-category-properties',
  'doudian-category-qualification',
];

async function exists(file) {
  try { await access(file, constants.F_OK); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function keepScriptFile(source) {
  const normalized = source.split(/[\\/]/);
  if (normalized.includes('__pycache__') || normalized.includes('eval')) return false;
  const name = normalized.at(-1) || '';
  return !/^(test_.*\.py|.*\.pyc|canonical\.schema\.v2\.draft\.json)$/.test(name);
}

/** Installs the bundled preprocessing skill and category catalogues under the user data directory.
 *  Flow scripts resolve `.claude/skills/product-preprocess/...` against BCP_DATA_ROOT, and the Python
 *  modules derive their repository root from that same layout. User-collected category data is never replaced. */
export async function installPreprocessAssets(paths, userData) {
  if (!paths?.skills || !paths?.preprocessData) return;
  const sourceSkill = join(paths.skills, 'product-preprocess');
  if (!(await exists(sourceSkill))) return;
  const destinationSkill = join(userData, '.claude/skills/product-preprocess');
  await mkdir(destinationSkill, { recursive: true });
  await cp(sourceSkill, destinationSkill, { recursive: true, force: true, filter: keepScriptFile });

  const reports = join(userData, 'reports');
  await mkdir(reports, { recursive: true });
  for (const name of CATEGORY_FILES) {
    const plainTarget = join(reports, `${name}.json`);
    const gzTarget = join(reports, `${name}.json.gz`);
    if (await exists(plainTarget) || await exists(gzTarget)) continue;
    const sourcePlain = join(paths.preprocessData, `${name}.json`);
    const sourceGz = join(paths.preprocessData, `${name}.json.gz`);
    if (await exists(sourcePlain)) {
      await writeFile(gzTarget, gzipSync(await readFile(sourcePlain), { level: 9 }));
    } else if (await exists(sourceGz)) {
      await writeFile(gzTarget, await readFile(sourceGz));
    }
  }
}
