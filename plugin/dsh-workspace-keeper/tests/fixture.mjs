import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');

function write(root, rel, text) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/** Create a small, deterministic four-zone workspace in the OS temp directory. */
export function makeVault({ triggers = {}, capture = {}, health = {}, tracking = {}, title = 'Keeper 测试工作区' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-keeper-test-'));
  for (const rel of ['记录/收件箱', '记录/日志', '记录/主题', '记录/附件', '项目', '协作/待回应', '协作/交接', '协作/约定', '归档', '.dsh/skills/workspace-keeper', '.dsh-workspace/templates']) {
    fs.mkdirSync(path.join(root, ...rel.split('/')), { recursive: true });
  }
  write(root, '.dsh-workspace/config.json', JSON.stringify({
    schema: 'dsh-workspace/config/v1',
    title,
    enabled: true,
    triggers: { auto: false, ...triggers },
    capture,
    health,
    tracking,
    mnemon: { enabled: true, mode: 'optional', packageName: 'dsh-mnemon' },
  }, null, 2));
  write(root, 'AGENTS.md', '# 测试工作区宪法\n\n这是一份只用于自动测试的规则文本。不得读取真实密钥。\n');
  write(root, 'README.md', '# 测试工作区\n\n四区：记录、项目、协作、归档。\n');
  write(root, '.dsh/skills/workspace-keeper/SKILL.md', '# 测试用 curator 手册\n\n仅用于自动化测试。\n');
  write(root, '.dsh-workspace/templates/record.md', '---\ntype: record\n---\n');
  write(root, '记录/README.md', '# 记录\n');
  write(root, '记录/收件箱/README.md', '# 收件箱\n本目录是待整理素材。\n');
  write(root, '记录/主题/README.md', '# 主题\n');
  write(root, '记录/日志/README.md', '# 日志\n');
  write(root, '记录/附件/README.md', '# 附件\n');
  write(root, '项目/README.md', '# 项目\n');
  write(root, '协作/README.md', '# 协作\n');
  write(root, '归档/README.md', '# 归档\n');
  write(root, '归档/索引.md', '# 归档索引\n\n| 归档包 | 状态 |\n| --- | --- |\n');
  write(root, '记录/收件箱/2026-12-20-welcome.md', [
    '---',
    'type: record',
    'status: inbox',
    'created: 2026-12-20',
    'updated: 2026-12-20',
    'summary: 欢迎样本',
    'source: 用户口述',
    '---',
    '',
    '# 欢迎样本',
    '',
    '这是测试工作区的初始收件箱样本。',
    '',
  ].join('\n'));
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** A separate DSH workspace directory (not the vault). It is what the user actually works in. */
export function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-keeper-ws-'));
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** A fake DSH plugin context: just enough of tools/agents/subagents/events to exercise index.js. */
export function makeContext({ agents = [], subagents = null, workspaces = [] } = {}) {
  const toolMap = new Map();
  const eventHandlers = new Map();
  const promptContexts = new Map();
  let effectDisposer = null;
  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    tools: {
      register(definition) {
        if (toolMap.has(definition.name)) throw new Error('duplicate tool ' + definition.name);
        toolMap.set(definition.name, definition);
        return () => toolMap.delete(definition.name);
      },
    },
    systemPrompt: {
      context(definition) {
        if (promptContexts.has(definition.name)) throw new Error('duplicate prompt context ' + definition.name);
        promptContexts.set(definition.name, definition);
        return () => promptContexts.delete(definition.name);
      },
    },
    on(type, handler) {
      if (!eventHandlers.has(type)) eventHandlers.set(type, new Set());
      eventHandlers.get(type).add(handler);
      return () => eventHandlers.get(type)?.delete(handler);
    },
    effect(fn) {
      effectDisposer = fn();
      return () => { try { effectDisposer?.(); } catch {} };
    },
    workspaceRegistry: {
      list: () => workspaces.slice(),
      resolveByPath: async (p) => workspaces.find((w) => w.path === p) || null,
    },
    get(name) {
      if (name === 'agents') return {
        list: () => agents.slice(),
        get: (id) => agents.find((agent) => agent.session?.header?.id === id),
      };
      if (name === 'subagents') return subagents;
      if (name === 'workspaceRegistry') return ctx.workspaceRegistry;
      return undefined;
    },
  };
  return {
    ctx, toolMap, agentList: agents, promptContexts,
    /** Evaluate registered runtime-context providers as a pre-request assembly would. */
    contextText(session) {
      return [...promptContexts.values()].map((definition) => {
        try { return typeof definition.text === 'function' ? definition.text({ session }) : definition.text; }
        catch (error) { return 'CONTEXT_ERROR:' + String(error); }
      }).filter((text) => typeof text === 'string' && text.trim()).join('\n');
    },
    emit(type, ...args) {
      for (const handler of eventHandlers.get(type) || []) handler(...args);
    },
    dispose() { try { effectDisposer?.(); } catch {} },
  };
}

export function makeAgent(root, id = 'sess-top') {
  const injected = [];
  return {
    id,
    injected,
    inject(message) { injected.push(message); },
    session: {
      header: { id, cwd: root, createdAt: new Date().toISOString() },
    },
  };
}

export function sendTurn(h, root, turn, { user, assistant, tools = ['read'], sessionId = 'sess-top', header = {} } = {}) {
  const session = { header: { id: sessionId, cwd: root, ...header } };
  h.emit('session/event', session, { type: 'turn/start', data: { turn } });
  h.emit('session/event', session, {
    type: 'user/message',
    data: { id: 'u-' + sessionId + '-' + turn, role: 'user', content: [{ type: 'text', text: user ?? '帮我记录这件事。' }], source: { kind: 'user' } },
  });
  for (const name of tools) {
    h.emit('session/event', session, { type: 'tool/call', data: { turn, step: 1, callId: 'call-' + turn + '-' + name, name, arguments: '{}' } });
  }
  h.emit('session/event', session, {
    type: 'assistant/message',
    data: { turn, step: 2, stream: false, message: { id: 'a-' + sessionId + '-' + turn, role: 'assistant', content: [{ type: 'text', text: assistant ?? '已记录。' }] } },
  });
  h.emit('session/event', session, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });
}

export function readJournal(root) {
  const file = path.join(root, '.dsh-workspace', 'journal.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

export function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export async function waitFor(predicate, timeoutMs = 6000, stepMs = 50) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await sleep(stepMs);
  }
}

export function parseRunIdFromPrompt(spec) {
  const text = spec.prompt?.[0]?.text ?? '';
  const match = text.match(/runId 必须是 "([^"]+)"/);
  if (!match) throw new Error('runId not found in prompt');
  return match[1];
}

export function packetForSpec(spec) {
  const runId = parseRunIdFromPrompt(spec);
  const file = path.join(spec.cwd, '.dsh-workspace', 'runs', runId, 'packet.json');
  return { runId, packet: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

/** Build a fake subagents service whose handler(spec) returns receipt text (and may write files). */
export function makeSubagents(handler) {
  const service = {
    starts: 0, disposed: 0, prompts: [], specs: [],
    async startActivation(spec) {
      service.starts += 1;
      service.prompts.push(spec);
      service.specs.push(spec);
      const answer = await handler(spec, service);
      const text = typeof answer === 'string' ? answer : answer.text;
      const stopReason = typeof answer === 'string' ? 'completed' : (answer.stopReason ?? 'completed');
      let resolveResult, rejectResult;
      const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
      if (typeof answer === 'string' || !answer.defer) resolveResult({ output: [{ type: 'text', text }], stopReason });
      else answer.finish = () => resolveResult({ output: [{ type: 'text', text: answer.text }], stopReason: answer.stopReason ?? 'completed' });
      return {
        childId: 'child-' + service.starts,
        name: 'workspace-keeper-curator',
        result,
        async dispose() { service.disposed += 1; },
      };
    },
  };
  return service;
}

export function receiptFor(runId, packet, extra = {}) {
  const firstId = packet.pending?.[0]?.id ?? null;
  return {
    schema: 'dsh-workspace/result/v1',
    runId,
    summary: extra.summary ?? '测试轮：已把一条记录沉淀为主题。',
    pendingProcessed: extra.pendingProcessed ?? (firstId ? [firstId] : []),
    files: extra.files ?? [],
    moves: extra.moves ?? [],
    archives: extra.archives ?? [],
    needsReview: extra.needsReview ?? [],
    unresolved: extra.unresolved ?? [],
    taskAssignments: extra.taskAssignments ?? [],
  };
}

export function fencedReceipt(receipt) {
  return '中文简报（测试）。\n\n```keeper-result\n' + JSON.stringify(receipt, null, 2) + '\n```';
}

export function snapshotFilesOnDisk(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.dsh-workspace' || entry.name === '.obsidian' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full).replace(/\\/g, '/')] = fs.readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return out;
}
