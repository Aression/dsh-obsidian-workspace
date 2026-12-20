import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { loadState, readPending, workspacePaths } from '../src/workspace.js';
import { localDay } from '../src/util.js';
import {
  makeVault, makeContext, makeAgent, sendTurn, readJournal,
  waitFor, sleep, makeSubagents, packetForSpec, receiptFor, fencedReceipt,
} from './fixture.mjs';

function topicFile(root, name = '测试主题.md') {
  return path.join(root, '记录', '主题', name);
}

test('top-level turn is captured to the daily log and pending; subagent events are ignored', async () => {
  const vault = makeVault();
  const h = makeContext({ agents: [makeAgent(vault.root)] });
  const api = apply(h.ctx, {});
  try {
    sendTurn(h, vault.root, 1, {
      user: '我们决定采用方案 A；下一步是补测试。token sk-abcdefghijklmnopqrstuvwxyz123456',
      assistant: '已记录。下一步补测试，并复查边界。',
      tools: ['read', 'write', 'read'],
    });
    const day = localDay(new Date());
    const logFile = path.join(vault.root, '记录', '日志', day + '.md');
    assert.ok(fs.existsSync(logFile), 'daily log file should exist');
    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /### \d{2}:\d{2} · turn 1/);
    assert.match(log, /\*\*用户\*\* 我们决定采用方案 A/);
    assert.match(log, /\*\*助手\*\* 已记录。下一步补测试/);
    assert.match(log, /\*\*工具\*\* read, write/);
    assert.ok(!log.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), 'secret should be redacted');
    assert.match(log, /\[REDACTED\]/);

    const paths = workspacePaths(vault.root);
    let pending = readPending(paths);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].turn, 1);
    assert.equal(pending[0].sessionId, 'sess-top');
    assert.equal(pending[0].reason, 'turn-end');
    assert.match(pending[0].link, /^\[\[记录\/日志\/\d{4}-\d{2}-\d{2}#\d{2}:\d{2} · turn 1\]\]$/);
    assert.equal(loadState(paths).totals.turnsCaptured, 1);

    // Internal sessions (subagent / side / delegated) must never be captured.
    const internal = { header: { id: 'child-1', cwd: vault.root, origin: 'subagent' } };
    h.emit('session/event', internal, { type: 'turn/start', data: { turn: 99 } });
    h.emit('session/event', internal, {
      type: 'user/message',
      data: { id: 'internal-u', role: 'user', content: [{ type: 'text', text: '不应入日志' }], source: { kind: 'user' } },
    });
    h.emit('session/event', internal, { type: 'turn/end', data: { turn: 99, reason: { kind: 'completed' } } });
    pending = readPending(paths);
    assert.equal(pending.length, 1, 'no pending item for internal session');
    assert.ok(!fs.readFileSync(logFile, 'utf8').includes('不应入日志'));

    // Read-only status and health tools work from the same context.
    const status = await h.toolMap.get('workspace_keeper_status').execute({ root: path.join(vault.root, '记录') }, { agent: h.agentList[0] });
    assert.equal(status.ok, true);
    assert.equal(status.pending.count, 1);
    assert.equal(status.plugin.version, '0.1.0');
    assert.ok(status.mnemon && typeof status.mnemon.installed === 'boolean');
    assert.equal(status.auto.running, false);
    const health = await h.toolMap.get('workspace_keeper_health').execute({}, { agent: h.agentList[0] });
    assert.equal(health.ok, true);
    assert.equal(typeof health.band, 'string');
    assert.equal(typeof health.metrics.inboxFiles, 'number');
  } finally {
    api.diagnostics && h.dispose();
    vault.cleanup();
  }
});

test('manual workspace_keeper_run starts a caller-delivered curator, validates and commits', async () => {
  const vault = makeVault();
  const subagents = makeSubagents(async (spec) => {
    assert.equal(spec.provider, 'spawn');
    assert.equal(spec.delivery, 'caller');
    assert.equal(spec.label, 'workspace-keeper-curator');
    assert.equal(spec.cwd, vault.root);
    assert.equal(spec.agentPreset, undefined, 'default curator inherits the parent preset');
    const { runId, packet } = packetForSpec(spec);
    assert.equal(packet.pending.length, 1);
    assert.equal(packet.trigger, 'manual');
    fs.writeFileSync(topicFile(vault.root), '# 测试主题\n\n来源：' + packet.pending[0].link + '\n', 'utf8');
    const receipt = receiptFor(runId, packet, {
      files: [{ path: '记录/主题/测试主题.md', action: 'created', note: '沉淀测试记录' }],
    });
    return fencedReceipt(receipt);
  });
  const h = makeContext({ agents: [makeAgent(vault.root)], subagents });
  const api = apply(h.ctx, {});
  try {
    assert.deepEqual([...h.toolMap.keys()].sort(), ['workspace_keeper_health', 'workspace_keeper_run', 'workspace_keeper_status']);
    sendTurn(h, vault.root, 1, { user: '请把这条记录整理成主题。', assistant: '好的，待整理。' });
    const run = h.toolMap.get('workspace_keeper_run');
    const out = await run.execute({ root: vault.root, reason: '测试手动整理' }, { agent: h.agentList[0] });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.status, 'completed');
    assert.equal(out.trigger, 'manual');
    assert.equal(out.pending.consumed, 1);
    assert.equal(out.pending.remaining, 0);
    assert.equal(out.changes.counts.added, 1);
    assert.ok(out.changes.added.includes('记录/主题/测试主题.md'));
    assert.equal(out.curator.childId, 'child-1');
    assert.equal(subagents.starts, 1);
    assert.equal(subagents.disposed, 1);
    assert.ok(fs.existsSync(topicFile(vault.root)));
    assert.equal(readPending(workspacePaths(vault.root)).length, 0);
    const journal = readJournal(vault.root);
    assert.equal(journal.at(-1).event, 'completed');
    assert.equal(journal.at(-1).trigger, 'manual');
    const paths = workspacePaths(vault.root);
    const state = loadState(paths);
    assert.equal(state.totals.runsCompleted, 1);
    assert.equal(state.totals.pendingProcessed, 1);
    assert.equal(state.lastRun.status, 'completed');
    assert.equal(api.runningRoots.size, 0);
    assert.ok(fs.existsSync(path.join(vault.root, out.artifacts.runDir, 'validation.json')));
    assert.ok(fs.existsSync(path.join(vault.root, out.artifacts.runDir, 'receipt.json')));
    assert.ok(fs.existsSync(path.join(vault.root, out.artifacts.runDir, 'outcome.json')));
    assert.equal(typeof out.mnemon.installed, 'boolean');
  } finally {
    h.dispose();
    vault.cleanup();
  }
});

test('policy violation: forbidden write is rolled back, new files quarantined, pending kept', async () => {
  const vault = makeVault();
  const agentsBefore = fs.readFileSync(path.join(vault.root, 'AGENTS.md'), 'utf8');
  let pendingId = null;
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    pendingId = packet.pending[0].id;
    fs.appendFileSync(path.join(vault.root, 'AGENTS.md'), '\n篡改宪法\n');
    fs.writeFileSync(topicFile(vault.root, '违规新增.md'), '# 违规\n', 'utf8');
    return fencedReceipt(receiptFor(runId, packet, {
      files: [
        { path: 'AGENTS.md', action: 'updated', note: '违规' },
        { path: '记录/主题/违规新增.md', action: 'created', note: '违规' },
      ],
    }));
  });
  const h = makeContext({ agents: [makeAgent(vault.root)], subagents });
  apply(h.ctx, {});
  try {
    sendTurn(h, vault.root, 1, { user: '触发一轮违规测试。', assistant: '好。' });
    const out = await h.toolMap.get('workspace_keeper_run').execute({ root: vault.root }, { agent: h.agentList[0] });
    assert.equal(out.ok, false);
    assert.equal(out.status, 'policy-violation');
    assert.equal(out.reverted, true);
    assert.equal(out.rollbackClean, true);
    assert.ok(out.violations.some((v) => v.code === 'readonly-write' && v.path === 'AGENTS.md'));
    assert.equal(fs.readFileSync(path.join(vault.root, 'AGENTS.md'), 'utf8'), agentsBefore);
    assert.equal(fs.existsSync(topicFile(vault.root, '违规新增.md')), false);
    assert.ok(out.rollback.quarantinedAdded.some((q) => q.path === '记录/主题/违规新增.md'));
    const pendingAfter = readPending(workspacePaths(vault.root));
    assert.equal(pendingAfter.length, 1);
    assert.equal(pendingAfter[0].id, pendingId);
    assert.equal(readJournal(vault.root).at(-1).event, 'failed');
    assert.equal(readJournal(vault.root).at(-1).status, 'policy-violation');
    assert.equal(loadState(workspacePaths(vault.root)).lastRun.status, 'policy-violation');
  } finally {
    h.dispose();
    vault.cleanup();
  }
});

test('missing or invalid receipt rolls back all writes and leaves pending untouched', async () => {
  const vault = makeVault();
  const subagents = makeSubagents(async (spec) => {
    packetForSpec(spec);
    fs.writeFileSync(topicFile(vault.root, '无回执.md'), '# 写了一半但没回执\n', 'utf8');
    return '我做了一些修改，但忘了附上机器回执。';
  });
  const h = makeContext({ agents: [makeAgent(vault.root)], subagents });
  apply(h.ctx, {});
  try {
    sendTurn(h, vault.root, 1, { user: '触发一次缺失回执。', assistant: '好。' });
    const out = await h.toolMap.get('workspace_keeper_run').execute({ root: vault.root }, { agent: h.agentList[0] });
    assert.equal(out.ok, false);
    assert.equal(out.status, 'invalid-receipt');
    assert.equal(out.reverted, true);
    assert.equal(out.rollbackClean, true);
    assert.equal(fs.existsSync(topicFile(vault.root, '无回执.md')), false);
    assert.equal(readPending(workspacePaths(vault.root)).length, 1, 'pending must survive a failed run');
    assert.equal(readJournal(vault.root).at(-1).event, 'failed');
    assert.equal(readJournal(vault.root).at(-1).status, 'invalid-receipt');
  } finally {
    h.dispose();
    vault.cleanup();
  }
});

test('auto run after turn/end: afterTurns threshold, silent caller subagent, state updated', async () => {
  const vault = makeVault({ triggers: { auto: true, afterTurns: 1, cooldownMinutes: 0, idleMinutes: 60, maxAutoRunsPerDay: 5 } });
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    assert.equal(packet.trigger, 'auto');
    assert.equal(spec.delivery, 'caller');
    fs.writeFileSync(topicFile(vault.root, '自动主题.md'), '# 自动主题\n\n来源：' + packet.pending[0].link + '\n', 'utf8');
    return fencedReceipt(receiptFor(runId, packet, {
      files: [{ path: '记录/主题/自动主题.md', action: 'created', note: '自动整理' }],
    }));
  });
  const h = makeContext({ agents: [makeAgent(vault.root, 'auto-sess')], subagents });
  const api = apply(h.ctx, {});
  try {
    sendTurn(h, vault.root, 1, { sessionId: 'auto-sess', user: '自动触发测试：请沉淀这条。', assistant: '已回应，等待自动整理。' });
    await waitFor(() => readJournal(vault.root).some((e) => e.event === 'completed') && !api.runningRoots.has(vault.root), 7000);
    assert.equal(subagents.starts, 1);
    assert.ok(fs.existsSync(topicFile(vault.root, '自动主题.md')));
    assert.equal(readPending(workspacePaths(vault.root)).length, 0);
    const state = loadState(workspacePaths(vault.root));
    assert.equal(state.totals.turnsCaptured, 1);
    assert.equal(state.totals.runsCompleted, 1);
    assert.equal(state.triggers.autoRunsToday, 1);
    assert.equal(api.diagnostics.lastAutoResult.status, 'completed');
    assert.equal(api.diagnostics.lastAutoResult.ok, true);
    const j = readJournal(vault.root).filter((e) => e.event === 'completed');
    assert.equal(j.length, 1);
    assert.equal(j[0].trigger, 'auto');
    assert.equal(api.diagnostics.lastAutoResult.runId, j[0].runId);
  } finally {
    h.dispose();
    vault.cleanup();
  }
});

test('auto trigger requires a live top-level DSH agent in the workspace', async () => {
  const vault = makeVault({ triggers: { auto: true, afterTurns: 1, cooldownMinutes: 0, idleMinutes: 60 } });
  const subagents = makeSubagents(async () => { throw new Error('curator should not be started'); });
  const h = makeContext({ agents: [], subagents });
  const api = apply(h.ctx, {});
  try {
    sendTurn(h, vault.root, 1, { user: '没有活着的顶层 agent 时不应自动运行。', assistant: '好。' });
    api.evaluateRoot(vault.root, { force: true, source: 'test' });
    await sleep(80);
    assert.equal(subagents.starts, 0);
    assert.equal(readPending(workspacePaths(vault.root)).length, 1);
  } finally {
    h.dispose();
    vault.cleanup();
  }
});
