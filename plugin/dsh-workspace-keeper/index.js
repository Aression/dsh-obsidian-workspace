/**
 * dsh-workspace-keeper — thinnest possible DSH host integration.
 *
 * Responsibilities kept here (everything else is in ./src/*.js and testable):
 *   - subscribe to top-level DSH session events, feed the turn capture store,
 *     append the daily log + a pending item at turn/end;
 *   - decide when to wake a silent curator (thresholds / idle / after-turn),
 *     using live agents only (no resident agent => no automatic run);
 *   - expose workspace_keeper_status / workspace_keeper_health / workspace_keeper_run.
 *
 * dsh-mnemon is an OPTIONAL memory layer, never a dependency: we only probe its
 * installed version for status/health/packet. The files in this workspace stay
 * the source of truth (see README.md and docs/设计说明.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  loadConfig, loadState, saveState, readPending, pendingSummary,
  workspacePaths, findWorkspaceRoot,
} from './src/workspace.js';
import {
  createCaptureStore, beginTurn, observeUserMessage, observeAssistantMessage,
  observeToolCall, finalizeTurn, writeCapture,
} from './src/capture.js';
import { computeHealth } from './src/health.js';
import { detectMnemon } from './src/mnemon.js';
import { evaluateAutoTrigger } from './src/trigger.js';
import { runKeeper, createSubagentInvoker } from './src/keeper.js';
import { newRunId, nowIso, readJson } from './src/util.js';

export const name = 'dsh-workspace-keeper';
export const inject = ['tools', 'agents', 'subagents'];

const PLUGIN_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '0.0.0'; }
  catch { return '0.0.0'; }
})();
const SWEEP_TICK_MS = 15000;
const POST_TURN_DELAY_MS = 1500;
const SESSION_CACHE_LIMIT = 512;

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

export function apply(ctx, rawConfig = {}) {
  // `rawConfig` is accepted for compatibility with Cordis plugin config rows;
  // all tunables live in <workspace>/.dsh-workspace/config.json so that they can
  // differ per workspace and be inspected by status.
  void rawConfig;
  const store = createCaptureStore();
  const activityByRoot = new Map();      // root -> last top-level event time (ms)
  const sessionRoots = new Map();        // sessionId -> workspace root
  const activeTurns = new Map();         // sessionId -> { root, turn }
  const runningRoots = new Set();        // auto or manual keeper run in flight in this host
  const lastSweepAt = new Map();         // root -> ms, throttle
  const lastDecisionByRoot = new Map();  // root -> { at, source, run, reason, reasons, detail }
  const timers = new Set();
  const postTurnTimers = new Map();      // root -> debounce timer
  const background = new Set();          // promises that still own a run
  const diagnostics = {
    startedAt: nowIso(new Date()),
    lastSweepAt: null,
    lastEventAt: null,
    lastAutoStartAt: null,
    lastAutoResult: null,
    lastError: null,
  };
  let disposed = false;

  function reportError(stage, error) {
    diagnostics.lastError = { at: nowIso(new Date()), stage, message: shortError(error) };
    try { ctx.logger?.warn?.('[dsh-workspace-keeper] ' + stage + ': ' + textError(error)); } catch { /* logging must not break capture */ }
  }

  function daysNow() { return new Date(); }

  function sessionIdOf(session) {
    return session?.header?.id ?? session?.id ?? null;
  }

  function rootForSession(session) {
    const sid = sessionIdOf(session);
    const cwd = session?.header?.cwd;
    if (!sid || typeof cwd !== 'string' || !cwd) return null;
    const cached = sessionRoots.get(sid);
    if (cached) return cached;
    const root = findWorkspaceRoot(cwd);
    if (root) {
      if (sessionRoots.size >= SESSION_CACHE_LIMIT) sessionRoots.delete(sessionRoots.keys().next().value);
      sessionRoots.set(sid, root);
    }
    return root;
  }

  function activeTurnsForRoot(root) {
    let count = 0;
    for (const entry of activeTurns.values()) if (entry.root === root) count += 1;
    return count;
  }

  function liveAgents() {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents;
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

  function rootOfAgent(agent) {
    const cwd = headerOfAgent(agent)?.cwd;
    return typeof cwd === 'string' && cwd ? findWorkspaceRoot(cwd) : null;
  }

  function findParentForRoot(root) {
    for (const agent of liveAgents()) {
      const header = headerOfAgent(agent);
      if (!header || isInternalHeader(header)) continue;
      if (rootOfAgent(agent) === root) return agent;
    }
    return null;
  }

  function addTimer(handle) {
    try { handle.unref?.(); } catch { /* optional */ }
    timers.add(handle);
    return handle;
  }

  // ---------------------------------------------------------------------
  // Event capture: only top-level, ordinary DSH sessions become evidence.
  // Subagents (including our own curator), side chats and delegated sessions
  // are never captured, so the keeper can never index its own bookkeeping.
  // ---------------------------------------------------------------------
  function handleSessionEvent(session, event) {
    try {
      if (!event || typeof event.type !== 'string') return;
      const header = session?.header;
      if (!header || isInternalHeader(header)) return;
      const sid = sessionIdOf(session);
      if (!sid) return;
      const type = event.type;
      if (type !== 'turn/start' && type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/call' && type !== 'turn/end') return;
      const root = rootForSession(session);
      if (!root) return;
      const now = new Date();
      const nowMs = now.getTime();
      activityByRoot.set(root, nowMs);
      diagnostics.lastEventAt = nowIso(now);
      const paths = workspacePaths(root);
      const { config } = loadConfig(paths);
      if (config.enabled === false) return;
      const excluded = Array.isArray(config.capture?.excludeSessions) && config.capture.excludeSessions.includes(sid);
      const captureOn = config.capture?.enabled !== false && !excluded;
      const data = event.data ?? {};
      if (type === 'turn/start') {
        activeTurns.set(sid, { root, turn: typeof data.turn === 'number' ? data.turn : null });
        if (captureOn) beginTurn(store, sid, typeof data.turn === 'number' ? data.turn : null);
        return;
      }
      if (type === 'user/message') {
        if (!activeTurns.has(sid)) activeTurns.set(sid, { root, turn: null });
        if (captureOn) observeUserMessage(store, sid, data, activeTurns.get(sid)?.turn ?? null);
        return;
      }
      if (type === 'assistant/message') {
        if (!activeTurns.has(sid)) activeTurns.set(sid, { root, turn: typeof data.turn === 'number' ? data.turn : null });
        if (captureOn) observeAssistantMessage(store, sid, data);
        return;
      }
      if (type === 'tool/call') {
        if (!activeTurns.has(sid)) activeTurns.set(sid, { root, turn: typeof data.turn === 'number' ? data.turn : null });
        if (captureOn) observeToolCall(store, sid, data);
        return;
      }
      // turn/end — always clear the in-memory turn buffer, even if capture is
      // off now, so that toggling config mid-turn cannot leak stale text.
      activeTurns.delete(sid);
      const capture = finalizeTurn(store, sid, data, config, now);
      let wrote = null;
      if (captureOn && capture) {
        try {
          wrote = writeCapture(paths, config, sid, capture, now);
        } catch (error) {
          reportError('write-capture', error);
        }
      }
      try {
        const state = loadState(paths, now);
        state.lastActivityAt = nowIso(now);
        state.lastActivitySessionId = sid;
        if (wrote) state.totals.turnsCaptured = (Number(state.totals.turnsCaptured) || 0) + 1;
        saveState(paths, state, now);
      } catch (error) {
        reportError('save-state-after-turn', error);
      }
      if (wrote) schedulePostTurn(root);
    } catch (error) {
      reportError('session-event', error);
    }
  }

  function schedulePostTurn(root) {
    if (disposed) return;
    const previous = postTurnTimers.get(root);
    if (previous) { clearTimeout(previous); timers.delete(previous); }
    const handle = setTimeout(() => {
      timers.delete(handle);
      postTurnTimers.delete(root);
      try { evaluateRoot(root, { force: true, source: 'turn-end' }); }
      catch (error) { reportError('turn-end-sweep', error); }
    }, POST_TURN_DELAY_MS);
    addTimer(handle);
    postTurnTimers.set(root, handle);
  }

  // ---------------------------------------------------------------------
  // Automatic curator trigger: only while at least one live top-level DSH
  // agent is anchored in the workspace, and never in the middle of a turn.
  // This keeps file snapshots stable and avoids racing an active editor.
  // ---------------------------------------------------------------------
  function evaluateRoot(root, { force = false, source = 'timer' } = {}) {
    if (disposed || runningRoots.has(root)) return;
    const now = daysNow();
    const nowMs = now.getTime();
    const paths = workspacePaths(root);
    const { config } = loadConfig(paths);
    const interval = Math.max(15, Number(config.triggers?.sweepIntervalSeconds) || 60) * 1000;
    const previousSweep = lastSweepAt.get(root) || 0;
    if (!force && nowMs - previousSweep < interval) return;
    lastSweepAt.set(root, nowMs);
    if (config.enabled === false || config.triggers?.auto !== true) return;
    if (activeTurnsForRoot(root) > 0) {
      lastDecisionByRoot.set(root, { at: nowIso(now), source, run: false, reason: 'active-turn', reasons: [], detail: { activeTurns: activeTurnsForRoot(root) } });
      return;
    }
    const parent = findParentForRoot(root);
    if (!parent) return; // no live top-level session => never auto-run
    const pending = readPending(paths);
    const state = loadState(paths, now);
    const parsedActivity = Date.parse(String(state.lastActivityAt ?? ''));
    const lastActivityMs = Math.max(activityByRoot.get(root) || 0, Number.isFinite(parsedActivity) ? parsedActivity : 0);
    const decision = evaluateAutoTrigger({ pending, state, config, nowMs, lastActivityMs });
    lastDecisionByRoot.set(root, { at: nowIso(now), source, run: decision.run, reason: decision.reason, reasons: decision.reasons, detail: decision.detail });
    if (!decision.run) return;
    startAutoRun(root, parent, config, decision, now);
  }

  function startAutoRun(root, parent, config, decision, now) {
    if (disposed || runningRoots.has(root)) return;
    runningRoots.add(root);
    diagnostics.lastAutoStartAt = nowIso(now);
    const reason = 'auto:' + decision.reason;
    const invokeCurator = createSubagentInvoker({ ctx, parent, config });
    const task = (async () => {
      try {
        const outcome = await runKeeper({ root, trigger: 'auto', reason, invokeCurator });
        diagnostics.lastAutoResult = {
          at: nowIso(new Date()), ok: outcome?.ok === true, status: outcome?.status ?? 'unknown',
          runId: outcome?.runId ?? null, summary: outcome?.summary ?? null,
        };
        if (!outcome?.ok && outcome?.status !== 'locked') reportError('auto-run', new Error((outcome?.status || 'error') + ': ' + (outcome?.error || outcome?.summary || '')));
        return outcome;
      } catch (error) {
        reportError('auto-run', error);
        diagnostics.lastAutoResult = { at: nowIso(new Date()), ok: false, status: 'exception', error: textError(error) };
        return null;
      } finally {
        runningRoots.delete(root);
      }
    })();
    background.add(task);
    task.then(() => background.delete(task), () => background.delete(task));
  }

  function sweepLive(source = 'timer') {
    if (disposed) return;
    const agents = liveAgents();
    const top = agents.filter((agent) => { const h = headerOfAgent(agent); return h && !isInternalHeader(h); });
    const liveIds = new Set(top.map((agent) => sessionIdOf(agent.session)).filter(Boolean));
    for (const sid of Array.from(activeTurns.keys())) if (!liveIds.has(sid)) activeTurns.delete(sid);
    const roots = new Set();
    for (const agent of top) { const root = rootOfAgent(agent); if (root) roots.add(root); }
    for (const root of roots) {
      try { evaluateRoot(root, { force: false, source }); }
      catch (error) { reportError('auto-sweep', error); }
    }
    diagnostics.lastSweepAt = nowIso(new Date());
  }

  // ---------------------------------------------------------------------
  // Tool helpers
  // ---------------------------------------------------------------------
  function resolveToolRoot(args, exec) {
    const sessionCwd = exec?.agent?.session?.header?.cwd || null;
    const raw = typeof args?.root === 'string' ? args.root.trim() : '';
    let start;
    if (raw) start = path.isAbsolute(raw) ? raw : path.resolve(sessionCwd || process.cwd(), raw);
    else start = sessionCwd || process.cwd();
    const root = findWorkspaceRoot(start);
    if (!root) return { root: null, error: '找不到工作区：从 ' + start + ' 向上没有 .dsh-workspace/config.json。请确认当前 cwd，或把 root 指向工作区（或其内任意路径）。' };
    return { root };
  }

  function isSubagentCaller(exec) {
    return isInternalHeader(exec?.agent?.session?.header ?? null);
  }

  function buildStatus(root) {
    const now = new Date();
    const paths = workspacePaths(root);
    const { config, warnings } = loadConfig(paths);
    const state = loadState(paths, now);
    const pending = readPending(paths);
    const ps = pendingSummary(pending, now.getTime());
    const health = computeHealth(paths, config, pending, now);
    const mnemon = detectMnemon(config, process.env);
    const lock = readJson(paths.lockFile, null);
    return {
      ok: true,
      schema: 'dsh-workspace/status/v1',
      at: nowIso(now),
      root,
      plugin: { name, version: PLUGIN_VERSION },
      enabled: config.enabled !== false,
      title: config.title ?? null,
      config,
      configWarnings: warnings,
      pending: {
        count: ps.count, sessions: ps.sessions ?? ps.turns ?? 0, firstAt: ps.firstAt, lastAt: ps.lastAt, oldestMinutes: ps.oldestMinutes,
        items: pending.slice(0, 20).map((item) => ({ id: item.id, at: item.at, sessionId: item.sessionId, turn: item.turn, link: item.link ?? null })),
      },
      state: { lastRun: state.lastRun, lastError: state.lastError, lastActivityAt: state.lastActivityAt ?? null, triggers: state.triggers, totals: state.totals },
      health: {
        band: health.band, violationCount: health.violationCount, metrics: health.metrics,
        violations: health.violations.map((v) => ({ key: v.key, value: v.value, limit: v.limit, message: v.message })),
      },
      auto: {
        enabled: config.enabled !== false && config.triggers?.auto === true,
        running: runningRoots.has(root),
        activeTurns: activeTurnsForRoot(root),
        lastSweepAt: lastSweepAt.get(root) ? nowIso(new Date(lastSweepAt.get(root))) : null,
        lastDecision: lastDecisionByRoot.get(root) ?? null,
        lastAutoStartAt: diagnostics.lastAutoStartAt,
        lastAutoResult: diagnostics.lastAutoResult,
      },
      lock: lock ? { runId: lock.runId, trigger: lock.trigger, startedAt: lock.startedAt, expiresAt: lock.expiresAt } : null,
      mnemon,
      diagnostics: { startedAt: diagnostics.startedAt, lastSweepAt: diagnostics.lastSweepAt, lastEventAt: diagnostics.lastEventAt, lastError: diagnostics.lastError },
    };
  }

  function buildHealth(root) {
    const now = new Date();
    const paths = workspacePaths(root);
    const { config } = loadConfig(paths);
    const pending = readPending(paths);
    const health = computeHealth(paths, config, pending, now);
    return {
      ...health,
      ok: true,
      plugin: { name, version: PLUGIN_VERSION },
      mnemon: detectMnemon(config, process.env),
      auto: { enabled: config.enabled !== false && config.triggers?.auto === true, running: runningRoots.has(root), activeTurns: activeTurnsForRoot(root) },
    };
  }

  const jsonText = (value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  const output = { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => jsonText(value) };
  const rootProperty = { type: 'string', description: '可选：工作区根目录或其中任意路径；省略时用当前会话 cwd。' };

  // Raw ToolDefinition.execute receives (args, exec).
  const registered = [
    {
      name: 'workspace_keeper_status',
      description: '只读：查看工作区 keeper 状态（当前配置、pending 摘要、上次运行/错误、自动触发状态、健康摘要、dsh-mnemon 探测）。不调用 curator，不写文件。',
      parameters: { type: 'object', properties: { root: rootProperty }, additionalProperties: false },
      output,
      async execute(args, exec) {
        try {
          const { root, error } = resolveToolRoot(args, exec);
          if (!root) return { ok: false, status: 'invalid-root', error };
          return buildStatus(root);
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_keeper_health',
      description: '只读、实时计算工作区健康信号（8 项 metrics / limits / violations / band 与明细），并附 dsh-mnemon 探测。不调用 curator，不写文件。',
      parameters: { type: 'object', properties: { root: rootProperty }, additionalProperties: false },
      output,
      async execute(args, exec) {
        try {
          const { root, error } = resolveToolRoot(args, exec);
          if (!root) return { ok: false, status: 'invalid-root', error };
          return buildHealth(root);
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
    {
      name: 'workspace_keeper_run',
      description: '手动整理工作区：启动一个静默 curator 子代理（不打扰主对话），由它消费 pending、更新主题/项目/协作并按规则归档。默认 wait=true，等它结束后返回结果；wait=false 立即返回 started。手动调用不受 auto/cooldown/每日上限限制，但已有锁会返回 locked。',
      parameters: {
        type: 'object',
        properties: {
          root: rootProperty,
          reason: { type: 'string', description: '可选：为什么现在整理（写入回执与账本）。' },
          wait: { type: 'boolean', description: '可选，默认 true；false 时后台启动并立即返回 started。' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        try {
          if (isSubagentCaller(exec)) return { ok: false, status: 'forbidden', error: 'curator/子代理不得调用 workspace_keeper_run（防递归）。' };
          const { root, error } = resolveToolRoot(args, exec);
          if (!root) return { ok: false, status: 'invalid-root', error };
          if (!exec?.agent) return { ok: false, status: 'error', error: '当前工具调用没有可用的主会话 agent，无法启动 curator。' };
          if (runningRoots.has(root)) return { ok: false, status: 'busy', root, error: '这个工作区已有一轮整理在运行；请稍后再试，或看 workspace_keeper_status。' };
          const paths = workspacePaths(root);
          const { config } = loadConfig(paths);
          if (config.enabled === false) return { ok: false, status: 'disabled', root, error: '工作区已停用：.dsh-workspace/config.json 的 enabled=false。' };
          const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 500) : '主会话请求整理工作区';
          const wait = args?.wait !== false;
          const now = new Date();
          const runId = newRunId(now);
          const invokeCurator = createSubagentInvoker({ ctx, parent: exec.agent, config });
          runningRoots.add(root);
          const task = (async () => {
            try {
              return await runKeeper({ root, runId, trigger: 'manual', reason, invokeCurator });
            } catch (error) {
              reportError('manual-run', error);
              return { ok: false, status: 'error', root, runId, error: textError(error), summary: textError(error) };
            } finally {
              runningRoots.delete(root);
            }
          })();
          background.add(task);
          task.then(() => background.delete(task), () => background.delete(task));
          if (!wait) return { ok: true, schema: 'dsh-workspace/run-result/v1', status: 'started', root, runId, trigger: 'manual', reason, waited: false, message: '已启动静默 curator。用 workspace_keeper_status 或 .dsh-workspace/journal.jsonl 查看结果。' };
          return await task;
        } catch (error) { return { ok: false, status: 'error', error: textError(error) }; }
      },
    },
  ];

  for (const definition of registered) ctx.tools.register(definition);

  ctx.effect(() => {
    const offEvent = ctx.on('session/event', handleSessionEvent);
    const tick = setInterval(() => {
      if (disposed) return;
      try { sweepLive('timer'); } catch (error) { reportError('sweep-tick', error); }
    }, SWEEP_TICK_MS);
    addTimer(tick);
    try { tick.unref?.(); } catch { /* optional */ }
    return () => {
      disposed = true;
      try { if (typeof offEvent === 'function') offEvent(); } catch { /* ignore */ }
      try { clearInterval(tick); } catch { /* ignore */ }
      for (const handle of timers) { try { clearTimeout(handle); } catch { /* ignore */ } }
      timers.clear();
      postTurnTimers.clear();
      sessionRoots.clear();
    };
  }, 'dsh-workspace-keeper');

  // Exposed for local unit tests / diagnostics; not part of the DSH contract.
  return { sweepLive, evaluateRoot, handleSessionEvent, diagnostics, runningRoots };
}
