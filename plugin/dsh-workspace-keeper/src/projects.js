/**
 * Project identity, project notes, cross-session tasks and task bindings.
 *
 * v0.3: a project is a logical entity independent of any DSH workspace. The
 * workspace/path fields are provenance hints only; session -> project
 * attribution lives in sessions.json + routing.jsonl (src/sessions.js).
 * This module is host-independent (no DSH imports) so keeper tests can run in Node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  appendJsonLine, ensureDir, localDay, nowIso, parseFrontmatter, readJson, readJsonLines,
  toPosix, writeFileAtomic, writeJsonAtomic,
} from './util.js';
import { readPending } from './workspace.js';

export const REGISTRY_SCHEMA = 'dsh-workspace/registry/v3';
export const REGISTRY_VERSION = 3;
export const BINDING_SCHEMA = 'dsh-workspace/binding/v1';
export const RUNTIME_SCHEMA = 'dsh-workspace/runtime/v1';
export const TASK_STATUSES = ['active', 'waiting', 'blocked', 'paused', 'done', 'abandoned'];
export const TASK_CLOSED = new Set(['done', 'abandoned', 'closed', 'completed']);
export const PROJECT_STATUSES = ['active', 'paused', 'done'];

function normPath(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  let s = path.resolve(p);
  try { s = fs.realpathSync.native(s); } catch { /* path may not exist yet */ }
  s = toPosix(s);
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

function isUnder(parent, child) {
  if (!parent || !child) return false;
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function oneLine(value, max = 400) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function yamlString(value, max = 400) {
  return JSON.stringify(oneLine(value, max));
}

function slugFor(value) {
  const s = String(value ?? '').normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return s || 'project';
}

/** Normalize a title for duplicate detection: case, width, whitespace and punctuation are ignored. */
export function titleKey(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function normalizeProjectStatus(value) {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'muted') return 'paused';
  return PROJECT_STATUSES.includes(s) ? s : 'active';
}

export function uniqueProjectKey(registry, title) {
  const slug = slugFor(title);
  for (let i = 0; i < 32; i += 1) {
    const key = slug + '-' + randomBytes(2).toString('hex');
    if (!registry.projects[key]) return key;
  }
  return slug + '-' + randomUUID().slice(0, 8);
}

// ---------------------------------------------------------------------------
// Registry: logical project identity + provenance hints (v3)
// ---------------------------------------------------------------------------

export function loadRegistry(paths) {
  const raw = readJson(paths.registryFile, null);
  const projects = {};
  if (raw && typeof raw === 'object' && raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
    for (const [key, value] of Object.entries(raw.projects)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      projects[key] = { ...value, key };
    }
  }
  const hasRaw = raw !== null && typeof raw === 'object' && !Array.isArray(raw);
  const version = hasRaw ? (Number(raw.version) || (String(raw.schema || '').endsWith('/v3') ? 3 : 2)) : REGISTRY_VERSION;
  return {
    schema: hasRaw && typeof raw.schema === 'string' ? raw.schema : REGISTRY_SCHEMA,
    version,
    updatedAt: hasRaw && typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    migration: hasRaw && raw.migration && typeof raw.migration === 'object' ? raw.migration : null,
    projects,
  };
}

export function saveRegistry(paths, registry, now = new Date()) {
  const out = { schema: REGISTRY_SCHEMA, version: REGISTRY_VERSION, updatedAt: nowIso(now), projects: registry.projects || {} };
  if (registry.migration && typeof registry.migration === 'object') out.migration = registry.migration;
  writeJsonAtomic(paths.registryFile, out);
  return out;
}

export function listProjects(registry) {
  return Object.values(registry?.projects ?? {});
}

export function touchProject(paths, projectKey, now = new Date()) {
  const registry = loadRegistry(paths);
  const project = registry.projects[projectKey];
  if (!project) return null;
  project.lastActivityAt = nowIso(now);
  project.updatedAt = nowIso(now);
  saveRegistry(paths, registry, now);
  return project;
}

/** Resolve a human/tool project reference: key, workspace path, workspace id or title. */
export function findProject(registry, ref) {
  if (typeof ref !== 'string' || !ref.trim()) return null;
  const s = ref.trim();
  if (registry.projects[s]) return registry.projects[s];
  const np = normPath(s);
  return listProjects(registry).find((p) =>
    (Array.isArray(p.workspaceIds) && p.workspaceIds.map(String).includes(s))
    || (Array.isArray(p.paths) && p.paths.some((x) => normPath(x) === np))
    || p.title === s) || null;
}

// ---------------------------------------------------------------------------
// Project-scoped paths & lazy scaffold
// ---------------------------------------------------------------------------

export function projectPaths(base, projectKey) {
  const ledgerDir = path.join(base.projectsStateDir, projectKey);
  return {
    ...base,
    key: projectKey,
    projectKey,
    ledgerDir,
    pendingFile: path.join(ledgerDir, 'pending.jsonl'),
    stateFile: path.join(ledgerDir, 'state.json'),
    healthFile: path.join(ledgerDir, 'health.json'),
    logDir: path.join(base.root, '记录', '日志', projectKey),
    projectWorkDir: path.join(base.projectDir, projectKey),
    tasksDir: path.join(base.projectDir, projectKey, '任务'),
    projectReadme: path.join(base.projectDir, projectKey, 'README.md'),
  };
}

function projectReadmeTemplate(project, day) {
  const title = oneLine(project.title, 120) || project.key;
  const paths = (project.paths || []).map((p) => '  - ' + yamlString(p)).join('\n');
  const goal = oneLine(project.goal ?? '', 500) || '（待补充）';
  const next = oneLine(project.next ?? '', 300) || '待确认';
  const sourceLines = [];
  if (project.sourceWorkspace?.path) sourceLines.push('- 来源工作区（仅提示，不是项目身份）：`' + toPosix(project.sourceWorkspace.path) + '`');
  if (project.route?.reason) sourceLines.push('- 创建理由：' + oneLine(project.route.reason, 500));
  if (project.route?.evidence) sourceLines.push('- 初始用户输入：' + oneLine(project.route.evidence, 1000));
  return [
    '---',
    'type: project',
    'project: ' + project.key,
    'title: ' + yamlString(title),
    'status: ' + normalizeProjectStatus(project.status),
    'created: ' + day,
    'updated: ' + day,
    'goal: ' + yamlString(project.goal ?? '', 500),
    'next: ' + yamlString(next, 300),
    'workspaces:',
    paths || '  []',
    '---',
    '',
    '# ' + title,
    '',
    '> 由 dsh-workspace-keeper 在项目首次路由时创建。项目独立于 DSH workspace；workspaces 只是来源提示，不是归属约束。',
    '',
    '## 目标',
    '',
    goal,
    '',
    '## 当前状态',
    '',
    '（待整理）',
    '',
    '## 下一步',
    '',
    next,
    '',
    '## 任务',
    '',
    '任务文件在 任务/ 目录。跨会话任务用 workspace_task_list / workspace_task_get / workspace_task_bind 操作；这里只保留简短索引。',
    '',
    '## 关键决策',
    '',
    '## 交付物',
    '',
    '## 来源',
    '',
    ...(sourceLines.length ? sourceLines : []),
    ...(sourceLines.length ? [''] : []),
  ].join('\n');
}

/** Create only the project's own directories and its initial README, never overwrite. */
export function ensureProjectScaffold(paths, project, now = new Date()) {
  const pp = projectPaths(paths, project.key);
  for (const dir of [pp.ledgerDir, pp.logDir, pp.tasksDir, path.join(pp.projectWorkDir, '交付物')]) {
    ensureDir(dir);
  }
  let createdReadme = false;
  let readme = null;
  if (!fs.existsSync(pp.projectReadme)) {
    const day = localDay(now);
    writeFileAtomic(pp.projectReadme, projectReadmeTemplate(project, day));
    createdReadme = true;
    readme = pp.projectReadme;
  }
  return { createdReadme, readme };
}

function firstSectionLine(body, heading) {
  const lines = String(body ?? '').split(/\r?\n/);
  const prefix = '## ' + heading;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === prefix) { start = i + 1; break; }
  }
  if (start < 0) return '';
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line || line.startsWith('<!--') || line === '（待补充）' || line === '（待整理）') continue;
    return oneLine(line.replace(/^[-*]\s+/, ''), 300);
  }
  return '';
}

function firstHeading(body) {
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('# ')) return oneLine(line.slice(2), 120);
  }
  return '';
}

/**
 * Read the current project view. README frontmatter/body wins over the cached
 * identity fields in registry; the registry supplies identity and fallbacks.
 */
export function projectView(paths, project, options = {}) {
  const pp = projectPaths(paths, project.key);
  let fm = {};
  let body = '';
  try {
    const parsed = parseFrontmatter(fs.readFileSync(pp.projectReadme, 'utf8'));
    fm = parsed.data;
    body = parsed.body;
  } catch { /* migrated/partial projects may not have a README yet */ }
  const statusRaw = fm.status ?? project.status ?? 'active';
  const status = normalizeProjectStatus(statusRaw);
  const title = oneLine(fm.title || firstHeading(body) || project.title || project.key, 120) || project.key;
  const goal = oneLine(fm.goal || firstSectionLine(body, '目标') || project.goal || '', 500);
  const next = oneLine(fm.next || firstSectionLine(body, '下一步') || project.next || '待确认', 300) || '待确认';
  let openTaskCount = null;
  let pendingCount = null;
  if (options.counts !== false) {
    try { openTaskCount = listTasks(paths, project.key).filter((t) => !TASK_CLOSED.has(t.status)).length; } catch { openTaskCount = 0; }
    try { pendingCount = readPending(pp).length; } catch { pendingCount = 0; }
  }
  return {
    key: project.key,
    title,
    goal,
    next,
    status,
    legacy: project.legacy === true,
    createdBy: project.createdBy ?? (project.legacy ? 'migration' : 'agent-route'),
    createdAt: project.createdAt ?? null,
    updatedAt: typeof fm.updated === 'string' && fm.updated ? fm.updated : (project.updatedAt ?? null),
    lastActivityAt: project.lastActivityAt ?? project.updatedAt ?? project.createdAt ?? null,
    archivedAt: project.archivedAt ?? null,
    archivePath: project.archivePath ?? null,
    archive: project.archive && typeof project.archive === 'object'
      ? project.archive
      : { state: project.archivedAt ? 'archived' : 'none', requestId: null, runId: null, archivePath: project.archivePath ?? null, at: null, error: null },
    workspaceHints: Array.isArray(project.workspaceIds) ? project.workspaceIds.map(String) : [],
    paths: Array.isArray(project.paths) ? project.paths.slice() : [],
    ...(openTaskCount !== null ? { openTaskCount } : {}),
    ...(pendingCount !== null ? { pendingCount } : {}),
  };
}

export function listProjectViews(paths, registry, options = {}) {
  const views = listProjects(registry).map((project) => projectView(paths, project, options));
  views.sort((a, b) => {
    const ta = Date.parse(String(a.lastActivityAt ?? '')) || 0;
    const tb = Date.parse(String(b.lastActivityAt ?? '')) || 0;
    return tb - ta || String(a.key).localeCompare(String(b.key));
  });
  return views;
}

// ---------------------------------------------------------------------------
// Cross-session tasks + bindings
// ---------------------------------------------------------------------------

function taskRel(projectKey, taskId) {
  return '项目/' + projectKey + '/任务/' + taskId + '.md';
}

export function listTasks(paths, projectKey) {
  const dir = path.join(paths.projectDir, projectKey, '任务');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.md') && n.toLowerCase() !== 'readme.md' && !n.startsWith('_') && !n.startsWith('.')); } catch { return []; }
  const out = [];
  for (const name of names) {
    const abs = path.join(dir, name);
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    const fm = parseFrontmatter(text).data;
    if (fm.type && fm.type !== 'task') continue;
    const id = String(fm.id || name.replace(/\.md$/i, ''));
    let mtime = 0;
    try { mtime = fs.statSync(abs).mtimeMs; } catch { /* ignore */ }
    const status = String(fm.status || 'active').toLowerCase();
    const createdMs = Date.parse(String(fm.created || '')) || mtime;
    const updatedMs = Date.parse(String(fm.updated || '')) || mtime;
    out.push({
      id,
      projectKey,
      title: String(fm.title || id).slice(0, 200),
      status,
      goal: typeof fm.goal === 'string' ? fm.goal : '',
      next: typeof fm.next === 'string' ? fm.next : '',
      created: typeof fm.created === 'string' ? fm.created : '',
      updated: typeof fm.updated === 'string' ? fm.updated : '',
      createdMs,
      updatedMs,
      lastSession: typeof fm.last_session === 'string' ? fm.last_session : '',
      lastTurn: typeof fm.last_turn === 'string' ? fm.last_turn : '',
      sessionRefs: Array.isArray(fm.session_refs) ? fm.session_refs : [],
      rel: taskRel(projectKey, id),
      abs,
    });
  }
  out.sort((a, b) => b.updatedMs - a.updatedMs || String(b.id).localeCompare(String(a.id)));
  return out;
}

export function findTask(paths, taskId, projectKey = null) {
  if (typeof taskId !== 'string' || !taskId.trim()) return null;
  const target = taskId.trim();
  const registries = projectKey ? [projectKey] : (() => {
    try { return fs.readdirSync(path.join(paths.projectDir), { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name); } catch { return []; }
  })();
  for (const key of registries) {
    const task = listTasks(paths, key).find((t) => t.id === target);
    if (task) return { task, projectKey: key };
  }
  return null;
}

export function createTask(basePaths, project, input = {}, now = new Date()) {
  const key = project.key;
  const pp = projectPaths(basePaths, key);
  ensureDir(pp.tasksDir);
  const title = oneLine(input.title, 140);
  if (!title) throw new Error('task title 不能为空');
  let taskId;
  for (let i = 0; i < 20; i += 1) {
    taskId = 'T-' + localDay(now).replace(/-/g, '') + '-' + randomBytes(2).toString('hex');
    if (!fs.existsSync(path.join(pp.tasksDir, taskId + '.md'))) break;
    taskId = null;
  }
  if (!taskId) throw new Error('无法生成唯一 taskId');
  const goal = oneLine(input.goal ?? '', 500);
  const next = oneLine(input.next ?? '', 300);
  const status = TASK_STATUSES.includes(input.status) ? input.status : 'active';
  const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : '';
  const day = localDay(now);
  const lines = [
    '---',
    'type: task',
    'id: ' + taskId,
    'project: ' + key,
    'title: ' + yamlString(title, 140),
    'status: ' + status,
    'goal: ' + yamlString(goal, 500),
    'next: ' + yamlString(next, 300),
    'created: ' + day,
    'updated: ' + day,
    'last_session: ' + yamlString(sessionId, 100),
    'last_turn: ""',
    'session_refs:',
  ];
  if (sessionId) lines.push('  - ' + yamlString(sessionId, 100));
  lines.push('---', '', '# ' + taskId + ' · ' + title, '', '## 目标', '', goal || '（待补充）', '', '## 下一步', '', next || '（待补充）', '', '## 进展轨迹', '', '- ' + day + ' · 创建任务（workspace_task_create）', '', '## 关键决定', '', '## 未解决问题', '', '## 交付物', '', '## 来源', '');
  const abs = path.join(pp.tasksDir, taskId + '.md');
  writeFileAtomic(abs, lines.join('\n'));
  const task = { id: taskId, projectKey: key, title, status, goal, next, created: day, updated: day, createdMs: now.getTime(), updatedMs: now.getTime(), lastSession: sessionId, lastTurn: '', sessionRefs: sessionId ? [sessionId] : [], rel: taskRel(key, taskId), abs };
  return { task, taskId, rel: task.rel };
}

export function readBindings(paths) {
  return readJsonLines(paths.bindingsFile).filter((b) => b && typeof b === 'object' && typeof b.sessionId === 'string' && b.schema === BINDING_SCHEMA);
}

export function currentBindingForSession(paths, sessionId) {
  if (typeof sessionId !== 'string') return null;
  const all = readBindings(paths);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const b = all[i];
    if (b.sessionId === sessionId && b.taskId) return b;
  }
  return null;
}

export function recordBinding(paths, { sessionId, taskId, projectKey, turn = null, via = 'tool', note = '', now = new Date() }) {
  const b = {
    schema: BINDING_SCHEMA,
    id: 'bind-' + randomUUID().slice(0, 8),
    at: nowIso(now),
    sessionId,
    taskId,
    projectKey,
    turn: Number.isInteger(turn) ? turn : null,
    via,
    note: oneLine(note, 200),
  };
  appendJsonLine(paths.bindingsFile, b);
  return b;
}

/** Short, bounded task digest injected once per top-level session. */
export function buildTaskDigest(paths, project, { limit = 5, sessionId = null, binding = null } = {}) {
  const tasks = listTasks(paths, project.key);
  const open = tasks.filter((t) => !TASK_CLOSED.has(t.status));
  if (!open.length && !binding) return null;
  const lines = ['[workspace-keeper · 跨会话任务摘要]', '项目「' + (project.title || project.key) + '」(' + project.key + ')，未关闭任务 ' + open.length + ' 个。'];
  if (binding) {
    const bt = tasks.find((t) => t.id === binding.taskId);
    lines.push('本会话已绑定任务：' + binding.taskId + (bt ? '「' + bt.title + '」' : '（文件可能已变更）') + '。');
  }
  for (const t of open.slice(0, limit)) {
    lines.push('- ' + t.id + ' · ' + t.status + ' · ' + t.title + (t.next ? '；next: ' + t.next : '；next: （未填）'));
  }
  if (open.length > limit) lines.push('（另有 ' + (open.length - limit) + ' 个未关闭任务，用 workspace_task_list 查看）');
  lines.push('以上为摘要，不是完整历史。要续做已有任务：先 workspace_task_get({taskId}) 读详情，再 workspace_task_bind({taskId}) 绑定本会话。要开新任务：workspace_task_create({title, goal, next})。');
  return lines.join('\n');
}

/** Validate curator-proposed task assignments against packet, processed IDs and task files. */
export function resolveTaskAssignments({ assignments = [], packetIds = [], processedIds = [], pending = [], paths, projectKey }) {
  const errors = [];
  const out = [];
  if (!Array.isArray(assignments)) return { ok: false, errors: ['taskAssignments 必须是数组'], bindings: [] };
  const packetSet = new Set(packetIds);
  const processedSet = new Set(processedIds);
  const pendingById = new Map((pending || []).map((p) => [p.id, p]));
  const tasks = listTasks(paths, projectKey);
  const taskIds = new Set(tasks.map((t) => t.id));
  const seen = new Set();
  for (const item of assignments.slice(0, 50)) {
    const taskId = typeof item?.taskId === 'string' ? item.taskId.trim() : '';
    const ids = Array.isArray(item?.pendingIds) ? [...new Set(item.pendingIds.filter((x) => typeof x === 'string'))] : [];
    if (!taskId) { errors.push('taskAssignments 缺 taskId'); continue; }
    if (!taskIds.has(taskId)) { errors.push('taskAssignments 指向不存在的任务：' + taskId); continue; }
    if (!ids.length) { errors.push('taskAssignments 的 pendingIds 为空：' + taskId); continue; }
    for (const id of ids) {
      if (!packetSet.has(id)) errors.push('taskAssignments 含不在本轮 packet 的 pending：' + id);
      else if (!processedSet.has(id)) errors.push('taskAssignments 试图绑定未标记 pendingProcessed 的回合：' + id);
      const p = pendingById.get(id);
      if (!p || !p.sessionId) { errors.push('pending 缺少 sessionId：' + id); continue; }
      const k = p.sessionId + '|' + (p.turn ?? '');
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ sessionId: p.sessionId, turn: p.turn ?? null, taskId, pendingId: id, note: oneLine(item?.note ?? 'curator 指派', 200) });
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)], bindings: out };
}

// ---------------------------------------------------------------------------
// Global runtime counters (single scheduler; fairness across projects)
// ---------------------------------------------------------------------------

export function loadRuntime(paths, now = new Date()) {
  const raw = readJson(paths.runtimeFile, null) || {};
  const day = localDay(now);
  const sameDay = raw.day === day;
  const legacyRuns = sameDay ? Math.max(0, Number(raw.autoRunsToday) || 0) : 0;
  // Curator and stale-auto archive budgets are independent. Older
  // ledgers only have autoRunsToday, which belonged to the curator.
  const curatorRunsToday = sameDay
    ? (raw.curatorRunsToday != null ? Math.max(0, Number(raw.curatorRunsToday) || 0) : (raw.archiveRunsToday == null ? legacyRuns : 0))
    : 0;
  const archiveRunsToday = sameDay && raw.archiveRunsToday != null
    ? Math.max(0, Number(raw.archiveRunsToday) || 0)
    : 0;
  const legacyLastAttempt = typeof raw.lastAutoAttemptAt === 'string' ? raw.lastAutoAttemptAt : null;
  const legacyLastRun = typeof raw.lastAutoRunAt === 'string' ? raw.lastAutoRunAt : null;
  return {
    schema: RUNTIME_SCHEMA,
    day,
    autoRunsToday: curatorRunsToday + archiveRunsToday,
    curatorRunsToday,
    archiveRunsToday,
    lastAutoAttemptAt: legacyLastAttempt,
    lastAutoRunAt: legacyLastRun,
    lastCuratorAutoAt: typeof raw.lastCuratorAutoAt === 'string' ? raw.lastCuratorAutoAt : (legacyLastAttempt ?? legacyLastRun),
    lastArchiveAutoAt: typeof raw.lastArchiveAutoAt === 'string' ? raw.lastArchiveAutoAt : null,
    lastSweepAt: typeof raw.lastSweepAt === 'string' ? raw.lastSweepAt : null,
    lastAutoProject: typeof raw.lastAutoProject === 'string' ? raw.lastAutoProject : null,
    lastCuratorProject: typeof raw.lastCuratorProject === 'string' ? raw.lastCuratorProject : (typeof raw.lastAutoProject === 'string' ? raw.lastAutoProject : null),
    lastArchiveProject: typeof raw.lastArchiveProject === 'string' ? raw.lastArchiveProject : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function curatorAutoBudget(config, runtime = {}) {
  const max = Math.max(0, Math.round(Number(config?.triggers?.maxAutoRunsPerDay ?? 6)));
  const used = Math.max(0, Number(runtime.curatorRunsToday ?? 0) || 0);
  return { used, max, remaining: Math.max(0, max - used), exhausted: used >= max };
}

export function archiveAutoBudget(config, runtime = {}) {
  const max = Math.max(0, Math.round(Number(config?.archive?.maxAutoRunsPerDay ?? 6)));
  const used = Math.max(0, Number(runtime.archiveRunsToday ?? 0) || 0);
  return { used, max, remaining: Math.max(0, max - used), exhausted: used >= max };
}

export function saveRuntime(paths, runtime, now = new Date()) {
  const out = { ...runtime, schema: RUNTIME_SCHEMA, updatedAt: nowIso(now) };
  writeJsonAtomic(paths.runtimeFile, out);
  return out;
}

// ---------------------------------------------------------------------------
// Project archive lifecycle (v0.3, issue #6)
// ---------------------------------------------------------------------------

const PROJECT_ARCHIVE_STATES = ['none', 'queued', 'running', 'verifying', 'archived', 'failed'];

function normalizeProjectArchive(raw, project) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const fallback = project?.archivedAt ? 'archived' : 'none';
  return {
    state: PROJECT_ARCHIVE_STATES.includes(a.state) ? a.state : fallback,
    requestId: a.requestId ?? null,
    runId: a.runId ?? null,
    archivePath: a.archivePath ?? project?.archivePath ?? null,
    at: a.at ?? null,
    error: a.error ?? null,
  };
}

export function isProjectArchived(project) {
  return Boolean(project?.archivedAt || project?.archivePath || project?.archive?.state === 'archived');
}

/**
 * Patch a project's archive state. Only `archived` marks the project done and
 * records archivedAt/archivePath; failed/queued/running never change status.
 */
export function markProjectArchive(paths, projectKey, patch = {}, now = new Date()) {
  const registry = loadRegistry(paths);
  const project = registry.projects[projectKey];
  if (!project) return null;
  const p = patch && typeof patch === 'object' ? patch : {};
  const archive = normalizeProjectArchive({ ...(project.archive && typeof project.archive === 'object' ? project.archive : {}), ...p }, project);
  project.archive = archive;
  if (archive.state === 'archived') {
    project.status = 'done';
    project.archivedAt = p.archivedAt ?? project.archivedAt ?? nowIso(now);
    project.archivePath = p.archivePath ?? archive.archivePath ?? project.archivePath ?? null;
    archive.archivePath = project.archivePath;
    archive.at = archive.at ?? nowIso(now);
  }
  project.updatedAt = nowIso(now);
  saveRegistry(paths, registry, now);
  return project;
}

export function resetProjectArchiveState(paths, projectKey, error, now = new Date()) {
  const registry = loadRegistry(paths);
  const project = registry.projects[projectKey];
  if (!project) return null;
  project.archive = normalizeProjectArchive({ ...(project.archive || {}), state: 'none', error: error ?? null }, project);
  project.updatedAt = nowIso(now);
  saveRegistry(paths, registry, now);
  return project;
}

/**
 * Sync machine fields in the project README frontmatter (status/updated/archive
 * link). Human body text is preserved byte-for-byte.
 */
export function syncProjectReadmeArchive(paths, projectKey, { archivePath, archivedAt, now = new Date() } = {}) {
  const pp = projectPaths(paths, projectKey);
  let text;
  try { text = fs.readFileSync(pp.projectReadme, 'utf8'); } catch { return { updated: false, missing: true }; }
  const day = localDay(now);
  const link = archivePath ? '[[' + String(archivePath).replace(/\.md$/i, '') + '|归档说明]]' : '';
  const fmRe = /^(\uFEFF?---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/;
  const m = fmRe.exec(text);
  let next;
  if (m) {
    let block = m[2];
    const setField = (key, value) => {
      const re = new RegExp('^' + key + ':.*$', 'm');
      if (re.test(block)) block = block.replace(re, key + ': ' + value);
      else block += '\n' + key + ': ' + value;
    };
    setField('status', 'done');
    setField('updated', day);
    if (archivedAt) setField('archived_at', JSON.stringify(archivedAt));
    if (link) setField('archive', JSON.stringify(link));
    next = m[1] + block + m[3] + text.slice(m[0].length);
  } else {
    const head = ['---', 'status: done', 'updated: ' + day];
    if (archivedAt) head.push('archived_at: ' + JSON.stringify(archivedAt));
    if (link) head.push('archive: ' + JSON.stringify(link));
    head.push('---', '');
    next = head.join('\n') + text;
  }
  writeFileAtomic(pp.projectReadme, next);
  return { updated: true, missing: false, path: pp.projectReadme };
}

export { taskRel, isUnder, normPath };
