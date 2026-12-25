/**
 * One-way, backed-up v0.2 -> v0.3 registry/session migration.
 *
 * Pure module (no DSH imports). The plugin calls ensureMigrated() on load;
 * scripts/migrate.mjs exposes status / dry-run / apply / rollback to humans.
 * Original README, logs, pending queues, task files, bindings and archive
 * index are never rewritten — they are only read (and the index is backed up).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  appendJsonLine, ensureDir, nowIso, readJson, writeJsonAtomic,
} from './util.js';
import { workspacePaths, readPending } from './workspace.js';
import {
  REGISTRY_SCHEMA, REGISTRY_VERSION, listTasks, loadRegistry, normalizeProjectStatus,
  projectPaths, projectView, readBindings,
} from './projects.js';
import {
  ROUTING_SCHEMA, defaultSessionIndex, saveSessionIndex,
} from './sessions.js';

export const MIGRATION_BACKUP_SCHEMA = 'dsh-workspace/migration-backup/v1';
export const MIGRATION_VERSION = 3;

function shortError(error) {
  return String(error?.message ?? error ?? 'unknown error');
}

function isoOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  return validIso(value);
}

function validIso(value) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function dayToIso(value, fallbackMs = null) {
  const s = String(value ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const t = Date.parse(s.length === 10 ? s + 'T00:00:00' : s);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return Number.isFinite(fallbackMs) ? new Date(fallbackMs).toISOString() : null;
}

function mtimeIso(file) {
  try { return new Date(fs.statSync(file).mtimeMs).toISOString(); } catch { return null; }
}

function safeBackupStamp(now) {
  return 'migration-' + now.toISOString().replace(/[-:.]/g, '');
}

function readRawRegistry(paths) {
  if (!fs.existsSync(paths.registryFile)) return { exists: false, raw: null, error: null };
  let text;
  try { text = fs.readFileSync(paths.registryFile, 'utf8'); }
  catch (error) { return { exists: true, raw: null, error: 'registry 读取失败：' + shortError(error) }; }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { exists: true, raw: null, error: 'registry 内容不是对象' };
    return { exists: true, raw, error: null };
  } catch (error) {
    return { exists: true, raw: null, error: 'registry 不是合法 JSON：' + shortError(error) };
  }
}

function detectVersion(raw) {
  if (!raw) return null;
  if (raw.schema === REGISTRY_SCHEMA || Number(raw.version) === REGISTRY_VERSION) return 3;
  if (raw.schema === 'dsh-workspace/registry/v2' || Number(raw.version) === 2) return 2;
  return 'unknown';
}

function discoverProjectDirs(paths) {
  try {
    return fs.readdirSync(paths.projectDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== '模板')
      .map((e) => e.name)
      .filter((name) => fs.existsSync(path.join(paths.projectDir, name, 'README.md')))
      .sort();
  } catch { return []; }
}

function normalizeWorkspaceHint(project) {
  const ids = Array.isArray(project.workspaceIds) ? project.workspaceIds.map(String) : [];
  const paths = Array.isArray(project.paths) ? project.paths.map(String) : [];
  const sw = project.sourceWorkspace && typeof project.sourceWorkspace === 'object' ? project.sourceWorkspace : {};
  if (!ids.length && !paths.length && !sw.id && !sw.path) return null;
  let title = typeof sw.title === 'string' && sw.title ? sw.title : null;
  if (!title && paths[0]) title = path.basename(paths[0]) || null;
  return { id: sw.id ?? ids[0] ?? null, path: sw.path ?? paths[0] ?? null, title };
}

function buildV3Registry(paths, raw, backupDirRel, now) {
  const rawProjects = raw?.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects) ? raw.projects : {};
  const dirs = discoverProjectDirs(paths);
  const keys = new Set([...Object.keys(rawProjects), ...dirs]);
  const projects = {};
  for (const key of [...keys].sort()) {
    const src = rawProjects[key] && typeof rawProjects[key] === 'object' ? rawProjects[key] : {};
    const pp = projectPaths(paths, key);
    const fallbackProject = {
      key,
      title: src.title ?? key,
      status: normalizeProjectStatus(src.status),
      goal: typeof src.goal === 'string' ? src.goal : '',
      next: typeof src.next === 'string' ? src.next : '',
      createdAt: src.createdAt ?? null,
      updatedAt: src.updatedAt ?? null,
      lastActivityAt: src.lastActivityAt ?? null,
    };
    const view = projectView(paths, fallbackProject, { counts: false });
    let fm = {};
    try {
      // Re-read only frontmatter metadata for created/updated; projectView already
      // parses the displayed values (title/status/goal/next).
      const text = fs.readFileSync(pp.projectReadme, 'utf8');
      const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      if (m) {
        for (const line of m[1].split(/\r?\n/)) {
          const kv = /^(created|updated):\s*(.+?)\s*$/.exec(line);
          if (kv) fm[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '');
        }
      }
    } catch { /* no README */ }
    const readmeMtime = mtimeIso(pp.projectReadme);
    const createdAt = validIso(src.createdAt) ?? dayToIso(fm.created, readmeMtime ? Date.parse(readmeMtime) : now.getTime()) ?? nowIso(now);
    const updatedAt = validIso(src.updatedAt) ?? dayToIso(fm.updated, readmeMtime ? Date.parse(readmeMtime) : undefined) ?? createdAt;
    const hint = normalizeWorkspaceHint(src);
    projects[key] = {
      key,
      title: view.title,
      goal: view.goal,
      next: view.next || '待确认',
      status: view.status,
      createdAt,
      updatedAt,
      lastActivityAt: validIso(src.lastActivityAt) ?? updatedAt,
      createdBy: 'migration',
      legacy: true,
      sourceWorkspace: hint,
      workspaceIds: Array.isArray(src.workspaceIds) ? src.workspaceIds.map(String) : (hint?.id ? [String(hint.id)] : []),
      paths: Array.isArray(src.paths) ? src.paths.map(String) : (hint?.path ? [String(hint.path)] : []),
      route: { method: 'migrated', at: nowIso(now), reason: 'v0.2 workspace 派生项目 1:1 迁移' },
      archive: src.archive ?? null,
      archivedAt: src.archivedAt ?? null,
      archivePath: src.archivePath ?? null,
    };
  }
  return {
    schema: REGISTRY_SCHEMA,
    version: REGISTRY_VERSION,
    updatedAt: nowIso(now),
    migration: {
      fromVersion: 2,
      toVersion: 3,
      migratedAt: nowIso(now),
      backupDir: backupDirRel,
      source: 'v0.2',
    },
    projects,
  };
}

/** Recover session -> project only where the v0.2 ledgers point to exactly one project. */
function recoverSessions(paths, projectKeys, now) {
  const bySession = new Map();
  const add = (sessionId, projectKey, source, at, turn = null) => {
    if (typeof sessionId !== 'string' || !sessionId || !projectKey) return;
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push({ projectKey, source, at: isoOrNull(at), turn });
  };
  for (const key of projectKeys) {
    const pp = projectPaths(paths, key);
    for (const item of readPending(pp)) {
      add(item.sessionId, key, 'pending', item.at ?? item.atMs, Number.isInteger(item.turn) ? item.turn : null);
    }
    const state = readJson(pp.stateFile, null);
    if (state && typeof state === 'object') {
      add(state.lastActivitySessionId, key, 'state', state.lastActivityAt ?? null);
    }
    for (const task of listTasks(paths, key)) {
      if (task.lastSession) add(task.lastSession, key, 'task', task.updated || task.updatedMs, null);
      for (const sid of task.sessionRefs ?? []) add(sid, key, 'task-ref', task.updated || task.updatedMs, null);
    }
  }
  for (const b of readBindings(paths)) {
    if (projectKeys.includes(b.projectKey)) add(b.sessionId, b.projectKey, 'task-binding', b.at, Number.isInteger(b.turn) ? b.turn : null);
  }
  const index = defaultSessionIndex(now);
  const routing = [];
  const conflicts = [];
  const recovered = [];
  const iso = nowIso(now);
  for (const [sessionId, votes] of [...bySession.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sources = [...new Set(votes.map((v) => v.source))].sort();
    const projectKeysVoted = [...new Set(votes.map((v) => v.projectKey))].sort();
    if (projectKeysVoted.length !== 1) {
      conflicts.push({ sessionId, projects: projectKeysVoted, sources });
      continue;
    }
    const projectKey = projectKeysVoted[0];
    const times = votes.map((v) => v.at).filter(Boolean).sort();
    const firstSeenAt = times[0] ?? iso;
    const lastActivityAt = times[times.length - 1] ?? iso;
    const turns = new Set(votes.filter((v) => Number.isInteger(v.turn)).map((v) => v.turn));
    index.sessions[sessionId] = {
      sessionId,
      activeProjectKey: projectKey,
      firstSeenAt,
      startedAt: firstSeenAt,
      lastActivityAt,
      turnCount: turns.size,
      status: 'open',
      routing: {
        method: 'migrated',
        at: iso,
        reason: 'v0.2 账本恢复（唯一一致来源：' + sources.join(', ') + '）',
        userConfirmed: false,
      },
      archive: { state: 'none', requestId: null, runId: null, archivePath: null, at: null, error: null, autoAttempts: 0 },
      crossProject: false,
      workspace: null,
    };
    const reason = 'v0.2 账本恢复（来源：' + sources.join(', ') + '）';
    routing.push({
      schema: ROUTING_SCHEMA,
      id: 'route-migrated-' + sessionId.slice(0, 8) + '-' + String(recovered.length + 1),
      at: iso,
      sessionId,
      fromProjectKey: null,
      toProjectKey: projectKey,
      method: 'migrated',
      reason,
      userConfirmed: false,
      evidence: { sources, projectKeys: [projectKey] },
    });
    recovered.push({ sessionId, projectKey, sources, firstSeenAt, lastActivityAt, turnCount: turns.size });
  }
  return { index, routing, conflicts, recovered };
}

function walkFiles(dir, options = {}) {
  const out = [];
  const skipTop = new Set(options.skipTop ?? []);
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (options.top && skipTop.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, { ...options, top: false }));
    } else if (entry.isFile()) out.push(full);
  }
  return out;
}

function backupRelative(backupDir, rel) {
  return path.join(backupDir, ...rel.split('/'));
}

function createMigrationBackup(paths, backupDir, now) {
  const files = [];
  const skipTop = new Set(['backups', 'quarantine', 'runs', 'lock.json']);
  for (const abs of walkFiles(paths.stateDir, { top: true, skipTop })) {
    const rel = '.dsh-workspace/' + path.relative(paths.stateDir, abs).replace(/\\/g, '/');
    const dst = backupRelative(backupDir, rel);
    ensureDir(path.dirname(dst));
    fs.copyFileSync(abs, dst);
    files.push(rel);
  }
  if (fs.existsSync(paths.archiveIndex)) {
    const rel = '归档/索引.md';
    const dst = backupRelative(backupDir, rel);
    ensureDir(path.dirname(dst));
    fs.copyFileSync(paths.archiveIndex, dst);
    files.push(rel);
  }
  const existsBefore = (rel) => files.includes(rel);
  const createdFiles = ['.dsh-workspace/registry.json', '.dsh-workspace/sessions.json', '.dsh-workspace/routing.jsonl']
    .filter((rel) => !existsBefore(rel));
  const manifest = {
    schema: MIGRATION_BACKUP_SCHEMA,
    fromVersion: 2,
    toVersion: 3,
    migratedAt: nowIso(now),
    files,
    createdFiles,
  };
  writeJsonAtomic(path.join(backupDir, 'manifest.json'), manifest);
  return { manifest, files, createdFiles };
}

function backupName(paths, now) {
  const base = safeBackupStamp(now);
  let name = base;
  let n = 2;
  while (fs.existsSync(path.join(paths.backupsDir, name))) { name = base + '-' + n; n += 1; }
  return name;
}

function resolveBackup(paths, backup) {
  const backupsRoot = path.resolve(paths.backupsDir);
  let dir;
  if (backup) {
    dir = path.resolve(paths.root, backup);
    if (!fs.existsSync(dir)) {
      const underBackups = path.resolve(paths.backupsDir, backup);
      if (fs.existsSync(underBackups)) dir = underBackups;
    }
  } else {
    let names = [];
    try {
      names = fs.readdirSync(paths.backupsDir).filter((n) => n.startsWith('migration-')).sort().reverse();
    } catch { return { ok: false, error: '找不到迁移备份目录：' + paths.backupsDir }; }
    for (const name of names) {
      const candidate = path.join(paths.backupsDir, name);
      if (fs.existsSync(path.join(candidate, 'manifest.json'))) { dir = candidate; break; }
    }
  }
  if (!dir) return { ok: false, error: '找不到带 manifest.json 的迁移备份。' };
  const rel = path.relative(backupsRoot, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: '拒绝：备份目录不在 .dsh-workspace/backups 下。' };
  const manifest = readJson(path.join(dir, 'manifest.json'), null);
  if (!manifest || manifest.schema !== MIGRATION_BACKUP_SCHEMA || !Array.isArray(manifest.files)) {
    return { ok: false, error: '迁移备份 manifest 无效：' + dir };
  }
  return { ok: true, dir, manifest };
}

/**
 * Restore every file in the migration backup and remove new v0.3 ledgers that
 * did not exist before migration. Original README/log/task/pending files were
 * not changed by migration; files created after migration are not in this
 * backup and are intentionally left untouched.
 */
export function rollbackMigration(pathsOrRoot, options = {}) {
  const paths = typeof pathsOrRoot === 'string' ? workspacePaths(pathsOrRoot) : pathsOrRoot;
  const resolved = resolveBackup(paths, options.backupDir ?? options.backup ?? null);
  if (!resolved.ok) return { ok: false, status: 'rollback-failed', error: resolved.error };
  const { dir, manifest } = resolved;
  const restored = [];
  const removed = [];
  const missing = [];
  for (const rel of manifest.files) {
    const src = backupRelative(dir, rel);
    const dst = path.join(paths.root, ...rel.split('/'));
    if (!fs.existsSync(src)) { missing.push(rel); continue; }
    ensureDir(path.dirname(dst));
    fs.copyFileSync(src, dst);
    restored.push(rel);
  }
  for (const rel of manifest.createdFiles ?? []) {
    const dst = path.join(paths.root, ...rel.split('/'));
    try {
      if (fs.existsSync(dst) && fs.statSync(dst).isFile()) {
        fs.unlinkSync(dst);
        removed.push(rel);
      }
    } catch { /* reported through below if any restored file is missing */ }
  }
  return {
    ok: missing.length === 0,
    status: missing.length === 0 ? 'rolled-back' : 'rollback-incomplete',
    backupDir: path.relative(paths.root, dir).replace(/\\/g, '/'),
    restored,
    removed,
    missing,
  };
}

/**
 * Inspect or perform the v0.2 -> v0.3 migration. Dry-run reads only. Apply
 * creates a backup before touching registry/sessions/routing; on write failure
 * it restores the backup immediately.
 */
export function migrateV2ToV3(pathsOrRoot, options = {}) {
  const paths = typeof pathsOrRoot === 'string' ? workspacePaths(pathsOrRoot) : pathsOrRoot;
  const now = options.now instanceof Date ? options.now : new Date();
  const dryRun = options.dryRun === true;
  const rawInfo = readRawRegistry(paths);
  if (rawInfo.error) {
    return { ok: false, status: 'invalid-registry', error: rawInfo.error, dryRun };
  }
  const beforeVersion = detectVersion(rawInfo.raw);
  if (beforeVersion === 3) {
    return {
      ok: true, status: 'up-to-date', migrated: false, dryRun,
      fromVersion: 3, toVersion: 3, projects: [], sessions: { recovered: [], conflicts: [] },
    };
  }
  if (beforeVersion === 'unknown') {
    return {
      ok: false, status: 'unsupported-registry-version', dryRun,
      error: '不认识的 registry schema/version，未做任何改动：' + String(rawInfo.raw?.schema ?? rawInfo.raw?.version ?? 'unknown'),
    };
  }
  const dirs = discoverProjectDirs(paths);
  if (!rawInfo.exists && dirs.length === 0) {
    return {
      ok: true, status: 'nothing-to-migrate', migrated: false, dryRun,
      fromVersion: null, toVersion: 3, projects: [], sessions: { recovered: [], conflicts: [] },
    };
  }
  const backupRel = '.dsh-workspace/backups/' + backupName(paths, now);
  const backupDir = path.join(paths.root, ...backupRel.split('/'));
  const v3 = buildV3Registry(paths, rawInfo.raw, backupRel, now);
  const recovered = recoverSessions(paths, Object.keys(v3.projects), now);
  const report = {
    ok: true,
    status: dryRun ? 'dry-run' : 'migrated',
    migrated: !dryRun,
    dryRun,
    fromVersion: 2,
    toVersion: 3,
    backupDir: backupRel,
    projects: {
      count: Object.keys(v3.projects).length,
      keys: Object.keys(v3.projects),
      legacy: Object.values(v3.projects).filter((p) => p.legacy).length,
      createdFromDirs: dirs.filter((key) => !rawInfo.raw?.projects?.[key]),
    },
    sessions: {
      recovered: recovered.recovered,
      conflicts: recovered.conflicts,
      routed: recovered.recovered.length,
      unresolved: recovered.conflicts.length,
    },
    preserved: ['项目/<key>/README.md', '项目/<key>/任务/*.md', '记录/日志/**', 'projects/<key>/pending.jsonl', 'bindings.jsonl', '归档/索引.md'],
    files: {
      backup: dryRun ? null : backupRel,
      registry: '.dsh-workspace/registry.json',
      sessions: '.dsh-workspace/sessions.json',
      routing: recovered.routing.length ? '.dsh-workspace/routing.jsonl' : null,
    },
  };
  if (dryRun) {
    report.wouldWrite = {
      registry: '.dsh-workspace/registry.json',
      sessions: '.dsh-workspace/sessions.json',
      routing: recovered.routing.length ? '.dsh-workspace/routing.jsonl' : null,
    };
    report.wouldBackup = ['registry.json (v2)', 'config.json', 'bindings.jsonl', 'runtime.json', 'journal.jsonl', 'projects/**/pending.jsonl', 'projects/**/state.json', '归档/索引.md'];
    return report;
  }

  let backupInfo = null;
  try {
    ensureDir(backupDir);
    backupInfo = createMigrationBackup(paths, backupDir, now);
  } catch (error) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return { ...report, ok: false, status: 'backup-failed', migrated: false, error: '迁移前备份失败，未改动原数据：' + shortError(error) };
  }

  try {
    // Registry first, then session ledger, then append-only routing evidence.
    writeJsonAtomic(paths.registryFile, v3);
    saveSessionIndex(paths, recovered.index, now);
    if (recovered.routing.length) {
      ensureDir(path.dirname(paths.routingFile));
      for (const entry of recovered.routing) appendJsonLine(paths.routingFile, entry);
    }
  } catch (error) {
    const rollback = rollbackMigration(paths, { backupDir: backupDir });
    return {
      ...report,
      ok: false,
      status: 'migration-failed',
      migrated: false,
      error: '迁移写入失败，已尝试自动回滚：' + shortError(error),
      rolledBack: rollback.ok,
      rollback,
      backupDir: backupRel,
    };
  }
  report.files.backup = backupRel;
  report.createdFiles = backupInfo.createdFiles;
  return report;
}

/**
 * Idempotent auto-migration used by the plugin and keeper run. No registry and
 * no project directories means a fresh vault: leave it alone (projects appear
 * only after workspace_session_route create).
 */
export function ensureMigrated(pathsOrRoot, options = {}) {
  return migrateV2ToV3(pathsOrRoot, { ...options, dryRun: false });
}

export function migrationStatus(pathsOrRoot, now = new Date()) {
  const paths = typeof pathsOrRoot === 'string' ? workspacePaths(pathsOrRoot) : pathsOrRoot;
  const rawInfo = readRawRegistry(paths);
  const version = rawInfo.error ? 'invalid' : (detectVersion(rawInfo.raw) ?? 'none');
  const backups = [];
  try {
    for (const name of fs.readdirSync(paths.backupsDir).filter((n) => n.startsWith('migration-')).sort().reverse()) {
      const manifest = readJson(path.join(paths.backupsDir, name, 'manifest.json'), null);
      if (manifest?.schema === MIGRATION_BACKUP_SCHEMA) backups.push({ name, migratedAt: manifest.migratedAt, fromVersion: manifest.fromVersion, toVersion: manifest.toVersion });
    }
  } catch { /* none */ }
  const registry = version === 3 ? loadRegistry(paths) : null;
  return {
    ok: !rawInfo.error && version !== 'unknown' && version !== 'invalid',
    version,
    schema: rawInfo.raw?.schema ?? null,
    migratedAt: registry?.migration?.migratedAt ?? null,
    backupDir: registry?.migration?.backupDir ?? null,
    backups,
  };
}
