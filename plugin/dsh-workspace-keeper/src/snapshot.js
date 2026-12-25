/**
 * Content snapshots and a conservative rollback primitive for one keeper run.
 * Excluded: VCS, dependency dirs, Obsidian's own settings writes, and keeper
 * runtime ledgers. Everything else (including AGENTS.md, docs, plugin, config
 * and templates) is tracked so a runaway curator cannot silently edit rules.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, sha256, toPosix, writeFileAtomic } from './util.js';

export const SNAPSHOT_SCHEMA = 'dsh-workspace/snapshot/v1';
export const DEFAULT_MAX_BACKUP_FILE_BYTES = 8 * 1024 * 1024;

const RUNTIME_FILES = new Set([
  'state.json', 'pending.jsonl', 'health.json', 'journal.jsonl', 'lock.json',
  'registry.json', 'runtime.json', 'bindings.jsonl', 'sessions.json', 'routing.jsonl',
  'archive-requests.json',
]);
const TRANSIENT_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export function isExcludedFromSnapshot(rel) {
  if (!rel) return true;
  const p = toPosix(rel);
  const segs = p.split('/');
  if (segs.some((s) => s === '.git' || s === 'node_modules' || s === '.obsidian')) return true;
  if (TRANSIENT_BASENAMES.has(segs[segs.length - 1])) return true;
  if (segs.includes('.tmp-') || p.includes('.tmp-')) return true;
  if (segs[0] === '.dsh-workspace') {
    const rest = segs.slice(1).join('/');
    if (RUNTIME_FILES.has(rest)) return true;
    if (/^(runs|backups|quarantine|projects|staging)(\/|$)/.test(rest)) return true;
  }
  return false;
}

function hashFileChunks(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

/**
 * Build a manifest of every tracked file: rel -> size + content hash.
 * Symlinks are not followed (they are listed in skipped).
 */
export function scanWorkspace(root) {
  const files = {};
  const skipped = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { skipped.push({ path: toPosix(path.relative(root, dir)), reason: String(error?.message ?? error) }); return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(root, full));
      if (isExcludedFromSnapshot(rel)) continue;
      if (entry.isSymbolicLink()) { skipped.push({ path: rel, reason: 'symlink-not-followed' }); continue; }
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile()) { skipped.push({ path: rel, reason: 'not-regular-file' }); continue; }
      try {
        const st = fs.statSync(full);
        files[rel] = { size: st.size, sha256: hashFileChunks(full) };
      } catch (error) { skipped.push({ path: rel, reason: String(error?.message ?? error) }); }
    }
  };
  walk(root);
  const sorted = {};
  for (const key of Object.keys(files).sort()) sorted[key] = files[key];
  return { schema: SNAPSHOT_SCHEMA, root: path.resolve(root), takenAt: new Date().toISOString(), files: sorted, skipped };
}

export function snapshotFiles(snapshot) {
  return snapshot && typeof snapshot.files === 'object' && snapshot.files ? snapshot.files : snapshot ?? {};
}

/** Compare by content hash, not mtime. */
export function diffSnapshots(before, after) {
  const a = snapshotFiles(before);
  const b = snapshotFiles(after);
  const added = [];
  const modified = [];
  const deleted = [];
  for (const rel of Object.keys(b)) {
    if (!Object.prototype.hasOwnProperty.call(a, rel)) added.push(rel);
    else if (a[rel].sha256 !== b[rel].sha256 || a[rel].size !== b[rel].size) modified.push(rel);
  }
  for (const rel of Object.keys(a)) if (!Object.prototype.hasOwnProperty.call(b, rel)) deleted.push(rel);
  return { added: added.sort(), modified: modified.sort(), deleted: deleted.sort(), changed: added.length + modified.length + deleted.length > 0 };
}

/**
 * Copy pre-run bytes into .dsh-workspace/backups/<runId>/<rel>. Returns details
 * instead of throwing so a backup problem can abort before any model work.
 */
export function backupSnapshot(root, snapshot, destDir, options = {}) {
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_BACKUP_FILE_BYTES;
  const files = snapshotFiles(snapshot);
  const report = { dir: destDir, copied: 0, bytes: 0, skipped: [], errors: [] };
  ensureDir(destDir);
  for (const [rel, entry] of Object.entries(files)) {
    if (entry.size > maxBytes) { report.skipped.push({ path: rel, size: entry.size, reason: 'larger-than-backup-limit' }); continue; }
    const src = path.join(root, ...rel.split('/'));
    const dst = path.join(destDir, ...rel.split('/'));
    try { ensureDir(path.dirname(dst)); fs.copyFileSync(src, dst); report.copied += 1; report.bytes += entry.size; }
    catch (error) { report.errors.push({ path: rel, error: String(error?.message ?? error) }); }
  }
  return report;
}

function writeBackupTo(root, backupDir, rel) {
  const src = path.join(backupDir, ...rel.split('/'));
  let data;
  try { data = fs.readFileSync(src); } catch { return false; }
  const dst = path.join(root, ...rel.split('/'));
  writeFileAtomic(dst, data);
  return true;
}

/**
 * Undo the diff: modified/deleted files are restored from the pre-run backup;
 * newly added files are MOVED into .dsh-workspace/quarantine/<runId>/ (never deleted).
 */
export function rollbackChanges(root, backupDir, quarantineDir, before, after) {
  const diff = diffSnapshots(before, after);
  const result = { restoredModified: [], restoredDeleted: [], quarantinedAdded: [], failed: [] };
  for (const rel of diff.modified) {
    try { if (writeBackupTo(root, backupDir, rel)) result.restoredModified.push(rel); else result.failed.push({ path: rel, action: 'modified', error: 'missing backup' }); }
    catch (error) { result.failed.push({ path: rel, action: 'modified', error: String(error?.message ?? error) }); }
  }
  for (const rel of diff.deleted) {
    try { if (writeBackupTo(root, backupDir, rel)) result.restoredDeleted.push(rel); else result.failed.push({ path: rel, action: 'deleted', error: 'missing backup' }); }
    catch (error) { result.failed.push({ path: rel, action: 'deleted', error: String(error?.message ?? error) }); }
  }
  for (const rel of diff.added) {
    const src = path.join(root, ...rel.split('/'));
    const dst = path.join(quarantineDir, ...rel.split('/'));
    try {
      ensureDir(path.dirname(dst));
      fs.renameSync(src, dst);
      result.quarantinedAdded.push({ path: rel, quarantine: toPosix(path.relative(root, dst)) });
    } catch (error) { result.failed.push({ path: rel, action: 'added', error: String(error?.message ?? error) }); }
  }
  return { ...result, clean: result.failed.length === 0 };
}

/** True when the workspace is back to the pre-run manifest (leftover skipped files ignored). */
export function verifyRollback(root, before) {
  const now = scanWorkspace(root);
  const diff = diffSnapshots(before, now);
  return { clean: !diff.changed, diff };
}
