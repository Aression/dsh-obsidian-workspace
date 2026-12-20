/**
 * Read-only dsh-mnemon presence probe. Keeper never imports or calls mnemon.
 * Workspace Markdown + ledgers remain the source of truth; mnemon is optional.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function readPkg(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (raw && raw.name === 'dsh-mnemon' && typeof raw.version === 'string') {
      return { version: raw.version, path: path.dirname(dir), name: raw.name };
    }
  } catch { /* not a package */ }
  return null;
}

function profileDirs(env) {
  const out = [];
  const add = (p) => { if (p && !out.includes(p)) out.push(p); };
  if (env.DSH_PROFILE_DIR) add(path.resolve(env.DSH_PROFILE_DIR));
  if (env.DSH_HOME && env.DSH_PROFILE) add(path.join(path.resolve(env.DSH_HOME), 'profiles', env.DSH_PROFILE));
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const root = path.join(home, '.dsh', 'profiles');
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* no profiles yet */ }
  names.sort((a, b) => (a === 'desktop' ? -1 : b === 'desktop' ? 1 : a.localeCompare(b)));
  for (const name of names) add(path.join(root, name));
  return out;
}

/**
 * Find dsh-mnemon in the known DSH profile locations. Pure read of package.json.
 * @returns plain JSON status attached to status/health/packet outputs.
 */
export function detectMnemon(config = {}, env = process.env) {
  const packageName = config?.mnemon?.packageName || 'dsh-mnemon';
  const enabled = config?.mnemon?.enabled !== false;
  const matches = [];
  for (const profile of profileDirs(env)) {
    const dir = path.join(profile, 'node_modules', packageName);
    const pkg = readPkg(dir);
    if (pkg) matches.push({ ...pkg, profile: path.basename(profile) });
  }
  const found = matches[0] || null;
  const probe = {
    schema: 'dsh-workspace/mnemon-probe/v1',
    enabled,
    mode: 'optional',
    role: 'optional-memory-layer',
    packageName,
    installed: Boolean(found),
    version: found?.version ?? null,
    profile: found?.profile ?? null,
    checkedAt: new Date().toISOString(),
    note: '只读探测：dsh-mnemon 是可选记忆层，不是本插件依赖，也不是事实源；插件不调用其 API。',
  };
  if (!enabled) probe.note = '配置中 mnemon.enabled=false；仅显示探测结果，不提示 curator 使用。';
  return probe;
}
