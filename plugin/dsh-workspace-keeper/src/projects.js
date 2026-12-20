/**
 * v0.2 multi-workspace layer: DSH workspaces are mapped to stable project keys
 * in one central Obsidian vault; task notes and session bindings live here.
 * This module is host-independent (no DSH imports) so keeper tests can run in Node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  appendJsonLine, ensureDir, localDay, nowIso, parseFrontmatter, readJson, readJsonLines,
  sha256, toPosix, writeFileAtomic, writeJsonAtomic,
} from './util.js';

export const REGISTRY_SCHEMA = 'dsh-workspace/registry/v2';
export const BINDING_SCHEMA = 'dsh-workspace/binding/v1';
export const RUNTIME_SCHEMA = 'dsh-workspace/runtime/v1';
export const TASK_STATUSES = ['active', 'waiting', 'blocked', 'paused', 'done', 'abandoned'];
export const TASK_CLOSED = new Set(['done', 'abandoned', 'closed', 'completed']);
export const PROJECT_STATUSES = ['active', 'paused', 'muted'];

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

// ---------------------------------------------------------------------------
// Registry: workspace (DSH-owned) -> project key (vault-owned, stable)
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
  return {
    schema: REGISTRY_SCHEMA,
    version: 2,
    updatedAt: raw && typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    projects,
  };
}

export function saveRegistry(paths, registry, now = new Date()) {
  const out = { schema: REGISTRY_SCHEMA, version: 2, updatedAt: nowIso(now), projects: registry.projects || {} };
  writeJsonAtomic(paths.registryFile, out);
  return out;
}

export function listProjects(registry) {
  return Object.values(registry?.projects ?? {});
}

/**
 * Find the stable project for a top-level session. DSH Workspace membership
 * (sessionIds) wins; then cwd exact/ancestor match; finally cwd fallback allows
 * sessions whose registry service is unavailable. The registry is written only
 * when something changed. The vault's own directory is never tracked.
 */
export function resolveProject({ paths, config, workspaces = [], sessionId, cwd = null, now = new Date() }) {
  const cleanCwd = cwd ? path.resolve(String(cwd)) : null;
  if (cleanCwd && isUnder(paths.root, cleanCwd)) return { ok: false, reason: 'vault-path' };
  if (sessionId && (config?.capture?.excludeSessions ?? []).includes(sessionId)) {
    return { ok: false, reason: 'excluded-session' };
  }
  const wsList = Array.isArray(workspaces) ? workspaces : [];
  let match = null;
  if (sessionId) {
    match = wsList.find((ws) => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(sessionId)) || null;
  }
  if (!match && cleanCwd) {
    const candidates = wsList
      .filter((ws) => typeof ws?.path === 'string' && isUnder(ws.path, cleanCwd))
      .sort((a, b) => path.resolve(b.path).length - path.resolve(a.path).length);
    match = candidates[0] || null;
  }
  let wsId;
  let wsPath;
  let wsTitle;
  if (match) {
    wsPath = path.resolve(match.path || cleanCwd);
    wsId = String(match.id ?? ('path:' + normPath(wsPath)));
    wsTitle = match.title || path.basename(wsPath) || '未命名工作区';
  } else if (cleanCwd) {
    wsPath = cleanCwd;
    wsId = 'path:' + normPath(wsPath);
    wsTitle = path.basename(wsPath) || '未命名工作区';
  } else {
    return { ok: false, reason: 'no-cwd' };
  }

  const tracking = config?.tracking ?? {};
  const excludedPaths = Array.isArray(tracking.excludePaths) ? tracking.excludePaths : [];
  if ((tracking.excludeWorkspaceIds ?? []).includes(wsId) || excludedPaths.some((p) => cleanCwd && (normPath(p) === normPath(cleanCwd) || isUnder(p, cleanCwd)))) {
    return { ok: false, reason: 'excluded' };
  }

  const registry = loadRegistry(paths);
  const all = listProjects(registry);
  const found = all.find((p) => (Array.isArray(p.workspaceIds) && p.workspaceIds.map(String).includes(wsId))
    || (Array.isArray(p.paths) && p.paths.some((x) => normPath(x) === normPath(wsPath)))) || null;
  let changed = false;
  let project;
  if (found) {
    project = found;
    if (!Array.isArray(project.workspaceIds)) project.workspaceIds = [];
    if (!Array.isArray(project.paths)) project.paths = [];
    if (!project.workspaceIds.map(String).includes(wsId)) { project.workspaceIds.push(wsId); changed = true; }
    if (!project.paths.some((x) => normPath(x) === normPath(wsPath))) { project.paths.push(wsPath); changed = true; }
    if (typeof project.status !== 'string') { project.status = 'active'; changed = true; }
  } else {
    let key = slugFor(wsTitle || path.basename(wsPath)) + '-' + sha256(wsId + '|' + normPath(wsPath)).slice(0, 4);
    let n = 2;
    while (registry.projects[key]) { key = slugFor(wsTitle) + '-' + sha256(wsId + '|' + normPath(wsPath)).slice(0, 4) + '-' + n; n += 1; }
    project = {
      key,
      title: oneLine(wsTitle, 120) || '未命名工作区',
      workspaceIds: [wsId],
      paths: [wsPath],
      status: 'active',
      createdAt: nowIso(now),
      lastActivityAt: null,
    };
    registry.projects[key] = project;
    changed = true;
  }
  if (changed) saveRegistry(paths, registry, now);
  return { ok: true, project, created: !found, changed, workspaceId: wsId, workspacePath: wsPath };
}

export function touchProject(paths, projectKey, now = new Date()) {
  const registry = loadRegistry(paths);
  const project = registry.projects[projectKey];
  if (!project) return null;
  project.lastActivityAt = nowIso(now);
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
  return [
    '---',
    'type: project',
    'project: ' + project.key,
    'title: ' + yamlString(title),
    'status: active',
    'created: ' + day,
    'updated: ' + day,
    'next: ""',
    'workspaces:',
    paths || '  []',
    '---',
    '',
    '# ' + title,
    '',
    '> 由 dsh-workspace-keeper 在首次顶层回合时惰性创建。记录本 DSH 工作区的项目状态；工作区本身不需要放进 DSH 的 Workspace 列表。',
    '',
    '## 目标',
    '',
    '（待补充）',
    '',
    '## 当前状态',
    '',
    '（待整理）',
    '',
    '## 下一步',
    '',
    '（待补充）',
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
  return {
    schema: RUNTIME_SCHEMA,
    day,
    autoRunsToday: raw.day === day ? Number(raw.autoRunsToday) || 0 : 0,
    lastAutoAttemptAt: typeof raw.lastAutoAttemptAt === 'string' ? raw.lastAutoAttemptAt : null,
    lastAutoRunAt: typeof raw.lastAutoRunAt === 'string' ? raw.lastAutoRunAt : null,
    lastSweepAt: typeof raw.lastSweepAt === 'string' ? raw.lastSweepAt : null,
    lastAutoProject: typeof raw.lastAutoProject === 'string' ? raw.lastAutoProject : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export function saveRuntime(paths, runtime, now = new Date()) {
  const out = { ...runtime, schema: RUNTIME_SCHEMA, updatedAt: nowIso(now) };
  writeJsonAtomic(paths.runtimeFile, out);
  return out;
}

export { taskRel, isUnder, normPath };
