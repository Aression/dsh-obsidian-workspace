/**
 * Parse and normalize the curator's machine-readable receipt.
 * The receipt is advisory input to validation: actual workspace changes are
 * computed from snapshots, never trusted from the model's own file list.
 */

export const RESULT_SCHEMA = 'dsh-workspace/result/v1';

export function cleanRelPath(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim().replace(/\\/g, '/');
  if (!s || s.includes('\0')) return null;
  while (s.startsWith('./')) s = s.slice(2);
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const parts = [];
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    parts.push(seg);
  }
  if (!parts.length) return null;
  return parts.join('/');
}

function scoreCandidate(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1;
  if (obj.schema === RESULT_SCHEMA) return 10;
  let score = 0;
  for (const k of ['pendingProcessed', 'files', 'moves', 'archives', 'needsReview', 'unresolved', 'taskAssignments']) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) score += 1;
  }
  return score;
}

/** Extract the best fenced JSON receipt from the curator's final message. */
export function parseKeeperResult(text) {
  const src = String(text ?? '');
  const fence = /```[ \t]*([^\r\n`]*)\r?\n([\s\S]*?)```/g;
  let best = null;
  let m;
  while ((m = fence.exec(src))) {
    const body = m[2].trim();
    if (!body) continue;
    let obj;
    try { obj = JSON.parse(body); } catch { continue; }
    const score = scoreCandidate(obj);
    if (score >= 0 && (!best || score >= best.score)) best = { obj, score, label: m[1].trim() };
  }
  if (!best) return { ok: false, error: '找不到可解析的 fenced JSON 回执（```keeper-result … ```）' };
  return { ok: true, raw: best.obj, label: best.label };
}

function strList(value, errors, name, { max = 60, maxLen = 2000 } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) { errors.push(name + ' 必须是数组'); return []; }
  if (value.length > max) errors.push(name + ' 列表过长（最多 ' + max + ' 项）');
  const out = [];
  for (const item of value.slice(0, max)) {
    if (typeof item === 'string') out.push(item.slice(0, maxLen));
    else if (item && typeof item === 'object') out.push(JSON.stringify(item).slice(0, maxLen));
    else out.push(String(item).slice(0, maxLen));
  }
  return out;
}

/**
 * Normalize shape only. Semantic rules (allowed paths, moves, archives) live
 * in validateWorkspaceChanges(). Returns {ok, result, errors, warnings}.
 */
export function normalizeKeeperResult(raw, { runId, packetIds = [] } = {}) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['回执必须是 JSON 对象'], warnings, result: null };
  }
  if (raw.schema !== RESULT_SCHEMA) errors.push('schema 必须是 ' + RESULT_SCHEMA);
  if (runId && raw.runId !== runId) errors.push('runId 与本次运行不一致');
  const summary = typeof raw.summary === 'string' ? raw.summary.trim().slice(0, 4000) : '';
  if (!summary) errors.push('summary 必须是非空字符串');

  const processedRaw = strList(raw.pendingProcessed, errors, 'pendingProcessed');
  const pendingProcessed = [...new Set(processedRaw)];
  const known = new Set(packetIds);
  for (const id of pendingProcessed) if (!known.has(id)) errors.push('pendingProcessed 含不在本轮 packet 的 id：' + id);

  const files = [];
  if (raw.files !== undefined && raw.files !== null && !Array.isArray(raw.files)) errors.push('files 必须是数组');
  for (const item of Array.isArray(raw.files) ? raw.files : []) {
    const path = cleanRelPath(item?.path ?? item?.file);
    if (!path) { errors.push('files 含非法路径'); continue; }
    files.push({ path, action: String(item?.action ?? '').slice(0, 80), note: String(item?.note ?? '').slice(0, 500) });
  }

  const moves = [];
  if (raw.moves !== undefined && raw.moves !== null && !Array.isArray(raw.moves)) errors.push('moves 必须是数组');
  for (const item of Array.isArray(raw.moves) ? raw.moves : []) {
    const from = cleanRelPath(item?.from);
    const to = cleanRelPath(item?.to);
    if (!from || !to) { errors.push('moves 含非法 from/to 路径'); continue; }
    moves.push({ from, to, note: String(item?.note ?? '').slice(0, 500) });
  }

  const archives = [];
  if (raw.archives !== undefined && raw.archives !== null && !Array.isArray(raw.archives)) errors.push('archives 必须是数组');
  for (const item of Array.isArray(raw.archives) ? raw.archives : []) {
    const path = cleanRelPath(item?.path);
    if (!path) { errors.push('archives 含非法路径'); continue; }
    archives.push({ path, note: String(item?.note ?? '').slice(0, 500) });
  }

  const taskAssignments = [];
  if (raw.taskAssignments !== undefined && raw.taskAssignments !== null && !Array.isArray(raw.taskAssignments)) errors.push('taskAssignments 必须是数组');
  for (const item of (Array.isArray(raw.taskAssignments) ? raw.taskAssignments : []).slice(0, 50)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push('taskAssignments 含非对象项'); continue; }
    const taskId = typeof item.taskId === 'string' ? item.taskId.trim().slice(0, 80) : '';
    if (!taskId) { errors.push('taskAssignments 缺 taskId'); continue; }
    if (!Array.isArray(item.pendingIds)) { errors.push('taskAssignments.pendingIds 必须是数组：' + taskId); continue; }
    const pendingIds = [...new Set(item.pendingIds.filter((x) => typeof x === 'string'))];
    taskAssignments.push({ taskId, pendingIds, note: String(item.note ?? '').slice(0, 500) });
  }

  const needsReview = strList(raw.needsReview, errors, 'needsReview', { max: 30, maxLen: 1000 });
  const unresolved = strList(raw.unresolved, errors, 'unresolved', { max: 30, maxLen: 1000 });
  if (!Array.isArray(raw.pendingProcessed)) warnings.push('pendingProcessed 缺失或不是数组，按空数组处理（不消费 pending）');
  if (!Array.isArray(raw.moves)) warnings.push('moves 缺失或不是数组，按空数组处理');
  if (!Array.isArray(raw.archives)) warnings.push('archives 缺失或不是数组，按空数组处理');

  const result = { schema: RESULT_SCHEMA, runId, summary, pendingProcessed, files, moves, archives, taskAssignments, needsReview, unresolved };
  return { ok: errors.length === 0, errors, warnings, result };
}
