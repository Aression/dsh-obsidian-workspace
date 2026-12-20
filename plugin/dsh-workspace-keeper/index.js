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
  workspacePaths, findWorkspaceRoot, isContentMarkdown,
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
  loadRegistry, listProjects, resolveProject, touchProject, findProject,
  projectPaths, ensureProjectScaffold, listTasks, findTask, createTask,
  currentBindingForSession, recordBinding, buildTaskDigest, loadRuntime, saveRuntime,
  TASK_CLOSED, TASK_STATUSES,
} from './src/projects.js';
import { newRunId, nowIso, readJson, listFiles, parseFrontmatter, toPosix } from './src/util.js';

export const name = 'dsh-workspace-keeper';
export const inject = ['tools', 'agents', 'subagents', 'systemPrompt'];

const PLUGIN_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();
const SWEEP_TICK_MS = 15000;
const POST_TURN_DELAY_MS = 1500;
const MAX_NEEDS_REVIEW_ITEMS = 25;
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
  const scaffolded = new Set();
  const timers = new Set();
  const background = new Set();
  const diagnostics = {
    startedAt: nowIso(new Date()),
    vaultRoot: vault.root ?? null,
    configError: vault.error ?? null,
    lastSweepAt: null,
    lastEventAt: null,
    lastDigestAt: null,
    lastAutoStartAt: null,
    lastAutoResult: null,
    lastError: null,
    lastSkip: null,
  };
  let runningProjectKey = null;
  let disposed = false;

  function reportError(stage, error) {
    diagnostics.lastError = { at: nowIso(new Date()), stage, message: shortError(error) };
    try { ctx.logger?.warn?.('[dsh-workspace-keeper] ' + stage + ': ' + textError(error)); } catch { /* ignore */ }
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
   * Map a top-level DSH session to its stable vault project. DSH Workspace
   * membership (workspaceRegistry.sessionIds) wins over cwd heuristics.
   * Never tracks the vault directory itself.
   */
  function resolveSessionProject(session, now = new Date()) {
    if (!base) return null;
    const sid = session?.header?.id ?? session?.id ?? null;
    const cwd = typeof session?.header?.cwd === 'string' && session.header.cwd ? session.header.cwd : null;
    if (!sid) return null;
    try {
      const { config } = loadConfig(base);
      const result = resolveProject({ paths: base, config, workspaces: listDshWorkspaces(), sessionId: sid, cwd, now });
      if (!result.ok) {
        diagnostics.lastSkip = { at: nowIso(now), sessionId: sid, cwd, reason: result.reason };
        return null;
      }
      if (!scaffolded.has(result.project.key)) {
        ensureProjectScaffold(base, result.project, now);
        scaffolded.add(result.project.key);
      }
      return result.project;
    } catch (error) {
      reportError('resolve-project', error);
      return null;
    }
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
  function digestContextForAssembly(context) {
    if (disposed || !base) return '';
    const session = context?.session ?? null;
    const header = session?.header;
    if (!header || isInternalHeader(header)) return '';
    const sid = sessionIdOf(session);
    if (!sid) return '';
    try {
      const config = loadConfig(base).config;
      if (config.enabled === false) return '';
      const now = new Date();
      const project = resolveSessionProject(session, now);
      if (!project) return '';
      let binding = currentBindingForSession(base, sid);
      if (binding && binding.projectKey && binding.projectKey !== project.key) binding = null;
      const digest = buildTaskDigest(projectPaths(base, project.key), project, { limit: 5, sessionId: sid, binding });
      if (digest) diagnostics.lastDigestAt = nowIso(now);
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
      if (!base || disposed || !event || typeof event.type !== 'string' || !HANDLED_EVENTS.has(event.type)) return;
      const header = session?.header;
      if (!header || isInternalHeader(header)) return;
      const sid = sessionIdOf(session);
      if (!sid) return;
      const now = new Date();
      const nowMs = now.getTime();
      diagnostics.lastEventAt = nowIso(now);
      const { config } = loadConfig(base);
      if (config.enabled === false) return;
      const project = resolveSessionProject(session, now);
      if (!project) return;
      const key = project.key;
      const pp = projectPaths(base, key);
      activityByProject.set(key, nowMs);
      const excluded = Array.isArray(config.capture?.excludeSessions) && config.capture.excludeSessions.includes(sid);
      const captureOn = config.capture?.enabled !== false && !excluded;
      const data = event.data ?? {};
      const turnNo = typeof data.turn === 'number' ? data.turn : null;
      const type = event.type;

      if (type === 'turn/start') {
        activeTurns.set(sid, { projectKey: key, turn: turnNo });
        if (captureOn) beginTurn(store, sid, turnNo);
        return;
      }

      if (!activeTurns.has(sid)) activeTurns.set(sid, { projectKey: key, turn: turnNo });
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
      let wrote = null;
      if (captureOn && capture) {
        try {
          let binding = currentBindingForSession(base, sid);
          if (binding && binding.projectKey && binding.projectKey !== key) binding = null;
          wrote = writeCapture(pp, config, sid, capture, now, { taskId: binding?.taskId ?? null });
        } catch (error) {
          reportError('write-capture', error);
        }
      }
      try {
        const state = loadState(pp, now);
        state.lastActivityAt = nowIso(now);
        state.lastActivitySessionId = sid;
        if (wrote) state.totals.turnsCaptured = (Number(state.totals.turnsCaptured) || 0) + 1;
        saveState(pp, state, now);
      } catch (error) {
        reportError('save-state-after-turn', error);
      }
      try { touchProject(base, key, now); } catch (error) { reportError('touch-project', error); }
      if (wrote) schedulePostTurn(key);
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
      const project = resolveSessionProject(session, now);
      if (project && project.key === projectKey) return agent;
    }
    return null;
  }

  function evaluateProject(projectKey, { force = false, source = 'timer' } = {}) {
    if (disposed || !base || !projectKey || runningProjectKey) return null;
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
      runtime.autoRunsToday = Number(runtime.autoRunsToday || 0) + 1;
      runtime.lastAutoAttemptAt = nowIso(now);
      runtime.lastAutoRunAt = nowIso(now);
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

  function sweepLive(source = 'timer') {
    if (disposed || !base || runningProjectKey) return;
    const agents = liveTopAgents();
    const liveIds = new Set(agents.map((agent) => sessionIdOf(agent.session ?? { header: headerOfAgent(agent) })).filter(Boolean));
    for (const sid of Array.from(activeTurns.keys())) if (!liveIds.has(sid)) activeTurns.delete(sid);
    const now = new Date();
    const keys = new Set();
    for (const agent of agents) {
      const session = agent.session ?? { header: headerOfAgent(agent) };
      const project = resolveSessionProject(session, now);
      if (project) keys.add(project.key);
    }
    if (keys.size === 0) {
      diagnostics.lastSweepAt = nowIso(new Date());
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

  function buildStatus() {
    if (!base) {
      return { ok: false, schema: 'dsh-workspace/status/v2', at: nowIso(new Date()), status: 'not-configured', plugin: { name, version: PLUGIN_VERSION }, error: vault.error ?? null, hint: notConfigured().hint };
    }
    const now = new Date();
    const { config, warnings } = loadConfig(base);
    const registry = loadRegistry(base);
    const projects = listProjects(registry);
    const entries = [];
    const allPending = [];
    for (const project of projects) {
      const pp = projectPaths(base, project.key);
      const pending = readPending(pp);
      allPending.push(...pending);
      const ps = pendingSummary(pending, now.getTime());
      const state = loadState(pp, now);
      const health = computeHealth(pp, config, pending, now);
      entries.push({
        key: project.key,
        title: project.title ?? project.key,
        status: project.status ?? 'active',
        workspaceIds: project.workspaceIds ?? [],
        paths: project.paths ?? [],
        createdAt: project.createdAt ?? null,
        lastActivityAt: project.lastActivityAt ?? null,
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
    let active = 0;
    for (const e of entries) active += activeTurnsForProject(e.key);
    let autoRunsToday = 0;
    try { autoRunsToday = runtime.day === nowIso(now).slice(0, 10) ? Number(runtime.autoRunsToday) || 0 : Number(runtime.autoRunsToday) || 0; } catch { /* ignore */ }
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
      totals: {
        projects: entries.length,
        pendingCount: allPending.length,
        oldestPendingMinutes: ps.oldestMinutes,
        projectsWithPending: entries.filter((e) => e.pending.count > 0).length,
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
        runtime,
      },
      lock: lockRaw ? { runId: lockRaw.runId ?? null, trigger: lockRaw.trigger ?? null, startedAt: lockRaw.startedAt ?? null, expiresAt: lockRaw.expiresAt ?? null } : null,
      mnemon: detectMnemon(config, process.env),
      diagnostics,
    };
  }

  function buildHealth(args = {}, exec = null) {
    const now = new Date();
    const { config } = loadConfig(base);
    const scope = args?.scope === 'project' ? 'project' : 'global';
    if (scope === 'project') {
      const registry = loadRegistry(base);
      let project = null;
      if (typeof args?.project === 'string' && args.project.trim()) project = findProject(registry, args.project.trim());
      if (!project && exec?.agent?.session?.header?.cwd) project = resolveSessionProject(exec.agent.session, now);
      if (!project) {
        return { ok: false, status: 'project-not-found', error: '找不到项目；请提供 project，或在已跟踪工作区的会话中调用。可用项目：' + (listProjects(registry).map((p) => p.key).join(', ') || '（暂无）') };
      }
      const pp = projectPaths(base, project.key);
      const pending = readPending(pp);
      const health = computeHealth(pp, config, pending, now);
      return {
        ...health, ok: true, scope: 'project', project: { key: project.key, title: project.title ?? project.key },
        plugin: { name, version: PLUGIN_VERSION },
        mnemon: detectMnemon(config, process.env),
        auto: { enabled: config.enabled !== false && config.triggers?.auto === true, running: runningProjectKey === project.key, activeTurns: activeTurnsForProject(project.key) },
      };
    }
    const health = aggregateGlobalHealth(config, now);
    return {
      ...health, ok: true, scope: 'global',
      plugin: { name, version: PLUGIN_VERSION },
      mnemon: detectMnemon(config, process.env),
      auto: {
        enabled: config.enabled !== false && config.triggers?.auto === true,
        running: runningProjectKey !== null, runningProject: runningProjectKey,
        activeTurns: totalActiveTurns(), lastSweepAt: diagnostics.lastSweepAt,
        lastAutoStartAt: diagnostics.lastAutoStartAt, lastAutoResult: diagnostics.lastAutoResult,
      },
    };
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

  function resolveProjectArg(args, exec) {
    const registry = loadRegistry(base);
    const refRaw = typeof args?.project === 'string' && args.project.trim()
      ? args.project.trim()
      : (typeof args?.root === 'string' && args.root.trim() ? args.root.trim() : '');
    if (refRaw) {
      let project = findProject(registry, refRaw);
      if (!project) { try { project = findProject(registry, path.resolve(refRaw)); } catch { /* ignore */ } }
      if (project) return { ok: true, project };
      return { ok: false, status: 'project-not-found', error: '找不到 project：' + refRaw + '。可用：' + knownProjectKeys(registry) };
    }
    const session = exec?.agent?.session;
    if (session?.header?.cwd) {
      const project = resolveSessionProject(session, new Date());
      if (project) return { ok: true, project };
    }
    return { ok: false, status: 'no-project', error: '未指定 project，且当前会话 cwd 不属于任何已跟踪工作区。可用：' + knownProjectKeys(registry) };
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
      name: 'workspace_keeper_run',
      description: '手动整理某个已跟踪项目：启动静默 curator 子代理（不打扰主对话），由它消费 pending、更新主题/项目/协作/任务并按规则归档。默认 wait=true；wait=false 立即返回 started。手动不受 auto/cooldown/每日上限限制；同一时刻只允许一轮（busy）。project 可省略，默认当前会话映射的项目。',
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
      description: '只读：列出某个项目的跨会话任务（id/title/status/next/updated 等）。project 可省略（用当前会话项目）；status 可传 open 或 active/waiting/blocked/paused/done/abandoned。',
      parameters: {
        type: 'object',
        properties: {
          project: { type: 'string', description: '可选：项目 key/路径/标题；省略时用当前会话项目。' },
          status: { type: 'string', description: '可选：open（所有未关闭）或某个任务状态。' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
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
      description: '只读：读取一个跨会话任务的 frontmatter 摘要与完整 Markdown 正文（含进展轨迹/决定/来源）。先 get，再决定是否 workspace_task_bind 续做。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 id，如 T-20261220-abcd。' },
          project: { type: 'string', description: '可选：项目 key/路径/标题；省略时在所有项目中按 taskId 查找。' },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
          if (!taskId) return { ok: false, status: 'invalid-task-id', error: 'taskId 必填。' };
          let found = null;
          if (typeof args?.project === 'string' && args.project.trim()) {
            const resolved = resolveProjectArg(args, exec);
            if (!resolved.ok) return resolved;
            found = findTask(base, taskId, resolved.project.key);
          } else {
            found = findTask(base, taskId, null);
          }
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
      description: '把当前会话绑定到一个已有跨会话任务（从本轮起生效，直至改绑）：写入 bindings.jsonl，之后回合的摘录会带上 taskId；不修改任务文件。用户说“继续 T-…”时用。只允许顶层会话调用。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '要续做的任务 id。' },
          project: { type: 'string', description: '可选：项目 key/路径/标题；省略时在所有项目查找。' },
          note: { type: 'string', description: '可选：为什么绑定（记入 binding）。' },
        },
        required: ['taskId'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_task_bind。' };
          const session = sessionOfExec(exec);
          const sid = sessionIdOf(session);
          if (!sid) return { ok: false, status: 'error', error: '当前工具调用缺少会话 id。' };
          const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
          if (!taskId) return { ok: false, status: 'invalid-task-id', error: 'taskId 必填。' };
          let found = null;
          if (typeof args?.project === 'string' && args.project.trim()) {
            const resolved = resolveProjectArg(args, exec);
            if (!resolved.ok) return resolved;
            found = findTask(base, taskId, resolved.project.key);
          } else {
            found = findTask(base, taskId, null);
          }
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
      description: '在当前项目新建一个跨会话任务文件并把当前会话绑定到它（用户说“新任务：…”或开始值得续做的事时用）。只允许顶层会话调用；默认 status=active。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '任务标题（简短）。' },
          goal: { type: 'string', description: '可选：任务目标。' },
          next: { type: 'string', description: '可选：下一步。' },
          status: { type: 'string', enum: ['active', 'waiting', 'blocked', 'paused', 'done', 'abandoned'], description: '默认 active。' },
          project: { type: 'string', description: '可选：项目 key/路径/标题；省略时用当前会话项目。' },
        },
        required: ['title'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (!base) return notConfigured();
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_task_create。' };
          const session = sessionOfExec(exec);
          const sid = sessionIdOf(session);
          if (!sid) return { ok: false, status: 'error', error: '当前工具调用缺少会话 id。' };
          const title = typeof args?.title === 'string' ? args.title.trim() : '';
          if (!title) return { ok: false, status: 'invalid-title', error: 'title 必填，且不能为空。' };
          const status = typeof args?.status === 'string' ? args.status.trim().toLowerCase() : 'active';
          if (!TASK_STATUSES.includes(status)) return { ok: false, status: 'invalid-status', error: '无效 status：' + status + '；可用：' + TASK_STATUSES.join(', ') };
          const now = new Date();
          const sessionProject = session?.header?.cwd ? resolveSessionProject(session, now) : null;
          let project = sessionProject;
          if (typeof args?.project === 'string' && args.project.trim()) {
            const resolved = resolveProjectArg(args, exec);
            if (!resolved.ok) return resolved;
            if (sessionProject && resolved.project.key !== sessionProject.key) {
              return { ok: false, status: 'project-mismatch', error: '当前会话属于 ' + sessionProject.key + '，不能把它的任务建到 ' + resolved.project.key + '；请到对应项目的会话里创建。' };
            }
            project = resolved.project;
          }
          if (!project) return { ok: false, status: 'no-project', error: '当前会话 cwd 不属于任何已跟踪工作区；请在 DSH 工作区的会话中创建任务，或切到对应工作区。' };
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
  ];

  for (const definition of toolDefs) ctx.tools.register(definition);

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', handleSessionEvent);
    let offDigestContext = null;
    try {
      // Order 300: after the core runtime contexts (WORKING_DIRECTORY=100 … PLUGIN_CLIS=220).
      // The callback runs for every assembly; it is pure except for syncing diagnostics and
      // lazily scaffolding the project README on first touch.
      offDigestContext = ctx.systemPrompt.context({
        name: 'workspace-keeper:task-digest',
        order: 300,
        interpolate: false,
        text: digestContextForAssembly,
      });
    } catch (error) { reportError('register-digest-context', error); }
    const tick = setInterval(() => {
      if (disposed) return;
      try { sweepLive('timer'); } catch (error) { reportError('sweep-tick', error); }
    }, SWEEP_TICK_MS);
    addTimer(tick);
    return () => {
      disposed = true;
      try { if (typeof offDigestContext === 'function') offDigestContext(); } catch { /* ignore */ }
      try { if (typeof offEvent === 'function') offEvent(); } catch { /* ignore */ }
      try { clearInterval(tick); } catch { /* ignore */ }
      for (const handle of timers) { try { clearTimeout(handle); } catch { /* ignore */ } }
      timers.clear();
      postTurnTimers.clear();
      activeTurns.clear();
    };
  }, 'dsh-workspace-keeper');

  // Exposed for local unit tests / diagnostics; not part of the DSH contract.
  return {
    sweepLive,
    evaluateProject,
    evaluateRoot: evaluateProject, // v0.1 alias for callers that still use the old name
    handleSessionEvent,
    diagnostics,
    get runningProjectKey() { return runningProjectKey; },
    get runningRoots() { return new Set(runningProjectKey ? [runningProjectKey] : []); },
  };
}
