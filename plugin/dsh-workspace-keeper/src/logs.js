/**
 * Read-only parsing of automatic log anchors (`记录/日志/<projectKey>/YYYY-MM-DD.md`).
 * Logs are evidence: this module only reads them and never writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, sha256, toPosix, truncate } from './util.js';

const ANCHOR_RE = /^###\s+(.+?)\s*$/;
const TURN_RE = /turn\s+(\d+)/i;

export function sessionTagFromAnchor(anchor) {
  const parts = String(anchor ?? '').split('·').map((s) => s.trim()).filter(Boolean);
  const tag = parts.find((p) => /^sess-[A-Za-z0-9]+$/.test(p));
  return tag || null;
}

export function turnFromAnchor(anchor) {
  const m = TURN_RE.exec(String(anchor ?? ''));
  return m ? Number(m[1]) : null;
}

/** Parse every `### <anchor>` section of one project's logs, oldest day first. */
export function parseProjectLogAnchors(paths, projectKey) {
  const dir = path.join(paths.logDir, projectKey);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort();
  } catch {
    return [];
  }
  const anchors = [];
  for (const name of names) {
    const abs = path.join(dir, name);
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    const rel = toPosix(path.relative(paths.root, abs));
    const relNoExt = rel.replace(/\.md$/i, '');
    const sha = sha256(text);
    let current = null;
    const flush = () => {
      if (!current) return;
      const rawText = current.lines.join('\n').trim();
      anchors.push({
        path: rel,
        day: name.slice(0, 10),
        anchor: current.anchor,
        link: '[[' + relNoExt + '#' + current.anchor + ']]',
        sessionTag: sessionTagFromAnchor(current.anchor),
        turn: turnFromAnchor(current.anchor),
        text: redactSecrets(rawText),
        sha256: sha,
      });
    };
    for (const line of text.split(/\r?\n/)) {
      const m = ANCHOR_RE.exec(line);
      if (m) {
        flush();
        current = { anchor: m[1].trim(), lines: [] };
        continue;
      }
      if (current) current.lines.push(line);
    }
    flush();
  }
  return anchors;
}

export function anchorsForSession(allAnchors, sessionId, sessionTag) {
  const tag = sessionTag || sessionTagFromSessionId(sessionId);
  return allAnchors.filter((a) => a.sessionTag && a.sessionTag === tag);
}

export function sessionTagFromSessionId(sessionId) {
  const stripped = String(sessionId ?? '').replace(/^session[-_]/i, '');
  const head = stripped.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return 'sess-' + (head || 'unknown');
}

export function anchorExcerpt(anchor, max = 1200) {
  return truncate(anchor.text || '', max);
}
