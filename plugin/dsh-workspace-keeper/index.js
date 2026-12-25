/**
 * dsh-workspace-keeper v0.2 — profile-global DSH host glue.
 *
 * One keeper vault (vaultRoot) serves every DSH workspace. This file only does
 * host integration: capture top-level session events into per-project logs,
 * decide when to wake a silent curator, and expose the keeper/task tools.
 * Everything file-related lives in ./src/*.js and is unit-testable in Node.
 *
 * dsh-mnemon stays OPTIONAL: we only probe its installed version for status
 * and packets. The vault's Markdown and ledgers remain the source of truth.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  loadConfig, loadState, saveState, readPending, pendingSummary,
  workspacePaths, findWorkspaceRoot, isContentMarkdown, isInsideRoot,
} from './src/workspace.js';
import {
  createCaptureStore, beginTurn, observeUserMessage, observeAssistantMessage,
  observeToolCall, finalizeTurn, writeCapture,
} from './src/capture.js';
import { computeHealth } from './src/health.js';
import { detectMnemon } from './src/mnemon.js';
import { evaluateAutoTrigger } from './src/trigger.js';
import { runKeeper, createSubagentInvoker } from './src/keeper.js';
import {
  loadRegistry, listProjects, touchProject, findProject,
  projectPaths, ensureProjectScaffold, listTasks, findTask, createTask,
  currentBindingForSession, recordBinding, buildTaskDigest, loadRuntime, saveRuntime,
  TASK_CLOSED, TASK_STATUSES, projectView, listProjectViews, isProjectArchived,
  archiveAutoBudget, curatorAutoBudget,
} from './src/projects.js';
import {
  loadSessionIndex, routeSession, resolveBoundProject, sessionsForProject, unroutedSessions,
  sessionView, stagingSummary, appendStaging, touchTrackedSession,
  sessionLifecycle, autoArchiveEligibility, laterSessionsFor, isSessionArchived,
} from './src/sessions.js';
import {
  createArchiveRequest, runArchive, loadArchiveRequests, recentArchiveRequests,
  activeRequestFor, autoArchiveReason, plannedArchiveDir, OUTCOMES,
} from './src/archive.js';
import { anchorsForSession, parseProjectLogAnchors, sessionTagFromSessionId } from './src/logs.js';
import { ensureMigrated } from './src/migrate.js';
import { newRunId, nowIso, readJson, listFiles, parseFrontmatter, toPosix, truncate, redactSecrets } from './src/util.js';

export const name = 'dsh-workspace-keeper';
export const inject = ['tools', 'agents', 'subagents', 'systemPrompt'];

const PLUGIN_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();
const SWEEP_TICK_MS = 15000;
const POST_TURN_DELAY_MS = 1500;
const MAX_NEEDS_REVIEW_ITEMS = 25;
const ROUTER_CANDIDATE_LIMIT = 5;
const HANDLED_EVENTS = new Set(['turn/start', 'user/message', 'assistant/message', 'tool/call', 'turn/end']);

function isInternalHeader(header) {
  return Boolean(header) && (header.origin === 'subagent' || header.origin === 'side' || Number(header.delegationDepth ?? 0) > 0);
}

function shortError(error) {
  const text = String(error?.stack || error?.message || error || 'unknown error');
  return text.length > 1200 ? text.slice(0, 1200) + '…' : text;
}

function textError(error) {
  return String(error?.message || error || 'unknown error');
}

function sessionIdOf(session) {
  return session?.header?.id ?? session?.session?.header?.id ?? session?.id ?? null;
}

/**
 * The vault is chosen once per profile, independent of the current cwd.
 * rawConfig comes from the bundle's cordis.patch.yml plugin config row.
 */
function resolveVaultRoot(rawConfig = {}) {
  const fromConfig = typeof rawConfig?.vaultRoot === 'string' ? rawConfig.vaultRoot.trim() : '';
  const fromEnv = typeof process.env.DSH_WORKSPACE_VAULT === 'string' ? process.env.DSH_WORKSPACE_VAULT.trim() : '';
  const raw = fromConfig || fromEnv;
  if (!raw) {
    return { root: null, error: '尚未配置 vaultRoot。请在插件配置中设置 vaultRoot（Obsidian 工作区的绝对路径），或设置环境变量 DSH_WORKSPACE_VAULT。' };
  }
  const abs = path.resolve(raw);
  const root = findWorkspaceRoot(abs);
  if (!root) return { root: null, error: 'vaultRoot 无效：' + abs + ' 内找不到 .dsh-workspace/config.json。' };
  return { root, abs };
}

export function apply(ctx, rawConfig = {}) {
  const vault = resolveVaultRoot(rawConfig);
  const base = vault.root ? workspacePaths(vault.root) : null;

  const store = createCaptureStore();
  const activityByProject = new Map();   // projectKey -> last top-level event time (ms)
  const activeTurns = new Map();         // sessionId -> { projectKey, turn }
  const postTurnTimers = new Map();      // projectKey -> debounce timer
  const lastSweepAt = new Map();         // projectKey -> ms, throttle
  const lastDecisionByProject = new Map();
  const timers = new Set();
  const background = new Set();
  const diagnostics = {
    startedAt: nowIso(new Date()),
    vaultRoot: vault.root ?? null,
    configError: vault.error ?? null,
    lastSweepAt: null,
    lastEventAt: null,
    lastDigestAt: null,
    lastRouterAt: null,
    lastRouteAt: null,
    lastAutoStartAt: null,
    lastAutoResult: null,
    lastArchiveStartAt: null,
    lastArchiveResult: null,
    lastArchiveSkip: null,
    lastArchiveScan: null,
    lastError: null,
    lastSkip: null,
  };
  let runningProjectKey = null;
  let archiveRunning = null;
  let disposed = false;
  let migration = { ok: true, status: 'not-run', dryRun: false };
  const httpDisposers = [];
  const API_BASE = '/api/dsh-workspace-keeper';
  const oneLineText = (value, max = 400) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

  function reportError(stage, error) {
    diagnostics.lastError = { at: nowIso(new Date()), stage, message: shortError(error) };
    try { ctx.logger?.warn?.('[dsh-workspace-keeper] ' + stage + ': ' + textError(error)); } catch { /* ignore */ }
  }

  if (base) {
    try {
      migration = ensureMigrated(base, { now: new Date() });
      diagnostics.migration = { ok: migration.ok, status: migration.status, fromVersion: migration.fromVersion ?? null, backupDir: migration.backupDir ?? null };
      if (!migration.ok) reportError('migration', new Error(migration.error || migration.status || 'migration failed'));
    } catch (error) {
      migration = { ok: false, status: 'migration-failed', error: textError(error) };
      diagnostics.migration = { ok: false, status: migration.status, error: textError(error) };
      reportError('migration', error);
    }
  }

  /** Return a structured error when the vault is unusable; retry a failed migration once per call. */
  function ensureReady() {
    if (!base) return notConfigured();
    if (migration.ok === false) {
      try {
        migration = ensureMigrated(base, { now: new Date() });
        diagnostics.migration = { ok: migration.ok, status: migration.status, fromVersion: migration.fromVersion ?? null, backupDir: migration.backupDir ?? null };
      } catch (error) {
        migration = { ok: false, status: 'migration-failed', error: textError(error) };
        diagnostics.migration = { ok: false, status: migration.status, error: textError(error) };
      }
      if (migration.ok === false) {
        return { ok: false, status: 'migration-failed', error: migration.error || 'v0.2 -> v0.3 迁移失败，未操作项目。', migration };
      }
    }
    return null;
  }

  function notConfigured() {
    return {
      ok: false,
      status: 'not-configured',
      error: vault.error ?? '尚未配置 vaultRoot。',
      hint: '在 DSH profile 的 dsh-workspace-keeper 插件配置里设置 vaultRoot，或设置环境变量 DSH_WORKSPACE_VAULT 后重启 DSH。',
    };
  }

  function addTimer(handle) {
    try { handle.unref?.(); } catch { /* optional */ }
    timers.add(handle);
    return handle;
  }

  function liveAgents() {
    try {
      let service = null;
      try { service = typeof ctx.get === 'function' ? ctx.get('agents') : null; } catch { service = null; }
      if (!service) service = ctx.agents ?? null;
      const list = service && typeof service.list === 'function' ? service.list() : [];
      return Array.isArray(list) ? list : [];
    } catch (error) {
      reportError('agents.list', error);
      return [];
    }
  }

  function headerOfAgent(agent) {
    return agent?.session?.header ?? agent?.header ?? null;
  }

  function liveTopAgents() {
    return liveAgents().filter((agent) => {
      const h = headerOfAgent(agent);
      return h && !isInternalHeader(h);
    });
  }

  function agentForSession(sid) {
    try {
      let service = null;
      try { service = typeof ctx.get === 'function' ? ctx.get('agents') : null; } catch { service = null; }
      if (!service) service = ctx.agents ?? null;
      if (service && typeof service.get === 'function') {
        const found = service.get(sid);
        if (found) return found;
      }
    } catch (error) {
      reportError('agents.get', error);
    }
    return liveAgents().find((agent) => headerOfAgent(agent)?.id === sid || agent?.id === sid) ?? null;
  }

  function listDshWorkspaces() {
    try {
      // DSH documents ctx.get(name) as the inject-free read for optional host
      // capabilities. Reading the ctx.workspaceRegistry property directly first
      // throws "cannot get property ... without inject" unless the plugin
      // declares the service. workspaceRegistry is optional (absent in some
      // harnesses), so we must probe via ctx.get and never require the inject.
      let service = null;
      if (typeof ctx.get === 'function') {
        try { service = ctx.get('workspaceRegistry'); } catch { service = null; }
      }
      if (!service) {
        try { service = ctx.workspaceRegistry ?? null; } catch { service = null; }
      }
      const list = service && typeof service.list === 'function' ? service.list() : [];
      return Array.isArray(list) ? list.slice() : [];
    } catch (error) {
      reportError('workspaceRegistry.list', error);
      return [];
    }
  }

  /**
   * Decide whether a top-level session is tracked at all and collect an
   * optional DSH workspace hint. This is tracking/exclusion only: a workspace
   * hint never creates or selects a project (v0.3 attribution is session-bound).
   */
  function sessionTrackingInfo(session, config, workspaces = [], now = new Date()) {
    const header = session?.header ?? null;
    if (!header || isInternalHeader(header)) return { ok: false, reason: 'internal' };
    const sid = sessionIdOf(session);
    if (!sid) return { ok: false, reason: 'no-session' };
    const cwd = typeof header.cwd === 'string' && header.cwd.trim() ? path.resolve(header.cwd) : null;
    if (cwd && base && isInsideRoot(base.root, cwd)) return { ok: false, reason: 'vault-path' };
    if ((config?.capture?.excludeSessions ?? []).includes(sid)) return { ok: false, reason: 'excluded-session' };
    const wsList = Array.isArray(workspaces) ? workspaces : [];
    let match = wsList.find((ws) => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(sid)) || null;
    if (!match && cwd) {
      const candidates = wsList
        .filter((ws) => typeof ws?.path === 'string' && ws.path && isInsideRoot(ws.path, cwd))
        .sort((a, b) => path.resolve(b.path).length - path.resolve(a.path).length);
      match = candidates[0] || null;
    }
    let wsId = null;
    let wsPath = null;
    let wsTitle = null;
    if (match) {
      wsPath = typeof match.path === 'string' && match.path ? path.resolve(match.path) : cwd;
      wsId = String(match.id ?? ('path:' + toPosix(wsPath ?? '')));
      wsTitle = match.title || (wsPath ? path.basename(wsPath) : '') || '未命名工作区';
    } else if (cwd) {
      wsPath = cwd;
      wsId = 'path:' + toPosix(cwd);
      wsTitle = path.basename(cwd) || '未命名工作区';
    }
    const tracking = config?.tracking ?? {};
    if (wsId && (tracking.excludeWorkspaceIds ?? []).map(String).includes(wsId)) return { ok: false, reason: 'excluded-workspace' };
    const excludedPaths = Array.isArray(tracking.excludePaths) ? tracking.excludePaths : [];
    if (cwd && excludedPaths.some((p) => typeof p === 'string' && p.trim() && isInsideRoot(path.resolve(p), cwd))) {
      return { ok: false, reason: 'excluded-path' };
    }
    const createdAtRaw = header.createdAt;
    const createdMs = Date.parse(String(createdAtRaw ?? ''));
    return {
      ok: true,
      sessionId: sid,
      cwd,
      workspace: (wsId || wsPath) ? { id: wsId, path: wsPath, title: wsTitle } : null,
      startedAt: Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : null,
    };
  }

  function contextPrep(session) {
    if (disposed || !base) return null;
    const header = session?.header;
    if (!header || isInternalHeader(header)) return null;
    const now = new Date();
    const { config } = loadConfig(base);
    if (config.enabled === false) return null;
    const info = sessionTrackingInfo(session, config, listDshWorkspaces(), now);
    if (!info.ok) return null;
    return { session, sid: info.sessionId, info, config, now };
  }

  function activeTurnsForProject(projectKey) {
    let count = 0;
    for (const entry of activeTurns.values()) if (entry.projectKey === projectKey) count += 1;
    return count;
  }

  function totalActiveTurns() {
    return activeTurns.size;
  }

  // ---------------------------------------------------------------------
  // Per-session task digest — contributed as DSH runtime context.
  // systemPrompt.context() is assembled BEFORE the first model request, unlike
  // agent.inject() which only lands in the next admitted step (after the
  // assistant may already have answered). It is a sourced user-role snapshot,
  // not user speech; capture ignores source.kind === 'workspace-keeper'.
  // ---------------------------------------------------------------------
  /** Runtime context: unbound sessions get bounded candidates; bound sessions get a short hint. */
  function routerContextForAssembly(context) {
    const prep = contextPrep(context?.session ?? null);
    if (!prep) return '';
    const { sid, now } = prep;
    try {
      const registry = loadRegistry(base);
      const index = loadSessionIndex(base, now);
      const bound = resolveBoundProject(base, sid, { index, registry, now });
      if (bound) {
        const view = projectView(base, bound.project, { counts: false });
        diagnostics.lastRouterAt = nowIso(now);
        return [
          '[workspace-keeper · 当前项目]',
          '本会话归属项目「' + view.title + '」(' + view.key + ')，status: ' + view.status + '。',
          view.next ? 'next: ' + truncate(view.next, 180) : '',
          '项目级工具只操作本项目；不要自动改绑到别的项目。确需切换时必须由用户明确确认并提供原话（推荐直接新开会话）。',
          '需要续做旧任务时先 workspace_task_get，再 workspace_task_bind；摘要中未列出的任务用 workspace_task_list 查看。',
        ].filter(Boolean).join('\n');
      }
      const candidates = listProjectViews(base, registry, { counts: false })
        .filter((p) => !p.archivedAt && !p.archivePath)
        .slice(0, ROUTER_CANDIDATE_LIMIT);
      const lines = [
        '[workspace-keeper · 项目路由（先路由，再干活）]',
        '本会话尚未归属项目。先判断是延续已有项目，还是开启全新项目；cwd/workspace 相同不是归属证据。',
      ];
      if (candidates.length) {
        lines.push('候选（最多 ' + ROUTER_CANDIDATE_LIMIT + ' 个，按最近活动）：');
        for (const p of candidates) {
          const bits = [];
          if (p.goal && p.goal !== '（待补充）') bits.push('目标: ' + truncate(p.goal, 80));
          if (p.next) bits.push('next: ' + truncate(p.next, 80));
          const activity = p.lastActivityAt ? String(p.lastActivityAt).slice(0, 10) : '未知';
          lines.push('- ' + p.key + ' · ' + p.title + ' · ' + p.status + (bits.length ? ' · ' + bits.join('；') : '') + ' · 最近活动 ' + activity);
        }
      } else {
        lines.push('（暂无已登记项目；若用户明确要开始新主题，再用 create。）');
      }
      lines.push('候选不够时调用 workspace_project_list 查看。确定后、开始干活前调用 workspace_session_route：');
      lines.push('- 延续已有：{action:"attach", projectKey:"<上面的 key>", reason:"为什么是延续", evidence:"用户原话"}');
      lines.push('- 确实全新：{action:"create", title:"...", goal:"可选", reason:"为什么是新项目", evidence:"用户原话"}');
      lines.push('有歧义就先问用户并保持未归属，绝不猜；未路由回合会写入 session 级 staging，不会丢失。不要自动切换项目。');
      diagnostics.lastRouterAt = nowIso(now);
      return lines.join('\n');
    } catch (error) {
      reportError('router-context', error);
      return '';
    }
  }

  function digestContextForAssembly(context) {
    const prep = contextPrep(context?.session ?? null);
    if (!prep) return '';
    try {
      const bound = resolveBoundProject(base, prep.sid, { now: prep.now });
      if (!bound) return '';
      let binding = currentBindingForSession(base, prep.sid);
      if (binding && binding.projectKey && binding.projectKey !== bound.project.key) binding = null;
      const digest = buildTaskDigest(projectPaths(base, bound.project.key), bound.project, { limit: 5, sessionId: prep.sid, binding });
      if (digest) diagnostics.lastDigestAt = nowIso(prep.now);
      return digest || '';
    } catch (error) {
      reportError('digest-context', error);
      return '';
    }
  }

  // ---------------------------------------------------------------------
  // Event capture. Only ordinary top-level DSH sessions become evidence:
  // subagents (including the curator), side chats and delegated sessions
  // are skipped so the keeper never indexes its own bookkeeping.
  // ---------------------------------------------------------------------
  function handleSessionEvent(session, event) {
    try {
      if (!base || disposed || migration.ok === false || !event || typeof event.type !== 'string' || !HANDLED_EVENTS.has(event.type)) return;
      const header = session?.header;
      if (!header || isInternalHeader(header)) return;
      const sid = sessionIdOf(session);
      if (!sid) return;
      const now = new Date();
      const nowMs = now.getTime();
      diagnostics.lastEventAt = nowIso(now);
      const { config } = loadConfig(base);
      if (config.enabled === false) return;
      const info = sessionTrackingInfo(session, config, listDshWorkspaces(), now);
      if (!info.ok) {
        diagnostics.lastSkip = { at: nowIso(now), sessionId: sid, reason: info.reason };
        return;
      }
      try {
        touchTrackedSession(base, {
          sessionId: sid, workspace: info.workspace, startedAt: info.startedAt,
          at: now, countTurn: event.type === 'turn/end', now,
        });
      } catch (error) { reportError('touch-session', error); }
      const bound = resolveBoundProject(base, sid, { now });
      const boundKey = bound?.project?.key ?? null;
      const captureOn = config.capture?.enabled !== false;
      const data = event.data ?? {};
      const turnNo = typeof data.turn === 'number' ? data.turn : null;
      const type = event.type;

      if (type === 'turn/start') {
        activeTurns.set(sid, { projectKey: boundKey, pinnedProjectKey: boundKey, turn: turnNo });
        if (captureOn) beginTurn(store, sid, turnNo);
        return;
      }

      if (!activeTurns.has(sid)) activeTurns.set(sid, { projectKey: boundKey, pinnedProjectKey: boundKey, turn: turnNo });
      const entry = activeTurns.get(sid);
      if (turnNo !== null) entry.turn = turnNo;

      if (type === 'user/message') {
        if (captureOn) observeUserMessage(store, sid, data, entry.turn ?? null);
        return;
      }
      if (type === 'assistant/message') {
        if (captureOn) observeAssistantMessage(store, sid, data);
        return;
      }
      if (type === 'tool/call') {
        if (captureOn) observeToolCall(store, sid, data);
        return;
      }

      // turn/end — always clear the in-memory turn buffer, even if capture is
      // off now, so toggling config mid-turn cannot leak stale text.
      activeTurns.delete(sid);
      const capture = finalizeTurn(store, sid, data, config, now);
      const targetKey = entry.pinnedProjectKey ?? boundKey;
      let targetProject = null;
      if (targetKey) {
        try { targetProject = loadRegistry(base).projects[targetKey] ?? bound?.registry?.projects?.[targetKey] ?? null; } catch { targetProject = null; }
      }
      let wrote = null;
      let staged = null;
      if (captureOn && capture) {
        if (targetKey && targetProject) {
          try {
            let binding = currentBindingForSession(base, sid);
            if (binding && binding.projectKey && binding.projectKey !== targetKey) binding = null;
            wrote = writeCapture(projectPaths(base, targetKey), config, sid, capture, now, { taskId: binding?.taskId ?? null });
          } catch (error) {
            reportError('write-capture', error);
            try { staged = appendStaging(base, sid, capture, now); } catch (stageError) { reportError('stage-capture-after-error', stageError); }
          }
        } else {
          try { staged = appendStaging(base, sid, capture, now); } catch (error) { reportError('stage-capture', error); }
        }
      }
      if (targetKey && targetProject) {
        const pp = projectPaths(base, targetKey);
        activityByProject.set(targetKey, nowMs);
        try {
          const state = loadState(pp, now);
          state.lastActivityAt = nowIso(now);
          state.lastActivitySessionId = sid;
          if (wrote) state.totals.turnsCaptured = (Number(state.totals.turnsCaptured) || 0) + 1;
          saveState(pp, state, now);
        } catch (error) {
          reportError('save-state-after-turn', error);
        }
        try { touchProject(base, targetKey, now); } catch (error) { reportError('touch-project', error); }
        if (wrote) schedulePostTurn(targetKey);
      }
      if (staged) diagnostics.lastStagingAt = nowIso(now);
    } catch (error) {
      reportError('session-event', error);
    }
  }

  function schedulePostTurn(projectKey) {
    if (disposed) return;
    const previous = postTurnTimers.get(projectKey);
    if (previous) { clearTimeout(previous); timers.delete(previous); }
    const handle = setTimeout(() => {
      timers.delete(handle);
      postTurnTimers.delete(projectKey);
      try { evaluateProject(projectKey, { force: true, source: 'turn-end' }); }
      catch (error) { reportError('turn-end-sweep', error); }
    }, POST_TURN_DELAY_MS);
    addTimer(handle);
    postTurnTimers.set(projectKey, handle);
  }

  // ---------------------------------------------------------------------
  // Auto trigger: one global curator at a time, per-project thresholds,
  // global daily budget while a live top-level DSH agent exists for the
  // chosen project. No daemon: DSH must be running.
  // ---------------------------------------------------------------------
  function liveParentForProject(projectKey, now) {
    for (const agent of liveTopAgents()) {
      const session = agent.session ?? { header: headerOfAgent(agent) };
      const sid = sessionIdOf(session);
      const bound = resolveBoundProject(base, sid, { now });
      if (bound && bound.project.key === projectKey) return agent;
    }
    return null;
  }

  function evaluateProject(projectKey, { force = false, source = 'timer' } = {}) {
    if (disposed || !base || migration.ok === false || !projectKey || runningProjectKey) return null;
    const now = new Date();
    const nowMs = now.getTime();
    const { config } = loadConfig(base);
    const interval = Math.max(15, Number(config.triggers?.sweepIntervalSeconds) || 60) * 1000;
    const previousSweep = lastSweepAt.get(projectKey) || 0;
    if (!force && nowMs - previousSweep < interval) return null;
    lastSweepAt.set(projectKey, nowMs);
    if (config.enabled === false || config.triggers?.auto !== true) return null;

    if (activeTurnsForProject(projectKey) > 0) {
      lastDecisionByProject.set(projectKey, {
        at: nowIso(now), source, run: false, reason: 'active-turn', reasons: [],
        detail: { activeTurns: activeTurnsForProject(projectKey) },
      });
      return null;
    }
    const parent = liveParentForProject(projectKey, now);
    if (!parent) {
      lastDecisionByProject.set(projectKey, { at: nowIso(now), source, run: false, reason: 'no-live-parent', reasons: [], detail: {} });
      return null;
    }
    const pp = projectPaths(base, projectKey);
    const pending = readPending(pp);
    const state = loadState(pp, now);
    const runtime = loadRuntime(base, now);
    const parsedActivity = Date.parse(String(state.lastActivityAt ?? ''));
    const lastActivityMs = Math.max(activityByProject.get(projectKey) || 0, Number.isFinite(parsedActivity) ? parsedActivity : 0);
    const decision = evaluateAutoTrigger({ pending, state, config, nowMs, lastActivityMs, runtime });
    lastDecisionByProject.set(projectKey, {
      at: nowIso(now), source, run: decision.run, reason: decision.reason, reasons: decision.reasons, detail: decision.detail,
    });
    if (!decision.run) return decision;
    const project = loadRegistry(base).projects[projectKey];
    if (!project) return decision;
    startAutoRun(projectKey, project, parent, config, decision, now);
    return decision;
  }

  function startAutoRun(projectKey, project, parent, config, decision, now) {
    if (disposed || runningProjectKey) return;
    runningProjectKey = projectKey;
    diagnostics.lastAutoStartAt = nowIso(now);
    try {
      const runtime = loadRuntime(base, now);
      runtime.curatorRunsToday = Number(runtime.curatorRunsToday || 0) + 1;
      runtime.autoRunsToday = runtime.curatorRunsToday + Number(runtime.archiveRunsToday || 0);
      runtime.lastCuratorAutoAt = nowIso(now);
      runtime.lastAutoAttemptAt = nowIso(now);
      runtime.lastAutoRunAt = nowIso(now);
      runtime.lastCuratorProject = projectKey;
      runtime.lastAutoProject = projectKey;
      saveRuntime(base, runtime, now);
    } catch (error) {
      reportError('save-runtime', error);
    }
    const reason = 'auto:' + decision.reason;
    const invokeCurator = createSubagentInvoker({ ctx, parent, config });
    const task = (async () => {
      try {
        const outcome = await runKeeper({
          root: base.root, projectKey, trigger: 'auto', reason, invokeCurator,
        });
        diagnostics.lastAutoResult = {
          at: nowIso(new Date()), ok: outcome?.ok === true, status: outcome?.status ?? 'unknown',
          runId: outcome?.runId ?? null, projectKey, summary: outcome?.summary ?? null,
        };
        if (!outcome?.ok && outcome?.status !== 'locked') {
          reportError('auto-run', new Error((outcome?.status || 'error') + ': ' + (outcome?.error || outcome?.summary || '')));
        }
        return outcome;
      } catch (error) {
        reportError('auto-run', error);
        diagnostics.lastAutoResult = { at: nowIso(new Date()), ok: false, status: 'exception', projectKey, error: textError(error) };
        return null;
      } finally {
        runningProjectKey = null;
      }
    })();
    background.add(task);
    task.then(() => background.delete(task), () => background.delete(task));
  }

  // ---------------------------------------------------------------------
  // Archive pipeline scheduler (v0.3 #3–#8): independent author -> verifier
  // -> atomic commit. Shares the global single-flight lock with the curator.
  // ---------------------------------------------------------------------
  function startArchiveRun(request, parent, config, now = new Date()) {
    if (disposed || !base || archiveRunning) return null;
    if (request.trigger === 'stale-auto' && !request.autoBudgetCounted) {
      // Read-only pre-check. The real charge happens in runArchive after the
      // global lock is held so a lock-busy retry never burns budget.
      const budget = archiveAutoBudget(config, loadRuntime(base, now));
      if (budget.exhausted) {
        diagnostics.lastArchiveSkip = {
          at: nowIso(now), requestId: request.requestId, reason: 'daily-limit',
          used: budget.used, max: budget.max,
        };
        return null;
      }
    }
    archiveRunning = {
      requestId: request.requestId, scope: request.scope, projectKey: request.projectKey,
      sessionId: request.sessionId ?? null, startedAt: nowIso(now),
    };
    diagnostics.lastArchiveStartAt = nowIso(now);
    const invoke = createSubagentInvoker({ ctx, parent, config });
    const task = (async () => {
      try {
        const outcome = await runArchive({
          paths: base, request, config, now,
          invokeAuthor: (p) => invoke({ ...p, label: p.label || 'workspace-keeper-archive-author' }),
          invokeVerifier: (p) => invoke({ ...p, label: p.label || 'workspace-keeper-archive-verifier' }),
        });
        diagnostics.lastArchiveResult = {
          at: nowIso(new Date()), ok: outcome?.ok === true, status: outcome?.status ?? 'unknown',
          requestId: request.requestId, runId: outcome?.runId ?? null, scope: request.scope,
          projectKey: request.projectKey, sessionId: request.sessionId ?? null,
          archivePath: outcome?.archivePath ?? null, error: outcome?.error ?? null,
        };
        if (outcome?.status === 'failed' || (outcome?.ok !== true && outcome?.status !== 'queued')) {
          reportError('archive-run', new Error((outcome?.status || 'error') + ': ' + (outcome?.error || '')));
        }
        return outcome;
      } catch (error) {
        reportError('archive-run', error);
        diagnostics.lastArchiveResult = { at: nowIso(new Date()), ok: false, status: 'exception', requestId: request.requestId, error: textError(error) };
        return null;
      } finally {
        archiveRunning = null;
      }
    })();
    background.add(task);
    task.then(() => background.delete(task), () => background.delete(task));
    return task;
  }

  /** Drain queued archive requests, then evaluate stale sessions (at most one auto start per tick). */
  function processArchiveQueue(source = 'timer') {
    if (disposed || !base || migration.ok === false) return null;
    const now = new Date();
    const scan = {
      at: nowIso(now), source, stopReason: null, evaluated: 0, eligible: 0, started: 0, skipReasons: {},
    };
    diagnostics.lastArchiveScan = scan;
    const noteSkip = (reason, extra = {}) => {
      scan.skipReasons[reason] = (scan.skipReasons[reason] || 0) + 1;
      diagnostics.lastArchiveSkip = { at: nowIso(now), ...extra, reason };
    };
    if (runningProjectKey || archiveRunning) { scan.stopReason = 'busy'; return null; }
    const { config } = loadConfig(base);
    if (config.enabled === false) { scan.stopReason = 'disabled'; return null; }
    const agents = liveTopAgents();
    if (!agents.length) { scan.stopReason = 'no-live-agent'; return null; }
    const defaultParent = agents[0];
    let ledger;
    try { ledger = loadArchiveRequests(base, now); } catch { ledger = { requests: [] }; }
    const queued = ledger.requests
      .filter((r) => r.status === 'queued')
      .sort((a, b) => (Date.parse(String(a.createdAt ?? '')) || 0) - (Date.parse(String(b.createdAt ?? '')) || 0));
    for (const request of queued) {
      if (disposed || runningProjectKey || archiveRunning) { scan.stopReason = 'busy'; return null; }
      const parent = liveParentForProject(request.projectKey, now) || defaultParent;
      const task = startArchiveRun(request, parent, config, now);
      if (task) {
        scan.started += 1;
        scan.stopReason = 'started';
        return null;
      }
      if (request.trigger === 'stale-auto' && !request.autoBudgetCounted) {
        const budget = archiveAutoBudget(config, loadRuntime(base, now));
        if (budget.exhausted) noteSkip('daily-limit', { requestId: request.requestId, projectKey: request.projectKey });
      }
    }
    if (runningProjectKey || archiveRunning) { scan.stopReason = 'busy'; return null; }
    if (config.archive?.autoSessionArchive === false) { scan.stopReason = 'auto-disabled'; return null; }
    const runtime = loadRuntime(base, now);
    const budget = archiveAutoBudget(config, runtime);
    if (budget.exhausted) { scan.stopReason = 'daily-limit'; return null; }
    const registry = loadRegistry(base);
    const index = loadSessionIndex(base, now);
    const anchorsByProject = new Map();
    const hasLogAnchors = (projectKey, sessionId) => {
      if (!anchorsByProject.has(projectKey)) {
        try { anchorsByProject.set(projectKey, parseProjectLogAnchors(base, projectKey)); }
        catch { anchorsByProject.set(projectKey, []); }
      }
      return anchorsForSession(anchorsByProject.get(projectKey), sessionId, sessionTagFromSessionId(sessionId)).length > 0;
    };
    const sessions = Object.values(index.sessions)
      .sort((a, b) => (Date.parse(String(a.lastActivityAt ?? '')) || 0) - (Date.parse(String(b.lastActivityAt ?? '')) || 0));
    for (const record of sessions) {
      if (disposed || runningProjectKey || archiveRunning) { scan.stopReason = 'busy'; break; }
      scan.evaluated += 1;
      const projectKey = record.activeProjectKey;
      const project = projectKey ? registry.projects?.[projectKey] : null;
      if (!project) {
        noteSkip('project-not-found', { sessionId: record.sessionId, projectKey });
        continue;
      }
      const eligibility = autoArchiveEligibility({
        index, record, config, now,
        projectArchived: isProjectArchived(project),
        hasLogEvidence: hasLogAnchors(projectKey, record.sessionId),
      });
      if (!eligibility.eligible) {
        noteSkip(eligibility.reason, { sessionId: record.sessionId, projectKey });
        continue;
      }
      if (activeTurns.has(record.sessionId)) {
        noteSkip('active-turn', { sessionId: record.sessionId, projectKey });
        continue;
      }
      if (activeRequestFor(base, { scope: 'session', projectKey, sessionId: record.sessionId }, now)) {
        noteSkip('active-request', { sessionId: record.sessionId, projectKey });
        continue;
      }
      scan.eligible += 1;
      const parent = liveParentForProject(projectKey, now) || defaultParent;
      const created = createArchiveRequest({
        paths: base, config, scope: 'session', projectKey, sessionId: record.sessionId,
        reason: autoArchiveReason(record, config), trigger: 'stale-auto', actor: 'auto', now, skipReasonValidation: true,
      });
      if (!created.ok) {
        noteSkip(created.status, { sessionId: record.sessionId, projectKey, error: created.error ?? null });
        continue;
      }
      if (created.duplicate) {
        noteSkip('duplicate-request', { sessionId: record.sessionId, projectKey });
        continue;
      }
      const task = startArchiveRun(created.request, parent, config, now);
      if (!task) {
        noteSkip('budget-or-lock', { sessionId: record.sessionId, projectKey });
      } else {
        scan.started += 1;
        scan.stopReason = 'started';
      }
      break;
    }
    return null;
  }

  function sweepLive(source = 'timer') {
    if (disposed || !base || migration.ok === false || runningProjectKey) return;
    const agents = liveTopAgents();
    const liveIds = new Set(agents.map((agent) => sessionIdOf(agent.session ?? { header: headerOfAgent(agent) })).filter(Boolean));
    for (const sid of Array.from(activeTurns.keys())) if (!liveIds.has(sid)) activeTurns.delete(sid);
    const now = new Date();
    const keys = new Set();
    for (const agent of agents) {
      const session = agent.session ?? { header: headerOfAgent(agent) };
      const bound = resolveBoundProject(base, sessionIdOf(session), { now });
      if (bound) keys.add(bound.project.key);
    }
    if (keys.size === 0) {
      diagnostics.lastSweepAt = nowIso(new Date());
      try { processArchiveQueue(source); } catch (error) { reportError('archive-sweep', error); }
      return;
    }
    // Fairness: the project with the oldest pending turn gets the next run.
    let runtime = null;
    try { runtime = loadRuntime(base, now); } catch { runtime = null; }
    const candidates = [];
    for (const key of keys) {
      let oldest = Infinity;
      try {
        for (const p of readPending(projectPaths(base, key))) {
          const t = Number(p.atMs) || Date.parse(String(p.at ?? '')) || 0;
          if (t && t < oldest) oldest = t;
        }
      } catch { /* ignore */ }
      candidates.push({ key, oldest });
    }
    candidates.sort((a, b) => {
      const da = a.oldest === Infinity ? Number.MAX_SAFE_INTEGER : a.oldest;
      const db = b.oldest === Infinity ? Number.MAX_SAFE_INTEGER : b.oldest;
      if (da !== db) return da - db;
      const la = runtime?.lastAutoProject === a.key ? 1 : 0;
      const lb = runtime?.lastAutoProject === b.key ? 1 : 0;
      return la - lb || a.key.localeCompare(b.key);
    });
    for (const candidate of candidates) {
      try { evaluateProject(candidate.key, { force: false, source }); }
      catch (error) { reportError('auto-sweep', error); }
      if (runningProjectKey) break;
      if (disposed) break;
    }
    try { processArchiveQueue(source); } catch (error) { reportError('archive-sweep', error); }
    diagnostics.lastSweepAt = nowIso(new Date());
  }

  // ---------------------------------------------------------------------
  // Read-only views (status/health) and helpers shared by the tools.
  // ---------------------------------------------------------------------
  function needsReviewItems() {
    const files = [];
    for (const dir of [base.inboxDir, base.topicDir, base.projectDir, base.coopDir]) {
      try { files.push(...listFiles(dir)); } catch { /* ignore */ }
    }
    const seen = new Set();
    const items = [];
    for (const file of files) {
      if (!isContentMarkdown(file)) continue;
      const rel = toPosix(path.relative(base.root, file));
      if (seen.has(rel)) continue;
      seen.add(rel);
      let fm;
      try { fm = parseFrontmatter(fs.readFileSync(file, 'utf8')).data; } catch { continue; }
      const status = String(fm.status ?? '').toLowerCase();
      if (status.includes('needs-review')) {
        items.push({ path: rel, status, title: typeof fm.title === 'string' && fm.title ? fm.title : path.basename(file) });
      }
    }
    return { count: items.length, items: items.slice(0, MAX_NEEDS_REVIEW_ITEMS) };
  }

  function aggregateGlobalHealth(config, now) {
    const projects = listProjects(loadRegistry(base));
    const allPending = [];
    const projectHealth = [];
    const staleTasks = [];
    const taskNoNext = [];
    const unboundTurns = [];
    const pendingPerProject = [];
    for (const project of projects) {
      const pp = projectPaths(base, project.key);
      const pending = readPending(pp);
      allPending.push(...pending);
      pendingPerProject.push({ key: project.key, count: pending.length });
      const h = computeHealth(pp, config, pending, now);
      projectHealth.push({
        key: project.key, title: project.title ?? project.key, band: h.band, violationCount: h.violationCount, metrics: h.metrics,
      });
      for (const x of h.details.staleTasks ?? []) staleTasks.push({ ...x, project: project.key });
      for (const x of h.details.taskNoNext ?? []) taskNoNext.push({ ...x, project: project.key });
      for (const x of h.details.unboundTurns ?? []) unboundTurns.push({ ...x, project: project.key });
    }
    const health = computeHealth(base, config, allPending, now);
    health.metrics.staleTasks = staleTasks.length;
    health.metrics.taskNoNext = taskNoNext.length;
    health.metrics.unboundTurns = unboundTurns.length;
    health.details.staleTasks = staleTasks.slice(0, 25);
    health.details.taskNoNext = taskNoNext.slice(0, 25);
    health.details.unboundTurns = unboundTurns.slice(0, 25);
    const violations = [];
    for (const key of Object.keys(health.metrics)) {
      if (health.metrics[key] > health.limits[key]) {
        violations.push({ key, value: health.metrics[key], limit: health.limits[key], message: health.notes[key] });
      }
    }
    health.violations = violations;
    health.violationCount = violations.length;
    health.band = violations.length === 0 ? 'steady' : violations.length === 1 ? 'watch' : 'strained';
    health.projects = projectHealth;
    const ps = pendingSummary(allPending, now.getTime());
    health.backlog = {
      pendingCount: allPending.length,
      oldestPendingMinutes: ps.oldestMinutes,
      projectsWithPending: pendingPerProject.filter((p) => p.count > 0).length,
      pendingByProject: Object.fromEntries(pendingPerProject.map((p) => [p.key, p.count])),
    };
    health.needsReview = needsReviewItems();
    return health;
  }

  function archiveQueueSummary(requests, now, running = null) {
    const queued = requests.filter((r) => r.status === 'queued');
    const active = requests.filter((r) => ['running', 'verifying'].includes(r.status));
    let oldest = null;
    for (const r of queued) {
      const t = Date.parse(String(r.createdAt ?? ''));
      if (Number.isFinite(t) && (oldest === null || t < oldest)) oldest = t;
    }
    return {
      queued: queued.length,
      active: active.length,
      inMemoryRunning: Boolean(running),
      staleAutoQueued: queued.filter((r) => r.trigger === 'stale-auto').length,
      unbudgetedStaleQueued: queued.filter((r) => r.trigger === 'stale-auto' && !r.autoBudgetCounted).length,
      oldestQueuedAt: oldest === null ? null : new Date(oldest).toISOString(),
      oldestQueuedMinutes: oldest === null ? null : Math.max(0, Math.round((now.getTime() - oldest) / 60000)),
    };
  }

  function buildStatus() {
    if (!base) {
      return { ok: false, schema: 'dsh-workspace/status/v2', at: nowIso(new Date()), status: 'not-configured', plugin: { name, version: PLUGIN_VERSION }, error: vault.error ?? null, hint: notConfigured().hint };
    }
    const blocked = ensureReady();
    if (blocked) return { ...blocked, schema: 'dsh-workspace/status/v2', at: nowIso(new Date()), plugin: { name, version: PLUGIN_VERSION } };
    const now = new Date();
    const { config, warnings } = loadConfig(base);
    const registry = loadRegistry(base);
    const sessionIndex = loadSessionIndex(base, now);
    const projects = listProjects(registry);
    const entries = [];
    const allPending = [];
    for (const project of projects) {
      const pp = projectPaths(base, project.key);
      const view = projectView(base, project);
      const sessions = sessionsForProject(sessionIndex, project.key).map(sessionView);
      const pending = readPending(pp);
      allPending.push(...pending);
      const ps = pendingSummary(pending, now.getTime());
      const state = loadState(pp, now);
      const health = computeHealth(pp, config, pending, now);
      entries.push({
        key: project.key,
        title: view.title,
        status: view.status,
        goal: view.goal,
        next: view.next,
        legacy: view.legacy,
        createdBy: view.createdBy,
        workspaceIds: project.workspaceIds ?? [],
        paths: project.paths ?? [],
        createdAt: project.createdAt ?? null,
        updatedAt: view.updatedAt ?? null,
        lastActivityAt: view.lastActivityAt ?? null,
        sessions,
        pending: {
          ...ps,
          items: pending.slice(0, 20).map((item) => ({
            id: item.id, at: item.at, sessionId: item.sessionId, turn: item.turn, taskId: item.taskId ?? null, link: item.link ?? null,
          })),
        },
        state: {
          lastRun: state.lastRun ?? null, lastError: state.lastError ?? null,
          lastActivityAt: state.lastActivityAt ?? null, triggers: state.triggers, totals: state.totals,
        },
        health: {
          band: health.band, violationCount: health.violationCount, metrics: health.metrics,
          violations: health.violations.map((v) => ({ key: v.key, value: v.value, limit: v.limit, message: v.message })),
        },
      });
    }
    const ps = pendingSummary(allPending, now.getTime());
    const runtime = loadRuntime(base, now);
    const lockRaw = readJson(base.lockFile, null);
    const allSessions = Object.values(sessionIndex.sessions).map(sessionView);
    const unrouted = unroutedSessions(sessionIndex).map(sessionView);
    const archiveLedger = loadArchiveRequests(base, now);
    let active = 0;
    for (const e of entries) active += activeTurnsForProject(e.key);
    return {
      ok: true,
      schema: 'dsh-workspace/status/v2',
      at: nowIso(now),
      root: base.root,
      plugin: { name, version: PLUGIN_VERSION },
      enabled: config.enabled !== false,
      title: config.title ?? null,
      config,
      configWarnings: warnings,
      projects: entries,
      registry: { schema: registry.schema, version: registry.version, migratedAt: registry.migration?.migratedAt ?? null },
      sessions: {
        total: allSessions.length,
        open: allSessions.filter((s) => s.status === 'open').length,
        archived: allSessions.filter((s) => s.status === 'archived').length,
        routed: allSessions.filter((s) => s.activeProjectKey).length,
        unrouted: unrouted.length,
        crossProject: allSessions.filter((s) => s.crossProject).length,
        unroutedList: unrouted,
      },
      staging: stagingSummary(base),
      migration: {
        ok: migration.ok !== false,
        status: migration.status ?? null,
        fromVersion: migration.fromVersion ?? null,
        backupDir: registry.migration?.backupDir ?? migration.backupDir ?? null,
        error: migration.error ?? null,
      },
      totals: {
        projects: entries.length,
        pendingCount: allPending.length,
        oldestPendingMinutes: ps.oldestMinutes,
        projectsWithPending: entries.filter((e) => e.pending.count > 0).length,
        unroutedSessions: unrouted.length,
        stagingItems: stagingSummary(base).items,
      },
      auto: {
        enabled: config.enabled !== false && config.triggers?.auto === true,
        running: runningProjectKey !== null,
        runningProject: runningProjectKey,
        activeTurns: active,
        lastSweepAt: diagnostics.lastSweepAt,
        lastDecisions: Object.fromEntries(lastDecisionByProject),
        lastAutoStartAt: diagnostics.lastAutoStartAt,
        lastAutoResult: diagnostics.lastAutoResult,
        budget: { day: runtime.day, ...curatorAutoBudget(config, runtime), lastAt: runtime.lastCuratorAutoAt },
        runtime,
      },
      lock: lockRaw ? { runId: lockRaw.runId ?? null, trigger: lockRaw.trigger ?? null, startedAt: lockRaw.startedAt ?? null, expiresAt: lockRaw.expiresAt ?? null } : null,
      archive: {
        running: archiveRunning ? { ...archiveRunning } : null,
        autoSessionArchive: config.archive?.autoSessionArchive !== false,
        budget: { day: runtime.day, ...archiveAutoBudget(config, runtime), lastAt: runtime.lastArchiveAutoAt },
        queue: archiveQueueSummary(archiveLedger.requests, now, archiveRunning),
        lastScan: diagnostics.lastArchiveScan
          ? { ...diagnostics.lastArchiveScan, skipReasons: { ...diagnostics.lastArchiveScan.skipReasons } }
          : null,
        skipReasons: diagnostics.lastArchiveScan ? { ...diagnostics.lastArchiveScan.skipReasons } : {},
        lockBusy: Boolean(lockRaw),
        lastStartAt: diagnostics.lastArchiveStartAt ?? null,
        lastResult: diagnostics.lastArchiveResult ?? null,
        lastSkip: diagnostics.lastArchiveSkip ?? null,
        recentRequests: recentArchiveRequests(base, 10, now).map(requestView),
      },
      mnemon: detectMnemon(config, process.env),
      diagnostics,
    };
  }

  function buildHealth(args = {}, exec = null) {
    const blocked = ensureReady();
    if (blocked) return blocked;
    const now = new Date();
    const { config, warnings } = loadConfig(base);
    const scope = args?.scope === 'project' ? 'project' : 'global';
    if (scope === 'project') {
      const registry = loadRegistry(base);
      let project = null;
      if (typeof args?.project === 'string' && args.project.trim()) project = findProject(registry, args.project.trim());
      if (!project && exec) {
        const sid = sessionIdOf(sessionOfExec(exec));
        const bound = resolveBoundProject(base, sid, { now, registry });
        if (bound) project = bound.project;
      }
      if (!project) {
        return { ok: false, status: 'project-not-found', error: '找不到项目；请提供 project，或先在当前会话 workspace_session_route 归属项目。可用项目：' + (listProjects(registry).map((p) => p.key).join(', ') || '（暂无）') };
      }
      const pp = projectPaths(base, project.key);
      const pending = readPending(pp);
      const health = computeHealth(pp, config, pending, now);
      const runtime = loadRuntime(base, now);
      return {
        ...health, ok: true, scope: 'project', project: { key: project.key, title: project.title ?? project.key },
        plugin: { name, version: PLUGIN_VERSION },
        mnemon: detectMnemon(config, process.env),
        configWarnings: warnings,
        auto: {
          enabled: config.enabled !== false && config.triggers?.auto === true,
          running: runningProjectKey === project.key, activeTurns: activeTurnsForProject(project.key),
          budget: { day: runtime.day, ...curatorAutoBudget(config, runtime), lastAt: runtime.lastCuratorAutoAt },
        },
      };
    }
    const health = aggregateGlobalHealth(config, now);
    const runtime = loadRuntime(base, now);
    const archiveLedger = loadArchiveRequests(base, now);
    return {
      ...health, ok: true, scope: 'global',
      plugin: { name, version: PLUGIN_VERSION },
      mnemon: detectMnemon(config, process.env),
      configWarnings: warnings,
      auto: {
        enabled: config.enabled !== false && config.triggers?.auto === true,
        running: runningProjectKey !== null, runningProject: runningProjectKey,
        activeTurns: totalActiveTurns(), lastSweepAt: diagnostics.lastSweepAt,
        lastAutoStartAt: diagnostics.lastAutoStartAt, lastAutoResult: diagnostics.lastAutoResult,
        budget: { day: runtime.day, ...curatorAutoBudget(config, runtime), lastAt: runtime.lastCuratorAutoAt },
      },
      archive: {
        enabled: config.enabled !== false && config.archive?.autoSessionArchive !== false,
        running: archiveRunning ? { ...archiveRunning } : null,
        budget: { day: runtime.day, ...archiveAutoBudget(config, runtime), lastAt: runtime.lastArchiveAutoAt },
        queue: archiveQueueSummary(archiveLedger.requests, now, archiveRunning),
        lastScan: diagnostics.lastArchiveScan
          ? { ...diagnostics.lastArchiveScan, skipReasons: { ...diagnostics.lastArchiveScan.skipReasons } }
          : null,
        skipReasons: diagnostics.lastArchiveScan ? { ...diagnostics.lastArchiveScan.skipReasons } : {},
        lastStartAt: diagnostics.lastArchiveStartAt ?? null,
        lastResult: diagnostics.lastArchiveResult ?? null,
        lastSkip: diagnostics.lastArchiveSkip ?? null,
      },
    };
  }

  // ---------------------------------------------------------------------
  // Board (sidebar) + archive HTTP API (v0.3 #7/#8)
  // ---------------------------------------------------------------------
  function requestView(r) {
    return {
      requestId: r.requestId, scope: r.scope, projectKey: r.projectKey, sessionId: r.sessionId ?? null,
      reason: r.reason, trigger: r.trigger, actor: r.actor, outcome: r.outcome ?? null,
      status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt,
      startedAt: r.startedAt ?? null, finishedAt: r.finishedAt ?? null,
      runId: r.runId ?? null, archivePath: r.archivePath ?? null, error: r.error ?? null,
      autoAttemptCounted: r.autoAttemptCounted === true,
      autoBudgetCounted: r.autoBudgetCounted === true,
      autoBudgetDay: r.autoBudgetDay ?? null,
    };
  }

  function buildBoard(now = new Date()) {
    if (!base) return notConfigured();
    const blocked = ensureReady();
    if (blocked) return blocked;
    const { config } = loadConfig(base);
    const registry = loadRegistry(base);
    const sessionIndex = loadSessionIndex(base, now);
    const ledger = loadArchiveRequests(base, now);
    const activeReq = (scope, projectKey, sessionId = null) => ledger.requests.find((r) =>
      ['queued', 'running', 'verifying'].includes(r.status)
      && r.scope === scope && r.projectKey === projectKey
      && (scope === 'project' || r.sessionId === sessionId)) ?? null;
    const views = listProjectViews(base, registry, { counts: true });
    const projects = views.map((view) => {
      const project = registry.projects[view.key];
      const sessions = sessionsForProject(sessionIndex, view.key).map((record) => {
        const life = sessionLifecycle(record, config, now);
        const req = activeReq('session', view.key, record.sessionId);
        return {
          ...sessionView(record),
          lifecycle: life,
          laterSessions: laterSessionsFor(sessionIndex, record, config).map((s) => s.sessionId),
          archiveRequest: req ? requestView(req) : null,
          archiveTarget: !life.archived && !req
            ? plannedArchiveDir(base, { scope: 'session', projectKey: view.key, sessionId: record.sessionId, now }).relFile
            : (record.archive?.archivePath ?? null),
        };
      });
      const projectReq = activeReq('project', view.key, null);
      const archiveState = project?.archive && typeof project.archive === 'object'
        ? (project.archive.state ?? 'none')
        : (project?.archivedAt ? 'archived' : 'none');
      return {
        ...view,
        archiveState,
        archiveError: project?.archive?.error ?? null,
        archiveRequest: projectReq ? requestView(projectReq) : null,
        archiveTarget: !isProjectArchived(project) && !projectReq
          ? plannedArchiveDir(base, { scope: 'project', projectKey: view.key, now }).relFile
          : (project?.archivePath ?? null),
        sessions,
      };
    });
    const unrouted = unroutedSessions(sessionIndex).map((record) => ({
      ...sessionView(record),
      lifecycle: sessionLifecycle(record, config, now),
    }));
    const recentRequests = ledger.requests.slice(-20).reverse().map(requestView);
    return {
      ok: true,
      schema: 'dsh-workspace/board/v1',
      generatedAt: nowIso(now),
      summary: {
        projects: projects.length,
        activeProjects: projects.filter((p) => p.status !== 'done' && p.archiveState !== 'archived' && !p.archivedAt).length,
        archivedProjects: projects.filter((p) => p.archiveState === 'archived' || Boolean(p.archivedAt)).length,
        openSessions: projects.reduce((n, p) => n + p.sessions.filter((s) => s.lifecycle.archived === false).length, 0),
        archivedSessions: projects.reduce((n, p) => n + p.sessions.filter((s) => s.lifecycle.archived === true).length, 0),
        unrouted: unrouted.length,
        pendingArchiveRequests: ledger.requests.filter((r) => ['queued', 'running', 'verifying'].includes(r.status)).length,
        running: archiveRunning ? { ...archiveRunning } : null,
        auto: {
          enabled: config.enabled !== false,
          running: runningProjectKey !== null,
          runningProjectKey,
          archiveRunning: Boolean(archiveRunning),
        },
      },
      projects,
      unrouted,
      recentRequests,
    };
  }

  function hostIsLoopback(host) {
    const h = String(host ?? '').trim().toLowerCase();
    if (!h) return false;
    if (h.startsWith('[')) {
      const end = h.indexOf(']');
      const name = end > 0 ? h.slice(1, end) : '';
      return name === '::1' || name === '0:0:0:0:0:0:0:1';
    }
    const name = h.split(':')[0];
    return name === 'localhost' || name === '127.0.0.1' || name === '0.0.0.0' || /^127\./.test(name);
  }

  /** Loopback / same-origin fence matching dsh-ide-git: reject cross-site browser calls. */
  function isTrustedRequest(req) {
    const headers = req?.headers ?? {};
    const host = String(headers.host ?? '').trim();
    if (hostIsLoopback(host)) return true;
    const site = String(headers['sec-fetch-site'] ?? '').trim().toLowerCase();
    if (site === 'same-origin' || site === 'same-site') return true;
    for (const raw of [headers.origin, headers.referer]) {
      if (!raw) continue;
      try {
        const u = new URL(String(raw));
        if (host && u.host.toLowerCase() === host.toLowerCase()) return true;
      } catch { /* ignore malformed */ }
    }
    return false;
  }

  function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.statusCode = statusCode;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', String(Buffer.byteLength(body)));
    res.end(body);
  }

  function readJsonBody(req, limit = 1 << 20) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { reject(new Error('请求体过大')); try { req.destroy?.(); } catch { /* ignore */ } return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) { resolve({}); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('请求体不是合法 JSON')); }
      });
      req.on('error', reject);
    });
  }

  async function handleApiHttp(req, res, pathname) {
    try {
      if (!isTrustedRequest(req)) return sendJson(res, 403, { ok: false, status: 'forbidden', error: '只允许本机同源请求。' });
      const method = String(req?.method ?? 'GET').toUpperCase();
      if (pathname === API_BASE + '/board') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, status: 'method-not-allowed', error: 'GET only' });
        const board = buildBoard();
        if (board?.ok !== true) return sendJson(res, board?.status === 'not-configured' ? 503 : 500, board);
        return sendJson(res, 200, board);
      }
      if (pathname === API_BASE + '/archive-status') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, status: 'method-not-allowed', error: 'GET only' });
        const now = new Date();
        const requests = base ? recentArchiveRequests(base, 20, now) : [];
        const { config, warnings } = base ? loadConfig(base) : { config: null, warnings: [] };
        const runtime = base ? loadRuntime(base, now) : null;
        const ledger = base ? loadArchiveRequests(base, now) : { requests: [] };
        return sendJson(res, 200, {
          ok: true, schema: 'dsh-workspace/archive-status/v1', at: nowIso(now),
          running: archiveRunning ? { ...archiveRunning } : null,
          autoSessionArchive: config ? config.archive?.autoSessionArchive !== false : null,
          budget: runtime ? { day: runtime.day, ...archiveAutoBudget(config, runtime), lastAt: runtime.lastArchiveAutoAt } : null,
          queue: archiveQueueSummary(ledger.requests, now, archiveRunning),
          lastScan: diagnostics.lastArchiveScan
            ? { ...diagnostics.lastArchiveScan, skipReasons: { ...diagnostics.lastArchiveScan.skipReasons } }
            : null,
          skipReasons: diagnostics.lastArchiveScan ? { ...diagnostics.lastArchiveScan.skipReasons } : {},
          configWarnings: warnings,
          requests: requests.map(requestView),
        });
      }
      if (pathname === API_BASE + '/archive') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, status: 'method-not-allowed', error: 'POST only' });
        if (!base) return sendJson(res, 503, notConfigured());
        const blocked = ensureReady();
        if (blocked) return sendJson(res, 503, blocked);
        const { config } = loadConfig(base);
        if (config.enabled === false) return sendJson(res, 403, { ok: false, status: 'disabled', error: 'vault 已停用。' });
        let body;
        try { body = await readJsonBody(req); } catch (error) { return sendJson(res, 400, { ok: false, status: 'invalid-body', error: textError(error) }); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { ok: false, status: 'invalid-body', error: '请求体必须是 JSON 对象。' });
        const scope = body.scope === 'session' ? 'session' : (body.scope === 'project' ? 'project' : null);
        if (!scope) return sendJson(res, 400, { ok: false, status: 'invalid-scope', error: 'scope 必须是 session 或 project。' });
        const projectKey = typeof body.projectKey === 'string' ? body.projectKey.trim() : '';
        const sessionId = scope === 'session' && typeof body.sessionId === 'string' ? body.sessionId.trim() : null;
        const now = new Date();
        const registry = loadRegistry(base);
        const project = registry.projects[projectKey];
        if (!project) return sendJson(res, 404, { ok: false, status: 'project-not-found', error: '找不到项目：' + (projectKey || '（空）') });
        if (scope === 'session') {
          if (!sessionId) return sendJson(res, 400, { ok: false, status: 'invalid-session', error: 'scope=session 必须提供 sessionId。' });
          const index = loadSessionIndex(base, now);
          const session = index.sessions[sessionId];
          if (!session) return sendJson(res, 404, { ok: false, status: 'session-not-found', error: '找不到会话：' + sessionId });
          if (session.activeProjectKey !== projectKey) return sendJson(res, 409, { ok: false, status: 'session-not-bound', error: '会话未归属该项目。' });
          if (isSessionArchived(session)) return sendJson(res, 409, { ok: false, status: 'already-archived', error: '会话已归档。', archivePath: session.archive?.archivePath ?? null });
          if (activeTurns.has(sessionId)) return sendJson(res, 409, { ok: false, status: 'turn-active', error: '该会话正在执行回合，结束后再归档。' });
        } else {
          if (isProjectArchived(project)) return sendJson(res, 409, { ok: false, status: 'already-archived', error: '项目已归档。', archivePath: project.archivePath ?? null });
          if (activeTurnsForProject(projectKey) > 0) return sendJson(res, 409, { ok: false, status: 'turn-active', error: '该项目有正在执行的回合，结束后再归档。' });
        }
        const created = createArchiveRequest({
          paths: base, config, scope, projectKey, sessionId,
          reason: body.reason, trigger: 'sidebar', actor: 'sidebar',
          outcome: scope === 'project' ? (body.outcome ?? 'completed') : null, now,
        });
        if (!created.ok) {
          const code = ['invalid-reason', 'invalid-outcome'].includes(created.status) ? 400
            : (['project-not-found', 'session-not-found'].includes(created.status) ? 404 : 409);
          return sendJson(res, code, created);
        }
        if (created.duplicate) {
          return sendJson(res, 200, { ok: true, duplicate: true, request: requestView(created.request), message: '已有进行中的归档请求，不会重复启动。' });
        }
        let started = false;
        const parent = liveParentForProject(projectKey, now) || liveTopAgents()[0] || null;
        if (parent && !runningProjectKey && !archiveRunning) {
          started = Boolean(startArchiveRun(created.request, parent, config, now));
        }
        const latest = loadArchiveRequests(base, new Date()).requests.find((r) => r.requestId === created.request.requestId) ?? created.request;
        return sendJson(res, 200, {
          ok: true, duplicate: false, started, request: requestView(latest),
          message: started ? '已启动归档流水线。' : '请求已排队；有可用会话且空闲时会自动处理。',
        });
      }
      return sendJson(res, 404, { ok: false, status: 'not-found', error: '未知 API 路径。' });
    } catch (error) {
      reportError('http-api', error);
      try { sendJson(res, 500, { ok: false, status: 'error', error: textError(error) }); } catch { /* ignore */ }
    }
  }

  function attachHttpRoutes(scopedCtx) {
    if (disposed) return;
    let ws = null;
    try { ws = typeof scopedCtx?.get === 'function' ? scopedCtx.get('webServer') : null; } catch { ws = null; }
    if (!ws) { try { ws = scopedCtx?.webServer ?? null; } catch { ws = null; } }
    if (!ws || typeof ws.register !== 'function') return;
    const handler = (req, res) => {
      let pathname = '/';
      try { pathname = new URL(String(req?.url ?? '/'), 'http://dsh.local').pathname; }
      catch { pathname = String(req?.url ?? '/').split('?')[0]; }
      return handleApiHttp(req, res, pathname);
    };
    try {
      const off = ws.register({ kind: 'prefix', path: API_BASE, handler, auth: 'anonymous' });
      if (typeof off === 'function') httpDisposers.push(off);
    } catch (error) { reportError('http-register', error); }
  }

  function setupHttp() {
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['webServer'], (scoped) => attachHttpRoutes(scoped ?? ctx));
        return;
      } catch (error) { reportError('http-inject', error); }
    }
    attachHttpRoutes(ctx);
  }

  // ---------------------------------------------------------------------
  // Tool helpers
  // ---------------------------------------------------------------------
  function isSubagentCaller(exec) {
    return isInternalHeader(exec?.agent?.session?.header ?? null);
  }

  function knownProjectKeys(registry) {
    return listProjects(registry).map((p) => p.key).join(', ') || '（暂无）';
  }

  function boundContextForExec(exec) {
    const sid = sessionIdOf(sessionOfExec(exec));
    if (!sid) return { ok: false, status: 'no-session', error: '当前工具调用缺少会话 id，无法确定所属项目。' };
    const bound = resolveBoundProject(base, sid);
    if (!bound) {
      return {
        ok: false, status: 'not-routed',
        error: '当前会话尚未归属任何项目。先调用 workspace_project_list 看候选，再用 workspace_session_route 明确 attach 或 create；有歧义先问用户。',
      };
    }
    return { ok: true, project: bound.project, session: bound.session, registry: bound.registry };
  }

  function resolveProjectArg(args, exec) {
    const bound = boundContextForExec(exec);
    if (!bound.ok) return bound;
    const refRaw = typeof args?.project === 'string' && args.project.trim()
      ? args.project.trim()
      : (typeof args?.root === 'string' && args.root.trim() ? args.root.trim() : '');
    if (!refRaw) return { ok: true, project: bound.project, session: bound.session };
    let project = findProject(bound.registry, refRaw);
    if (!project) { try { project = findProject(bound.registry, path.resolve(refRaw)); } catch { /* ignore */ } }
    if (!project) {
      return { ok: false, status: 'project-not-found', error: '找不到 project：' + refRaw + '。可用：' + knownProjectKeys(bound.registry) };
    }
    if (project.key !== bound.project.key) {
      return {
        ok: false, status: 'project-mismatch',
        error: '当前会话归属项目 ' + bound.project.key + '，项目级工具不能操作 ' + project.key + '；不自动改绑。请新开会话，或由用户明确确认切换。',
        boundProjectKey: bound.project.key, requestedProjectKey: project.key,
      };
    }
    return { ok: true, project: bound.project, session: bound.session };
  }

  function taskView(task) {
    return {
      id: task.id, projectKey: task.projectKey ?? null, title: task.title, status: task.status,
      goal: task.goal ?? '', next: task.next ?? '', created: task.created ?? '', updated: task.updated ?? '',
      lastSession: task.lastSession ?? '', lastTurn: task.lastTurn ?? '', rel: task.rel ?? null,
    };
  }

  function taskContextFor(found) {
    try {
      const registry = loadRegistry(base);
      const project = registry.projects[found.projectKey];
      return { key: found.projectKey, title: project?.title ?? found.projectKey };
    } catch {
      return { key: found.projectKey, title: found.projectKey };
    }
  }

  function sessionOfExec(exec) {
    return exec?.agent?.session ?? null;
  }

  // ---------------------------------------------------------------------
  // Tools (registered as raw ToolDefinitions so we need not import dsh-tools)
  // ---------------------------------------------------------------------
  const jsonText = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  const output = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => jsonText(value) };

  const toolDefs = [
    {
      name: 'workspace_keeper_status',
      description: '只读：查看 profile 级 keeper 状态：vaultRoot、所有已跟踪项目、各自 pending/上次运行/健康摘要、自动触发调度状态与 dsh-mnemon 探测。不调用 curator，不写文件。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      async execute() {
        try { return buildStatus(); }
        catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_keeper_health',
      description: '只读：实时计算健康信号（11 项 metrics/limits/violations/band 与明细）。scope=global 聚合所有项目并附 backlog/needsReview；scope=project 查看单个项目并可指定 project。不调用 curator，不写文件。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['global', 'project'], description: '默认 global：所有项目；project：仅单个项目。' },
          project: { type: 'string', description: '可选 project key/路径/标题；scope=project 且省略时用当前会话的项目。' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          return buildHealth(args ?? {}, exec);
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_project_list',
      description: '只读：列出 vault 里的逻辑项目（projectKey、title、status、goal、next、最近活动、open 任务数、pending 数、legacy 标记与当前会话归属）。路由拿不准时用它多看几个候选；不因 cwd 相同而推断归属。',
      parameters: {
        type: 'object',
        properties: {
          includeArchived: { type: 'boolean', description: '可选，默认 false；true 时也列出已归档项目。' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          const now = new Date();
          const registry = loadRegistry(base);
          const all = listProjectViews(base, registry);
          const projects = args?.includeArchived === true ? all : all.filter((p) => !p.archivedAt && !p.archivePath);
          const sid = sessionIdOf(sessionOfExec(exec));
          const bound = sid ? resolveBoundProject(base, sid, { now, registry }) : null;
          return {
            ok: true, schema: 'dsh-workspace/projects/v3', at: nowIso(now),
            count: projects.length, projects,
            current: bound ? { projectKey: bound.project.key, sessionId: sid } : null,
            hint: '这只是候选清单，不是归属结论。延续旧项目用 attach，确为全新主题用 create；有歧义先问用户。',
          };
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_session_route',
      description: '明确把当前顶层会话归属到一个逻辑项目：action=attach 已有项目，或 action=create 新建项目（创建时 title 必填、goal 可选）。reason 必填；create 必须避免同名/近似标题。已归属会话默认拒绝改绑（SESSION_ALREADY_BOUND）；只有用户明确要求切换时才可带 userConfirmed=true + userQuote 原话，session 会标 crossProject，旧日志保留。只允许顶层会话调用。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['attach', 'create'], description: 'attach=延续已有项目；create=创建并绑定全新项目。' },
          projectKey: { type: 'string', description: 'attach 必填：目标 projectKey（来自项目清单/候选）。' },
          title: { type: 'string', description: 'create 必填：简洁的项目标题。' },
          goal: { type: 'string', description: 'create 可选：一句话项目目标。' },
          reason: { type: 'string', description: '必填：为什么判断为延续或新建（写入 routing 账本与证据）。' },
          evidence: { type: 'string', description: '可选但建议：支持判断的用户原话摘录（写入项目创建理由，脱敏截断）。' },
          userConfirmed: { type: 'boolean', description: '仅显式 switch 时 true：用户明确确认从当前项目切到另一个项目。默认 false，不能自动改绑。' },
          userQuote: { type: 'string', description: '显式 switch 必填：用户确认切换的原话摘录。' },
        },
        required: ['action', 'reason'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_session_route。' };
          const session = sessionOfExec(exec);
          if (!session) return { ok: false, status: 'error', error: '当前工具调用没有可用的主会话 agent。' };
          const sid = sessionIdOf(session);
          if (!sid) return { ok: false, status: 'invalid-session', error: '当前工具调用缺少会话 id。' };
          const now = new Date();
          const { config } = loadConfig(base);
          if (config.enabled === false) return { ok: false, status: 'disabled', error: 'vault 已停用（enabled=false），不能路由。' };
          const info = sessionTrackingInfo(session, config, listDshWorkspaces(), now);
          if (!info.ok) return { ok: false, status: 'untracked-session', reason: info.reason, error: '当前会话不被跟踪（' + info.reason + '），不能归属项目。' };
          const result = routeSession({
            paths: base, config, sessionId: sid, workspace: info.workspace,
            action: args?.action, projectKey: args?.projectKey, title: args?.title, goal: args?.goal,
            reason: args?.reason, evidence: args?.evidence, userConfirmed: args?.userConfirmed,
            userQuote: args?.userQuote, now,
          });
          if (result.ok) {
            diagnostics.lastRouteAt = nowIso(now);
            const entry = activeTurns.get(sid);
            if (entry) entry.projectKey = result.project.key;
          }
          return result;
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_keeper_run',
      description: '手动整理当前会话归属的项目：启动静默 curator 子代理（不打扰主对话），由它消费 pending、更新主题/项目/协作/任务。默认 wait=true；wait=false 立即返回 started。手动不受 auto/cooldown/每日上限限制；同一时刻只允许一轮（busy）。project 可省略，默认当前会话归属的项目；未路由或 target 不一致会拒绝。归档不走 curator：用 workspace_session_close / workspace_project_close 或看板。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: '可选：项目 key、DSH 工作区路径、工作区 id 或标题；省略时用当前会话的项目。' },
          root: { type: 'string', description: '兼容 v0.1 的可选别名：等价于 project（可传工作区路径）。' },
          reason: { type: 'string', description: '可选：为什么现在整理（写入回执与账本）。' },
          wait: { type: 'boolean', description: '可选，默认 true；false 时后台启动并立即返回 started。' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_keeper_run（防递归）。' };
          if (!exec?.agent) return { ok: false, status: 'error', error: '当前工具调用没有可用的主会话 agent，无法启动 curator。' };
          if (runningProjectKey) return { ok: false, status: 'busy', runningProject: runningProjectKey, error: '已有一轮整理在运行（全局单飞）；请稍后再试，或看 workspace_keeper_status。' };
          const resolved = resolveProjectArg(args ?? {}, exec);
          if (!resolved.ok) return resolved;
          const project = resolved.project;
          const { config } = loadConfig(base);
          if (config.enabled === false) return { ok: false, status: 'disabled', error: 'vault 已停用：.dsh-workspace/config.json 的 enabled=false。' };
          try { ensureProjectScaffold(base, project, new Date()); } catch { /* runKeeper reports real errors */ }
          const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 500) : '主会话请求整理工作区（' + project.key + '）';
          const wait = args?.wait !== false;
          const now = new Date();
          const runId = newRunId(now);
          const invokeCurator = createSubagentInvoker({ ctx, parent: exec.agent, config });
          runningProjectKey = project.key;
          const task = (async () => {
            try {
              return await runKeeper({ root: base.root, projectKey: project.key, runId, trigger: 'manual', reason, invokeCurator });
            } catch (error) {
              reportError('manual-run', error);
              return { ok: false, status: 'error', root: base.root, projectKey: project.key, runId, trigger: 'manual', error: textError(error), summary: textError(error) };
            } finally {
              runningProjectKey = null;
            }
          })();
          background.add(task);
          task.then(() => background.delete(task), () => background.delete(task));
          if (!wait) {
            return { ok: true, schema: 'dsh-workspace/run-result/v1', status: 'started', root: base.root, projectKey: project.key, projectTitle: project.title ?? project.key, runId, trigger: 'manual', reason, waited: false, message: '已启动静默 curator。用 workspace_keeper_status 或 .dsh-workspace/journal.jsonl 查看结果。' };
          }
          return await task;
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_task_list',
      description: '只读：列出当前会话归属项目的跨会话任务（id/title/status/next/updated 等）。project 可省略（用当前会话归属项目）；若给出则必须与归属项目一致。未归属会被拒绝（先 workspace_session_route）；status 可传 open 或 active/waiting/blocked/paused/done/abandoned。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: '可选：项目 key/路径/标题；必须等于当前会话归属项目。' },
          status: { type: 'string', description: '可选：open（所有未关闭）或某个任务状态。' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          const resolved = resolveProjectArg(args ?? {}, exec);
          if (!resolved.ok) return resolved;
          const project = resolved.project;
          const pp = projectPaths(base, project.key);
          let tasks = listTasks(pp, project.key);
          const statusFilter = typeof args?.status === 'string' ? args.status.trim().toLowerCase() : '';
          if (statusFilter === 'open') tasks = tasks.filter((t) => !TASK_CLOSED.has(t.status));
          else if (statusFilter) tasks = tasks.filter((t) => t.status === statusFilter);
          const sid = sessionIdOf(sessionOfExec(exec));
          let binding = sid ? currentBindingForSession(base, sid) : null;
          if (binding && binding.projectKey && binding.projectKey !== project.key) binding = null;
          return {
            ok: true, schema: 'dsh-workspace/tasks/v2', project: { key: project.key, title: project.title ?? project.key },
            count: tasks.length, tasks: tasks.map(taskView),
            binding: binding ? { taskId: binding.taskId, at: binding.at, via: binding.via ?? null } : null,
          };
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_task_get',
      description: '只读：读取当前会话归属项目中一个跨会话任务的 frontmatter 摘要与完整 Markdown 正文（含进展轨迹/决定/来源）。先 get，再决定是否 workspace_task_bind 续做；未归属或跨项目会被拒绝。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 id，如 T-20261220-abcd。' },
          project: { type: 'string', description: '可选：项目 key/路径/标题；必须等于当前会话归属项目。' },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
          if (!taskId) return { ok: false, status: 'invalid-task-id', error: 'taskId 必填。' };
          const resolved = resolveProjectArg(args ?? {}, exec);
          if (!resolved.ok) return resolved;
          const found = findTask(base, taskId, resolved.project.key);
          if (!found) return { ok: false, status: 'not-found', error: '找不到任务：' + taskId };
          const project = taskContextFor(found);
          const content = fs.readFileSync(found.task.abs, 'utf8');
          const sid = sessionIdOf(sessionOfExec(exec));
          let binding = sid ? currentBindingForSession(base, sid) : null;
          if (binding && binding.taskId !== taskId) binding = null;
          return {
            ok: true, schema: 'dsh-workspace/task/v2', project,
            task: taskView(found.task), content,
            binding: binding ? { taskId: binding.taskId, at: binding.at, via: binding.via ?? null } : null,
          };
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_task_bind',
      description: '把当前会话绑定到其归属项目中的一个已有跨会话任务（从本轮起生效，直至改绑）：写入 bindings.jsonl，之后回合的摘录会带上 taskId；不修改任务文件。当前会话未路由或任务属于别的项目会被拒绝。用户说“继续 T-…”时用。只允许顶层会话调用。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '要续做的任务 id。' },
          project: { type: 'string', description: '可选：项目 key/路径/标题；必须等于当前会话归属项目。' },
          note: { type: 'string', description: '可选：为什么绑定（记入 binding）。' },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_task_bind。' };
          const session = sessionOfExec(exec);
          const sid = sessionIdOf(session);
          if (!sid) return { ok: false, status: 'error', error: '当前工具调用缺少会话 id。' };
          const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
          if (!taskId) return { ok: false, status: 'invalid-task-id', error: 'taskId 必填。' };
          const resolved = resolveProjectArg(args ?? {}, exec);
          if (!resolved.ok) return resolved;
          const found = findTask(base, taskId, resolved.project.key);
          if (!found) return { ok: false, status: 'not-found', error: '找不到任务：' + taskId };
          const turn = activeTurns.get(sid)?.turn ?? null;
          const binding = recordBinding(base, {
            sessionId: sid, taskId, projectKey: found.projectKey, turn, via: 'tool',
            note: typeof args?.note === 'string' ? args.note : '',
          });
          return {
            ok: true, schema: 'dsh-workspace/binding/v1', binding, project: taskContextFor(found), task: taskView(found.task),
            message: '已把当前会话绑定到 ' + taskId + '（自本轮起）；之后回合的摘录会带上 taskId。',
          };
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_task_create',
      description: '在当前会话归属项目中新建一个跨会话任务文件并把当前会话绑定到它（用户说“新任务：…”或开始值得续做的事时用）。未归属必须先 workspace_session_route；不能建到别的项目。只允许顶层会话调用；默认 status=active。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '任务标题（简短）。' },
          goal: { type: 'string', description: '可选：任务目标。' },
          next: { type: 'string', description: '可选：下一步。' },
          status: { type: 'string', enum: ['active', 'waiting', 'blocked', 'paused', 'done', 'abandoned'], description: '默认 active。' },
          project: { type: 'string', description: '可选：项目 key/路径/标题；必须等于当前会话归属项目。' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_task_create。' };
          const session = sessionOfExec(exec);
          const sid = sessionIdOf(session);
          if (!sid) return { ok: false, status: 'error', error: '当前工具调用缺少会话 id。' };
          const title = typeof args?.title === 'string' ? args.title.trim() : '';
          if (!title) return { ok: false, status: 'invalid-title', error: 'title 必填，且不能为空。' };
          const status = typeof args?.status === 'string' ? args.status.trim().toLowerCase() : 'active';
          if (!TASK_STATUSES.includes(status)) return { ok: false, status: 'invalid-status', error: '无效 status：' + status + '；可用：' + TASK_STATUSES.join(', ') };
          const now = new Date();
          const resolved = resolveProjectArg(args ?? {}, exec);
          if (!resolved.ok) return resolved;
          const project = resolved.project;
          ensureProjectScaffold(base, project, now);
          const created = createTask(base, project, {
            title, goal: typeof args?.goal === 'string' ? args.goal : '', next: typeof args?.next === 'string' ? args.next : '',
            status, sessionId: sid,
          }, now);
          const turn = activeTurns.get(sid)?.turn ?? null;
          const binding = recordBinding(base, {
            sessionId: sid, taskId: created.taskId, projectKey: project.key, turn, via: 'tool', note: 'workspace_task_create',
          });
          return {
            ok: true, schema: 'dsh-workspace/task/v2', project: { key: project.key, title: project.title ?? project.key },
            task: taskView(created.task), taskId: created.taskId, rel: created.rel, binding,
            message: '已创建并绑定任务 ' + created.taskId + '；继续用 workspace_task_get 读详情。',
          };
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_session_close',
      description: '结束当前会话的阶段归档（仅顶层、已归属会话）：由独立归档作者撰写阶段归档候选、独立只读 verifier 一次性核查，通过后才写入 归档/<YYYY>/<projectKey>--session-<tag>/归档说明.md 并更新 归档/索引.md；不修改项目状态；核查/格式不通过则 fail closed、不落盘。reason 必填（用户明确说结束/归档/收尾本会话的原话）。默认 wait=true；已有整理/归档运行或 wait=false 时返回 queued。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '必填：用户明确表示结束本会话 / 阶段归档的原话或理由。' },
          wait: { type: 'boolean', description: '可选，默认 true；false 时排队并立即返回 queued。' },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_session_close。' };
          const session = sessionOfExec(exec);
          const sid = sessionIdOf(session);
          if (!sid) return { ok: false, status: 'error', error: '当前工具调用缺少会话 id。' };
          const bound = boundContextForExec(exec);
          if (!bound.ok) return bound;
          const { config } = loadConfig(base);
          if (config.enabled === false) return { ok: false, status: 'disabled', error: 'vault 已停用。' };
          const now = new Date();
          const reason = oneLineText(redactSecrets(args?.reason ?? args?.userQuote ?? ''), 500);
          if (!reason) return { ok: false, status: 'invalid-reason', error: 'reason 必填：请提供用户明确表示结束本会话 / 阶段归档的原话。' };
          if (isSessionArchived(bound.session)) {
            return { ok: true, status: 'already-archived', requestId: bound.session.archive?.requestId ?? null, archivePath: bound.session.archive?.archivePath ?? null, message: '本会话已归档。' };
          }
          const created = createArchiveRequest({
            paths: base, config, scope: 'session', projectKey: bound.project.key, sessionId: sid,
            reason, trigger: 'conversation', actor: 'conversation', now,
          });
          if (!created.ok) return created;
          if (created.duplicate) {
            return {
              ok: true, status: created.request.status, duplicate: true, requestId: created.request.requestId,
              runId: created.request.runId ?? null, archivePath: created.request.archivePath ?? null,
              message: '已有进行中的归档请求，不会重复启动。',
            };
          }
          const wait = args?.wait !== false;
          if (!wait || runningProjectKey || archiveRunning) {
            return {
              ok: true, status: 'queued', requestId: created.request.requestId, runId: null,
              message: wait ? '已有整理/归档在运行；请求已排队，稍后会自动开始。' : '请求已排队。',
            };
          }
          const parent = exec?.agent ?? null;
          if (!parent) return { ok: true, status: 'queued', requestId: created.request.requestId, message: '没有可用的主会话 agent；请求已排队。' };
          const task = startArchiveRun(created.request, parent, config, now);
          if (!task) return { ok: true, status: 'queued', requestId: created.request.requestId, message: '归档暂不可用；请求已排队。' };
          return await task;
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_project_close',
      description: '项目收尾归档（仅顶层、仅当前会话归属项目）：对当前项目做完整阶段归档（scope=project），由独立归档作者 + 独立只读 verifier 流水线核查通过后才落盘：写入 归档/<YYYY>/<projectKey>/归档说明.md、更新 归档/索引.md、项目 status=done 与 README frontmatter 归档链接（不覆盖人工正文）。outcome 默认 completed（completed|abandoned|superseded）；核查/格式失败不改项目状态。reason 必填（用户明确说项目收尾/结束/归档的原话）。默认 wait=true；已有整理/归档运行或 wait=false 时返回 queued。',
      parameters: {
        type: 'object',
        properties: {
          outcome: { type: 'string', enum: ['completed', 'abandoned', 'superseded'], description: '可选，默认 completed。' },
          reason: { type: 'string', description: '必填：用户明确表示项目收尾/归档的原话或理由。' },
          project: { type: 'string', description: '可选：项目 key/路径/标题；必须等于当前会话归属项目。' },
          wait: { type: 'boolean', description: '可选，默认 true；false 时排队并立即返回 queued。' },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const blocked = ensureReady();
          if (blocked) return blocked;
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_project_close。' };
          const resolved = resolveProjectArg(args ?? {}, exec);
          if (!resolved.ok) return resolved;
          const project = resolved.project;
          const { config } = loadConfig(base);
          if (config.enabled === false) return { ok: false, status: 'disabled', error: 'vault 已停用。' };
          const now = new Date();
          const outcome = args?.outcome == null || args.outcome === '' ? 'completed' : String(args.outcome);
          if (!OUTCOMES.includes(outcome)) return { ok: false, status: 'invalid-outcome', error: 'outcome 必须是 completed|abandoned|superseded。' };
          const reason = oneLineText(redactSecrets(args?.reason ?? args?.userQuote ?? ''), 500);
          if (!reason) return { ok: false, status: 'invalid-reason', error: 'reason 必填：请提供用户明确表示项目收尾/归档的原话。' };
          if (isProjectArchived(project)) {
            return { ok: true, status: 'already-archived', archivePath: project.archivePath ?? null, message: '项目已归档。' };
          }
          const created = createArchiveRequest({
            paths: base, config, scope: 'project', projectKey: project.key, reason,
            trigger: 'conversation', actor: 'conversation', outcome, now,
          });
          if (!created.ok) return created;
          if (created.duplicate) {
            return {
              ok: true, status: created.request.status, duplicate: true, requestId: created.request.requestId,
              runId: created.request.runId ?? null, archivePath: created.request.archivePath ?? null,
              message: '已有进行中的归档请求，不会重复启动。',
            };
          }
          const wait = args?.wait !== false;
          if (!wait || runningProjectKey || archiveRunning) {
            return {
              ok: true, status: 'queued', requestId: created.request.requestId, runId: null,
              message: wait ? '已有整理/归档在运行；请求已排队，稍后会自动开始。' : '请求已排队。',
            };
          }
          const parent = exec?.agent ?? null;
          if (!parent) return { ok: true, status: 'queued', requestId: created.request.requestId, message: '没有可用的主会话 agent；请求已排队。' };
          const task = startArchiveRun(created.request, parent, config, now);
          if (!task) return { ok: true, status: 'queued', requestId: created.request.requestId, message: '归档暂不可用；请求已排队。' };
          return await task;
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
  ];

  for (const definition of toolDefs) ctx.tools.register(definition);

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', handleSessionEvent);
    let offDigestContext = null;
    let offRouterContext = null;
    try {
      // Order 290: route/current-project hint before the task digest (300).
      // Runtime context is not user speech; capture ignores it and nothing here writes files.
      offRouterContext = ctx.systemPrompt.context({
        name: 'workspace-keeper:project-router',
        order: 290,
        interpolate: false,
        text: routerContextForAssembly,
      });
    } catch (error) { reportError('register-router-context', error); }
    try {
      // Order 300: after the core runtime contexts (WORKING_DIRECTORY=100 … PLUGIN_CLIS=220).
      // The callback runs for every assembly; it is read-only except for diagnostics.
      offDigestContext = ctx.systemPrompt.context({
        name: 'workspace-keeper:task-digest',
        order: 300,
        interpolate: false,
        text: digestContextForAssembly,
      });
    } catch (error) { reportError('register-digest-context', error); }
    try { setupHttp(); } catch (error) { reportError('http-setup', error); }
    const tick = setInterval(() => {
      if (disposed) return;
      try { sweepLive('timer'); } catch (error) { reportError('sweep-tick', error); }
    }, SWEEP_TICK_MS);
    addTimer(tick);
    return () => {
      disposed = true;
      try { if (typeof offRouterContext === 'function') offRouterContext(); } catch { /* ignore */ }
      try { if (typeof offDigestContext === 'function') offDigestContext(); } catch { /* ignore */ }
      try { if (typeof offEvent === 'function') offEvent(); } catch { /* ignore */ }
      try { clearInterval(tick); } catch { /* ignore */ }
      for (const handle of timers) { try { clearTimeout(handle); } catch { /* ignore */ } }
      timers.clear();
      postTurnTimers.clear();
      activeTurns.clear();
      for (const off of httpDisposers) { try { off(); } catch { /* ignore */ } }
      httpDisposers.length = 0;
    };
  }, 'dsh-workspace-keeper');

  // Exposed for local unit tests / diagnostics; not part of the DSH contract.
  return {
    sweepLive,
    evaluateProject,
    evaluateRoot: evaluateProject, // v0.1 alias for callers that still use the old name
    handleSessionEvent,
    processArchiveQueue,
    buildBoard,
    handleApiHttp,
    diagnostics,
    get runningProjectKey() { return runningProjectKey; },
    get runningRoots() { return new Set(runningProjectKey ? [runningProjectKey] : []); },
    get archiveRunning() { return archiveRunning ? { ...archiveRunning } : null; },
  };
}
