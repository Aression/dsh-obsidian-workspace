import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { apply } from '../index.js';
import { workspacePaths, loadConfig } from '../src/workspace.js';
import { loadRegistry, projectPaths, loadRuntime } from '../src/projects.js';
import { acquireLock, releaseLock } from '../src/keeper.js';
import { loadSessionIndex, saveSessionIndex } from '../src/sessions.js';
import {
  loadArchiveRequests, appendIndexRow, plannedArchiveDir,
  parseArchiveCandidate, parseArchiveVerdict, verdictPasses, validateArchiveNoteContract,
} from '../src/archive.js';
import { parseFrontmatter, localDay } from '../src/util.js';
import {
  makeVault, makeWorkspace, makeContext, makeAgent, sendTurn, makeSubagents,
  packetForSpec, receiptFor, fencedReceipt, waitFor, sleep, httpRequest,
  authorReply, verifierReply, archiveSubagents, readRunFile, snapshotFilesOnDisk,
} from './fixture.mjs';

const SA = 'session-alpha-0001';
const SB = 'session-beta-0001';

const tool = (h, name, args, agent) => h.toolMap.get(name).execute(args ?? {}, { agent });
const routeCreate = (h, agent, title, extra = {}) => tool(h, 'workspace_session_route', {
  action: 'create', title, reason: '测试新建：' + title, evidence: '用户说开始 ' + title, ...extra,
}, agent);
const routeAttach = (h, agent, projectKey, extra = {}) => tool(h, 'workspace_session_route', {
  action: 'attach', projectKey, reason: '测试延续已有项目', evidence: '用户说继续这个项目', ...extra,
}, agent);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function listArchiveFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  const archiveDir = path.join(root, '归档');
  if (fs.existsSync(archiveDir)) walk(archiveDir);
  return out.sort();
}

function testEnv({ archive = {}, triggers = {}, agentIds = [SA], subagents, live = true, capture = {} } = {}) {
  const vault = makeVault({ archive, triggers, capture });
  const ws = makeWorkspace();
  const agents = agentIds.map((id) => makeAgent(ws.root, id));
  const subs = subagents ?? archiveSubagents();
  const h = makeContext({
    agents: live ? agents : [],
    subagents: subs,
    workspaces: [{ id: 'ws-archive', path: ws.root, title: '归档测试', sessionIds: agentIds }],
  });
  const api = apply(h.ctx, { vaultRoot: vault.root });
  const base = workspacePaths(vault.root);
  return {
    vault, ws, agents, h, api, base, subagents: subs,
    cleanup() {
      h.dispose();
      vault.cleanup();
      ws.cleanup();
    },
  };
}

test('session close: independent author + fresh verifier -> archived note, index row, session state; project and logs untouched', async () => {
  const env = testEnv();
  const { vault, ws, agents: [a], h, base } = env;
  try {
    const created = await routeCreate(h, a, 'Alpha 项目', { goal: '完成 Alpha 阶段' });
    assert.equal(created.ok, true, JSON.stringify(created));
    const key = created.project.key;
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '完成了 Alpha 的阶段工作。', assistant: '已记录阶段成果。' });
    const pp = projectPaths(base, key);
    const logDir = path.join(vault.root, '记录', '日志', key);
    const logFiles = fs.readdirSync(logDir).filter((n) => n.endsWith('.md'));
    assert.equal(logFiles.length, 1);
    const logBefore = fs.readFileSync(path.join(logDir, logFiles[0]));
    const readmeBefore = fs.readFileSync(pp.projectReadme, 'utf8');
    const indexBefore = fs.readFileSync(base.archiveIndex, 'utf8');

    const res = await tool(h, 'workspace_session_close', { reason: '用户说这个 session 结束，归档吧' }, a);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'archived');
    assert.equal(res.scope, 'session');
    assert.equal(res.projectKey, key);
    assert.equal(res.sessionId, SA);
    const year = String(new Date().getFullYear());
    const expected = '归档/' + year + '/' + key + '--session-sess-alpha000/归档说明.md';
    assert.equal(res.archivePath, expected);
    assert.ok(fs.existsSync(path.join(vault.root, ...expected.split('/'))));
    assert.equal(res.verdict.verdict, 'pass');

    const note = fs.readFileSync(path.join(vault.root, ...expected.split('/')), 'utf8');
    const fm = parseFrontmatter(note).data;
    assert.equal(fm.type, 'archive');
    assert.equal(fm.scope, 'session');
    assert.equal(fm.project, key);
    assert.equal(fm.session, SA);
    assert.equal(fm.status, 'archived');
    assert.ok(fm.archived_at);
    assert.equal(fm.summary, '阶段归档测试摘要');
    assert.equal(fm.trigger, 'conversation');
    assert.ok(fm.reason.includes('结束'));
    assert.equal(fm.verified_run, res.runId);
    assert.ok(Array.isArray(fm.source) && fm.source.length >= 1, JSON.stringify(fm.source));
    assert.ok(fm.source.some((s) => s.startsWith('[[记录/日志/' + key + '/')), JSON.stringify(fm.source));
    assert.ok(String(fm.original_path).startsWith('记录/日志/' + key + '/'));
    assert.ok(note.includes('## 结果') && note.includes('## 依据'));

    // Index row appended after the header row; original table intact.
    const indexAfter = fs.readFileSync(base.archiveIndex, 'utf8');
    assert.ok(indexAfter.startsWith(indexBefore.trimEnd()));
    const rows = indexAfter.split(/\r?\n/).filter((l) => l.startsWith('| '));
    const row = rows.at(-1);
    assert.ok(row.includes('| 会话 |'), row);
    assert.ok(row.includes('[[' + expected.replace(/\.md$/, '') + '\\|归档说明]]'), row);
    assert.ok(row.includes('原位保留'), row);
    assert.ok(row.includes('阶段归档测试摘要'), row);

    // Session archived; project untouched; logs/README untouched.
    const session = loadSessionIndex(base).sessions[SA];
    assert.equal(session.status, 'archived');
    assert.equal(session.archive.state, 'archived');
    assert.equal(session.archive.archivePath, expected);
    assert.equal(session.archive.requestId, res.requestId);
    const project = loadRegistry(base).projects[key];
    assert.equal(project.status, 'active');
    assert.equal(project.archivedAt, null);
    assert.equal(fs.readFileSync(pp.projectReadme, 'utf8'), readmeBefore);
    assert.deepEqual(fs.readFileSync(path.join(logDir, logFiles[0])), logBefore);

    // Request ledger + journal + runs artifacts.
    const ledger = loadArchiveRequests(base);
    assert.equal(ledger.requests.length, 1);
    assert.equal(ledger.requests[0].status, 'archived');
    assert.equal(ledger.requests[0].trigger, 'conversation');
    assert.equal(ledger.requests[0].actor, 'conversation');
    assert.equal(ledger.requests[0].runId, res.runId);
    const journal = fs.readFileSync(path.join(base.stateDir, 'journal.jsonl'), 'utf8');
    assert.ok(journal.includes('"type":"archive"'));
    assert.ok(journal.includes('"event":"archived"'));
    const runDir = path.join(base.runsDir, res.runId);
    for (const name of ['archive-evidence.json', 'archive-author-prompt.md', 'archive-author.md', 'archive-candidate.json', 'archive-verifier-prompt.md', 'archive-verifier.md', 'archive-verdict.json', 'archive-contract.json', 'outcome.json']) {
      assert.ok(fs.existsSync(path.join(runDir, name)), 'missing ' + name);
    }
    const verdictRecord = readJson(path.join(runDir, 'archive-verdict.json'));
    assert.equal(verdictRecord.schema, 'dsh-workspace/archive-verdict-record/v1');
    assert.equal(verdictRecord.pass, true);
    assert.ok(verdictRecord.candidateSha256 && verdictRecord.promptSha256 && verdictRecord.evidenceSha256);

    // Author then verifier, each with its own label and prompt.
    assert.deepEqual(env.subagents.specs.map((s) => s.label), ['workspace-keeper-archive-author', 'workspace-keeper-archive-verifier']);
    assert.equal(env.subagents.specs[0].delivery, 'caller');
    assert.equal(env.subagents.specs[0].cwd, vault.root);
    assert.ok(env.subagents.specs[0].prompt[0].text.includes(res.runId));
    assert.ok(env.subagents.specs[1].prompt[0].text.includes(res.runId));
    assert.notEqual(env.subagents.specs[0].prompt[0].text, env.subagents.specs[1].prompt[0].text);
    assert.equal(env.subagents.specs[0].agentPreset, undefined);

    // Idempotent second close.
    const again = await tool(h, 'workspace_session_close', { reason: '再次归档' }, a);
    assert.equal(again.ok, true);
    assert.equal(again.status, 'already-archived');
    assert.equal(again.archivePath, expected);
  } finally {
    env.cleanup();
  }
});

test('session close fail closed: verifier fail, verifier error, invalid candidate, contract violation, skipped -> nothing written', async () => {
  // 1) verifier verdict fail
  {
    const env = testEnv({ subagents: archiveSubagents({ verifier: (spec) => verifierReply(spec, { verdict: 'fail', summary: '来源不吻合。', blocking: ['claims 来源不吻合'] }) }) });
    const { vault, ws, agents: [a], h, base } = env;
    try {
      const created = await routeCreate(h, a, 'Alpha 项目');
      const key = created.project.key;
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '阶段工作。', assistant: '好。' });
      const before = snapshotFilesOnDisk(vault.root);
      const res = await tool(h, 'workspace_session_close', { reason: '用户说结束会话' }, a);
      assert.equal(res.ok, false, JSON.stringify(res));
      assert.equal(res.status, 'verification-failed');
      assert.equal(res.error, 'verdict-fail; blocking: claims 来源不吻合');
      assert.deepEqual(snapshotFilesOnDisk(vault.root), before);
      const session = loadSessionIndex(base).sessions[SA];
      assert.equal(session.status, 'open');
      assert.equal(session.archive.state, 'failed');
      assert.equal(session.archive.error, 'verdict-fail; blocking: claims 来源不吻合');
      assert.equal(loadArchiveRequests(base).requests[0].status, 'failed');
      assert.equal(loadArchiveRequests(base).requests[0].error, res.error);
      assert.ok(fs.existsSync(path.join(base.runsDir, res.runId, 'archive-verdict.json')));
      assert.ok(!fs.existsSync(path.join(vault.root, '归档', String(new Date().getFullYear()))));
    } finally { env.cleanup(); }
  }

  // 2) verifier throws (timeout/error => fail closed)
  {
    const subagents = makeSubagents(async (spec) => {
      if (spec.label === 'workspace-keeper-archive-author') return authorReply(spec);
      throw new Error('verifier 超时模拟');
    });
    const env = testEnv({ subagents });
    const { vault, ws, agents: [a], h, base } = env;
    try {
      const created = await routeCreate(h, a, 'Beta 项目');
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '阶段工作。', assistant: '好。' });
      const before = snapshotFilesOnDisk(vault.root);
      const res = await tool(h, 'workspace_session_close', { reason: '用户说结束会话' }, a);
      assert.equal(res.ok, false);
      assert.equal(res.status, 'verifier-failed');
      assert.deepEqual(snapshotFilesOnDisk(vault.root), before);
      const session = loadSessionIndex(base).sessions[SA];
      assert.equal(session.archive.state, 'failed');
      const record = readJson(path.join(base.runsDir, res.runId, 'archive-verdict.json'));
      assert.equal(record.pass, false);
      assert.ok(record.reasons[0].includes('verifier-error'));
    } finally { env.cleanup(); }
  }

  // 3) author output not a valid candidate
  {
    const subagents = makeSubagents(async (spec) => {
      if (spec.label === 'workspace-keeper-archive-author') return '抱歉，我不会按格式输出。';
      return verifierReply(spec);
    });
    const env = testEnv({ subagents });
    const { vault, ws, agents: [a], h, base } = env;
    try {
      await routeCreate(h, a, 'Gamma 项目');
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '阶段工作。', assistant: '好。' });
      const before = snapshotFilesOnDisk(vault.root);
      const res = await tool(h, 'workspace_session_close', { reason: '用户说结束会话' }, a);
      assert.equal(res.ok, false);
      assert.equal(res.status, 'invalid-candidate');
      assert.deepEqual(snapshotFilesOnDisk(vault.root), before);
      assert.equal(loadSessionIndex(base).sessions[SA].archive.state, 'failed');
      assert.equal(subagents.specs.filter((s) => s.label === 'workspace-keeper-archive-verifier').length, 0);
    } finally { env.cleanup(); }
  }

  // 4) verifier passes but code-side contract fails (missing required section)
  {
    const body = '## 结果\n\n已按证据完成阶段成果，但没有写依据小节。';
    const env = testEnv({ subagents: archiveSubagents({ author: (spec) => authorReply(spec, { body }) }) });
    const { vault, ws, agents: [a], h, base } = env;
    try {
      await routeCreate(h, a, 'Delta 项目');
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '阶段工作。', assistant: '好。' });
      const before = snapshotFilesOnDisk(vault.root);
      const res = await tool(h, 'workspace_session_close', { reason: '用户说结束会话' }, a);
      assert.equal(res.ok, false);
      assert.equal(res.status, 'contract-violation');
      assert.ok(res.error.includes('missing-section: 依据'), res.error);
      assert.deepEqual(snapshotFilesOnDisk(vault.root), before);
      assert.equal(loadSessionIndex(base).sessions[SA].archive.state, 'failed');
    } finally { env.cleanup(); }
  }

  // 5) secret leak in body is blocked even with a passing verifier
  {
    const body = '## 结果\n\n令牌 sk-abcdefghijklmnopqrstuvwx 已使用。\n\n## 依据\n\nS1。';
    const env = testEnv({ subagents: archiveSubagents({ author: (spec) => authorReply(spec, { body }) }) });
    const { vault, ws, agents: [a], h } = env;
    try {
      await routeCreate(h, a, 'Epsilon 项目');
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '阶段工作。', assistant: '好。' });
      const before = snapshotFilesOnDisk(vault.root);
      const res = await tool(h, 'workspace_session_close', { reason: '用户说结束会话' }, a);
      assert.equal(res.ok, false);
      assert.equal(res.status, 'contract-violation');
      assert.ok(res.error.includes('secret-leak'), res.error);
      assert.deepEqual(snapshotFilesOnDisk(vault.root), before);
    } finally { env.cleanup(); }
  }

  // 6) skipped candidate: resets archive state to none, nothing written
  {
    const env = testEnv({ subagents: archiveSubagents({ author: (spec) => authorReply(spec, { skipped: true, reason: '证据不足以形成阶段归档' }) }) });
    const { vault, ws, agents: [a], h, base } = env;
    try {
      await routeCreate(h, a, 'Zeta 项目');
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '阶段工作。', assistant: '好。' });
      const before = snapshotFilesOnDisk(vault.root);
      const res = await tool(h, 'workspace_session_close', { reason: '用户说结束会话' }, a);
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.status, 'skipped');
      assert.deepEqual(snapshotFilesOnDisk(vault.root), before);
      const session = loadSessionIndex(base).sessions[SA];
      assert.equal(session.archive.state, 'none');
      assert.ok(session.archive.error.startsWith('skipped:'));
      assert.equal(loadArchiveRequests(base).requests[0].status, 'skipped');
    } finally { env.cleanup(); }
  }
});

test('project close: archived note at 归档/<YYYY>/<projectKey>/, project status done, README frontmatter synced, body preserved; failure leaves state intact', async () => {
  const env = testEnv({
    subagents: archiveSubagents({ author: (spec) => authorReply(spec, { outcome: 'abandoned', summary: '项目收尾测试摘要' }) }),
  });
  const { vault, ws, agents: [a], h, base } = env;
  try {
    const created = await routeCreate(h, a, 'Alpha 收尾项目', { goal: '验证项目收尾' });
    const key = created.project.key;
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '项目收尾了。', assistant: '已确认。' });
    const pp = projectPaths(base, key);
    const human = '\n人工补充：交付物说明保持原样。\n';
    fs.appendFileSync(pp.projectReadme, human);
    const readmeBefore = fs.readFileSync(pp.projectReadme, 'utf8');
    const bodyBefore = parseFrontmatter(readmeBefore).body;
    const logDir = path.join(vault.root, '记录', '日志', key);
    const logBefore = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir)[0]));

    const res = await tool(h, 'workspace_project_close', { reason: '用户说项目结束，收尾归档', outcome: 'abandoned' }, a);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'archived');
    assert.equal(res.scope, 'project');
    const year = String(new Date().getFullYear());
    const expected = '归档/' + year + '/' + key + '/归档说明.md';
    assert.equal(res.archivePath, expected);
    const note = fs.readFileSync(path.join(vault.root, ...expected.split('/')), 'utf8');
    const fm = parseFrontmatter(note).data;
    assert.equal(fm.scope, 'project');
    assert.equal(fm.outcome, 'abandoned');
    assert.equal(fm.original_path, '项目/' + key + '/');
    assert.equal(fm.trigger, 'conversation');
    assert.equal(fm.verified_run, res.runId);
    assert.equal(fm.summary, '项目收尾测试摘要');

    const indexText = fs.readFileSync(base.archiveIndex, 'utf8');
    const row = indexText.split(/\r?\n/).filter((l) => l.startsWith('| ')).at(-1);
    assert.ok(row.includes('| 项目 |'), row);
    assert.ok(row.includes('项目/' + key + '/'), row);
    assert.ok(row.includes('待确认移除'), row);

    const registry = loadRegistry(base);
    const project = registry.projects[key];
    assert.equal(project.status, 'done');
    assert.ok(project.archivedAt);
    assert.equal(project.archivePath, expected);
    assert.equal(project.archive.state, 'archived');

    const readmeAfter = fs.readFileSync(pp.projectReadme, 'utf8');
    const parsedAfter = parseFrontmatter(readmeAfter);
    assert.equal(parsedAfter.data.status, 'done');
    assert.equal(parsedAfter.data.updated, localDay(new Date()));
    assert.ok(parsedAfter.data.archived_at);
    assert.ok(String(parsedAfter.data.archive).includes(expected.replace(/\.md$/, '')));
    assert.equal(parsedAfter.body, bodyBefore);
    assert.ok(readmeAfter.includes('人工补充：交付物说明保持原样。'));

    // Session scope state is not touched by project close.
    const session = loadSessionIndex(base).sessions[SA];
    assert.equal(session.status, 'open');
    assert.equal(session.archive.state, 'none');
    assert.deepEqual(fs.readFileSync(path.join(logDir, fs.readdirSync(logDir)[0])), logBefore);

    const again = await tool(h, 'workspace_project_close', { reason: '再次收尾' }, a);
    assert.equal(again.ok, true);
    assert.equal(again.status, 'already-archived');
    assert.equal(again.archivePath, expected);
  } finally { env.cleanup(); }

  // Failure leaves project status/README untouched.
  {
    const failEnv = testEnv({ subagents: archiveSubagents({ verifier: (spec) => verifierReply(spec, { verdict: 'fail', blocking: ['粒度太细'] }) }) });
    const { vault, ws, agents: [a], h, base } = failEnv;
    try {
      const created = await routeCreate(h, a, 'Beta 收尾项目');
      const key = created.project.key;
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '项目收尾。', assistant: '好。' });
      const pp = projectPaths(base, key);
      const readmeBefore = fs.readFileSync(pp.projectReadme, 'utf8');
      const before = snapshotFilesOnDisk(vault.root);
      const res = await tool(h, 'workspace_project_close', { reason: '用户说项目结束' }, a);
      assert.equal(res.ok, false);
      assert.equal(res.status, 'verification-failed');
      const project = loadRegistry(base).projects[key];
      assert.equal(project.status, 'active');
      assert.equal(project.archivedAt, null);
      assert.equal(project.archivePath, null);
      assert.equal(project.archive.state, 'failed');
      assert.equal(fs.readFileSync(pp.projectReadme, 'utf8'), readmeBefore);
      assert.deepEqual(snapshotFilesOnDisk(vault.root), before);
    } finally { failEnv.cleanup(); }
  }
});

test('stale auto archive: expired + later session archives once with laterContext; no later session, disabled, or no live agent stays unarchived', async () => {
  // Expired + later session -> auto archive once.
  {
    const env = testEnv({ agentIds: [SA, SB] });
    const { ws, agents: [a, b], h, api, base, vault } = env;
    try {
      const created = await routeCreate(h, a, 'Alpha 自动归档');
      const key = created.project.key;
      assert.equal((await routeAttach(h, b, key)).ok, true);
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '早期会话做了第一版方案。', assistant: '已记录第一版方案。' });
      sendTurn(h, ws.root, 1, { sessionId: SB, user: '后续会话推翻了第一版方案，改用第二版。', assistant: '已改用第二版。' });
      const now = Date.now();
      const index = loadSessionIndex(base);
      index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
      index.sessions[SA].firstSeenAt = index.sessions[SA].startedAt;
      index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
      index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
      index.sessions[SB].lastActivityAt = new Date(now - 600000).toISOString();
      saveSessionIndex(base, index);

      api.processArchiveQueue('test');
      await waitFor(() => loadSessionIndex(base).sessions[SA].archive.state === 'archived' || loadSessionIndex(base).sessions[SA].archive.state === 'failed');
      const after = loadSessionIndex(base);
      assert.equal(after.sessions[SA].status, 'archived', JSON.stringify(after.sessions[SA].archive));
      assert.equal(after.sessions[SA].archive.autoAttempts, 1);
      assert.equal(after.sessions[SB].status, 'open');
      assert.equal(loadArchiveRequests(base).requests.length, 1);
      const req = loadArchiveRequests(base).requests[0];
      assert.equal(req.trigger, 'stale-auto');
      assert.equal(req.actor, 'auto');
      assert.ok(req.reason.includes('自动归档'));
      const archivePath = after.sessions[SA].archive.archivePath;
      const note = fs.readFileSync(path.join(vault.root, ...archivePath.split('/')), 'utf8');
      assert.ok(parseFrontmatter(note).data.reason.includes('自动归档'));
      assert.equal(parseFrontmatter(note).data.trigger, 'stale-auto');

      const evidence = readJson(path.join(base.runsDir, req.runId, 'archive-evidence.json'));
      assert.equal(evidence.scope, 'session');
      assert.equal(evidence.laterContext.sessions.length, 1);
      assert.equal(evidence.laterContext.sessions[0].sessionId, SB);
      assert.ok(evidence.laterContext.sessions[0].anchors.length >= 1);
      assert.ok(evidence.laterContext.sessions[0].anchors[0].id.startsWith('L'));
      assert.ok(evidence.sources.every((s) => s.id.startsWith('S')));

      const runtime = loadRuntime(base);
      assert.equal(runtime.autoRunsToday, 1);
      assert.equal(runtime.archiveRunsToday, 1);
      assert.equal(runtime.curatorRunsToday, 0);
      assert.ok(runtime.lastArchiveAutoAt);
      assert.equal(runtime.lastCuratorAutoAt, null);

      // Second sweep does not re-archive or create another request.
      api.processArchiveQueue('test');
      await sleep(120);
      assert.equal(loadArchiveRequests(base).requests.length, 1);
      assert.equal(loadSessionIndex(base).sessions[SB].archive.state, 'none');
    } finally { env.cleanup(); }
  }

  // Expired without a later session -> not auto archived.
  {
    const env = testEnv({ agentIds: [SA] });
    const { ws, agents: [a], h, api, base } = env;
    try {
      await routeCreate(h, a, 'Beta 无后续');
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '只有一个旧会话。', assistant: '好。' });
      const now = Date.now();
      const index = loadSessionIndex(base);
      index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
      index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
      saveSessionIndex(base, index);
      api.processArchiveQueue('test');
      await sleep(150);
      assert.equal(loadArchiveRequests(base).requests.length, 0);
      assert.equal(loadSessionIndex(base).sessions[SA].status, 'open');
    } finally { env.cleanup(); }
  }

  // autoSessionArchive: false disables automatic attempts.
  {
    const env = testEnv({ agentIds: [SA, SB], archive: { autoSessionArchive: false } });
    const { ws, agents: [a, b], h, api, base } = env;
    try {
      const created = await routeCreate(h, a, 'Gamma 自动关闭');
      const key = created.project.key;
      assert.equal((await routeAttach(h, b, key)).ok, true);
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '旧会话。', assistant: '好。' });
      sendTurn(h, ws.root, 1, { sessionId: SB, user: '新会话。', assistant: '好。' });
      const now = Date.now();
      const index = loadSessionIndex(base);
      index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
      index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
      index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
      saveSessionIndex(base, index);
      api.processArchiveQueue('test');
      await sleep(150);
      assert.equal(loadArchiveRequests(base).requests.length, 0);
      assert.equal(loadSessionIndex(base).sessions[SA].status, 'open');
    } finally { env.cleanup(); }
  }

  // No live agent: nothing auto-starts (and queued requests wait).
  {
    const env = testEnv({ agentIds: [SA, SB], live: false });
    const { ws, agents: [a, b], h, api, base, vault } = env;
    try {
      const created = await routeCreate(h, a, 'Delta 无活会话');
      const key = created.project.key;
      assert.equal((await routeAttach(h, b, key)).ok, true);
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '旧会话。', assistant: '好。' });
      sendTurn(h, ws.root, 1, { sessionId: SB, user: '新会话。', assistant: '好。' });
      const now = Date.now();
      const index = loadSessionIndex(base);
      index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
      index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
      index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
      saveSessionIndex(base, index);

      // Queue a manual request through the board API while no live agent exists.
      const queuedRes = await httpRequest(h, {
        method: 'POST', url: '/api/dsh-workspace-keeper/archive',
        body: { scope: 'session', projectKey: key, sessionId: SA, reason: '用户在看板要求归档此会话' },
      });
      assert.equal(queuedRes.status, 200, queuedRes.text);
      const queuedBody = queuedRes.json();
      assert.equal(queuedBody.started, false);
      assert.equal(queuedBody.request.status, 'queued');
      assert.equal(queuedBody.request.actor, 'sidebar');
      assert.equal(queuedBody.request.trigger, 'sidebar');

      api.processArchiveQueue('test');
      await sleep(100);
      assert.equal(loadArchiveRequests(base).requests[0].status, 'queued');
      assert.ok(!fs.existsSync(path.join(vault.root, '归档', String(new Date().getFullYear()))));

      // A live agent appears -> queued request drains automatically.
      env.h.agentList.push(b);
      api.processArchiveQueue('test');
      await waitFor(() => loadArchiveRequests(base).requests[0].status === 'archived' || loadArchiveRequests(base).requests[0].status === 'failed');
      assert.equal(loadArchiveRequests(base).requests[0].status, 'archived');
      assert.equal(loadSessionIndex(base).sessions[SA].status, 'archived');
    } finally { env.cleanup(); }
  }
});

test('stale auto: single attempt is consumed on failure and not retried automatically; validation guards for close tools', async () => {
  const env = testEnv({
    agentIds: [SA, SB],
    subagents: archiveSubagents({ verifier: (spec) => verifierReply(spec, { verdict: 'fail', blocking: ['来源不足'] }) }),
  });
  const { ws, agents: [a, b], h, api, base } = env;
  try {
    const created = await routeCreate(h, a, 'Alpha 单次尝试');
    const key = created.project.key;
    assert.equal((await routeAttach(h, b, key)).ok, true);
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '旧会话。', assistant: '好。' });
    sendTurn(h, ws.root, 1, { sessionId: SB, user: '新会话。', assistant: '好。' });
    const now = Date.now();
    const index = loadSessionIndex(base);
    index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
    index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
    index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
    saveSessionIndex(base, index);

    api.processArchiveQueue('test');
    await waitFor(() => loadSessionIndex(base).sessions[SA].archive.state === 'failed');
    let session = loadSessionIndex(base).sessions[SA];
    assert.equal(session.archive.autoAttempts, 1);
    assert.equal(loadArchiveRequests(base).requests.length, 1);

    // No automatic retry: attempts exhausted.
    api.processArchiveQueue('test');
    await sleep(150);
    assert.equal(loadArchiveRequests(base).requests.length, 1);
    assert.equal(loadSessionIndex(base).sessions[SA].archive.state, 'failed');

    // Manual retry still allowed via conversation close (new run).
    const retry = await tool(h, 'workspace_session_close', { reason: '用户说手动重试归档' }, a);
    assert.equal(retry.ok, false);
    assert.equal(retry.status, 'verification-failed');
    assert.equal(loadArchiveRequests(base).requests.length, 2);
    session = loadSessionIndex(base).sessions[SA];
    assert.equal(session.archive.autoAttempts, 1, 'manual retry does not consume auto attempts');

    // Tool guards.
    const unrouted = makeAgent(ws.root, 'session-unrouted-0001');
    assert.equal((await tool(h, 'workspace_session_close', { reason: '' }, a)).status, 'invalid-reason');
    assert.equal((await tool(h, 'workspace_session_close', { reason: '用户说结束' }, unrouted)).status, 'not-routed');
    const subExec = { session: { header: { id: 'sub-1', origin: 'subagent' } } };
    assert.equal((await tool(h, 'workspace_session_close', { reason: '用户说结束' }, subExec)).status, 'forbidden');
    assert.equal((await tool(h, 'workspace_project_close', { reason: '用户说结束', outcome: 'bogus' }, a)).status, 'invalid-outcome');
    assert.equal((await tool(h, 'workspace_project_close', { reason: '' }, a)).status, 'invalid-reason');
    assert.equal((await tool(h, 'workspace_project_close', { reason: '用户说结束', project: 'not-the-bound-project' }, a)).status, 'project-not-found');
    const other = await routeCreate(h, makeAgent(ws.root, 'session-gamma-0001'), '另一个项目');
    assert.equal(other.ok, true, JSON.stringify(other));
    assert.equal((await tool(h, 'workspace_project_close', { reason: '用户说结束', project: other.project.key }, a)).status, 'project-mismatch');
    assert.equal((await tool(h, 'workspace_project_close', { reason: '用户说结束' }, subExec)).status, 'forbidden');
  } finally { env.cleanup(); }
});

test('board HTTP API: fence, board shape, archive validation, verifying state, duplicate idempotency, project archive, status endpoint', async () => {
  let pendingAnswer = null;
  let pendingVerifierSpec = null;
  let verifierCalls = 0;
  const subagents = makeSubagents(async (spec) => {
    if (spec.label === 'workspace-keeper-archive-author') return authorReply(spec);
    if (spec.label === 'workspace-keeper-archive-verifier') {
      verifierCalls += 1;
      if (verifierCalls === 1) {
        pendingVerifierSpec = spec;
        pendingAnswer = { text: '', defer: true };
        return pendingAnswer;
      }
      return verifierReply(spec);
    }
    return 'unexpected';
  });
  const env = testEnv({ subagents, agentIds: [SA] });
  const { vault, ws, agents: [a], h, base } = env;
  try {
    const created = await routeCreate(h, a, 'Alpha 看板');
    const key = created.project.key;
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '看板测试阶段工作。', assistant: '已完成。' });

    // Unregistered path + methods.
    assert.equal((await httpRequest(h, { url: '/api/dsh-workspace-keeper/nope' })).status, 404);
    assert.equal((await httpRequest(h, { method: 'POST', url: '/api/dsh-workspace-keeper/board' })).status, 405);
    assert.equal((await httpRequest(h, { url: '/api/dsh-workspace-keeper/archive' })).status, 405);

    // Trust fence: non-loopback cross-origin is rejected; same-origin is accepted.
    const forbidden = await httpRequest(h, {
      url: '/api/dsh-workspace-keeper/board',
      headers: { host: '192.168.1.20:3080', origin: 'http://evil.example' },
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json().status, 'forbidden');
    const sameOrigin = await httpRequest(h, {
      url: '/api/dsh-workspace-keeper/board',
      headers: { host: '192.168.1.20:3080', origin: 'http://192.168.1.20:3080' },
    });
    assert.equal(sameOrigin.status, 200, sameOrigin.text);

    // Board shape.
    const boardRes = await httpRequest(h, { url: '/api/dsh-workspace-keeper/board' });
    assert.equal(boardRes.status, 200);
    assert.equal(boardRes.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(boardRes.headers['cache-control'], 'no-store');
    const board = boardRes.json();
    assert.equal(board.ok, true);
    assert.equal(board.schema, 'dsh-workspace/board/v1');
    assert.ok(board.generatedAt);
    assert.equal(board.summary.projects, 1);
    assert.equal(board.summary.openSessions, 1);
    assert.equal(board.summary.pendingArchiveRequests, 0);
    const bp = board.projects[0];
    assert.equal(bp.key, key);
    assert.equal(bp.archiveState, 'none');
    assert.ok(bp.archiveTarget.includes('/' + key + '/归档说明.md'));
    assert.equal(bp.sessions.length, 1);
    const bs = bp.sessions[0];
    assert.equal(bs.sessionId, SA);
    assert.equal(bs.lifecycle.archived, false);
    assert.equal(bs.lifecycle.expired, false);
    assert.equal(bs.archiveRequest, null);
    assert.ok(bs.archiveTarget.includes(key + '--session-'));
    assert.deepEqual(board.unrouted, []);
    assert.deepEqual(board.recentRequests, []);

    // Validation: missing/short reason, bad scope, unknown project/session, unbound session.
    const cases = [
      [{ scope: 'session', projectKey: key, sessionId: SA, reason: '   ' }, 400, 'invalid-reason'],
      [{ scope: 'session', projectKey: key, sessionId: SA, reason: '短' }, 400, 'invalid-reason'],
      [{ scope: 'bogus', projectKey: key, reason: '理由足够长' }, 400, 'invalid-scope'],
      [{ scope: 'project', projectKey: 'no-such-key', reason: '理由足够长' }, 404, 'project-not-found'],
      [{ scope: 'session', projectKey: key, sessionId: 'missing-session', reason: '理由足够长' }, 404, 'session-not-found'],
      [{ scope: 'session', projectKey: key, sessionId: SB, reason: '理由足够长' }, 404, 'session-not-found'],
    ];
    for (const [body, status, code] of cases) {
      const r = await httpRequest(h, { method: 'POST', url: '/api/dsh-workspace-keeper/archive', body });
      assert.equal(r.status, status, JSON.stringify(body) + ' -> ' + r.text);
      assert.equal(r.json().status, code);
    }
    assert.equal(loadArchiveRequests(base).requests.length, 0);

    // Active turn rejects archiving.
    h.emit('session/event', { header: { id: SA, cwd: ws.root } }, { type: 'turn/start', data: { turn: 2 } });
    const turnActive = await httpRequest(h, {
      method: 'POST', url: '/api/dsh-workspace-keeper/archive',
      body: { scope: 'session', projectKey: key, sessionId: SA, reason: '用户要求归档这个会话' },
    });
    assert.equal(turnActive.status, 409);
    assert.equal(turnActive.json().status, 'turn-active');
    h.emit('session/event', { header: { id: SA, cwd: ws.root } }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
    assert.equal(loadArchiveRequests(base).requests.length, 0);

    // Valid request starts pipeline; pause at verifying via deferred verifier.
    const started = await httpRequest(h, {
      method: 'POST', url: '/api/dsh-workspace-keeper/archive',
      body: { scope: 'session', projectKey: key, sessionId: SA, reason: '用户说收尾这个会话' },
    });
    assert.equal(started.status, 200, started.text);
    const startedBody = started.json();
    assert.equal(startedBody.ok, true);
    assert.equal(startedBody.duplicate, false);
    assert.equal(startedBody.started, true);
    const requestId = startedBody.request.requestId;
    assert.match(requestId, /^arc-[0-9a-f]{8}$/);

    await waitFor(async () => {
      const st = await httpRequest(h, { url: '/api/dsh-workspace-keeper/archive-status' });
      return st.json().requests.find((r) => r.requestId === requestId)?.status === 'verifying';
    });
    assert.ok(pendingVerifierSpec, 'verifier should have been invoked');
    const statusMid = (await httpRequest(h, { url: '/api/dsh-workspace-keeper/archive-status' })).json();
    assert.equal(statusMid.ok, true);
    assert.equal(statusMid.schema, 'dsh-workspace/archive-status/v1');
    const midReq = statusMid.requests.find((r) => r.requestId === requestId);
    assert.equal(midReq.status, 'verifying');
    assert.equal(midReq.actor, 'sidebar');
    assert.equal(midReq.trigger, 'sidebar');
    assert.ok(midReq.runId);
    assert.ok(statusMid.running && statusMid.running.requestId === requestId);

    const boardMid = (await httpRequest(h, { url: '/api/dsh-workspace-keeper/board' })).json();
    const midSession = boardMid.projects[0].sessions[0];
    assert.equal(midSession.lifecycle.archived, false);
    assert.equal(midSession.archiveRequest.status, 'verifying');
    assert.equal(midSession.archiveRequest.requestId, requestId);
    assert.equal(boardMid.summary.pendingArchiveRequests, 1);
    assert.equal(boardMid.summary.archivedSessions, 0);
    assert.equal(boardMid.recentRequests[0].status, 'verifying');

    // Duplicate while active: idempotent, no second request.
    const dup = await httpRequest(h, {
      method: 'POST', url: '/api/dsh-workspace-keeper/archive',
      body: { scope: 'session', projectKey: key, sessionId: SA, reason: '重复点击归档' },
    });
    assert.equal(dup.status, 200, dup.text);
    const dupBody = dup.json();
    assert.equal(dupBody.duplicate, true);
    assert.equal(dupBody.request.requestId, requestId);
    assert.equal(loadArchiveRequests(base).requests.length, 1);

    // Finish verifier -> archived; board reflects it truthfully.
    await waitFor(() => pendingAnswer && typeof pendingAnswer.finish === 'function');
    pendingAnswer.text = verifierReply(pendingVerifierSpec);
    pendingAnswer.finish();
    await waitFor(async () => {
      const b = (await httpRequest(h, { url: '/api/dsh-workspace-keeper/board' })).json();
      return b.projects[0]?.sessions[0]?.lifecycle?.archived === true;
    });
    const boardDone = (await httpRequest(h, { url: '/api/dsh-workspace-keeper/board' })).json();
    const doneSession = boardDone.projects[0].sessions[0];
    assert.equal(doneSession.status, 'archived');
    assert.equal(doneSession.archiveRequest, null);
    assert.ok(doneSession.archiveTarget.endsWith('/归档说明.md'));
    assert.equal(boardDone.summary.openSessions, 0);
    assert.equal(boardDone.summary.archivedSessions, 1);
    assert.equal(boardDone.summary.pendingArchiveRequests, 0);
    assert.equal(boardDone.recentRequests[0].status, 'archived');
    assert.equal(boardDone.recentRequests[0].actor, 'sidebar');
    assert.ok(boardDone.recentRequests[0].finishedAt);

    // Already archived rejects a new request.
    const archivedAgain = await httpRequest(h, {
      method: 'POST', url: '/api/dsh-workspace-keeper/archive',
      body: { scope: 'session', projectKey: key, sessionId: SA, reason: '再次归档已归档会话' },
    });
    assert.equal(archivedAgain.status, 409);
    assert.equal(archivedAgain.json().status, 'already-archived');

    // Project archive via board.
    const projStart = await httpRequest(h, {
      method: 'POST', url: '/api/dsh-workspace-keeper/archive',
      body: { scope: 'project', projectKey: key, reason: '用户在看板要求收尾归档项目', outcome: 'completed' },
    });
    assert.equal(projStart.status, 200, projStart.text);
    assert.equal(projStart.json().started, true);
    await waitFor(async () => {
      const b = (await httpRequest(h, { url: '/api/dsh-workspace-keeper/board' })).json();
      return b.projects[0]?.archiveState === 'archived';
    });
    const boardProj = (await httpRequest(h, { url: '/api/dsh-workspace-keeper/board' })).json();
    assert.equal(boardProj.projects[0].status, 'done');
    assert.equal(boardProj.projects[0].archiveState, 'archived');
    assert.equal(boardProj.projects[0].archiveRequest, null);
    assert.ok(boardProj.projects[0].archiveTarget.endsWith('/' + key + '/归档说明.md'));
    assert.equal(boardProj.summary.archivedProjects, 1);
    assert.equal(boardProj.summary.activeProjects, 0);
    assert.equal(boardProj.recentRequests[0].scope, 'project');
    assert.equal(boardProj.recentRequests[0].status, 'archived');

    const projAgain = await httpRequest(h, {
      method: 'POST', url: '/api/dsh-workspace-keeper/archive',
      body: { scope: 'project', projectKey: key, reason: '再次归档已归档项目' },
    });
    assert.equal(projAgain.status, 409);
    assert.equal(projAgain.json().status, 'already-archived');
  } finally { env.cleanup(); }
});

test('curator cannot write archives: archive receipts and 归档/ writes are rejected and rolled back', async () => {
  const vault = makeVault();
  const ws = makeWorkspace();
  const a = makeAgent(ws.root, SA);
  const subagents = makeSubagents(async (spec) => {
    const { runId, packet } = packetForSpec(spec);
    const p = packet.pending[0];
    const targetDir = path.join(vault.root, '归档', '2026', 'bad');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, '归档说明.md'), '# 违规归档\n');
    return fencedReceipt(receiptFor(runId, packet, {
      pendingProcessed: [p.id],
      files: [{ path: '归档/2026/bad/归档说明.md', action: 'created', note: '越权写归档' }],
      archives: [{ path: '归档/2026/bad', note: '越权归档' }],
    }));
  });
  const h = makeContext({
    agents: [a], subagents,
    workspaces: [{ id: 'ws-curator-archive', path: ws.root, title: '归档规则', sessionIds: [SA] }],
  });
  apply(h.ctx, { vaultRoot: vault.root });
  try {
    const created = await routeCreate(h, a, '归档规则项目');
    assert.equal(created.ok, true);
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '试图让 curator 直接写归档。', assistant: '好。' });
    const base = workspacePaths(vault.root);
    const indexBefore = fs.readFileSync(base.archiveIndex, 'utf8');
    const pp = projectPaths(base, created.project.key);
    const pendingBefore = fs.readFileSync(pp.pendingFile, 'utf8');
    const out = await tool(h, 'workspace_keeper_run', { reason: '越权归档测试' }, a);
    assert.equal(out.ok, false, JSON.stringify(out));
    assert.equal(out.status, 'policy-violation');
    assert.equal(out.reverted, true);
    assert.ok(!fs.existsSync(path.join(vault.root, '归档', '2026', 'bad', '归档说明.md')));
    assert.equal(fs.readFileSync(base.archiveIndex, 'utf8'), indexBefore);
    assert.equal(fs.readFileSync(pp.pendingFile, 'utf8'), pendingBefore);
    const errors = (out.violations ?? []).map((v) => v.type ?? v.code ?? v.kind ?? JSON.stringify(v)).join(' ');
    assert.ok(errors.includes('archive-write-forbidden') || JSON.stringify(out).includes('archive-write-forbidden'), JSON.stringify(out));
    assert.ok(JSON.stringify(out).includes('archive-not-allowed'), JSON.stringify(out));
    // Curator prompt no longer advertises archive writes.
    const prompt = subagents.specs[0].prompt[0].text;
    assert.ok(prompt.includes('archives：必须为空数组'), prompt.slice(0, 400));
    assert.ok(prompt.includes('curator 不得新建或修改 归档'));
  } finally {
    h.dispose();
    vault.cleanup();
    ws.cleanup();
  }
});

test('archive pure helpers: index append, target conflict suffix, strict verdict/contract gates', () => {
  // Legacy 2-column index: new 6-column table is appended without touching old rows.
  const legacy = '# 归档索引\n\n| 归档包 | 状态 |\n| --- | --- |\n| [[归档/2026/旧项目/归档说明]] | 可读 |\n';
  const row = '| 2026-12-25 | [[归档/2026/k/归档说明\\|归档说明]] | 会话 | 记录/日志/k/2026-12-25.md#a | 原位保留 | 摘要 |';
  const appendedLegacy = appendIndexRow(legacy, row);
  assert.ok(appendedLegacy.startsWith(legacy.trimEnd()));
  assert.ok(appendedLegacy.includes('| 归档日期 | 归档包 | 类型 | 原位置 | 原位置状态 | 说明 |'));
  assert.ok(appendedLegacy.trimEnd().endsWith(row));
  // 6-column index: row inserted after the last table row, trailing text preserved.
  const modern = '# 归档索引\n\n| 归档日期 | 归档包 | 类型 | 原位置 | 原位置状态 | 说明 |\n| --- | --- | --- | --- | --- | --- |\n\n尾注。\n';
  const appendedModern = appendIndexRow(modern, row);
  assert.ok(appendedModern.includes('| --- | --- | --- | --- | --- | --- |\n' + row + '\n\n尾注。'));

  // Conflict suffix.
  const vault = makeVault();
  try {
    const paths = workspacePaths(vault.root);
    const now = new Date(2026, 11, 25);
    const first = plannedArchiveDir(paths, { scope: 'project', projectKey: 'alpha-1234', now });
    assert.equal(first.relFile, '归档/2026/alpha-1234/归档说明.md');
    fs.mkdirSync(first.absDir, { recursive: true });
    const second = plannedArchiveDir(paths, { scope: 'project', projectKey: 'alpha-1234', now });
    assert.equal(second.relFile, '归档/2026/alpha-1234-2/归档说明.md');
    fs.mkdirSync(second.absDir, { recursive: true });
    const third = plannedArchiveDir(paths, { scope: 'project', projectKey: 'alpha-1234', now });
    assert.equal(third.relFile, '归档/2026/alpha-1234-3/归档说明.md');
  } finally { vault.cleanup(); }

  // Candidate parsing + verdict gates.
  const runId = 'run-20261225-000000-abc123';
  const candText = '```archive-candidate\n' + JSON.stringify({
    schema: 'dsh-workspace/archive-candidate/v1', runId, scope: 'session', summary: '摘要',
    body: '## 结果\n\n完成。\n\n## 依据\n\nS1。',
    claims: [{ id: 'C1', text: '完成', sources: ['S1'] }, { id: 'C2', text: '后续', sources: ['L1'] }],
  }) + '\n```';
  const parsedCand = parseArchiveCandidate(candText, { runId, scope: 'session' });
  assert.equal(parsedCand.ok, true, JSON.stringify(parsedCand));
  const passVerdict = parseArchiveVerdict('```archive-verdict\n' + JSON.stringify({
    schema: 'dsh-workspace/archive-verdict/v1', runId, verdict: 'pass', summary: '通过',
    claims: [{ id: 'C1', support: 'supported', sources: ['S1'], note: '' }, { id: 'C2', support: 'supported', sources: ['L1'], note: '' }],
    blocking: [], nonBlocking: [],
  }) + '\n```', { runId });
  assert.equal(passVerdict.ok, true);
  const gate = verdictPasses(passVerdict, parsedCand.candidate, new Set(['S1']));
  assert.equal(gate.pass, false);
  assert.ok(gate.reasons.includes('claim-later-context-source: C2:L1'));
  // Missing claim in verdict -> fail.
  const missing = verdictPasses(parseArchiveVerdict('```archive-verdict\n' + JSON.stringify({
    schema: 'dsh-workspace/archive-verdict/v1', runId, verdict: 'pass', summary: '通过',
    claims: [{ id: 'C1', support: 'supported', sources: ['S1'], note: '' }], blocking: [], nonBlocking: [],
  }) + '\n```', { runId }), parsedCand.candidate, new Set(['S1']));
  assert.equal(missing.pass, false);
  assert.ok(missing.reasons.includes('claim-missing: C2'));
  // Wrong runId -> parse fail -> gate fail.
  const wrongRun = parseArchiveVerdict('```archive-verdict\n' + JSON.stringify({
    schema: 'dsh-workspace/archive-verdict/v1', runId: 'other', verdict: 'pass', summary: '通过', claims: [], blocking: [], nonBlocking: [],
  }) + '\n```', { runId });
  assert.equal(wrongRun.ok, false);
  assert.equal(verdictPasses(wrongRun, parsedCand.candidate, new Set(['S1'])).pass, false);

  // Contract checks: missing sections, L* claim, over hard limit.
  const evidence = { sources: [{ id: 'S1', link: '[[记录/日志/k/2026-12-25#a]]' }] };
  const badContract = validateArchiveNoteContract({
    candidate: { summary: '摘要', body: '## 结果\n\n完成。', claims: [{ id: 'C1', text: 'x', sources: ['S1'] }] }, evidence,
  });
  assert.ok(badContract.problems.includes('missing-section: 依据'));
  const laterContract = validateArchiveNoteContract({
    candidate: { summary: '摘要', body: '## 结果\n\n完成。\n\n## 依据\n\nL1。', claims: [{ id: 'C1', text: 'x', sources: ['L1'] }] }, evidence,
  });
  assert.ok(laterContract.problems.includes('later-context-as-evidence: C1:L1'));
  const longBody = '## 结果\n\n' + '字'.repeat(3100) + '\n\n## 依据\n\nS1。';
  const longContract = validateArchiveNoteContract({
    candidate: { summary: '摘要', body: longBody, claims: [{ id: 'C1', text: 'x', sources: ['S1'] }] }, evidence,
  });
  assert.ok(longContract.problems.some((p) => p.startsWith('body-hard-limit:')));
  const clean = validateArchiveNoteContract({
    candidate: { summary: '摘要', body: '## 结果\n\n完成。\n\n## 依据\n\nS1。', claims: [{ id: 'C1', text: 'x', sources: ['S1'] }] }, evidence,
  });
  assert.deepEqual(clean.problems, []);
  assert.deepEqual(clean.sourceLinks, ['[[记录/日志/k/2026-12-25#a]]']);
});

test('stale auto budget: lock-busy retry does not charge; charge happens once after lock and separately from curator', async () => {
  const env = testEnv({
    agentIds: [SA, SB],
    archive: { maxAutoRunsPerDay: 1 },
    triggers: { maxAutoRunsPerDay: 1 },
  });
  const { ws, agents: [a, b], h, api, base } = env;
  try {
    const created = await routeCreate(h, a, 'Alpha 预算拆分');
    const key = created.project.key;
    assert.equal((await routeAttach(h, b, key)).ok, true);
    sendTurn(h, ws.root, 1, { sessionId: SA, user: '旧会话完成了方案。', assistant: '已记录方案。' });
    sendTurn(h, ws.root, 1, { sessionId: SB, user: '后续会话继续项目。', assistant: '收到。' });
    const now = Date.now();
    const index = loadSessionIndex(base);
    index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
    index.sessions[SA].firstSeenAt = index.sessions[SA].startedAt;
    index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
    index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
    index.sessions[SB].lastActivityAt = new Date(now - 600000).toISOString();
    saveSessionIndex(base, index);

    const held = acquireLock(base, {
      runId: 'manual-other-run', trigger: 'manual', reason: 'test lock', nowMs: now, ttlMs: 600000,
    });
    assert.equal(held.ok, true, JSON.stringify(held));

    api.processArchiveQueue('test');
    await waitFor(() => {
      const reqs = loadArchiveRequests(base).requests;
      return reqs.length === 1 && reqs[0].status === 'queued'
        && api.archiveRunning === null && api.diagnostics.lastArchiveResult?.status === 'queued';
    });
    let runtime = loadRuntime(base);
    assert.equal(runtime.archiveRunsToday, 0);
    assert.equal(runtime.curatorRunsToday, 0);
    assert.equal(runtime.autoRunsToday, 0);
    assert.equal(runtime.lastArchiveAutoAt, null);
    assert.equal(loadArchiveRequests(base).requests[0].autoBudgetCounted, false);
    assert.equal(loadArchiveRequests(base).requests[0].autoAttemptCounted, false);

    const status = await tool(h, 'workspace_keeper_status', {}, a);
    assert.equal(status.archive.budget.used, 0);
    assert.equal(status.archive.budget.max, 1);
    assert.equal(status.archive.budget.remaining, 1);
    assert.equal(status.archive.queue.queued, 1);
    assert.equal(status.archive.queue.staleAutoQueued, 1);
    assert.equal(status.archive.queue.unbudgetedStaleQueued, 1);
    assert.ok(status.archive.queue.oldestQueuedAt);
    assert.ok(status.archive.queue.oldestQueuedMinutes >= 0);

    releaseLock(base, 'manual-other-run');
    api.processArchiveQueue('test');
    await waitFor(() => ['archived', 'failed'].includes(loadSessionIndex(base).sessions[SA].archive.state));
    assert.equal(loadSessionIndex(base).sessions[SA].archive.state, 'archived');
    runtime = loadRuntime(base);
    assert.equal(runtime.archiveRunsToday, 1);
    assert.equal(runtime.curatorRunsToday, 0);
    assert.equal(runtime.autoRunsToday, 1);
    assert.ok(runtime.lastArchiveAutoAt);
    assert.equal(runtime.lastArchiveProject, key);
    assert.equal(runtime.lastCuratorAutoAt, null);
    assert.equal(runtime.lastAutoAttemptAt, null);
    const req = loadArchiveRequests(base).requests[0];
    assert.equal(req.autoBudgetCounted, true);
    assert.equal(req.autoAttemptCounted, true);
    assert.equal(req.autoBudgetDay, localDay(new Date()));

    api.processArchiveQueue('test');
    await sleep(120);
    assert.equal(loadArchiveRequests(base).requests.length, 1);
  } finally { env.cleanup(); }
});

test('stale auto filters: skips zero-turn, no-log-anchor, and archived-project sessions; exposes diagnostics and config warnings', async () => {
  // Zero-turn session: no auto request, reason counted in status diagnostics.
  {
    const env = testEnv({ agentIds: [SA, SB] });
    const { ws, agents: [a, b], h, api, base } = env;
    try {
      const created = await routeCreate(h, a, 'Alpha 零回合');
      const key = created.project.key;
      assert.equal((await routeAttach(h, b, key)).ok, true);
      sendTurn(h, ws.root, 1, { sessionId: SB, user: '后续会话有回合。', assistant: '好。' });
      const now = Date.now();
      const index = loadSessionIndex(base);
      index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
      index.sessions[SA].firstSeenAt = index.sessions[SA].startedAt;
      index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
      assert.equal(index.sessions[SA].turnCount, 0);
      index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
      index.sessions[SB].lastActivityAt = new Date(now - 600000).toISOString();
      saveSessionIndex(base, index);

      api.processArchiveQueue('test');
      await sleep(120);
      assert.equal(loadArchiveRequests(base).requests.length, 0);
      const status = await tool(h, 'workspace_keeper_status', {}, a);
      assert.equal(status.archive.skipReasons['no-turns'], 1);
      assert.equal(status.archive.lastScan.evaluated, 2);
      assert.equal(status.archive.lastScan.eligible, 0);
      assert.equal(status.archive.lastScan.started, 0);
      assert.equal(status.archive.lastScan.source, 'test');
    } finally { env.cleanup(); }
  }

  // Capture disabled: turn exists but no log anchor -> skipped.
  {
    const env = testEnv({ agentIds: [SA, SB], capture: { enabled: false } });
    const { ws, agents: [a, b], h, api, base } = env;
    try {
      const created = await routeCreate(h, a, 'Alpha 无日志');
      const key = created.project.key;
      assert.equal((await routeAttach(h, b, key)).ok, true);
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '早期会话没有日志。', assistant: '好。' });
      sendTurn(h, ws.root, 1, { sessionId: SB, user: '后续会话没有日志。', assistant: '好。' });
      const now = Date.now();
      const index = loadSessionIndex(base);
      index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
      index.sessions[SA].firstSeenAt = index.sessions[SA].startedAt;
      index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
      index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
      index.sessions[SB].lastActivityAt = new Date(now - 600000).toISOString();
      assert.equal(index.sessions[SA].turnCount, 1);
      saveSessionIndex(base, index);

      api.processArchiveQueue('test');
      await sleep(120);
      assert.equal(loadArchiveRequests(base).requests.length, 0);
      const status = await tool(h, 'workspace_keeper_status', {}, a);
      assert.equal(status.archive.skipReasons['no-log-anchors'], 1);
    } finally { env.cleanup(); }
  }

  // Archived project: its open sessions are not auto archived.
  {
    const env = testEnv({ agentIds: [SA, SB] });
    const { ws, agents: [a, b], h, api, base } = env;
    try {
      const created = await routeCreate(h, a, 'Alpha 已收尾');
      const key = created.project.key;
      assert.equal((await routeAttach(h, b, key)).ok, true);
      sendTurn(h, ws.root, 1, { sessionId: SA, user: '早期会话内容。', assistant: '好。' });
      sendTurn(h, ws.root, 1, { sessionId: SB, user: '后续会话内容。', assistant: '好。' });
      const now = Date.now();
      const index = loadSessionIndex(base);
      index.sessions[SA].startedAt = new Date(now - 10 * 86400000).toISOString();
      index.sessions[SA].firstSeenAt = index.sessions[SA].startedAt;
      index.sessions[SA].lastActivityAt = new Date(now - 8 * 86400000).toISOString();
      index.sessions[SB].startedAt = new Date(now - 3600000).toISOString();
      index.sessions[SB].lastActivityAt = new Date(now - 600000).toISOString();
      saveSessionIndex(base, index);

      const closed = await tool(h, 'workspace_project_close', { reason: '用户说项目结束归档' }, a);
      assert.equal(closed.ok, true, JSON.stringify(closed));
      assert.equal(closed.status, 'archived');
      api.processArchiveQueue('test');
      await sleep(150);
      const stale = loadArchiveRequests(base).requests.filter((r) => r.trigger === 'stale-auto');
      assert.equal(stale.length, 0);
      assert.equal(loadSessionIndex(base).sessions[SA].status, 'open');
      const status = await tool(h, 'workspace_keeper_status', {}, a);
      assert.equal(status.archive.skipReasons['project-archived'], 2);
    } finally { env.cleanup(); }
  }

  // Zero archive budget: status/health expose warnings and zero remaining budget.
  {
    const env = testEnv({ agentIds: [SA], archive: { maxAutoRunsPerDay: 0 } });
    const { h, agents: [a] } = env;
    try {
      const status = await tool(h, 'workspace_keeper_status', {}, a);
      assert.ok(status.configWarnings.some((w) => w.includes('archive.maxAutoRunsPerDay=0')), JSON.stringify(status.configWarnings));
      assert.equal(status.archive.budget.max, 0);
      assert.equal(status.archive.budget.remaining, 0);
      const health = await tool(h, 'workspace_keeper_health', { scope: 'global' }, a);
      assert.ok(health.configWarnings.some((w) => w.includes('archive.maxAutoRunsPerDay=0')), JSON.stringify(health.configWarnings));
      assert.equal(health.archive.budget.max, 0);
      assert.equal(health.archive.enabled, true);
    } finally { env.cleanup(); }
  }
});
