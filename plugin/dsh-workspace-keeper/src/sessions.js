/**
 * Session -> project ownership (v0.3, issue #1) and routing (issue #2).
 *
 * Mutable per-session fields live in sessions.json. Every ownership decision
 * is also appended to routing.jsonl as an audit record. Turns captured while a
 * session is unrouted go to a session-scoped staging ledger and are replayed
 * once (idempotently) after attach/create.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DAY_MS, appendJsonLine, nowIso, readJson, readJsonLines, redactSecrets, round1, sha256,
  writeFileAtomic, writeJsonAtomic,
} from './util.js';
import { loadState, saveState } from './workspace.js';
import {
  currentBindingForSession, ensureProjectScaffold, findProject, listProjects,
  loadRegistry, projectPaths, projectView, saveRegistry, titleKey, touchProject, uniqueProjectKey,
} from './projects.js';
import { writeCapture } from './capture.js';

export const SESSION_SCHEMA = 'dsh-workspace/sessions/v1';
export const ROUTING_SCHEMA = 'dsh-workspace/routing/v1';
export const STAGING_SCHEMA = 'dsh-workspace/staging/v1';
export const ROUTE_METHODS = ['created', 'attached', 'migrated', 'switched'];
export const SESSION_STATUSES = ['open', 'archived'];
export const ARCHIVE_STATES = ['none', 'queued', 'running', 'verifying', 'archived', 'failed'];

const REASON_MAX = 500;
const TITLE_MAX = 120;
const GOAL_MAX = 500;
const EVIDENCE_MAX = 1000;

function oneLine(value, max = 400) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function validIso(value) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function laterIso(a, b) {
  const ta = Date.parse(String(a ?? ''));
  const tb = Date.parse(String(b ?? ''));
  if (!Number.isFinite(ta)) return Number.isFinite(tb) ? new Date(tb).toISOString() : null;
  if (!Number.isFinite(tb)) return new Date(ta).toISOString();
  return new Date(Math.max(ta, tb)).toISOString();
}

function emptyArchive() {
  return { state: 'none', requestId: null, runId: null, archivePath: null, at: null, error: null, autoAttempts: 0 };
}

function normalizeArchive(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  return {
    ...emptyArchive(),
    ...a,
    state: ARCHIVE_STATES.includes(a.state) ? a.state : 'none',
    autoAttempts: Number.isFinite(Number(a.autoAttempts)) ? Number(a.autoAttempts) : 0,
  };
}

function normalizeSession(raw, sessionId) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const first = validIso(r.firstSeenAt) ?? validIso(r.startedAt);
  return {
    sessionId,
    activeProjectKey: typeof r.activeProjectKey === 'string' && r.activeProjectKey ? r.activeProjectKey : null,
    firstSeenAt: first,
    startedAt: validIso(r.startedAt) ?? first,
    lastActivityAt: validIso(r.lastActivityAt) ?? first,
    turnCount: Number.isFinite(Number(r.turnCount)) && Number(r.turnCount) > 0 ? Math.floor(Number(r.turnCount)) : 0,
    status: r.status === 'archived' ? 'archived' : 'open',
    routing: r.routing && typeof r.routing === 'object' ? r.routing : null,
    archive: normalizeArchive(r.archive),
    crossProject: r.crossProject === true,
    workspace: r.workspace && typeof r.workspace === 'object' ? r.workspace : null,
  };
}

export function defaultSessionIndex(now = new Date()) {
  return { schema: SESSION_SCHEMA, version: 1, updatedAt: nowIso(now), sessions: {} };
}

export function loadSessionIndex(paths, now = new Date()) {
  const raw = readJson(paths.sessionsFile, null);
  const index = defaultSessionIndex(now);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return index;
  if (raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
    for (const [sid, value] of Object.entries(raw.sessions)) {
      if (!sid || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      index.sessions[sid] = normalizeSession({ ...value, sessionId: sid }, sid);
    }
  }
  index.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : index.updatedAt;
  return index;
}

export function saveSessionIndex(paths, index, now = new Date()) {
  const out = {
    schema: SESSION_SCHEMA,
    version: 1,
    updatedAt: nowIso(now),
    sessions: index.sessions || {},
  };
  writeJsonAtomic(paths.sessionsFile, out);
  return out;
}

export function sessionView(record) {
  if (!record) return null;
  return {
    sessionId: record.sessionId,
    activeProjectKey: record.activeProjectKey ?? null,
    firstSeenAt: record.firstSeenAt ?? null,
    startedAt: record.startedAt ?? null,
    lastActivityAt: record.lastActivityAt ?? null,
    turnCount: record.turnCount ?? 0,
    status: record.status ?? 'open',
    routing: record.routing ?? null,
    crossProject: record.crossProject === true,
    archive: record.archive ?? emptyArchive(),
    workspace: record.workspace ?? null,
  };
}

export function sessionsForProject(index, projectKey) {
  return Object.values(index?.sessions ?? {})
    .filter((s) => s.activeProjectKey === projectKey)
    .sort((a, b) => (Date.parse(String(b.lastActivityAt ?? '')) || 0) - (Date.parse(String(a.lastActivityAt ?? '')) || 0));
}

export function unroutedSessions(index) {
  return Object.values(index?.sessions ?? {})
    .filter((s) => !s.activeProjectKey)
    .sort((a, b) => (Date.parse(String(b.lastActivityAt ?? '')) || 0) - (Date.parse(String(a.lastActivityAt ?? '')) || 0));
}

/** Read-only binding lookup: the session index is the only attribution source. */
export function resolveBoundProject(paths, sessionId, options = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const index = options.index ?? loadSessionIndex(paths, options.now ?? new Date());
  const record = index.sessions[sessionId];
  if (!record?.activeProjectKey) return null;
  const registry = options.registry ?? loadRegistry(paths);
  if (registry.version !== 3) return null;
  const project = registry.projects[record.activeProjectKey];
  if (!project) return null;
  return { project, session: record, registry, index };
}

/** Create a new project and immediately bind the session (internal helper for routeSession). */
function createRoutedProject({ paths, registry, sessionId, workspace, workspaceIds, workspacePaths, route, now }) {
  const iso = nowIso(now);
  const key = uniqueProjectKey(registry, route.title);
  const sourceWorkspace = workspace && (workspace.id || workspace.path || workspace.title)
    ? { id: workspace.id ?? null, path: workspace.path ?? null, title: workspace.title ?? null }
    : null;
  const project = {
    key,
    title: route.title,
    goal: route.goal,
    next: '待确认',
    status: 'active',
    createdAt: iso,
    updatedAt: iso,
    lastActivityAt: iso,
    createdBy: 'agent-route',
    legacy: false,
    sourceWorkspace,
    workspaceIds: Array.isArray(workspaceIds) ? workspaceIds.slice() : [],
    paths: Array.isArray(workspacePaths) ? workspacePaths.slice() : [],
    route: { method: 'created', at: iso, reason: route.reason, evidence: route.evidence },
    archive: null,
    archivedAt: null,
    archivePath: null,
  };
  registry.projects[key] = project;
  saveRegistry(paths, registry, now);
  try {
    ensureProjectScaffold(paths, project, now);
  } catch (error) {
    delete registry.projects[key];
    try { saveRegistry(paths, registry, now); } catch { /* best effort */ }
    throw error;
  }
  return project;
}

function routeResult({ ok, status, extra, ...rest }) {
  return { schema: 'dsh-workspace/route-result/v1', ok, status, ...(extra && typeof extra === 'object' ? extra : {}), ...rest };
}

/**
 * Attach a session to an existing project, create a new project, or perform an
 * explicitly confirmed switch. The first two write methods are attached/created;
 * a session already bound to another project always fails SESSION_ALREADY_BOUND
 * unless the caller supplies userConfirmed=true and a non-empty userQuote.
 */
export function routeSession(input = {}) {
  const paths = input.paths;
  const now = input.now instanceof Date ? input.now : new Date();
  const iso = nowIso(now);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (!sessionId) return routeResult({ ok: false, status: 'invalid-session', extra: { error: '缺少 sessionId。' } });
  const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';
  if (!['attach', 'create'].includes(action)) {
    return routeResult({ ok: false, status: 'invalid-action', extra: { error: 'action 必须是 attach 或 create。' } });
  }
  const reason = oneLine(redactSecrets(input.reason), REASON_MAX);
  if (!reason) return routeResult({ ok: false, status: 'invalid-reason', extra: { error: 'reason 必填，且不能为空白。' } });
  const evidence = oneLine(redactSecrets(input.evidence ?? input.userQuote ?? ''), EVIDENCE_MAX);
  const userQuote = oneLine(redactSecrets(input.userQuote ?? ''), EVIDENCE_MAX);
  const userConfirmed = input.userConfirmed === true;
  const hasConfirmation = userConfirmed && userQuote !== '';

  const registry = loadRegistry(paths);
  if (registry.version !== 3) {
    return routeResult({ ok: false, status: 'migration-required', extra: { error: 'registry 仍是 v0.2；请先完成 v0.3 迁移。' } });
  }
  const index = loadSessionIndex(paths, now);
  const existing = index.sessions[sessionId] ?? null;
  const currentKey = existing?.activeProjectKey ?? null;
  const workspace = input.workspace && typeof input.workspace === 'object' ? input.workspace : null;
  const workspaceIds = input.workspaceIds ?? (workspace?.id ? [String(workspace.id)] : []);
  const workspacePaths = input.workspacePaths ?? (workspace?.path ? [String(workspace.path)] : []);

  let target = null;
  let method = null;
  let crossProject = false;
  let alreadyBound = false;

  if (action === 'attach') {
    const ref = typeof input.projectKey === 'string' ? input.projectKey.trim() : '';
    if (!ref) return routeResult({ ok: false, status: 'invalid-project-key', extra: { error: 'attach 必须提供 projectKey。' } });
    target = findProject(registry, ref);
    if (!target) {
      return routeResult({ ok: false, status: 'project-not-found', extra: { error: '找不到项目：' + ref + '。先 workspace_project_list 查看候选。' } });
    }
    if (currentKey && currentKey !== target.key) {
      if (!hasConfirmation) {
        return routeResult({
          ok: false, status: 'session-already-bound', code: 'SESSION_ALREADY_BOUND',
          extra: {
            error: 'SESSION_ALREADY_BOUND：本会话已归属 ' + currentKey + '，不会自动改绑到 ' + target.key + '；请新开会话，或由用户明确确认切换并提供原话。',
            currentProjectKey: currentKey, requestedProjectKey: target.key,
          },
        });
      }
      method = 'switched';
      crossProject = true;
    } else if (currentKey === target.key) {
      method = 'attached';
      alreadyBound = true;
    } else {
      method = 'attached';
    }
    try { ensureProjectScaffold(paths, target, now); } catch { /* existing project scaffold is best effort */ }
  } else {
    const title = oneLine(redactSecrets(input.title), TITLE_MAX);
    if (!title) return routeResult({ ok: false, status: 'invalid-title', extra: { error: 'create 必须提供非空 title。' } });
    if (currentKey && !hasConfirmation) {
      return routeResult({
        ok: false, status: 'session-already-bound', code: 'SESSION_ALREADY_BOUND',
        extra: {
          error: 'SESSION_ALREADY_BOUND：本会话已归属 ' + currentKey + '，不会自动新建/改绑；请新开会话，或由用户明确确认切换并提供原话。',
          currentProjectKey: currentKey,
        },
      });
    }
    const wanted = titleKey(title);
    const duplicate = listProjects(registry).find((p) => titleKey(p.title || '') === wanted);
    if (duplicate) {
      return routeResult({
        ok: false, status: 'duplicate-project',
        extra: {
          error: '已有同名或近似标题的项目：' + duplicate.key + '（' + (duplicate.title || '') + '）。如确为延续请 attach，不要重复创建。',
          candidate: { key: duplicate.key, title: duplicate.title ?? duplicate.key },
        },
      });
    }
    const goal = oneLine(redactSecrets(input.goal), GOAL_MAX);
    target = createRoutedProject({
      paths, registry, sessionId, workspace, workspaceIds, workspacePaths, now,
      route: { title, goal, reason, evidence },
    });
    if (currentKey && currentKey !== target.key) crossProject = true;
    method = crossProject ? 'switched' : 'created';
  }

  if (!target) return routeResult({ ok: false, status: 'project-not-found', extra: { error: '项目解析失败。' } });

  if (alreadyBound) {
    // Idempotent re-attach: no new routing decision, but retry staging replay if any.
    const replay = replayStaging(paths, input.config ?? null, sessionId, target.key, { now });
    return routeResult({
      ok: true, status: 'already-bound', action, method: 'attached', created: false, alreadyBound: true,
      projectKey: target.key, sessionId,
      project: projectView(paths, target, { counts: false }),
      session: sessionView(existing), staging: replay,
      message: '本会话已归属该项目，无需重复路由。',
    });
  }

  const record = existing ?? normalizeSession({}, sessionId);
  record.activeProjectKey = target.key;
  record.firstSeenAt = record.firstSeenAt ?? iso;
  record.startedAt = record.startedAt ?? record.firstSeenAt;
  // A routing decision is not a conversation turn: keep the last real
  // activity time when the session was already observed.
  record.lastActivityAt = record.lastActivityAt ?? iso;
  record.turnCount = record.turnCount ?? 0;
  record.status = record.status ?? 'open';
  const switched = method === 'switched' && Boolean(currentKey);
  record.routing = {
    method,
    at: iso,
    reason,
    userConfirmed: switched,
    ...(switched ? { userQuote } : {}),
  };
  record.crossProject = Boolean(record.crossProject || crossProject);
  if (!record.archive) record.archive = emptyArchive();
  if (workspace && !record.workspace) {
    record.workspace = { id: workspace.id ?? null, path: workspace.path ?? null, title: workspace.title ?? null };
  }
  index.sessions[sessionId] = record;
  saveSessionIndex(paths, index, now);
  appendJsonLine(paths.routingFile, {
    schema: ROUTING_SCHEMA,
    id: 'route-' + randomUUID().slice(0, 8),
    at: iso,
    sessionId,
    fromProjectKey: currentKey,
    toProjectKey: target.key,
    method,
    reason,
    userConfirmed: switched,
    ...(switched ? { userQuote } : {}),
    ...(evidence ? { evidence } : {}),
    ...(workspace ? { workspace: { id: workspace.id ?? null, path: workspace.path ?? null, title: workspace.title ?? null } } : {}),
  });

  const binding = currentBindingForSession(paths, sessionId);
  const replay = replayStaging(paths, input.config ?? null, sessionId, target.key, { now, binding });
  if (replay.replayed > 0) {
    try { touchProject(paths, target.key, now); } catch { /* non-fatal */ }
  }
  return routeResult({
    ok: true,
    status: method === 'switched' ? 'switched' : 'routed',
    action,
    method,
    projectKey: target.key,
    sessionId,
    created: action === 'create',
    alreadyBound: false,
    project: projectView(paths, target, { counts: false }),
    session: sessionView(record),
    staging: replay,
    ...(replay.ok === false ? { warnings: ['旧未归属回合回放未完全成功，staging 已保留：' + replay.error] } : {}),
    message: method === 'switched'
      ? '已记录用户确认的跨项目切换；旧项目日志保留，后续回合归新项目。'
      : (action === 'create' ? '已创建项目并绑定当前会话。' : '已绑定当前会话到已有项目。'),
  });
}

// ---------------------------------------------------------------------------
// Session-scoped staging for unrouted turns
// ---------------------------------------------------------------------------

export function stagingFileFor(paths, sessionId) {
  return path.join(paths.stagingDir, 'sess-' + sha256(String(sessionId)).slice(0, 20) + '.jsonl');
}

export function readStaging(paths, sessionId) {
  return readJsonLines(stagingFileFor(paths, sessionId))
    .filter((e) => e && typeof e === 'object' && e.schema === STAGING_SCHEMA && e.sessionId === sessionId && typeof e.id === 'string');
}

export function appendStaging(paths, sessionId, capture, now = new Date()) {
  const at = capture.at ?? nowIso(now);
  const entry = {
    schema: STAGING_SCHEMA,
    id: 'stg-' + sha256(sessionId + '|' + at + '|' + String(capture.turn ?? '')).slice(0, 12),
    sessionId,
    at,
    atMs: Number.isFinite(capture.atMs) ? capture.atMs : Date.parse(at),
    localDay: capture.localDay,
    localTime: capture.localTime,
    turn: capture.turn ?? null,
    excerpt: capture.excerpt,
  };
  appendJsonLine(stagingFileFor(paths, sessionId), entry);
  return entry;
}

/** Remove only the staging entries that have been replayed (or are found already present). */
function rewriteStaging(paths, sessionId, remaining) {
  const file = stagingFileFor(paths, sessionId);
  if (!remaining.length) {
    try { fs.unlinkSync(file); } catch { /* already clean */ }
    return;
  }
  writeFileAtomic(file, remaining.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

/**
 * Replay staged turns into the project log + pending queue in original order.
 * Replay is idempotent: deterministic pending ids and anchor checks skip a
 * turn whose log section / pending entry already exists. Only successfully
 * replayed staging entries are removed; failures stay in staging for audit/retry.
 */
export function replayStaging(paths, config, sessionId, projectKey, options = {}) {
  const entries = readStaging(paths, sessionId);
  const summary = { before: entries.length, replayed: 0, captured: 0, remaining: entries.length, pendingIds: [], ok: true };
  if (!entries.length) return summary;
  const pp = projectPaths(paths, projectKey);
  const now = options.now instanceof Date ? options.now : new Date();
  const binding = options.binding ?? currentBindingForSession(paths, sessionId);
  const done = new Set();
  let lastCapturedAt = null;
  try {
    for (const entry of entries) {
      const capture = {
        turn: entry.turn ?? null,
        at: entry.at,
        atMs: Number.isFinite(entry.atMs) ? entry.atMs : Date.parse(entry.at),
        localDay: entry.localDay,
        localTime: entry.localTime,
        excerpt: entry.excerpt,
      };
      const pendingId = 'pend-' + String(entry.localDay).replace(/-/g, '') + '-' + sha256(sessionId + '|' + entry.at + '|' + String(entry.turn ?? '')).slice(0, 8);
      const result = writeCapture(pp, config, sessionId, capture, new Date(Number.isFinite(entry.atMs) ? entry.atMs : now.getTime()), {
        taskId: binding && binding.projectKey === projectKey ? binding.taskId : null,
        pendingId,
        idempotent: true,
      });
      done.add(entry.id);
      if (!result.reused) { summary.captured += 1; lastCapturedAt = entry.at ?? null; }
      summary.pendingIds.push(result.pending?.id ?? pendingId);
    }
  } catch (error) {
    summary.ok = false;
    summary.error = String(error?.message ?? error);
  }
  const remaining = entries.filter((e) => !done.has(e.id));
  if (summary.captured > 0) {
    try {
      const state = loadState(pp, now);
      if (lastCapturedAt) state.lastActivityAt = lastCapturedAt;
      state.lastActivitySessionId = sessionId;
      state.totals.turnsCaptured = (Number(state.totals.turnsCaptured) || 0) + summary.captured;
      saveState(pp, state, now);
    } catch (error) {
      summary.ok = false;
      summary.error = 'state: ' + String(error?.message ?? error);
    }
  }
  if (done.size) rewriteStaging(paths, sessionId, remaining);
  summary.replayed = done.size;
  summary.remaining = remaining.length;
  return summary;
}

export function stagingSummary(paths) {
  let files = [];
  try {
    files = fs.readdirSync(paths.stagingDir).filter((n) => n.endsWith('.jsonl'));
  } catch { return { sessions: 0, items: 0 }; }
  let items = 0;
  const sessions = new Set();
  for (const name of files) {
    for (const entry of readJsonLines(path.join(paths.stagingDir, name))) {
      if (!entry || typeof entry !== 'object' || entry.schema !== STAGING_SCHEMA) continue;
      items += 1;
      if (entry.sessionId) sessions.add(entry.sessionId);
    }
  }
  return { sessions: sessions.size, items };
}

// ---------------------------------------------------------------------------
// Activity tracking (called from top-level session events)
// ---------------------------------------------------------------------------

export function touchTrackedSession(paths, input = {}) {
  const now = input.now instanceof Date ? input.now : new Date();
  const iso = nowIso(now);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
  if (!sessionId) return null;
  const index = loadSessionIndex(paths, now);
  const record = index.sessions[sessionId] ?? normalizeSession({}, sessionId);
  record.firstSeenAt = record.firstSeenAt ?? iso;
  record.startedAt = validIso(input.startedAt) ?? record.startedAt ?? record.firstSeenAt;
  record.lastActivityAt = laterIso(record.lastActivityAt, iso) ?? iso;
  if (input.countTurn === true) record.turnCount = (Number(record.turnCount) || 0) + 1;
  if (input.workspace && typeof input.workspace === 'object') {
    record.workspace = { id: input.workspace.id ?? null, path: input.workspace.path ?? null, title: input.workspace.title ?? null };
  }
  index.sessions[sessionId] = record;
  saveSessionIndex(paths, index, now);
  return record;
}

/** Recover a session's current task binding only when it belongs to its bound project. */
export function bindingForBoundSession(paths, sessionId, projectKey) {
  const b = currentBindingForSession(paths, sessionId);
  return b && b.projectKey === projectKey ? b : null;
}

// ---------------------------------------------------------------------------
// Lifecycle / expiry (v0.3, issue #5)
// ---------------------------------------------------------------------------

export function isSessionArchived(record) {
  return record?.status === 'archived' || record?.archive?.state === 'archived';
}

/** Derived expiry view; never mutates the record. */
export function sessionLifecycle(record, config, now = new Date()) {
  const staleDays = Number(config?.archive?.sessionStaleDays ?? 7);
  const archived = isSessionArchived(record);
  const lastMs = Date.parse(String(record?.lastActivityAt ?? ''));
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const age = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / DAY_MS) : 0;
  const expired = !archived && age >= staleDays;
  return {
    archived,
    expired,
    staleDays,
    ageDays: round1(age),
    overdueDays: round1(Math.max(0, age - staleDays)),
    state: record?.archive?.state ?? 'none',
  };
}

/** Later sessions in the same project (newest first), bounded by laterSessionsMax. */
export function laterSessionsFor(index, record, config = {}) {
  const max = Number(config?.archive?.laterSessionsMax ?? 3);
  if (!record?.sessionId || !record?.activeProjectKey || max <= 0) return [];
  const startMs = Date.parse(String(record.startedAt ?? record.firstSeenAt ?? '')) || 0;
  return Object.values(index?.sessions ?? {})
    .filter((s) => s.sessionId !== record.sessionId && s.activeProjectKey === record.activeProjectKey)
    .filter((s) => (Date.parse(String(s.startedAt ?? s.firstSeenAt ?? '')) || 0) > startMs)
    .sort((a, b) => (Date.parse(String(b.startedAt ?? b.firstSeenAt ?? '')) || 0) - (Date.parse(String(a.startedAt ?? a.firstSeenAt ?? '')) || 0))
    .slice(0, max);
}

/**
 * Pure eligibility check for automatic stale-session archiving.
 * Requires: not archived, auto enabled, not cross-project, not in an archived
 * project, at least one completed turn, expired, a later session in the same
 * project, at least one captured log anchor, and remaining auto attempts.
 * `hasLogEvidence` is supplied by the caller (which reads logs) and defaults
 * to true so older pure callers keep working.
 */
export function autoArchiveEligibility({ index, record, config, now = new Date(), projectArchived = false, hasLogEvidence = true }) {
  if (!record) return { eligible: false, reason: 'missing', laterSessions: [] };
  if (isSessionArchived(record)) return { eligible: false, reason: 'archived', laterSessions: [] };
  if (config?.archive?.autoSessionArchive === false) return { eligible: false, reason: 'auto-disabled', laterSessions: [] };
  if (record.crossProject) return { eligible: false, reason: 'cross-project', laterSessions: [] };
  if (projectArchived === true) return { eligible: false, reason: 'project-archived', laterSessions: [] };
  if (!(Number(record.turnCount) >= 1)) return { eligible: false, reason: 'no-turns', laterSessions: [] };
  const life = sessionLifecycle(record, config, now);
  if (!life.expired) return { eligible: false, reason: 'not-expired', laterSessions: [] };
  const later = laterSessionsFor(index, record, config);
  if (!later.length) return { eligible: false, reason: 'no-later-session', laterSessions: [] };
  if (hasLogEvidence === false) return { eligible: false, reason: 'no-log-anchors', laterSessions: later };
  const maxAttempts = Number(config?.archive?.autoAttemptsPerSession ?? 1);
  const attempts = Number(record.archive?.autoAttempts ?? 0);
  if (attempts >= maxAttempts) return { eligible: false, reason: 'auto-attempts-exhausted', laterSessions: later };
  return { eligible: true, reason: 'eligible', laterSessions: later };
}

/** Patch one session's archive state; archived also marks the session status archived. */
export function markSessionArchive(paths, sessionId, patch = {}, now = new Date()) {
  const index = loadSessionIndex(paths, now);
  const record = index.sessions[sessionId];
  if (!record) return null;
  const p = patch && typeof patch === 'object' ? patch : {};
  record.archive = normalizeArchive({ ...record.archive, ...p });
  if (record.archive.state === 'archived' || p.status === 'archived') record.status = 'archived';
  index.sessions[sessionId] = record;
  saveSessionIndex(paths, index, now);
  return record;
}

export function incrementSessionAutoAttempt(paths, sessionId, now = new Date()) {
  const index = loadSessionIndex(paths, now);
  const record = index.sessions[sessionId];
  if (!record) return null;
  record.archive = normalizeArchive({ ...record.archive, autoAttempts: Number(record.archive?.autoAttempts ?? 0) + 1 });
  index.sessions[sessionId] = record;
  saveSessionIndex(paths, index, now);
  return record;
}

/** Restore archive state to `none` after an author reports nothing worth archiving. */
export function resetSessionArchiveState(paths, sessionId, error, now = new Date()) {
  const index = loadSessionIndex(paths, now);
  const record = index.sessions[sessionId];
  if (!record) return null;
  record.archive = normalizeArchive({ ...record.archive, state: 'none', error: error ?? null });
  index.sessions[sessionId] = record;
  saveSessionIndex(paths, index, now);
  return record;
}
