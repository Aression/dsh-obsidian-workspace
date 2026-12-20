/**
 * Small filesystem, time, hashing and redaction helpers for dsh-workspace-keeper.
 * No third-party dependencies: this file should also load in a bare Node 20+.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DAY_MS = 24 * 60 * 60 * 1000;

export function nowIso(now) {
  const d = now instanceof Date ? now : new Date(now ?? Date.now());
  return d.toISOString();
}

export function localDay(now) {
  const d = now instanceof Date ? now : new Date(now ?? Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

export function localTime(now) {
  const d = now instanceof Date ? now : new Date(now ?? Date.now());
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

export function ageDays(nowMs, thenMs) {
  if (!Number.isFinite(thenMs) || thenMs <= 0) return 0;
  return Math.max(0, (nowMs - thenMs) / DAY_MS);
}

export function ageMinutes(nowMs, thenMs) {
  if (!Number.isFinite(thenMs) || thenMs <= 0) return 0;
  return Math.max(0, (nowMs - thenMs) / 60000);
}

export function round1(value) {
  return Math.round(value * 10) / 10;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** Write a UTF-8 file through a sibling temporary file, then rename atomically. */
export function writeFileAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2);
  fs.writeFileSync(tmp, data, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    // Windows can refuse a rename over an open destination. Retry once after unlink.
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

export function writeJsonAtomic(file, value) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n');
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function appendJsonLine(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(value) + '\n', 'utf8');
}

export function readJsonLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line is skipped, never fatal */ }
  }
  return out;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function sha256File(file) {
  try { return sha256(fs.readFileSync(file)); } catch { return null; }
}

export function newRunId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return 'run-' + stamp + '-' + randomUUID().slice(0, 8);
}

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/** Workspace-relative path, always forward slashes; outside paths become null. */
export function relIn(root, target) {
  const rel = path.relative(root, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return toPosix(rel);
}

export function inside(root, target) {
  return relIn(root, target) !== null;
}

/** Windows paths compare case-insensitively; POSIX keeps case. */
export function samePath(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function truncate(text, max) {
  const s = String(text ?? '');
  if (max <= 0 || s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 12)).trimEnd() + ' …[截断]';
}

/** Conservative secret masking applied before anything is written to disk or a packet. */
export function redactSecrets(input) {
  let s = String(input ?? '');
  s = s.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  s = s.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
  s = s.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
  s = s.replace(/(Authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi, '$1[REDACTED]');
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]');
  s = s.replace(/\b((?:api[_-]?key|access[_-]?token|secret|password|passwd|token)\s*[:=]\s*)([^\s,;'"`]{6,})/gi, '$1[REDACTED]');
  return s;
}

/** Extract one-line values from a leading YAML frontmatter block. Good enough for templates. */
export function parseFrontmatter(text) {
  const src = String(text ?? '');
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
  if (!m) return { data: {}, body: src };
  const data = {};
  let currentKey = null;
  for (const rawLine of m[1].split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      currentKey = kv[1];
      let value = kv[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      data[currentKey] = value;
    } else if (/^\s+[-*]\s+/.test(line) && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(line.replace(/^\s+[-*]\s+/, '').replace(/^['"]|['"]$/g, ''));
    }
  }
  return { data, body: src.slice(m[0].length) };
}

/** Recursively list files under one directory, skipping hidden/heavy bookkeeping directories. */
export function listFiles(dir, options = {}) {
  const skipDirs = new Set(options.skipDirs ?? ['.git', 'node_modules', '.obsidian', '.dsh-workspace', '.dsh', '.trash']);
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && options.skipHidden !== false) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

export function safeFileName(value, fallback = 'untitled') {
  const s = String(value ?? '').replace(/[\\/:*?"<>|\r\n\t]+/g, '-').replace(/\s+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 80) || fallback;
}

export function isDateBeforeDays(nowMs, value, graceDays = 0) {
  const t = Date.parse(String(value ?? ''));
  if (!Number.isFinite(t)) return false;
  return t + graceDays * DAY_MS < nowMs;
}

export function formatDate(now) {
  return localDay(now);
}

export function fileMtimeMs(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}
