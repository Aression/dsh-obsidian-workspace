/**
 * Locate a workspace and read its hidden machine files (.dsh-workspace).
 * A workspace is any directory containing .dsh-workspace/config.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_CONFIG, normalizeConfig, mergeConfig } from './defaults.js';
import { localDay, nowIso, readJson, readJsonLines, writeJsonAtomic } from './util.js';

export const STATE_SCHEMA = 'dsh-workspace/state/v1';

export function workspacePaths(root) {
  const abs = path.resolve(root);
  const stateDir = path.join(abs, '.dsh-workspace');
  return {
    root: abs,
    stateDir,
    configFile: path.join(stateDir, 'config.json'),
    registryFile: path.join(stateDir, 'registry.json'),
    sessionsFile: path.join(stateDir, 'sessions.json'),
    routingFile: path.join(stateDir, 'routing.jsonl'),
    stagingDir: path.join(stateDir, 'staging'),
    bindingsFile: path.join(stateDir, 'bindings.jsonl'),
    runtimeFile: path.join(stateDir, 'runtime.json'),
    archiveRequestsFile: path.join(stateDir, 'archive-requests.json'),
    projectsStateDir: path.join(stateDir, 'projects'),
    stateFile: path.join(stateDir, 'state.json'),
    pendingFile: path.join(stateDir, 'pending.jsonl'),
    healthFile: path.join(stateDir, 'health.json'),
    journalFile: path.join(stateDir, 'journal.jsonl'),
    lockFile: path.join(stateDir, 'lock.json'),
    runsDir: path.join(stateDir, 'runs'),
    backupsDir: path.join(stateDir, 'backups'),
    templatesDir: path.join(stateDir, 'templates'),
    inboxDir: path.join(abs, '记录', '收件箱'),
    logDir: path.join(abs, '记录', '日志'),
    topicDir: path.join(abs, '记录', '主题'),
    attachmentsDir: path.join(abs, '记录', '附件'),
    recordDir: path.join(abs, '记录'),
    projectDir: path.join(abs, '项目'),
    coopDir: path.join(abs, '协作'),
    archiveDir: path.join(abs, '归档'),
    agentsFile: path.join(abs, 'AGENTS.md'),
    skillFile: path.join(abs, '.dsh', 'skills', 'workspace-keeper', 'SKILL.md'),
    archiveIndex: path.join(abs, '归档', '索引.md'),
    projectTemplatesDir: path.join(stateDir, 'templates'),
  };
}

/** Walk up from a file or directory until a workspace marker is found. */
export function findWorkspaceRoot(start) {
  if (typeof start !== 'string' || start.trim() === '') return null;
  let cursor = path.resolve(start);
  try {
    if (fs.statSync(cursor).isFile()) cursor = path.dirname(cursor);
  } catch { /* a non-existent target can still be an ancestor path; trail upward */ }
  for (let depth = 0; depth < 64; depth += 1) {
    const marker = path.join(cursor, '.dsh-workspace', 'config.json');
    try { if (fs.statSync(marker).isFile()) return cursor; } catch { /* keep walking */ }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

/** True when child is root itself or below it (case-insensitive on Windows). */
export function isInsideRoot(root, child) {
  if (typeof root !== 'string' || typeof child !== 'string') return false;
  const rel = path.relative(path.resolve(root), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function loadConfig(paths) {
  let raw = null;
  let readError = null;
  try {
    raw = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
  } catch (error) {
    readError = String(error?.message ?? error);
  }
  const config = normalizeConfig(mergeConfig(DEFAULT_CONFIG, raw ?? {}));
  const warnings = [];
  if (readError) warnings.push('config.json 读取失败，使用默认配置：' + readError);
  if (raw && raw.schema && raw.schema !== 'dsh-workspace/config/v1') warnings.push('未知 config schema：' + raw.schema);
  if (config.enabled !== false) {
    if (config.triggers?.auto === true && config.triggers.maxAutoRunsPerDay <= 0) {
      warnings.push('triggers.maxAutoRunsPerDay=0：curator 自动整理已被每日预算禁用。');
    }
    if (config.archive?.autoSessionArchive !== false) {
      if (config.archive.maxAutoRunsPerDay <= 0) {
        warnings.push('archive.maxAutoRunsPerDay=0：过期会话自动归档已被每日预算禁用。');
      }
      if (config.archive.autoAttemptsPerSession <= 0) {
        warnings.push('archive.autoAttemptsPerSession=0：过期会话自动归档不会启动。');
      }
      if (config.archive.sessionStaleDays <= 0) {
        warnings.push('archive.sessionStaleDays=0：会话可能被立即视为过期（仍需同项目后续会话）。');
      }
    }
  }
  return { config, raw, warnings, readError };
}

export function defaultState(now = new Date()) {
  const iso = nowIso(now);
  return {
    schema: STATE_SCHEMA,
    version: 1,
    createdAt: iso,
    updatedAt: iso,
    triggers: {
      lastRunAt: null,
      lastAutoRunAt: null,
      lastAutoAttemptAt: null,
      autoRunsDay: localDay(now),
      autoRunsToday: 0,
    },
    lastRun: null,
    lastError: null,
    totals: { turnsCaptured: 0, runsCompleted: 0, runsFailed: 0, pendingProcessed: 0 },
  };
}

/** Read state.json, repairing its skeleton in memory when absent. Never writes. */
export function loadState(paths, now = new Date()) {
  const fallback = defaultState(now);
  const state = readJson(paths.stateFile, null);
  if (!state || typeof state !== 'object') return fallback;
  const merged = { ...fallback, ...state };
  merged.triggers = { ...fallback.triggers, ...(state.triggers ?? {}) };
  merged.totals = { ...fallback.totals, ...(state.totals ?? {}) };
  merged.schema = STATE_SCHEMA;
  return merged;
}

export function saveState(paths, state, now = new Date()) {
  state.updatedAt = nowIso(now);
  writeJsonAtomic(paths.stateFile, state);
}

/**
 * Pending items are the durable inbox for the curator. They are append-only
 * until a successful run consumes exactly the ids it was handed.
 */
export function readPending(paths) {
  return readJsonLines(paths.pendingFile).filter(
    (item) => item && typeof item === 'object' && typeof item.id === 'string',
  );
}

export function pendingSummary(items, nowMs) {
  if (!items.length) return { count: 0, turns: 0, firstAt: null, lastAt: null, oldestMinutes: 0 };
  let oldest = Infinity;
  let newest = -Infinity;
  let firstAt = null;
  let lastAt = null;
  const sessions = new Set();
  for (const item of items) {
    const t = Number(item.atMs ?? Date.parse(item.at ?? ''));
    if (Number.isFinite(t)) {
      if (t < oldest) { oldest = t; firstAt = item.at ?? null; }
      if (t > newest) { newest = t; lastAt = item.at ?? null; }
    }
    if (item.sessionId) sessions.add(item.sessionId);
  }
  return {
    count: items.length,
    turns: sessions.size,
    sessions: sessions.size,
    firstAt,
    lastAt,
    oldestMinutes: oldest === Infinity ? 0 : Math.max(0, Math.floor((nowMs - oldest) / 60000)),
  };
}

/** Atomically keep only pending items not listed in consumeIds. */
export function consumePending(paths, consumeIds) {
  const ids = new Set(consumeIds);
  const all = readPending(paths);
  const keep = all.filter((item) => !ids.has(item.id));
  const body = keep.map((item) => JSON.stringify(item)).join('\n') + (keep.length ? '\n' : '');
  const tmp = paths.pendingFile + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, body, 'utf8');
  fs.renameSync(tmp, paths.pendingFile);
  return { before: all.length, after: keep.length, consumed: all.length - keep.length };
}

export function appendJournal(paths, entry) {
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.appendFileSync(paths.journalFile, JSON.stringify(entry) + '\n', 'utf8');
}

/** Exclude machine-readable configuration and metadata from content scans. */
export function isContentMarkdown(file) {
  const base = path.basename(file).toLowerCase();
  if (!base.endsWith('.md')) return false;
  if (base === 'readme.md' || base === '索引.md' || base === 'index.md') return false;
  if (base.startsWith('_') || base.startsWith('.')) return false;
  return true;
}

export function defaultHome() {
  try { return os.homedir(); } catch { return ''; }
}
