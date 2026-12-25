/**
 * Mechanical turn capture: collect top-level human/assistant text and tool NAMES,
 * then append an excerpt section to the daily log + one pending item.
 * No LLM calls and no tool arguments/outputs are stored.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { appendJsonLine, ensureDir, localDay, localTime, nowIso, readJsonLines, redactSecrets, toPosix, truncate } from './util.js';

export const CAPTURE_SCHEMA = 'dsh-workspace/pending/v1';

/** In-memory turn buffers, keyed by top-level session id. */
export function createCaptureStore() {
  return new Map();
}

function newBuffer(turn = null) {
  return { turn, user: [], assistant: [], tools: [], userIds: new Set(), assistantIds: new Set() };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function bufferFor(store, sessionId, turn = null) {
  let b = store.get(sessionId);
  if (!b) {
    b = newBuffer(turn ?? null);
    store.set(sessionId, b);
  } else if (turn != null && b.turn == null) {
    b.turn = turn;
  }
  return b;
}

/** turn/start always opens a clean buffer. */
export function beginTurn(store, sessionId, turn) {
  store.set(sessionId, newBuffer(turn ?? null));
}

/** Record only real human messages (source.kind === 'user'); synthetic context is ignored. */
export function observeUserMessage(store, sessionId, data, turnHint = null) {
  if (!data || data.source?.kind !== 'user') return false;
  const text = textOf(data.content).trim();
  if (!text) return false;
  const b = bufferFor(store, sessionId, turnHint);
  if (turnHint != null && b.turn != null && b.turn !== turnHint) {
    store.set(sessionId, newBuffer(turnHint));
    return observeUserMessage(store, sessionId, data, turnHint);
  }
  const id = typeof data.id === 'string' ? data.id : null;
  if (id && b.userIds.has(id)) return false;
  if (id) b.userIds.add(id);
  b.user.push(text);
  return true;
}

export function observeAssistantMessage(store, sessionId, data) {
  if (!data) return false;
  const turn = typeof data.turn === 'number' ? data.turn : null;
  let b = bufferFor(store, sessionId, turn);
  if (turn != null && b.turn != null && b.turn !== turn) {
    b = newBuffer(turn);
    store.set(sessionId, b);
  }
  const text = textOf(data.message?.content).trim();
  if (!text) return false;
  const id = typeof data.message?.id === 'string' ? data.message.id : null;
  if (id && b.assistantIds.has(id)) return false;
  if (id) b.assistantIds.add(id);
  b.assistant.push(text);
  return true;
}

export function observeToolCall(store, sessionId, data) {
  if (!data || typeof data.name !== 'string' || !data.name) return false;
  const turn = typeof data.turn === 'number' ? data.turn : null;
  let b = bufferFor(store, sessionId, turn);
  if (turn != null && b.turn != null && b.turn !== turn) {
    b = newBuffer(turn);
    store.set(sessionId, b);
  }
  b.tools.push(data.name);
  return true;
}

/** Fit the two excerpts under the per-turn budget without exceeding maxMessageChars each. */
function fitBudget(user, assistant, maxTurnChars) {
  if (user.length + assistant.length <= maxTurnChars) return [user, assistant];
  const userShare = Math.max(0, Math.min(user.length, Math.floor(maxTurnChars * 0.55)));
  let u = truncate(user, Math.max(1, userShare));
  let a = truncate(assistant, Math.max(0, maxTurnChars - u.length));
  if (u.length + a.length > maxTurnChars) u = truncate(u, Math.max(0, maxTurnChars - a.length));
  return [u, a];
}

/**
 * Close one turn buffer and produce a redacted, bounded excerpt.
 * Returns null when the turn carried no capturable text at all.
 */
export function finalizeTurn(store, sessionId, data, config, now = new Date()) {
  const b = store.get(sessionId);
  store.delete(sessionId);
  if (!b) return null;
  const turn = typeof data?.turn === 'number' ? data.turn : b.turn;
  const c = config?.capture ?? {};
  const maxMessageChars = Number.isFinite(c.maxMessageChars) ? c.maxMessageChars : 1200;
  const maxTurnChars = Number.isFinite(c.maxTurnChars) ? c.maxTurnChars : 4000;
  const rawUser = b.user.join('\n\n').trim();
  const rawAssistant = b.assistant.join('\n\n').trim();
  const tools = c.includeToolNames === false ? [] : [...new Set(b.tools)];
  if (!rawUser && !rawAssistant && tools.length === 0) return null;
  const user0 = truncate(redactSecrets(rawUser), maxMessageChars);
  const assistant0 = truncate(redactSecrets(rawAssistant), maxMessageChars);
  const [user, assistant] = fitBudget(user0, assistant0, maxTurnChars);
  return {
    turn: turn ?? null,
    at: nowIso(now),
    atMs: now.getTime(),
    localDay: localDay(now),
    localTime: localTime(now),
    excerpt: {
      user,
      assistant,
      tools,
      hasHuman: rawUser.length > 0,
    },
  };
}

function sectionText(capture) {
  const anchor = capture.anchor || (capture.localTime + ' · turn ' + (capture.turn ?? 0));
  const lines = ['### ' + anchor];
  lines.push('**用户** ' + (capture.excerpt.user || '（本回合无直接用户输入）'));
  lines.push('**助手** ' + (capture.excerpt.assistant || '（本回合没有助手文本）'));
  if (capture.excerpt.tools.length) lines.push('**工具** ' + capture.excerpt.tools.join(', '));
  return lines.join('\n') + '\n';
}

function logHeader(day) {
  return [
    '# 自动日志 · ' + day,
    '',
    '> 由 dsh-workspace-keeper 在顶层回合结束时自动追加，是只读证据；摘录有截断与脱敏，不是完整对话。',
    '',
  ].join('\n');
}

/**
 * Persist one finalized capture: append the daily log section and pending item.
 * Never rewrites an existing log. Returns the pending object written.
 */
export function sessionTagOf(sessionId) {
  const raw = String(sessionId ?? '').replace(/^session[-_]/, '').replace(/[^A-Za-z0-9]/g, '');
  return 'sess-' + (raw.slice(0, 8) || 'unknown');
}

export function writeCapture(paths, config, sessionId, capture, now = new Date(), extra = {}) {
  const sessionTag = sessionTagOf(sessionId);
  const anchor = capture.localTime + ' · turn ' + (capture.turn ?? 0) + ' · ' + sessionTag;
  capture.anchor = anchor;
  const logFile = path.join(paths.logDir, capture.localDay + '.md');
  const logFileRel = toPosix(path.relative(paths.root, logFile));
  const dailyLog = config?.capture?.dailyLog !== false;
  const id = typeof extra?.pendingId === 'string' && extra.pendingId
    ? extra.pendingId
    : 'pend-' + capture.localDay.replace(/-/g, '') + '-' + randomUUID().slice(0, 8);
  const idempotent = extra?.idempotent === true;
  const existingPending = idempotent
    ? readJsonLines(paths.pendingFile).find((item) => item && item.id === id) ?? null
    : null;
  if (dailyLog) {
    ensureDir(paths.logDir);
    const fresh = !fs.existsSync(logFile);
    let anchorAlreadyPresent = false;
    if (idempotent && !fresh) {
      try {
        const text = fs.readFileSync(logFile, 'utf8');
        anchorAlreadyPresent = text.includes('### ' + anchor + '\n') || text.includes('### ' + anchor + '\r\n');
      } catch { /* fall through and append */ }
    }
    if (!anchorAlreadyPresent) {
      if (fresh) fs.writeFileSync(logFile, logHeader(capture.localDay), 'utf8');
      fs.appendFileSync(logFile, (fresh ? '' : '\n') + sectionText(capture), 'utf8');
    }
  }
  ensureDir(path.dirname(paths.pendingFile));
  const pending = {
    schema: CAPTURE_SCHEMA,
    id,
    at: capture.at,
    atMs: capture.atMs,
    localDay: capture.localDay,
    localTime: capture.localTime,
    sessionId,
    projectKey: paths.projectKey ?? null,
    taskId: typeof extra?.taskId === 'string' && extra.taskId ? extra.taskId : null,
    sessionTag,
    turn: capture.turn,
    logFile: dailyLog ? logFileRel : null,
    logPath: dailyLog ? logFileRel : null,
    anchor,
    link: dailyLog ? '[[' + logFileRel.replace(/\.md$/i, '') + '#' + anchor + ']]' : null,
    excerpt: capture.excerpt,
    reason: 'turn-end',
  };
  if (!existingPending) appendJsonLine(paths.pendingFile, pending);
  return { pending: existingPending ?? pending, logFile: dailyLog ? logFileRel : null, logWritten: dailyLog, reused: Boolean(existingPending) };
}

export { sectionText };
