import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { apply } from '../index.js';
import { workspacePaths, loadConfig, loadState } from '../src/workspace.js';
import {
  loadRegistry, projectPaths, listProjects, listTasks, readBindings,
} from '../src/projects.js';
import {
  loadSessionIndex, readStaging, stagingFileFor, stagingSummary, appendStaging,
  replayStaging, routeSession, resolveBoundProject,
} from '../src/sessions.js';
import {
  migrateV2ToV3, rollbackMigration, migrationStatus, ensureMigrated, MIGRATION_BACKUP_SCHEMA,
} from '../src/migrate.js';
import { localDay, readJsonLines, parseFrontmatter } from '../src/util.js';
import {
  PLUGIN_ROOT, makeVault, makeWorkspace, makeContext, makeAgent, sendTurn, makeSubagents,
  packetForSpec, receiptFor, fencedReceipt,
} from './fixture.mjs';

const SA = 'session-alpha-0001';
const SB = 'session-beta-0001';
const SC = 'session-gamma-0001';
const SD = 'session-delta-0001';
const SE = 'session-epsilon-0001';

const tool = (h, name, args, agent) => h.toolMap.get(name).execute(args ?? {}, { agent });
const routeCreate = (h, agent, title, extra = {}) => tool(h, 'workspace_session_route', {
  action: 'create', title, reason: '测试新建：' + title, evidence: '用户说开始 ' + title, ...extra,
}, agent);
const routeAttach = (h, agent, projectKey, extra = {}) => tool(h, 'workspace_session_route', {
  action: 'attach', projectKey, reason: '测试延续已有项目', evidence: '用户说继续这个项目', ...extra,
}, agent);

function write(root, rel, text) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        out[rel] = fs.readFileSync(full).toString('base64');
      }
    }
  };
  walk(root);
  return out;
}

function sessionEvent(h, sessionId, cwd, type, data) {
  h.emit('session/event', { header: { id: sessionId, cwd } }, { type, data });
}

test('logical projects: same workspace -> different projects; same project -> multiple sessions; cwd never auto-binds', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const b = makeAgent(ws.root, SB);
  const c = makeAgent(ws.root, SC);
  const d = makeAgent(ws.root, SD);
  const workspaces = [{ id: 'ws-one', path: ws.root, title: '共享工作区', sessionIds: [SA, SB, SC, SD] }];
  const h = makeContext({ agents: [a, b, c, d], workspaces });
  const api = apply(h.ctx, { vaultRoot: vault.root });
  const base = workspacePaths(vault.root);
  try {
    // No registry and no project directories before the first explicit route.
    assert.equal(loadRegistry(base).version, 3);
    assert.equal(listProjects(loadRegistry(base)).length, 0);
    assert.equal(listProjects(loadRegistry(base)).length, 0);

    // Unrouted turn: staged per session, no fabricated project/log/pending.
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '我想继续 alpha 的收尾。', assistant: '先确认归属。' });
    assert.equal(listProjects(loadRegistry(base)).length, 0);
    assert.equal(readStaging(base, SA).length, 1);
    assert.equal(stagingSummary(base).items, 1);
    const logProjects = fs.readdirSync(path.join(vault.root, '记录', '日志')).filter((n) => n !== 'README.md');
    assert.deepEqual(logProjects, []);
    let idx = loadSessionIndex(base);
    assert.equal(idx.sessions[SA].activeProjectKey, null);
    assert.equal(idx.sessions[SA].turnCount, 1);
    assert.ok(idx.sessions[SA].firstSeenAt && idx.sessions[SA].lastActivityAt);
    assert.equal(idx.sessions[SA].archive.state, 'none');

    const beforeRouteCtx = h.contextText({ header: { id: SA, cwd: ws.root } });
    assert.ok(beforeRouteCtx.includes('[workspace-keeper · 项目路由'), beforeRouteCtx);
    assert.ok(beforeRouteCtx.includes('暂无已登记项目'), beforeRouteCtx);

    // create Alpha: staged turn is replayed into Alpha, not cwd-derived.
    const alpha = await routeCreate(h, a, 'Alpha 项目', { goal: '完成 Alpha 收尾' });
    assert.equal(alpha.ok, true, JSON.stringify(alpha));
    assert.equal(alpha.method, 'created');
    assert.equal(alpha.created, true);
    assert.equal(alpha.staging.replayed, 1);
    assert.match(alpha.project.key, /^[a-z0-9-]+-[0-9a-f]{4}$/);
    const keyA = alpha.project.key;
    assert.equal(listProjects(loadRegistry(base)).length, 1);
    assert.equal(readStaging(base, SA).length, 0);
    assert.equal(stagingSummary(base).items, 0);

    const ppA = projectPaths(base, keyA);
    const day = localDay(new Date());
    const logA = path.join(ppA.logDir, day + '.md');
    assert.ok(fs.existsSync(logA));
    assert.ok(fs.readFileSync(logA, 'utf8').includes('我想继续 alpha 的收尾。'));
    const pendingA = readJsonLines(ppA.pendingFile);
    assert.equal(pendingA.length, 1);
    assert.equal(pendingA[0].sessionId, SA);
    assert.equal(pendingA[0].turn, 1);
    assert.equal(loadState(ppA).totals.turnsCaptured, 1);

    const readmeA = fs.readFileSync(ppA.projectReadme, 'utf8');
    const fmA = parseFrontmatter(readmeA).data;
    assert.equal(fmA.type, 'project');
    assert.equal(fmA.status, 'active');
    assert.equal(fmA.goal, '完成 Alpha 收尾');
    assert.equal(fmA.next, '待确认');
    assert.ok(readmeA.includes('完成 Alpha 收尾'));
    assert.ok(readmeA.includes('测试新建：Alpha 项目'));
    assert.ok(readmeA.includes('用户说开始 Alpha 项目'));
    const regA = loadRegistry(base);
    assert.equal(regA.version, 3);
    assert.equal(regA.schema, 'dsh-workspace/registry/v3');
    assert.equal(regA.projects[keyA].createdBy, 'agent-route');
    assert.equal(regA.projects[keyA].legacy, false);
    assert.ok(regA.projects[keyA].workspaceIds.includes('ws-one'));
    assert.deepEqual(regA.projects[keyA].sourceWorkspace.id, 'ws-one');

    // Same workspace, different logical project (Beta) — no cwd collapse.
    const beta = await routeCreate(h, b, 'Beta 项目', { goal: '独立的新项目' });
    assert.equal(beta.ok, true, JSON.stringify(beta));
    const keyB = beta.project.key;
    assert.notEqual(keyA, keyB);
    assert.equal(listProjects(loadRegistry(base)).length, 2);
    assert.equal(readStaging(base, SB).length, 0);

    // Same project, a second session (SC) attaches.
    const attached = await routeAttach(h, c, keyA);
    assert.equal(attached.ok, true, JSON.stringify(attached));
    assert.equal(attached.method, 'attached');
    assert.equal(loadSessionIndex(base).sessions[SC].activeProjectKey, keyA);

    // Idempotent re-attach to the same project does not append a routing decision.
    const routingBefore = readJsonLines(base.routingFile).length;
    const again = await routeAttach(h, a, keyA);
    assert.equal(again.ok, true);
    assert.equal(again.status, 'already-bound');
    assert.equal(readJsonLines(base.routingFile).length, routingBefore);

    // Near-duplicate title is rejected; no second Alpha is created.
    const dup = await routeCreate(h, d, '  alpha  项目 ');
    assert.equal(dup.ok, false, JSON.stringify(dup));
    assert.equal(dup.status, 'duplicate-project');
    assert.equal(dup.candidate.key, keyA);
    assert.equal(listProjects(loadRegistry(base)).length, 2);

    const listD = await tool(h, 'workspace_project_list', {}, d);
    assert.equal(listD.ok, true);
    assert.equal(listD.count, 2);
    assert.equal(listD.current, null);
    assert.ok(listD.projects.some((p) => p.key === keyA && p.goal === '完成 Alpha 收尾' && p.openTaskCount === 0));
    const listA = await tool(h, 'workspace_project_list', {}, a);
    assert.equal(listA.current.projectKey, keyA);

    const boundCtx = h.contextText({ header: { id: SA, cwd: ws.root } });
    assert.ok(boundCtx.includes('[workspace-keeper · 当前项目]'), boundCtx);
    assert.ok(boundCtx.includes(keyA) && boundCtx.includes('Alpha 项目'), boundCtx);
    assert.ok(!boundCtx.includes('候选（最多'), boundCtx);
    const unboundCtx = h.contextText({ header: { id: SD, cwd: ws.root } });
    assert.ok(unboundCtx.includes('[workspace-keeper · 项目路由'), unboundCtx);
    assert.ok(unboundCtx.includes(keyA) && unboundCtx.includes(keyB), unboundCtx);
    assert.ok(!unboundCtx.includes('本会话归属项目'), unboundCtx);

    const status = await tool(h, 'workspace_keeper_status', {}, a);
    assert.equal(status.ok, true);
    assert.equal(status.registry.version, 3);
    assert.equal(status.projects.length, 2);
    const alphaSessionIds = status.projects.find((p) => p.key === keyA).sessions.map((s) => s.sessionId);
    assert.ok(alphaSessionIds.includes(SA) && alphaSessionIds.includes(SC));
    assert.deepEqual(status.projects.find((p) => p.key === keyB).sessions.map((s) => s.sessionId), [SB]);
    assert.ok(status.sessions.total >= 3);
    assert.equal(api.runningProjectKey, null);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('project guards reject unrouted/cross-project tools; explicit confirmed switch is audited and only affects later turns', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const b = makeAgent(ws.root, SB);
  const c = makeAgent(ws.root, SC);
  const d = makeAgent(ws.root, SD);
  const subagents = makeSubagents(async () => 'should not be called');
  const h = makeContext({
    agents: [a, b, c, d], subagents,
    workspaces: [{ id: 'ws-switch', path: ws.root, title: '切换项目', sessionIds: [SA, SB, SC, SD] }],
  });
  apply(h.ctx, { vaultRoot: vault.root });
  const base = workspacePaths(vault.root);
  try {
    const alpha = await routeCreate(h, a, 'Alpha 项目');
    const beta = await routeCreate(h, c, 'Beta 项目');
    assert.equal(alpha.ok && beta.ok, true);
    const keyA = alpha.project.key;
    const keyB = beta.project.key;
    assert.equal((await routeAttach(h, b, keyA)).ok, true);

    const created = await tool(h, 'workspace_task_create', { title: 'Alpha 唯一任务', next: '继续' }, a);
    assert.equal(created.ok, true, JSON.stringify(created));
    const taskA = created.taskId;

    // Unrouted session SD cannot use project-scoped tools.
    for (const [name, args] of [
      ['workspace_task_list', {}],
      ['workspace_task_create', { title: '不应创建' }],
      ['workspace_task_get', { taskId: taskA }],
      ['workspace_keeper_run', { reason: '不应启动' }],
    ]) {
      const out = await tool(h, name, args, d);
      assert.equal(out.ok, false, name + ' ' + JSON.stringify(out));
      assert.equal(out.status, 'not-routed', name + ' ' + JSON.stringify(out));
    }

    // Bound to Alpha, every Beta target is refused.
    for (const [name, args] of [
      ['workspace_task_list', { project: keyB }],
      ['workspace_task_create', { title: '不应创建', project: keyB }],
      ['workspace_task_get', { taskId: taskA, project: keyB }],
      ['workspace_task_bind', { taskId: taskA, project: keyB }],
      ['workspace_keeper_run', { project: keyB, reason: '不应运行' }],
    ]) {
      const out = await tool(h, name, args, b);
      assert.equal(out.ok, false, name + ' ' + JSON.stringify(out));
      assert.equal(out.status, 'project-mismatch', name + ' ' + JSON.stringify(out));
    }
    assert.equal((await tool(h, 'workspace_task_list', {}, b)).count, 1);
    assert.equal(subagents.starts, 0);

    // A different project's session cannot read Alpha's task even without a project arg.
    const leaked = await tool(h, 'workspace_task_get', { taskId: taskA }, c);
    assert.equal(leaked.ok, false);
    assert.equal(leaked.status, 'not-found');

    // SESSION_ALREADY_BOUND: no silent rebinding, even with a boolean but no quote.
    const auto = await routeAttach(h, b, keyB);
    assert.equal(auto.ok, false);
    assert.equal(auto.status, 'session-already-bound');
    assert.equal(loadSessionIndex(base).sessions[SB].activeProjectKey, keyA);
    const noQuote = await routeAttach(h, b, keyB, { userConfirmed: true, userQuote: '   ' });
    assert.equal(noQuote.ok, false);
    assert.equal(noQuote.status, 'session-already-bound');
    const routeCountBefore = readJsonLines(base.routingFile).length;

    // Mid-turn switch: the in-flight turn (pinned at turn/start) stays with Alpha.
    sessionEvent(h, SB, ws.root, 'turn/start', { turn: 10 });
    h.emit('session/event', { header: { id: SB, cwd: ws.root } }, {
      type: 'user/message',
      data: { id: 'u-mid-switch', role: 'user', content: [{ type: 'text', text: '旧项目回合还在进行。' }], source: { kind: 'user' } },
    });
    const switched = await routeAttach(h, b, keyB, {
      reason: '用户明确要在本会话切到 Beta',
      userConfirmed: true, userQuote: '切换到项目 B，也就是 Beta。',
    });
    assert.equal(switched.ok, true, JSON.stringify(switched));
    assert.equal(switched.status, 'switched');
    assert.equal(switched.method, 'switched');
    assert.equal(switched.session.crossProject, true);
    assert.equal(readJsonLines(base.routingFile).length, routeCountBefore + 1);
    const decision = readJsonLines(base.routingFile).at(-1);
    assert.equal(decision.method, 'switched');
    assert.equal(decision.fromProjectKey, keyA);
    assert.equal(decision.toProjectKey, keyB);
    assert.equal(decision.userConfirmed, true);
    assert.equal(decision.userQuote, '切换到项目 B，也就是 Beta。');
    h.emit('session/event', { header: { id: SB, cwd: ws.root } }, {
      type: 'assistant/message',
      data: { turn: 10, message: { id: 'a-mid-switch', role: 'assistant', content: [{ type: 'text', text: '旧回合收尾。' }] } },
    });
    sessionEvent(h, SB, ws.root, 'turn/end', { turn: 10 });

    const ppA = projectPaths(base, keyA);
    const ppB = projectPaths(base, keyB);
    const alphaLog = fs.readFileSync(path.join(ppA.logDir, localDay(new Date()) + '.md'), 'utf8');
    assert.ok(alphaLog.includes('旧项目回合还在进行。'));
    assert.ok(!readJsonLines(ppB.pendingFile).some((p) => p.sessionId === SB && p.turn === 10));

    // Next turn goes to Beta; Alpha no longer receives this session's new turns.
    const alphaPendingBefore = readJsonLines(ppA.pendingFile).length;
    sendTurn(h, ws.root, 11, { sessionId: SB, user: '这是切换后的新回合。', assistant: '写入 Beta。' });
    const pendingB = readJsonLines(ppB.pendingFile);
    assert.ok(pendingB.some((p) => p.sessionId === SB && p.turn === 11));
    assert.equal(readJsonLines(ppA.pendingFile).length, alphaPendingBefore);
    assert.ok(fs.readFileSync(path.join(ppB.logDir, localDay(new Date()) + '.md'), 'utf8').includes('这是切换后的新回合。'));
    assert.equal(loadSessionIndex(base).sessions[SB].activeProjectKey, keyB);
    assert.equal(loadSessionIndex(base).sessions[SB].crossProject, true);
    assert.ok(loadSessionIndex(base).sessions[SB].routing.userQuote.includes('切换到项目 B'));

    // Creating another project from an already bound session also requires explicit confirmation.
    const blockedCreate = await routeCreate(h, b, '未确认的新项目');
    assert.equal(blockedCreate.ok, false);
    assert.equal(blockedCreate.status, 'session-already-bound');
    const confirmedCreate = await routeCreate(h, b, 'Gamma 项目', { userConfirmed: true, userQuote: '确认从 Beta 新建并切换到 Gamma。' });
    assert.equal(confirmedCreate.ok, true, JSON.stringify(confirmedCreate));
    assert.equal(confirmedCreate.method, 'switched');
    assert.equal(confirmedCreate.session.crossProject, true);
    const idx = loadSessionIndex(base);
    assert.equal(idx.sessions[SB].activeProjectKey, confirmedCreate.project.key);
    assert.equal(readJsonLines(base.routingFile).at(-1).fromProjectKey, keyB);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('staging replay preserves original anchors, retries idempotently, and first-turn route captures both sides', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const e = makeAgent(ws.root, SE);
  const h = makeContext({ agents: [a, e], workspaces: [{ id: 'ws-stage', path: ws.root, title: '暂存项目', sessionIds: [SA, SE] }] });
  apply(h.ctx, { vaultRoot: vault.root });
  const base = workspacePaths(vault.root);
  try {
    const alpha = await routeCreate(h, a, 'Alpha 项目');
    assert.equal(alpha.ok, true, JSON.stringify(alpha));
    const key = alpha.project.key;
    const pp = projectPaths(base, key);
    const config = loadConfig(base).config;
    const sid = 'sess-staged-1';
    const at1 = '2026-12-19T01:02:03.000Z';
    const at2 = '2026-12-19T01:03:04.000Z';
    const capture1 = {
      turn: 2, at: at1, atMs: Date.parse(at1), localDay: '2026-12-19', localTime: '09:02',
      excerpt: { user: '未归属第一回合', assistant: '先暂存。', tools: ['read'], hasHuman: true },
    };
    const capture2 = {
      turn: 3, at: at2, atMs: Date.parse(at2), localDay: '2026-12-19', localTime: '09:03',
      excerpt: { user: '未归属第二回合', assistant: '仍然暂存。', tools: [], hasHuman: true },
    };
    appendStaging(base, sid, capture1);
    appendStaging(base, sid, capture2);
    assert.equal(readStaging(base, sid).length, 2);
    assert.ok(fs.existsSync(stagingFileFor(base, sid)));
    assert.ok(!fs.existsSync(path.join(pp.logDir, '2026-12-19.md')));

    // Error path: pending.jsonl is a directory, so the first replay fails. The
    // log section may already exist, staging must stay, and retry must not duplicate it.
    fs.mkdirSync(pp.pendingFile, { recursive: true });
    const failed = replayStaging(base, config, sid, key, { now: new Date('2026-12-19T01:05:00Z') });
    assert.equal(failed.ok, false);
    assert.equal(readStaging(base, sid).length, 2);
    const partialLog = fs.readFileSync(path.join(pp.logDir, '2026-12-19.md'), 'utf8');
    assert.equal((partialLog.match(/^### 09:02 · turn 2/mg) || []).length, 1);
    fs.rmSync(pp.pendingFile, { recursive: true, force: true });

    const retried = replayStaging(base, config, sid, key, { now: new Date('2026-12-19T01:06:00Z') });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.replayed, 2);
    assert.equal(retried.captured, 2);
    assert.equal(readStaging(base, sid).length, 0);
    assert.equal(stagingSummary(base).items, 0);
    const log = fs.readFileSync(path.join(pp.logDir, '2026-12-19.md'), 'utf8');
    assert.equal((log.match(/^### 09:02 · turn 2 /mg) || []).length, 1);
    assert.equal((log.match(/^### 09:03 · turn 3 /mg) || []).length, 1);
    const pending = readJsonLines(pp.pendingFile);
    assert.equal(pending.length, 2);
    assert.equal(pending[0].at, at1);
    assert.equal(pending[0].localDay, '2026-12-19');
    assert.equal(pending[0].turn, 2);
    assert.ok(pending[0].link.includes('记录/日志/' + key + '/2026-12-19#09:02 · turn 2 · sess-'));
    assert.equal(pending[1].at, at2);
    assert.equal(loadState(pp).totals.turnsCaptured, 2);

    // Idempotence: replaying the same staging entry again does not add log/pending/state counts.
    appendStaging(base, sid, capture1);
    const replayAgain = replayStaging(base, config, sid, key, { now: new Date('2026-12-19T01:07:00Z') });
    assert.equal(replayAgain.ok, true, JSON.stringify(replayAgain));
    assert.equal(replayAgain.captured, 0);
    assert.equal(readJsonLines(pp.pendingFile).length, 2);
    assert.equal((fs.readFileSync(path.join(pp.logDir, '2026-12-19.md'), 'utf8').match(/^### /mg) || []).length, 2);
    assert.equal(loadState(pp).totals.turnsCaptured, 2);
    assert.equal(readStaging(base, sid).length, 0);

    // First-turn routing: user message is buffered while unbound, route happens
    // mid-turn, and turn/end writes the whole turn to the chosen project.
    sessionEvent(h, SE, ws.root, 'turn/start', { turn: 1 });
    h.emit('session/event', { header: { id: SE, cwd: ws.root } }, {
      type: 'user/message',
      data: { id: 'u-first-route', role: 'user', content: [{ type: 'text', text: '继续 Alpha 的收尾。' }], source: { kind: 'user' } },
    });
    const routed = await routeAttach(h, e, key, { reason: '用户明确说继续 Alpha', evidence: '继续 Alpha 的收尾。' });
    assert.equal(routed.ok, true, JSON.stringify(routed));
    h.emit('session/event', { header: { id: SE, cwd: ws.root } }, {
      type: 'assistant/message',
      data: { turn: 1, message: { id: 'a-first-route', role: 'assistant', content: [{ type: 'text', text: '好的，继续 Alpha。' }] } },
    });
    sessionEvent(h, SE, ws.root, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
    assert.equal(readStaging(base, SE).length, 0);
    const todayLog = fs.readFileSync(path.join(pp.logDir, localDay(new Date()) + '.md'), 'utf8');
    assert.ok(todayLog.includes('继续 Alpha 的收尾。'));
    assert.ok(todayLog.includes('好的，继续 Alpha。'));
    assert.ok(readJsonLines(pp.pendingFile).some((p) => p.sessionId === SE && p.excerpt.user === '继续 Alpha 的收尾。'));
    assert.equal(resolveBoundProject(base, SE).project.key, key);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('runtime-context candidate list is bounded to five and never includes task digest while unbound', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const agents = [];
  const sessions = [];
  for (let i = 0; i < 7; i += 1) {
    const sid = 'session-candidates-' + i;
    sessions.push(sid);
    agents.push(makeAgent(ws.root, sid));
  }
  const h = makeContext({
    agents, workspaces: [{ id: 'ws-many', path: ws.root, title: '多项目', sessionIds: sessions }],
  });
  apply(h.ctx, { vaultRoot: vault.root });
  try {
    for (let i = 0; i < 7; i += 1) {
      const out = await routeCreate(h, agents[i], '候选项目' + i, { goal: '第 ' + i + ' 个' });
      assert.equal(out.ok, true, JSON.stringify(out));
    }
    const text = h.contextText({ header: { id: 'session-unrouted-many', cwd: ws.root } });
    assert.ok(text.includes('[workspace-keeper · 项目路由'), text);
    const candidateLines = text.split('\n').filter((line) => /^- [a-z0-9-]+-[0-9a-f]{4} · /.test(line));
    assert.equal(candidateLines.length, 5, text);
    assert.ok(!text.includes('跨会话任务摘要'));
    const listed = await tool(h, 'workspace_project_list', {}, makeAgent(ws.root, 'session-unrouted-many'));
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 7);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('curator tampering with sessions/routing is detected and restored before the run can commit', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  let changed = false;
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    const p = packet.pending[0];
    const file = path.join(vault.root, '.dsh-workspace', 'sessions.json');
    const index = readJson(file);
    index.sessions[SA].activeProjectKey = 'tampered-project';
    fs.writeFileSync(file, JSON.stringify(index, null, 2) + '\n', 'utf8');
    changed = true;
    fs.writeFileSync(path.join(vault.root, '记录', '主题', '不应留下.md'), '# 不应留下\n\n来源：' + p.link + '\n', 'utf8');
    return fencedReceipt(receiptFor(runId, packet, {
      summary: '故意改 session 账本。',
      pendingProcessed: [p.id],
      files: [{ path: '记录/主题/不应留下.md', action: 'created', note: '会被回滚' }],
    }));
  });
  const h = makeContext({ agents: [a], subagents, workspaces: [{ id: 'ws-tamper', path: ws.root, title: '篡改测试', sessionIds: [SA] }] });
  apply(h.ctx, { vaultRoot: vault.root });
  const base = workspacePaths(vault.root);
  try {
    const routed = await routeCreate(h, a, '篡改测试项目');
    assert.equal(routed.ok, true, JSON.stringify(routed));
    const key = routed.project.key;
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '这一轮会验证运行时账本守卫。', assistant: '好。' });
    const pendingBefore = readJsonLines(projectPaths(base, key).pendingFile).length;
    const out = await tool(h, 'workspace_keeper_run', { reason: '账本篡改测试' }, a);
    assert.equal(changed, true);
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.status, 'runtime-ledger-violation');
    assert.equal(loadSessionIndex(base).sessions[SA].activeProjectKey, key);
    assert.ok(!fs.existsSync(path.join(vault.root, '记录', '主题', '不应留下.md')));
    assert.equal(readJsonLines(projectPaths(base, key).pendingFile).length, pendingBefore);
    assert.ok(fs.existsSync(path.join(base.stateDir, 'quarantine', out.runId)));
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// v0.2 -> v0.3 migration, backup, dry-run and rollback
// ---------------------------------------------------------------------------

function makeV2Vault() {
  const vault = makeVault();
  const root = vault.root;
  const state = path.join(root, '.dsh-workspace');
  const registry = {
    schema: 'dsh-workspace/registry/v2',
    version: 2,
    updatedAt: '2026-12-20T00:00:00.000Z',
    projects: {
      'alpha-a1b2': {
        key: 'alpha-a1b2', title: 'Alpha 旧项目', workspaceIds: ['ws-alpha'], paths: ['D:/work/alpha'],
        status: 'active', createdAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-19T10:00:00.000Z',
      },
      'beta-b2c3': {
        key: 'beta-b2c3', title: 'Beta 旧项目', workspaceIds: ['ws-beta'], paths: ['D:/work/beta'],
        status: 'muted', createdAt: '2026-12-02T00:00:00.000Z',
      },
    },
  };
  write(root, '.dsh-workspace/registry.json', JSON.stringify(registry, null, 2) + '\n');
  write(root, '项目/alpha-a1b2/README.md', [
    '---', 'type: project', 'project: alpha-a1b2', 'title: Alpha 旧项目', 'status: active',
    'created: 2026-12-01', 'updated: 2026-12-19', 'next: "继续收尾"', 'workspaces:', '  - D:/work/alpha', '---', '',
    '# Alpha 旧项目', '', '## 目标', '', '完成 alpha 收尾并交付。', '', '## 当前状态', '', '人工写的状态，迁移不得改写。', '', '## 下一步', '', '继续收尾', '', '## 来源', '',
  ].join('\n'));
  write(root, '项目/alpha-a1b2/任务/T-20261219-aa11.md', [
    '---', 'type: task', 'id: T-20261219-aa11', 'project: alpha-a1b2', 'title: 旧任务', 'status: active',
    'goal: 保留旧任务', 'next: 继续', 'created: 2026-12-19', 'updated: 2026-12-19',
    'last_session: "sess-task-0001"', 'last_turn: "4"', 'session_refs:', '  - sess-ref-0001', '---', '',
    '# T-20261219-aa11 · 旧任务', '', '人工写入的旧任务正文。', '',
  ].join('\n'));
  write(root, '项目/beta-b2c3/README.md', [
    '---', 'type: project', 'project: beta-b2c3', 'title: Beta 旧项目', 'status: paused',
    'created: 2026-12-02', 'updated: 2026-12-10', 'next: "等待重启"', '---', '', '# Beta 旧项目', '', '## 目标', '', 'Beta 目标', '', '## 下一步', '', '等待重启', '',
  ].join('\n'));
  write(root, '记录/日志/alpha-a1b2/2026-12-19.md', '# 自动日志 · 2026-12-19\n\n### 10:00 · turn 3 · sess-pending\n**用户** 旧日志证据\n');
  write(root, '项目/legacy-logs/README.md', '# 仅目录遗留\n');
  const pendingAlpha = [
    { schema: 'dsh-workspace/pending/v1', id: 'p1', at: '2026-12-19T10:00:00.000Z', atMs: Date.parse('2026-12-19T10:00:00.000Z'), sessionId: 'sess-pending-0001', turn: 3, excerpt: { user: '旧记录' } },
    { schema: 'dsh-workspace/pending/v1', id: 'p2', at: '2026-12-19T10:05:00.000Z', atMs: Date.parse('2026-12-19T10:05:00.000Z'), sessionId: 'sess-conflict-0001', turn: 1, excerpt: { user: '冲突' } },
  ];
  const pendingBeta = [
    { schema: 'dsh-workspace/pending/v1', id: 'p3', at: '2026-12-19T10:06:00.000Z', atMs: Date.parse('2026-12-19T10:06:00.000Z'), sessionId: 'sess-conflict-0001', turn: 1, excerpt: { user: '冲突' } },
  ];
  write(root, '.dsh-workspace/projects/alpha-a1b2/pending.jsonl', pendingAlpha.map((x) => JSON.stringify(x)).join('\n') + '\n');
  write(root, '.dsh-workspace/projects/beta-b2c3/pending.jsonl', pendingBeta.map((x) => JSON.stringify(x)).join('\n') + '\n');
  write(root, '.dsh-workspace/projects/alpha-a1b2/state.json', JSON.stringify({
    schema: 'dsh-workspace/state/v1', version: 1, lastActivitySessionId: 'sess-state-0001', lastActivityAt: '2026-12-19T09:00:00.000Z',
  }, null, 2) + '\n');
  write(root, '.dsh-workspace/projects/alpha-a1b2/health.json', '{"schema":"dsh-workspace/health/v2","band":"steady"}\n');
  write(root, '.dsh-workspace/bindings.jsonl', [
    { schema: 'dsh-workspace/binding/v1', id: 'bind-1', at: '2026-12-19T09:30:00.000Z', sessionId: 'sess-binding-0001', taskId: 'T-20261219-aa11', projectKey: 'alpha-a1b2', turn: 2, via: 'tool', note: '旧绑定' },
    { schema: 'dsh-workspace/binding/v1', id: 'bind-2', at: '2026-12-19T09:40:00.000Z', sessionId: 'sess-pending-0001', taskId: 'T-20261219-aa11', projectKey: 'alpha-a1b2', turn: 3, via: 'curator', note: '旧绑定' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  write(root, '.dsh-workspace/runtime.json', '{"schema":"dsh-workspace/runtime/v1","autoRunsToday":2}\n');
  write(root, '归档/索引.md', '# 归档索引\n\n| 归档包 | 状态 |\n| --- | --- |\n| [[归档/2026/旧项目/归档说明]] | 可读 |\n');
  return vault;
}

test('v0.2 migration: dry-run has zero writes; apply backs up, preserves originals, and recovers only unambiguous sessions', () => {
  const vault = makeV2Vault();
  const base = workspacePaths(vault.root);
  try {
    const treeBefore = snapshotTree(vault.root);
    const registryBefore = fs.readFileSync(base.registryFile);
    const protectedPaths = [
      '项目/alpha-a1b2/README.md', '项目/alpha-a1b2/任务/T-20261219-aa11.md',
      '项目/beta-b2c3/README.md', '项目/legacy-logs/README.md',
      '记录/日志/alpha-a1b2/2026-12-19.md', '.dsh-workspace/projects/alpha-a1b2/pending.jsonl',
      '.dsh-workspace/projects/alpha-a1b2/state.json', '.dsh-workspace/bindings.jsonl',
      '.dsh-workspace/runtime.json', '归档/索引.md',
    ];
    const protectedBefore = Object.fromEntries(protectedPaths.map((rel) => [rel, fs.readFileSync(path.join(vault.root, ...rel.split('/')))]));

    const dry = migrateV2ToV3(base, { dryRun: true, now: new Date('2026-12-25T03:00:00.000Z') });
    assert.equal(dry.ok, true, JSON.stringify(dry));
    assert.equal(dry.status, 'dry-run');
    assert.equal(dry.dryRun, true);
    assert.equal(dry.migrated, false);
    assert.equal(dry.projects.count, 3); // alpha, beta, legacy-logs directory
    assert.deepEqual(snapshotTree(vault.root), treeBefore);
    assert.equal(migrationStatus(base).version, 2);

    const applied = migrateV2ToV3(base, { now: new Date('2026-12-25T03:00:00.000Z') });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.status, 'migrated');
    assert.equal(applied.migrated, true);
    assert.equal(applied.backupDir, '.dsh-workspace/backups/migration-20261225T030000000Z');
    assert.equal(applied.projects.count, 3);
    assert.equal(applied.projects.createdFromDirs.length, 1);
    assert.equal(migrationStatus(base).version, 3);
    assert.equal(loadRegistry(base).version, 3);

    for (const rel of protectedPaths) {
      assert.deepEqual(fs.readFileSync(path.join(vault.root, ...rel.split('/'))), protectedBefore[rel], rel + ' must be byte-identical');
    }
    const alpha = loadRegistry(base).projects['alpha-a1b2'];
    assert.equal(alpha.title, 'Alpha 旧项目');
    assert.equal(alpha.goal, '完成 alpha 收尾并交付。');
    assert.equal(alpha.next, '继续收尾');
    assert.equal(alpha.status, 'active');
    assert.equal(alpha.legacy, true);
    assert.equal(alpha.createdBy, 'migration');
    assert.equal(alpha.workspaceIds[0], 'ws-alpha');
    assert.equal(loadRegistry(base).projects['beta-b2c3'].status, 'paused');
    const legacyDir = loadRegistry(base).projects['legacy-logs'];
    assert.equal(legacyDir.legacy, true);
    assert.equal(legacyDir.title, '仅目录遗留');

    // Session recovery from distinct ledger evidence.
    const index = loadSessionIndex(base);
    assert.equal(index.sessions['sess-pending-0001'].activeProjectKey, 'alpha-a1b2');
    assert.equal(index.sessions['sess-pending-0001'].turnCount, 1);
    assert.equal(index.sessions['sess-state-0001'].activeProjectKey, 'alpha-a1b2');
    assert.equal(index.sessions['sess-task-0001'].activeProjectKey, 'alpha-a1b2');
    assert.equal(index.sessions['sess-ref-0001'].activeProjectKey, 'alpha-a1b2');
    assert.equal(index.sessions['sess-binding-0001'].activeProjectKey, 'alpha-a1b2');
    assert.equal(index.sessions['sess-conflict-0001'], undefined);
    assert.equal(applied.sessions.conflicts.length, 1);
    assert.deepEqual(applied.sessions.conflicts[0].projects, ['alpha-a1b2', 'beta-b2c3']);
    assert.equal(applied.sessions.conflicts[0].sessionId, 'sess-conflict-0001');
    const routes = readJsonLines(base.routingFile);
    assert.ok(routes.length >= 5);
    assert.ok(routes.every((r) => r.method === 'migrated' && r.userConfirmed === false));
    assert.ok(routes.some((r) => r.sessionId === 'sess-pending-0001' && r.toProjectKey === 'alpha-a1b2'));

    // Backup has manifest, state files and archive index; original archive index remains untouched.
    const backupDir = path.join(vault.root, ...applied.backupDir.split('/'));
    const manifest = readJson(path.join(backupDir, 'manifest.json'));
    assert.equal(manifest.schema, MIGRATION_BACKUP_SCHEMA);
    assert.ok(manifest.files.includes('.dsh-workspace/registry.json'));
    assert.ok(manifest.files.includes('.dsh-workspace/projects/alpha-a1b2/pending.jsonl'));
    assert.ok(manifest.files.includes('归档/索引.md'));
    assert.deepEqual(fs.readFileSync(path.join(backupDir, '.dsh-workspace', 'registry.json')), registryBefore);
    assert.deepEqual(fs.readFileSync(path.join(backupDir, '归档', '索引.md')), protectedBefore['归档/索引.md']);

    // One-step rollback restores the v2 registry and removes the newly created v3 ledgers.
    const rolled = rollbackMigration(base, { backupDir: applied.backupDir });
    assert.equal(rolled.ok, true, JSON.stringify(rolled));
    assert.equal(rolled.status, 'rolled-back');
    assert.deepEqual(fs.readFileSync(base.registryFile), registryBefore);
    assert.equal(fs.existsSync(base.sessionsFile), false);
    assert.equal(fs.existsSync(base.routingFile), false);
    assert.equal(migrationStatus(base).version, 2);
    for (const rel of protectedPaths) {
      assert.deepEqual(fs.readFileSync(path.join(vault.root, ...rel.split('/'))), protectedBefore[rel], rel + ' after rollback');
    }
    // Rolling back twice is stable (backup is kept; files are restored again).
    assert.equal(rollbackMigration(base, { backupDir: applied.backupDir }).ok, true);
    assert.equal(migrateV2ToV3(base, { dryRun: true }).status, 'dry-run');
    assert.equal(ensureMigrated(base).status, 'migrated');
    assert.equal(ensureMigrated(base).status, 'up-to-date');
  } finally {
    vault.cleanup();
  }
});

test('migration failure rolls back automatically; unknown schema is refused; CLI dry-run reports JSON', () => {
  const vault = makeV2Vault();
  const base = workspacePaths(vault.root);
  try {
    const registryBefore = fs.readFileSync(base.registryFile);
    // A directory at sessions.json makes the session-index write fail after the registry write.
    const blocker = base.sessionsFile;
    fs.mkdirSync(blocker);
    assert.equal(fs.statSync(blocker).isDirectory(), true);
    const failed = migrateV2ToV3(base, { now: new Date('2026-12-25T04:00:00.000Z') });
    assert.equal(failed.ok, false, JSON.stringify(failed));
    assert.equal(failed.status, 'migration-failed');
    assert.equal(failed.migrated, false);
    assert.equal(failed.rolledBack, true);
    assert.deepEqual(fs.readFileSync(base.registryFile), registryBefore);
    assert.equal(fs.existsSync(base.routingFile), false);
    assert.equal(migrationStatus(base).version, 2);
    fs.rmdirSync(blocker);

    // Unknown schema must not be overwritten.
    const unknown = makeVault();
    try {
      const unknownBase = workspacePaths(unknown.root);
      write(unknown.root, '.dsh-workspace/registry.json', JSON.stringify({ schema: 'dsh-workspace/registry/v99', version: 99, projects: {} }) + '\n');
      const textBefore = fs.readFileSync(unknownBase.registryFile);
      const out = migrateV2ToV3(unknownBase);
      assert.equal(out.ok, false);
      assert.equal(out.status, 'unsupported-registry-version');
      assert.deepEqual(fs.readFileSync(unknownBase.registryFile), textBefore);
      assert.equal(fs.existsSync(unknownBase.backupsDir), false);
    } finally {
      unknown.cleanup();
    }

    // CLI dry-run against a fresh v2 copy prints one JSON document and writes nothing.
    const cliVault = makeV2Vault();
    try {
      const treeBefore = snapshotTree(cliVault.root);
      const cliBase = workspacePaths(cliVault.root);
      const cliRegistryBefore = fs.readFileSync(cliBase.registryFile);
      const stdout = execFileSync(process.execPath, [
        path.join(PLUGIN_ROOT, 'scripts', 'migrate.mjs'), 'dry-run', '--root', cliVault.root,
      ], { encoding: 'utf8' });
      const out = JSON.parse(stdout);
      assert.equal(out.ok, true);
      assert.equal(out.status, 'dry-run');
      assert.equal(out.projects.count, 3);
      assert.deepEqual(snapshotTree(cliVault.root), treeBefore);
      const statusOut = JSON.parse(execFileSync(process.execPath, [
        path.join(PLUGIN_ROOT, 'scripts', 'migrate.mjs'), 'status', '--root', cliVault.root,
      ], { encoding: 'utf8' }));
      assert.equal(statusOut.version, 2);
      const applyOut = JSON.parse(execFileSync(process.execPath, [
        path.join(PLUGIN_ROOT, 'scripts', 'migrate.mjs'), 'apply', '--root', cliVault.root,
      ], { encoding: 'utf8' }));
      assert.equal(applyOut.ok, true, JSON.stringify(applyOut));
      assert.equal(applyOut.status, 'migrated');
      assert.equal(fs.existsSync(cliBase.sessionsFile), true);
      assert.equal(fs.existsSync(cliBase.routingFile), true);
      const rollbackOut = JSON.parse(execFileSync(process.execPath, [
        path.join(PLUGIN_ROOT, 'scripts', 'migrate.mjs'), 'rollback', '--root', cliVault.root,
      ], { encoding: 'utf8' }));
      assert.equal(rollbackOut.ok, true, JSON.stringify(rollbackOut));
      assert.equal(rollbackOut.status, 'rolled-back');
      assert.deepEqual(fs.readFileSync(cliBase.registryFile), cliRegistryBefore);
      assert.equal(fs.existsSync(cliBase.sessionsFile), false);
      assert.equal(fs.existsSync(cliBase.routingFile), false);
    } finally {
      cliVault.cleanup();
    }
  } finally {
    vault.cleanup();
  }
});

test('plugin apply auto-migrates a v0.2 vault, exposes legacy projects, and lets new sessions attach to them', async () => {
  const vault = makeV2Vault();
  const ws = makeWorkspace();
  const agent = makeAgent(ws.root, 'session-new-0001');
  const h = makeContext({ agents: [agent], workspaces: [{ id: 'ws-new', path: ws.root, title: '新工作区', sessionIds: ['session-new-0001'] }] });
  const oldLog = fs.readFileSync(path.join(vault.root, '记录', '日志', 'alpha-a1b2', '2026-12-19.md'));
  const oldIndex = fs.readFileSync(path.join(vault.root, '归档', '索引.md'));
  try {
    const api = apply(h.ctx, { vaultRoot: vault.root });
    const base = workspacePaths(vault.root);
    assert.equal(api.diagnostics.migration.ok, true);
    assert.equal(api.diagnostics.migration.fromVersion, 2);
    const registry = loadRegistry(base);
    assert.equal(registry.version, 3);
    assert.equal(registry.projects['alpha-a1b2'].legacy, true);
    assert.ok(fs.existsSync(path.join(vault.root, ...registry.migration.backupDir.split('/'), 'manifest.json')));

    const status = await tool(h, 'workspace_keeper_status', {}, agent);
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.equal(status.projects.length, 3);
    assert.equal(status.projects.find((p) => p.key === 'alpha-a1b2').title, 'Alpha 旧项目');
    assert.equal(status.migration.ok, true);
    assert.equal(status.migration.fromVersion, 2);
    assert.equal(status.sessions.routed, 5);
    assert.ok(status.sessions.total >= 5);

    const health = await tool(h, 'workspace_keeper_health', { scope: 'global' }, agent);
    assert.equal(health.ok, true, JSON.stringify(health));
    assert.ok(['steady', 'watch', 'strained'].includes(health.projects.find((p) => p.key === 'alpha-a1b2')?.band));

    // A brand-new session in another workspace explicitly attaches to the legacy project.
    const attached = await routeAttach(h, agent, 'alpha-a1b2', { reason: '用户明确继续 Alpha 收尾', evidence: '继续 Alpha 的收尾。' });
    assert.equal(attached.ok, true, JSON.stringify(attached));
    assert.equal(attached.project.key, 'alpha-a1b2');
    assert.equal(attached.project.legacy, true);
    sendTurn(h, ws.root, 1, { sessionId: 'session-new-0001', user: '继续 Alpha 收尾的新回合。', assistant: '收到。' });
    assert.equal(readStaging(base, 'session-new-0001').length, 0);
    assert.ok(fs.readFileSync(path.join(base.root, '记录', '日志', 'alpha-a1b2', localDay(new Date()) + '.md'), 'utf8').includes('继续 Alpha 收尾的新回合。'));
    const oldPp = projectPaths(base, 'alpha-a1b2');
    assert.equal(readJsonLines(oldPp.pendingFile).length, 3); // 2 migrated + 1 new
    assert.equal(readJsonLines(oldPp.pendingFile)[0].id, 'p1'); // old pending kept byte-compatible in shape
    assert.deepEqual(fs.readFileSync(path.join(vault.root, '记录', '日志', 'alpha-a1b2', '2026-12-19.md')), oldLog);
    assert.deepEqual(fs.readFileSync(path.join(vault.root, '归档', '索引.md')), oldIndex);
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});
