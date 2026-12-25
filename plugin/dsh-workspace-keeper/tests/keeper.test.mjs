import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../index.js';
import { loadState, readPending, workspacePaths } from '../src/workspace.js';
import {
  projectPaths, loadRegistry, listProjects, loadRuntime, currentBindingForSession, readBindings,
} from '../src/projects.js';
import { evaluateAutoTrigger } from '../src/trigger.js';
import { classifySimpleWrite } from '../src/validate.js';
import { localDay } from '../src/util.js';
import {
  makeVault, makeWorkspace, makeContext, makeAgent, sendTurn, readJournal,
  waitFor, sleep, makeSubagents, packetForSpec, receiptFor, fencedReceipt,
} from './fixture.mjs';

const SA = 'session-a1b2c3d4';
const SB = 'session-b1b2c3d4';
const SC = 'session-c1b2c3d4';

function qa(...parts) { return path.join(...parts); }
function toAbs(root, rel) { return path.join(root, ...String(rel).split('/')); }
function topicFile(root, name = '测试主题.md') { return qa(root, '记录', '主题', name); }

async function routeCreate(h, agent, title, extra = {}) {
  return h.toolMap.get('workspace_session_route').execute({
    action: 'create', title, reason: '测试路由：' + title, evidence: '用户明确开始 ' + title, ...extra,
  }, { agent });
}

async function routeAttach(h, agent, projectKey, extra = {}) {
  return h.toolMap.get('workspace_session_route').execute({
    action: 'attach', projectKey, reason: '测试路由：延续已有项目', evidence: '用户明确延续', ...extra,
  }, { agent });
}

test('v0.2 tracks multiple DSH workspaces as separate projects; ignores vault and internal sessions', async () => {
  const vault = makeVault();
  const alpha = makeWorkspace();
  const beta = makeWorkspace();
  const a = makeAgent(alpha.root, SA);
  const b = makeAgent(beta.root, SB);
  const workspaces = [
    { id: 'ws-alpha', path: alpha.root, title: 'Alpha 项目', sessionIds: [SA] },
    { id: 'ws-beta', path: beta.root, title: 'Beta 项目', sessionIds: [SB] },
  ];
  const h = makeContext({ agents: [a, b], workspaces });
  const api = apply(h.ctx, { vaultRoot: vault.root });
  try {
    const routedA = await routeCreate(h, a, 'Alpha 项目', { goal: '验证 Alpha 归属' });
    assert.equal(routedA.ok, true, JSON.stringify(routedA));
    const routedB = await routeCreate(h, b, 'Beta 项目', { goal: '验证 Beta 归属' });
    assert.equal(routedB.ok, true, JSON.stringify(routedB));
    sendTurn(h, alpha.root, 1, {
      sessionId: SA,
      user: '我们决定采用方案 A；下一步是补测试。token sk-abcdefghijklmnopqrstuvwxyz123456',
      assistant: '已记录。下一步补测试。',
      tools: ['read', 'write', 'read'],
    });
    sendTurn(h, beta.root, 1, { sessionId: SB, user: 'Beta 的第一条事实。', assistant: '收到。' });

    const base = workspacePaths(vault.root);
    const projects = listProjects(loadRegistry(base));
    assert.equal(projects.length, 2);
    const alphaProject = projects.find((p) => (p.workspaceIds || []).includes('ws-alpha'));
    const betaProject = projects.find((p) => (p.workspaceIds || []).includes('ws-beta'));
    assert.ok(alphaProject && betaProject);
    assert.equal(alphaProject.title, 'Alpha 项目');
    assert.equal(alphaProject.paths[0], alpha.root);

    const ppA = projectPaths(base, alphaProject.key);
    const day = localDay(new Date());
    const logFile = qa(ppA.logDir, day + '.md');
    assert.ok(fs.existsSync(logFile));
    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /### \d{2}:\d{2} · turn 1 · sess-a1b2c3d4/);
    assert.match(log, /\*\*用户\*\* 我们决定采用方案 A/);
    assert.match(log, /\*\*助手\*\* 已记录/);
    assert.match(log, /\*\*工具\*\* read, write/);
    assert.ok(!log.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
    assert.match(log, /\[REDACTED\]/);

    const pendingA = readPending(ppA);
    assert.equal(pendingA.length, 1);
    assert.equal(pendingA[0].projectKey, alphaProject.key);
    assert.equal(pendingA[0].taskId, null);
    assert.equal(pendingA[0].sessionId, SA);
    assert.equal(pendingA[0].sessionTag, 'sess-a1b2c3d4');
    assert.equal(pendingA[0].anchor, pendingA[0].localTime + ' · turn 1 · sess-a1b2c3d4');
    assert.ok(pendingA[0].link.startsWith('[[记录/日志/' + alphaProject.key + '/'));
    assert.ok(pendingA[0].link.endsWith('#' + pendingA[0].anchor + ']]'));
    assert.equal(loadState(ppA).totals.turnsCaptured, 1);
    assert.equal(readPending(projectPaths(base, betaProject.key)).length, 1);

    // The vault is never a tracked DSH workspace.
    sendTurn(h, vault.root, 1, { sessionId: 'session-vault1', user: '不应被跟踪的 vault 内对话。' });
    assert.equal(listProjects(loadRegistry(base)).length, 2);
    // Internal subagent sessions are ignored.
    sendTurn(h, alpha.root, 9, {
      sessionId: 'session-internal1', header: { origin: 'subagent' },
      user: '内部子代理不应入日志。', assistant: '不应入日志。',
    });
    assert.equal(readPending(ppA).length, 1);
    assert.ok(!fs.readFileSync(logFile, 'utf8').includes('内部子代理不应入日志'));

    const status = await h.toolMap.get('workspace_keeper_status').execute({}, { agent: a });
    assert.equal(status.ok, true);
    assert.equal(status.schema, 'dsh-workspace/status/v2');
    assert.equal(status.root, vault.root);
    assert.equal(status.projects.length, 2);
    assert.equal(status.totals.pendingCount, 2);
    assert.equal(status.auto.running, false);
    assert.equal(typeof status.mnemon.installed, 'boolean');

    const health = await h.toolMap.get('workspace_keeper_health').execute({}, { agent: a });
    assert.equal(health.ok, true);
    assert.equal(health.scope, 'global');
    assert.equal(health.metrics.pendingCount, 2);
    assert.equal(health.projects.length, 2);
    assert.equal(health.backlog.pendingCount, 2);

    const one = await h.toolMap.get('workspace_keeper_health').execute({ scope: 'project', project: alphaProject.key }, { agent: a });
    assert.equal(one.ok, true);
    assert.equal(one.scope, 'project');
    assert.equal(one.project.key, alphaProject.key);
    assert.equal(one.metrics.pendingCount, 1);

    const bySession = await h.toolMap.get('workspace_keeper_health').execute({ scope: 'project' }, { agent: a });
    assert.equal(bySession.ok, true);
    assert.equal(bySession.project.key, alphaProject.key);
  } finally {
    h.dispose();
    vault.cleanup();
    alpha.cleanup();
    beta.cleanup();
  }
});

test('workspace_task_* tools, task binding, and per-assembly cross-session digest context', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const b = makeAgent(ws.root, SB);
  const c = makeAgent(ws.root, SC);
  const workspaces = [{ id: 'ws-task', path: ws.root, title: '任务项目', sessionIds: [SA, SB, SC] }];
  const h = makeContext({ agents: [a, b, c], workspaces });
  apply(h.ctx, { vaultRoot: vault.root });
  const tool = (name, args, who) => h.toolMap.get(name).execute(args ?? {}, { agent: who });
  try {
    const routed = await routeCreate(h, a, '任务项目', { goal: '验证跨会话任务' });
    assert.equal(routed.ok, true, JSON.stringify(routed));
    const routedKey = routed.project.key;
    assert.equal((await routeAttach(h, b, routedKey)).ok, true);
    assert.equal((await routeAttach(h, c, routedKey)).ok, true);
    const created = await tool('workspace_task_create', { title: '实现登录', goal: '让登录可恢复', next: '补跨会话测试' }, a);
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.match(created.taskId, /^T-\d{8}-[0-9a-f]{4}$/);
    const taskId = created.taskId;
    const key = created.task.projectKey;
    assert.equal(created.task.status, 'active');
    assert.equal(created.task.title, '实现登录');
    assert.equal(created.task.next, '补跨会话测试');
    assert.equal(created.rel, '项目/' + key + '/任务/' + taskId + '.md');
    assert.equal(created.binding.taskId, taskId);

    const taskText = fs.readFileSync(toAbs(vault.root, created.rel), 'utf8');
    assert.ok(taskText.includes('type: task'));
    assert.ok(taskText.includes('id: ' + taskId));
    assert.ok(taskText.includes('status: active'));
    assert.ok(taskText.includes('让登录可恢复'));

    const list = await tool('workspace_task_list', {}, a);
    assert.equal(list.ok, true);
    assert.equal(list.count, 1);
    assert.equal(list.tasks[0].id, taskId);
    assert.equal(list.binding.taskId, taskId);
    assert.equal((await tool('workspace_task_list', { status: 'open' }, a)).count, 1);
    assert.equal((await tool('workspace_task_list', { status: 'done' }, a)).count, 0);

    const got = await tool('workspace_task_get', { taskId }, a);
    assert.equal(got.ok, true);
    assert.equal(got.task.id, taskId);
    assert.ok(got.content.includes('## 目标'));
    assert.ok(got.content.includes('让登录可恢复'));
    assert.equal((await tool('workspace_task_get', { taskId: 'T-19990101-dead' }, a)).ok, false);

    const bound = await tool('workspace_task_bind', { taskId, note: '继续上次登录' }, b);
    assert.equal(bound.ok, true);
    assert.equal(bound.binding.sessionId, SB);
    assert.equal(bound.binding.taskId, taskId);
    assert.equal(bound.binding.via, 'tool');
    assert.equal((await tool('workspace_task_list', {}, b)).binding.taskId, taskId);

    // v0.2: the digest is runtime context assembled BEFORE the first request
    // (not agent.inject, which only lands in the next admitted step).
    const promptDef = [...h.promptContexts.values()].find((d) => d.name === 'workspace-keeper:task-digest');
    assert.ok(promptDef);
    assert.equal(promptDef.order, 300);
    assert.equal(promptDef.interpolate, false);
    const digestFor = (sessionId, extra = {}) => h.contextText({ header: { id: sessionId, cwd: ws.root, ...extra } });
    const digest = digestFor(SB);
    assert.ok(digest.includes('[workspace-keeper · 跨会话任务摘要]'), 'digest=' + JSON.stringify(digest));
    assert.ok(digest.includes('本会话已绑定任务：' + taskId), 'digest=' + JSON.stringify(digest));
    assert.ok(digest.includes('实现登录'));
    assert.ok(digest.includes('补跨会话测试'));
    // Internal subagent sessions and untracked cwd get no digest context.
    assert.equal(h.contextText({ header: { id: 'session-sub', cwd: ws.root, origin: 'subagent' } }), '');
    const outside = h.contextText({ header: { id: 'session-outside', cwd: path.dirname(ws.root) } });
    assert.ok(outside.includes('workspace-keeper:project-router') || outside.includes('[workspace-keeper · 项目路由'));
    assert.ok(!outside.includes('跨会话任务摘要'));

    sendTurn(h, ws.root, 1, { sessionId: SB, user: '继续实现登录，补测试。', assistant: '好的。' });
    assert.equal(b.injected.length, 0);

    const pp = projectPaths(workspacePaths(vault.root), key);
    let pending = readPending(pp);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].taskId, taskId);
    assert.equal(pending[0].excerpt.user, '继续实现登录，补测试。');
    assert.ok(!pending[0].excerpt.user.includes('跨会话任务摘要'));

    sendTurn(h, ws.root, 2, { sessionId: SB, user: '第二轮继续。', assistant: '收到。' });
    assert.equal(digestFor(SB), digest);
    pending = readPending(pp);
    assert.equal(pending.length, 2);
    assert.ok(pending.every((p) => p.taskId === taskId));

    sendTurn(h, ws.root, 1, { sessionId: SC, user: '读一下这个项目有什么任务。', assistant: '有一个。' });
    const digestC = digestFor(SC);
    assert.ok(digestC.includes('[workspace-keeper · 跨会话任务摘要]'));
    assert.ok(digestC.includes('T-'));
    assert.ok(!digestC.includes('本会话已绑定任务'));
    const pendC = readPending(pp).find((p) => p.sessionId === SC);
    assert.equal(pendC.taskId, null);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('manual run: a curator taskAssignment creates a cross-session binding and consumes pending', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const b = makeAgent(ws.root, SB);
  let taskId = null;
  let key = null;
  let packetSeen = null;
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    packetSeen = packet;
    assert.equal(spec.cwd, vault.root);
    assert.equal(spec.provider, 'spawn');
    assert.equal(spec.delivery, 'caller');
    assert.equal(spec.label, 'workspace-keeper-curator');
    assert.equal(packet.projectKey, key);
    assert.equal(packet.pending.length, 1);
    const p = packet.pending[0];
    assert.equal(p.taskId, null);
    assert.ok(packet.tasks.some((t) => t.id === taskId));
    const taskRel = '项目/' + key + '/任务/' + taskId + '.md';
    fs.appendFileSync(toAbs(vault.root, taskRel), '\n- ' + localDay(new Date()) + ' · 进展：已补测试（来源：' + p.link + '）\n');
    fs.writeFileSync(topicFile(vault.root, '跨会话登录.md'), '# 跨会话登录\n\n来源：' + p.link + '\n', 'utf8');
    // v0.2: the current project's README is its dashboard and is writable by the curator.
    const readmeRel = '项目/' + key + '/README.md';
    let readme = fs.readFileSync(toAbs(vault.root, readmeRel), 'utf8');
    readme = readme.replace(/^updated: .*$/m, 'updated: ' + localDay(new Date())) + '\n- 任务索引：' + taskId + ' · 实现登录\n';
    fs.writeFileSync(toAbs(vault.root, readmeRel), readme, 'utf8');
    return fencedReceipt(receiptFor(runId, packet, {
      summary: '跨会话任务已更新，并沉淀主题。',
      pendingProcessed: [p.id],
      files: [
        { path: taskRel, action: 'updated', note: '追加进展' },
        { path: '记录/主题/跨会话登录.md', action: 'created', note: '沉淀主题' },
        { path: readmeRel, action: 'updated', note: '更新当前状态与任务索引' },
      ],
      taskAssignments: [{ taskId, pendingIds: [p.id], note: '补测试' }],
    }));
  });
  const h = makeContext({
    agents: [a, b], subagents,
    workspaces: [{ id: 'ws-manual', path: ws.root, title: '手工项目', sessionIds: [SA, SB] }],
  });
  const api = apply(h.ctx, { vaultRoot: vault.root });
  try {
    const routed = await routeCreate(h, a, '手工项目', { goal: '验证手动整理' });
    assert.equal(routed.ok, true, JSON.stringify(routed));
    assert.equal((await routeAttach(h, b, routed.project.key)).ok, true);
    const created = await h.toolMap.get('workspace_task_create').execute(
      { title: '实现登录', next: '补跨会话测试' }, { agent: a });
    assert.equal(created.ok, true, JSON.stringify(created));
    taskId = created.taskId;
    key = created.task.projectKey;
    sendTurn(h, ws.root, 1, { sessionId: SB, user: '继续实现登录，已经补完测试。', assistant: '已补测试，下一步提交审查。' });

    const base = workspacePaths(vault.root);
    const pp = projectPaths(base, key);
    const before = loadState(pp);
    assert.equal(before.totals.turnsCaptured, 1);

    const out = await h.toolMap.get('workspace_keeper_run').execute({ reason: '测试手动整理' }, { agent: b });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.trigger, 'manual');
    assert.equal(out.projectKey, key);
    assert.equal(out.pending.consumed, 1);
    assert.equal(out.pending.remaining, 0);
    assert.equal(out.changes.counts.added, 1);
    assert.equal(out.changes.counts.modified, 2);
    assert.ok(out.changes.added.includes('记录/主题/跨会话登录.md'));
    assert.ok(out.changes.modified.includes('项目/' + key + '/任务/' + taskId + '.md'));
    assert.ok(out.changes.modified.includes('项目/' + key + '/README.md'));
    assert.equal(out.taskAssignments.length, 1);
    const ta = out.taskAssignments[0];
    assert.equal(ta.taskId, taskId);
    assert.equal(ta.sessionId, SB);
    assert.equal(ta.turn, 1);
    assert.equal(ta.pendingId, packetSeen.pending[0].id);
    assert.equal(out.curator.childId, 'child-1');
    assert.equal(subagents.starts, 1);
    assert.equal(subagents.disposed, 1);
    assert.equal(api.runningProjectKey, null);

    assert.equal(readPending(pp).length, 0);
    const binding = currentBindingForSession(base, SB);
    assert.equal(binding.taskId, taskId);
    assert.equal(binding.via, 'curator');
    assert.ok(readBindings(base).some((x) => x.via === 'curator' && x.taskId === taskId));

    const st = loadState(pp);
    assert.equal(st.totals.runsCompleted, 1);
    assert.equal(st.totals.pendingProcessed, 1);
    assert.equal(st.lastRun.status, 'completed');
    assert.equal(st.lastRun.taskAssignments.length, 1);
    assert.ok(fs.readFileSync(toAbs(vault.root, '项目/' + key + '/任务/' + taskId + '.md'), 'utf8').includes('进展：已补测试'));
    assert.ok(fs.existsSync(topicFile(vault.root, '跨会话登录.md')));
    assert.ok(fs.readFileSync(toAbs(vault.root, '项目/' + key + '/README.md'), 'utf8').includes('任务索引：' + taskId));

    const j = readJournal(vault.root);
    assert.equal(j.at(-1).event, 'completed');
    assert.equal(j.at(-1).trigger, 'manual');
    assert.equal(j.at(-1).projectKey, key);
    assert.equal(j.at(-1).taskAssignments.length, 1);
    assert.equal(loadRuntime(base).autoRunsToday, 0);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('invalid taskAssignments roll back written files and keep pending + binding ledger intact', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    const p = packet.pending[0];
    fs.writeFileSync(topicFile(vault.root, '不该留下.md'), '# 不该留下\n\n来源：' + p.link + '\n', 'utf8');
    return fencedReceipt(receiptFor(runId, packet, {
      summary: '故意给出不存在的任务绑定，验证整轮回滚。',
      pendingProcessed: [p.id],
      files: [{ path: '记录/主题/不该留下.md', action: 'created', note: '会被回滚' }],
      taskAssignments: [{ taskId: 'T-19990101-dead', pendingIds: [p.id], note: '无效任务' }],
    }));
  });
  const h = makeContext({
    agents: [a], subagents,
    workspaces: [{ id: 'ws-invalid', path: ws.root, title: '回滚项目', sessionIds: [SA] }],
  });
  apply(h.ctx, { vaultRoot: vault.root });
  try {
    const routed = await routeCreate(h, a, '回滚项目');
    assert.equal(routed.ok, true, JSON.stringify(routed));
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '这条 pending 将被试图错误绑定。', assistant: '好。' });
    const base = workspacePaths(vault.root);
    const project = listProjects(loadRegistry(base))[0];
    assert.ok(project);
    const pp = projectPaths(base, project.key);
    const pendingBefore = readPending(pp).length;
    const bindingsBefore = readBindings(base).length;

    const out = await h.toolMap.get('workspace_keeper_run').execute({ reason: '无效绑定测试' }, { agent: a });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.status, 'invalid-receipt');
    assert.equal(out.reverted, true);
    assert.equal(out.rollbackClean, true);
    assert.ok(!fs.existsSync(topicFile(vault.root, '不该留下.md')));
    assert.equal(readPending(pp).length, pendingBefore);
    assert.equal(readBindings(base).length, bindingsBefore);
    const j = readJournal(vault.root);
    assert.equal(j.at(-1).event, 'failed');
    assert.equal(j.at(-1).status, 'invalid-receipt');
    assert.equal(loadState(pp).totals.runsFailed, 1);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('policy violations are rolled back, quarantined, and never consume pending', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const agentRulesPath = qa(vault.root, 'AGENTS.md');
  const rulesBefore = fs.readFileSync(agentRulesPath, 'utf8');
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    const p = packet.pending[0];
    fs.appendFileSync(agentRulesPath, '\n- 越权修改规则\n');
    fs.writeFileSync(topicFile(vault.root, '也违规.md'), '# 违规主题\n', 'utf8');
    return fencedReceipt(receiptFor(runId, packet, {
      summary: '故意越权改 AGENTS.md。',
      pendingProcessed: [p.id],
      files: [
        { path: 'AGENTS.md', action: 'updated', note: '越权' },
        { path: '记录/主题/也违规.md', action: 'created', note: '违规' },
      ],
    }));
  });
  const h = makeContext({
    agents: [a], subagents,
    workspaces: [{ id: 'ws-policy', path: ws.root, title: '规则项目', sessionIds: [SA] }],
  });
  apply(h.ctx, { vaultRoot: vault.root });
  try {
    const routed = await routeCreate(h, a, '规则项目');
    assert.equal(routed.ok, true, JSON.stringify(routed));
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '试图触发越权写入。', assistant: '好。' });
    const base = workspacePaths(vault.root);
    const project = listProjects(loadRegistry(base))[0];
    const pp = projectPaths(base, project.key);
    const pendingBefore = readPending(pp).length;
    const out = await h.toolMap.get('workspace_keeper_run').execute({ reason: '越权测试' }, { agent: a });
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.status, 'policy-violation');
    assert.equal(out.reverted, true);
    assert.equal(out.rollbackClean, true);
    assert.equal(fs.readFileSync(agentRulesPath, 'utf8'), rulesBefore);
    assert.ok(!fs.existsSync(topicFile(vault.root, '也违规.md')));
    assert.equal(readPending(pp).length, pendingBefore);
    const qdir = qa(base.stateDir, 'quarantine');
    assert.ok(fs.existsSync(qdir));
    assert.ok(fs.readdirSync(qdir).length > 0);
    const j = readJournal(vault.root);
    assert.equal(j.at(-1).event, 'failed');
    assert.equal(j.at(-1).status, 'policy-violation');
    assert.equal(loadState(pp).totals.runsFailed, 1);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('auto trigger fires after turn/end, runs a silent curator and updates the global runtime budget', async () => {
  const vault = makeVault({
    triggers: { auto: true, afterTurns: 1, cooldownMinutes: 0, idleMinutes: 60, maxAutoRunsPerDay: 5, sweepIntervalSeconds: 60 },
  });
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    const p = packet.pending[0];
    fs.writeFileSync(topicFile(vault.root, '自动主题.md'), '# 自动主题\n\n来源：' + p.link + '\n', 'utf8');
    return fencedReceipt(receiptFor(runId, packet, {
      summary: '自动整理成功。',
      pendingProcessed: [p.id],
      files: [{ path: '记录/主题/自动主题.md', action: 'created', note: '自动沉淀' }],
    }));
  });
  const h = makeContext({
    agents: [a], subagents,
    workspaces: [{ id: 'ws-auto', path: ws.root, title: '自动项目', sessionIds: [SA] }],
  });
  const api = apply(h.ctx, { vaultRoot: vault.root });
  try {
    const routed = await routeCreate(h, a, '自动项目', { goal: '验证自动整理触发' });
    assert.equal(routed.ok, true, JSON.stringify(routed));
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '自动触发测试。', assistant: '收到。' });
    await waitFor(() => readJournal(vault.root).some((e) => e.event === 'completed') && api.runningProjectKey === null, 9000);
    assert.equal(subagents.starts, 1);
    assert.equal(subagents.specs[0].delivery, 'caller');
    assert.equal(subagents.specs[0].cwd, vault.root);
    assert.equal(subagents.disposed, 1);
    assert.equal(api.diagnostics.lastAutoResult.status, 'completed');

    const base = workspacePaths(vault.root);
    const runtime = loadRuntime(base);
    assert.equal(runtime.autoRunsToday, 1);
    assert.equal(runtime.curatorRunsToday, 1);
    assert.equal(runtime.archiveRunsToday, 0);
    assert.ok(runtime.lastAutoRunAt);
    assert.ok(runtime.lastAutoAttemptAt);
    assert.ok(runtime.lastCuratorAutoAt);
    const project = listProjects(loadRegistry(base))[0];
    const pp = projectPaths(base, project.key);
    const st = loadState(pp);
    assert.equal(st.totals.runsCompleted, 1);
    assert.equal(st.totals.turnsCaptured, 1);
    assert.equal(st.totals.pendingProcessed, 1);
    assert.ok(st.triggers.lastRunAt);
    assert.equal(readPending(pp).length, 0);
    assert.ok(fs.existsSync(topicFile(vault.root, '自动主题.md')));
    const j = readJournal(vault.root);
    assert.equal(j.at(-1).event, 'completed');
    assert.equal(j.at(-1).trigger, 'auto');
    assert.equal(j.at(-1).projectKey, project.key);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('auto-budget uses the global runtime (daily limit + cooldown)', () => {
  const nowMs = Date.now();
  const day = localDay(new Date(nowMs));
  const pending = [{ id: 'p1', atMs: nowMs - 30000 }];
  const config = {
    enabled: true,
    triggers: {
      auto: true, afterTurns: 1, idleMinutes: 20, minPendingForIdle: 1,
      maxPending: 20, cooldownMinutes: 20, maxAutoRunsPerDay: 5,
    },
  };
  const base = { pending, state: { triggers: {} }, config, nowMs, lastActivityMs: nowMs - 60000 };
  const daily = evaluateAutoTrigger({ ...base, runtime: { day, autoRunsToday: 5 } });
  assert.equal(daily.run, false);
  assert.equal(daily.reason, 'daily-limit');

  const cooling = evaluateAutoTrigger({
    ...base,
    runtime: { day, autoRunsToday: 1, lastAutoAttemptAt: new Date(nowMs - 1000).toISOString() },
  });
  assert.equal(cooling.run, false);
  assert.equal(cooling.reason, 'cooldown');

  const allowed = evaluateAutoTrigger({
    ...base,
    runtime: { day, autoRunsToday: 1, lastAutoAttemptAt: new Date(nowMs - 3600000).toISOString() },
  });
  assert.equal(allowed.run, true);

  // archive usage/timestamps must not consume curator budget or cooldown.
  const archiveDoesNotBlockCurator = evaluateAutoTrigger({
    ...base,
    runtime: {
      day, autoRunsToday: 6, curatorRunsToday: 1, archiveRunsToday: 5,
      lastArchiveAutoAt: new Date(nowMs - 1000).toISOString(),
    },
  });
  assert.equal(archiveDoesNotBlockCurator.run, true);
  assert.equal(archiveDoesNotBlockCurator.detail.runsToday, 1);

  const curatorUsesOwnCooldown = evaluateAutoTrigger({
    ...base,
    runtime: {
      day, curatorRunsToday: 1, archiveRunsToday: 0,
      lastCuratorAutoAt: new Date(nowMs - 1000).toISOString(),
    },
  });
  assert.equal(curatorUsesOwnCooldown.run, false);
  assert.equal(curatorUsesOwnCooldown.reason, 'cooldown');

  const curatorUsesOwnLimit = evaluateAutoTrigger({
    ...base,
    runtime: { day, curatorRunsToday: 5, archiveRunsToday: 0, autoRunsToday: 5 },
  });
  assert.equal(curatorUsesOwnLimit.run, false);
  assert.equal(curatorUsesOwnLimit.reason, 'daily-limit');
});

test('missing vault configuration is reported without throwing; auto trigger needs a live top-level agent', async () => {
  const h0 = makeContext();
  apply(h0.ctx, { vaultRoot: qa(os.tmpdir(), 'no-such-vault-' + Date.now()) });
  try {
    const s = await h0.toolMap.get('workspace_keeper_status').execute({}, { agent: makeAgent(process.cwd(), 'sess-x') });
    assert.equal(s.ok, false);
    assert.equal(s.status, 'not-configured');
    const tl = await h0.toolMap.get('workspace_task_list').execute({}, { agent: makeAgent(process.cwd(), 'sess-x') });
    assert.equal(tl.ok, false);
    assert.equal(tl.status, 'not-configured');
  } finally {
    h0.dispose();
  }

  const vault = makeVault({ triggers: { auto: true, afterTurns: 1, cooldownMinutes: 0, idleMinutes: 60 } });
  const ws = makeWorkspace();
  const subagents = makeSubagents(async () => 'should not be called');
  const h = makeContext({
    agents: [], subagents,
    workspaces: [{ id: 'ws-nolive', path: ws.root, title: '无活会话项目', sessionIds: [SA] }],
  });
  const api = apply(h.ctx, { vaultRoot: vault.root });
  try {
    const routed = await routeCreate(h, makeAgent(ws.root, SA), '无活会话项目');
    assert.equal(routed.ok, true, JSON.stringify(routed));
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '没有 live agent，不应启动 curator。', assistant: '好。' });
    const base = workspacePaths(vault.root);
    const project = listProjects(loadRegistry(base))[0];
    const pp = projectPaths(base, project.key);
    assert.equal(readPending(pp).length, 1);
    api.evaluateProject(project.key, { force: true });
    await sleep(120);
    assert.equal(subagents.starts, 0);
    assert.equal(readPending(pp).length, 1);
    const st = await h.toolMap.get('workspace_keeper_status').execute({}, { agent: makeAgent(ws.root, SA) });
    assert.equal(st.ok, true);
    const d = st.auto.lastDecisions[project.key];
    assert.ok(d);
    assert.equal(d.reason, 'no-live-parent');
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('project README write scope: only the current project dashboard is writable', () => {
  assert.equal(classifySimpleWrite('项目/alpha/README.md', 'alpha'), '项目/alpha');
  assert.equal(classifySimpleWrite('项目/beta/README.md', 'alpha'), null);
  assert.equal(classifySimpleWrite('项目/README.md', 'alpha'), null);
  assert.equal(classifySimpleWrite('项目/alpha/任务/T-20261220-abcd.md', 'alpha'), '项目/alpha');
});
