/**
 * Semantic guard for one curator run. The actual diff comes from snapshots.
 * Only small, reviewable writes are allowed; removing inbox entries requires a
 * declared 收件箱 -> 主题 promotion; archive additions require a declaration.
 */
import { diffSnapshots } from './snapshot.js';

const SHARED_PREFIXES = ['记录/收件箱/', '记录/主题/', '协作/'];
const PROTECTED_READMES = new Set([
  '记录/README.md', '项目/README.md', '协作/README.md', '归档/README.md',
  '记录/收件箱/README.md', '记录/主题/README.md', '记录/日志/README.md', '记录/附件/README.md',
]);

function hiddenSegment(p) { return p.split('/').some((s) => s.startsWith('.')); }
function isMarkdown(p) { return /^[^/]+\.md$/i.test(p.split('/').pop() || ''); }

/** A regular content write inside one of the four writable human areas. */
export function classifySimpleWrite(rel, projectKey = null) {
  if (!rel || hiddenSegment(rel) || PROTECTED_READMES.has(rel)) return null;
  // The current project's README is its dashboard and may be updated by the curator.
  // Parent/other-project READMEs (e.g. 项目/README.md) remain protected above.
  const prefixes = [...SHARED_PREFIXES, '项目/' + (projectKey ? projectKey + '/' : '')];
  for (const prefix of prefixes) {
    if (rel.startsWith(prefix)) return isMarkdown(rel) ? prefix.replace(/\/$/, '') : null;
  }
  return null;
}

export function isArchiveDeclaration(path) {
  return /^归档\/\d{4}\/[^/]+$/.test(path);
}

export function validateWorkspaceChanges({ before, after, result, packetIds = [], projectKey = null }) {
  const diff = diffSnapshots(before, after);
  const violations = [];
  const warnings = [];
  const push = (code, message, extra = {}) => violations.push({ code, message, ...extra });
  const ok = result && typeof result === 'object';
  const moves = Array.isArray(result?.moves) ? result.moves : [];
  const archives = Array.isArray(result?.archives) ? result.archives : [];
  const moveFrom = new Set();
  const moveTo = new Set();

  // 1. Moves: only 记录/收件箱 -> 记录/主题, and the disk diff must match exactly.
  for (const mv of moves) {
    const from = mv?.from;
    const to = mv?.to;
    if (typeof from !== 'string' || typeof to !== 'string' || !from.startsWith('记录/收件箱/') || !to.startsWith('记录/主题/') || !isMarkdown(from) || !isMarkdown(to) || hiddenSegment(from) || hiddenSegment(to)) {
      push('invalid-move-path', '只允许把 记录/收件箱/*.md 升格移动到 记录/主题/**', { from, to });
      continue;
    }
    if (moveFrom.has(from) || moveTo.has(to)) { push('duplicate-move', '同一个移动源或目标重复声明', { from, to }); continue; }
    moveFrom.add(from); moveTo.add(to);
    if (!diff.deleted.includes(from)) push('move-source-not-deleted', '声明的移动源没有在磁盘上消失', { path: from });
    if (!diff.added.includes(to)) push('move-target-not-added', '声明的移动目标不是本轮新建文件（不允许覆盖已有文件）', { path: to });
  }

  // 2. Added/modified files must be in a writable human area, or be an archive addition.
  for (const rel of diff.modified) {
    if (classifySimpleWrite(rel, projectKey)) continue;
    if (rel === '归档/索引.md') continue;
    push('readonly-write', '修改了只读或受保护路径；curator 的写入被回滚', { path: rel, change: 'modified' });
  }
  for (const rel of diff.added) {
    if (classifySimpleWrite(rel, projectKey)) continue;
    if (rel.startsWith('归档/')) continue; // checked against archive declarations below
    push('readonly-write', '新建了可写范围之外 / 非 Markdown 的文件；curator 的写入被回滚', { path: rel, change: 'added' });
  }
  for (const rel of diff.deleted) {
    if (moveFrom.has(rel)) continue;
    push('deletion-not-allowed', '删除只允许通过已声明的 收件箱 -> 主题 升格移动', { path: rel });
  }

  // 3. Archive additions: declared folder, summary + snapshot present, no touching existing archives.
  const archiveBases = [];
  if (archives.length > 1) push('archive-limit', '一轮最多新建 1 个归档包');
  const beforeKeys = Object.keys(before?.files ?? {});
  const afterKeys = Object.keys(after?.files ?? {});
  for (const a of archives) {
    const base = a?.path;
    if (typeof base !== 'string' || !isArchiveDeclaration(base)) { push('invalid-archive-path', '归档 path 必须形如 归档/<YYYY>/<slug>'); continue; }
    const folder = base + '/';
    archiveBases.push(base);
    if (beforeKeys.some((k) => k.startsWith(folder))) push('archive-target-existed', '该归档目录本轮前已存在；不得重复归档', { path: base });
    const newUnder = diff.added.filter((k) => k.startsWith(folder));
    if (!newUnder.length) push('archive-no-new-files', '声明了归档包但本轮没有在该目录新增任何文件', { path: base });
    if (!afterKeys.includes(folder + '归档说明.md')) push('archive-missing-summary', '归档包缺少 归档说明.md', { path: base });
    if (!newUnder.some((k) => k.startsWith(folder + '快照/'))) push('archive-missing-snapshot', '归档包缺少 快照/ 下的文件', { path: base });
  }
  for (const rel of diff.added) {
    if (!rel.startsWith('归档/') || rel === '归档/索引.md') continue;
    if (!archiveBases.some((b) => rel.startsWith(b + '/'))) push('unclaimed-archive-write', '新增归档文件没有对应的 archives 声明', { path: rel });
  }
  if (archives.length > 0 && !diff.modified.includes('归档/索引.md') && !diff.added.includes('归档/索引.md')) {
    warnings.push('创建了归档包但没有更新 归档/索引.md');
  }

  // 4. Pending consumption must stay inside this packet.
  const packetSet = new Set(packetIds);
  const processedRaw = Array.isArray(result?.pendingProcessed) ? result.pendingProcessed : [];
  for (const id of processedRaw) if (!packetSet.has(id)) push('pending-not-in-packet', '回执试图消费不在本轮 packet 内的 pending', { id });
  const acceptedPending = [...new Set(processedRaw.filter((id) => packetSet.has(id)))];

  if (diff.changed && acceptedPending.length === 0) warnings.push('有文件改动但 pendingProcessed 为空，下一轮可能会重复看到相同 pending');
  if (!diff.changed && acceptedPending.length > 0) warnings.push('没有任何文件改动，但回执把部分 pending 标为已处理');
  const reportedFiles = new Set((Array.isArray(result?.files) ? result.files : []).map((f) => f?.path).filter(Boolean));
  for (const p of [...diff.added, ...diff.modified, ...diff.deleted]) if (!reportedFiles.has(p)) warnings.push('改动未在 files 中报告：' + p);
  for (const p of reportedFiles) if (!diff.added.includes(p) && !diff.modified.includes(p) && !diff.deleted.includes(p)) warnings.push('files 报告了未变化的路径：' + p);

  const archiveIndexTouched = diff.added.includes('归档/索引.md') || diff.modified.includes('归档/索引.md');
  return {
    ok: violations.length === 0,
    violations,
    warnings,
    diff,
    acceptedPending,
    moves: moves.filter((m) => moveFrom.has(m?.from) && moveTo.has(m?.to)),
    archives,
    archiveIndexTouched,
    stats: { added: diff.added.length, modified: diff.modified.length, deleted: diff.deleted.length },
  };
}
