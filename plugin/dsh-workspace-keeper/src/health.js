/**
 * Health signals: an operational proxy for "how messy is this workspace right now".
 * This is deliberately a small set of countable signals, not a magic score.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listFiles, localDay, parseFrontmatter, toPosix } from './util.js';
import { isContentMarkdown, pendingSummary } from './workspace.js';
import { listTasks, TASK_CLOSED } from './projects.js';

const CLOSED = new Set(['done', 'closed', 'completed', 'archived', '已关闭', '已完成']);
const DONE = new Set(['done', 'completed', 'archived', 'closed']);

function validDate(value) {
  const s = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function newestMtimeOf(files) {
  let newest = 0;
  for (const file of files) {
    try { newest = Math.max(newest, fs.statSync(file).mtimeMs); } catch { /* ignore */ }
  }
  return newest;
}

function readFrontmatter(file) {
  try { return parseFrontmatter(fs.readFileSync(file, 'utf8')); } catch { return { data: {}, body: '' }; }
}

function projectScan(paths, config, nowMs) {
  const stale = [];
  const doneNotArchived = [];
  let dirs = [];
  if (paths.projectKey) {
    dirs = [paths.projectKey];
  } else {
    try {
      dirs = fs.readdirSync(paths.projectDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== '模板')
        .map((entry) => entry.name)
        .sort();
    } catch { /* no project directory yet */ }
  }
  for (const name of dirs) {
    const readme = path.join(paths.projectDir, name, 'README.md');
    if (!fs.existsSync(readme)) continue;
    const fm = readFrontmatter(readme).data;
    const status = String(fm.status ?? 'active').toLowerCase();
    let updatedMs = validDate(fm.updated);
    if (updatedMs === null) {
      try { updatedMs = fs.statSync(readme).mtimeMs; } catch { updatedMs = 0; }
    }
    const age = updatedMs ? (nowMs - updatedMs) / 86400000 : 0;
    if (DONE.has(status)) {
      if (age > config.health.archiveMaxUnfiledDays) doneNotArchived.push({ project: name, status, ageDays: Math.round(age * 10) / 10 });
    } else if (age > config.health.staleProjectDays) {
      stale.push({ project: name, status, ageDays: Math.round(age * 10) / 10 });
    }
  }
  return { stale, doneNotArchived };
}

function coopScan(paths, config, nowMs) {
  const overdue = [];
  for (const file of listFiles(paths.coopDir)) {
    if (!isContentMarkdown(file)) continue;
    const fm = readFrontmatter(file).data;
    const status = String(fm.status ?? '').toLowerCase();
    if (CLOSED.has(status) || status === '') continue;
    const dueMs = validDate(fm.due);
    if (dueMs === null) continue;
    if (dueMs + config.health.coopOverdueGraceDays * 86400000 < nowMs) {
      overdue.push({ file: toPosix(path.relative(paths.root, file)), due: String(fm.due), status: status || 'open' });
    }
  }
  return overdue;
}

function archiveScan(paths) {
  const missing = [];
  for (const file of listFiles(paths.archiveDir)) {
    if (!isContentMarkdown(file)) continue;
    if (/^\d{4}$/.test(path.basename(path.dirname(file))) && path.basename(file).toLowerCase() === 'readme.md') continue;
    const fm = readFrontmatter(file).data;
    const hasSummary = typeof fm.summary === 'string' && fm.summary.trim() !== '';
    const hasArchivedAt = typeof fm.archived_at === 'string' && fm.archived_at.trim() !== '';
    if (!hasSummary || !hasArchivedAt) missing.push(toPosix(path.relative(paths.root, file)));
  }
  return missing;
}

function brokenLinksScan(paths) {
  const zoneDirs = [paths.recordDir, paths.projectDir, paths.coopDir, paths.archiveDir];
  const mdFiles = [];
  const vaultFiles = [];
  for (const zone of zoneDirs) {
    for (const file of listFiles(zone, { skipDirs: ['.git', 'node_modules', '.obsidian', '.dsh-workspace', '.dsh', '.trash'] })) {
      vaultFiles.push(file);
      if (file.toLowerCase().endsWith('.md')) mdFiles.push(file);
    }
  }
  const known = new Set();
  for (const file of vaultFiles) {
    const rel = toPosix(path.relative(paths.root, file));
    known.add(rel.toLowerCase());
    if (rel.toLowerCase().endsWith('.md')) known.add(rel.slice(0, -3).toLowerCase());
  }
  const broken = [];
  const seen = new Set();
  for (const file of mdFiles) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    // Ignore fenced code blocks and inline code; examples inside docs must not count.
    const stripped = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    const re = /!?\[\[([^\[\]\n]+)\]\]/g;
    let m;
    while ((m = re.exec(stripped)) !== null) {
      let target = m[1].split('|')[0].split('#')[0].trim();
      if (!target || /^(https?:|mailto:|obsidian:)/i.test(target)) continue;
      if (target.includes('<') || target.includes('>') || target.includes('{{') || target.includes('%')) continue;
      target = decodeURIComponent(target).replace(/^\/+/, '');
      const candidates = new Set([target, target + '.md']);
      if (target.startsWith('./') || target.startsWith('../')) {
        const rel = toPosix(path.relative(paths.root, path.resolve(path.dirname(file), target)));
        candidates.add(rel); candidates.add(rel + '.md');
      }
      let ok = false;
      for (const candidate of candidates) {
        if (known.has(candidate.toLowerCase())) { ok = true; break; }
      }
      if (!ok) {
        // Obsidian also resolves a bare filename anywhere in the vault; accept a suffix match.
        const needle = '/' + target.toLowerCase();
        for (const k of known) {
          if (k.endsWith(needle) || k.endsWith(needle + '.md')) { ok = true; break; }
        }
      }
      if (!ok) {
        const key = file + '::' + target;
        if (!seen.has(key)) {
          seen.add(key);
          broken.push({ file: toPosix(path.relative(paths.root, file)), target });
        }
      }
    }
  }
  return broken;
}

function taskScan(paths, config, pending, nowMs) {
  if (!paths.projectKey) return { stale: [], noNext: [], unbound: [] };
  let tasks = [];
  try { tasks = listTasks(paths, paths.projectKey); } catch { tasks = []; }
  const stale = [];
  const noNext = [];
  const staleMs = (config.health.staleTaskDays ?? 7) * 86400000;
  const unboundMs = (config.health.unboundTurnHours ?? 24) * 3600000;
  for (const t of tasks) {
    if (TASK_CLOSED.has(t.status)) continue;
    if (['active', 'waiting', 'blocked'].includes(t.status) && nowMs - t.updatedMs > staleMs) {
      stale.push({ id: t.id, title: t.title, status: t.status, ageDays: Math.round(((nowMs - t.updatedMs) / 86400000) * 10) / 10 });
    }
    if (['active', 'waiting'].includes(t.status) && !String(t.next ?? '').trim()) {
      noNext.push({ id: t.id, title: t.title, status: t.status });
    }
  }
  const unbound = [];
  for (const p of pending || []) {
    if (p && p.taskId) continue;
    const t = Number(p?.atMs) || Date.parse(String(p?.at ?? ''));
    if (Number.isFinite(t) && nowMs - t > unboundMs) {
      unbound.push({ id: p.id, sessionId: p.sessionId ?? null, at: p.at ?? null, ageHours: Math.round(((nowMs - t) / 3600000) * 10) / 10, link: p.link ?? null });
    }
  }
  return { stale, noNext, unbound };
}

/**
 * Compute a read-only snapshot. Pass pending items to avoid reading the queue twice.
 * @returns a plain JSON value suitable for health.json / tool output.
 */
export function computeHealth(paths, config, pending = [], now = new Date()) {
  const nowMs = now.getTime();
  const inboxFiles = listFiles(paths.inboxDir).filter(isContentMarkdown);
  let oldestMs = 0;
  for (const file of inboxFiles) {
    const fm = readFrontmatter(file).data;
    const fmDate = validDate(fm.created);
    const t = fmDate ?? (() => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } })();
    if (t && (!oldestMs || t < oldestMs)) oldestMs = t;
  }
  const inboxOldestDays = oldestMs ? (nowMs - oldestMs) / 86400000 : 0;
  const projects = projectScan(paths, config, nowMs);
  const tasks = taskScan(paths, config, pending, nowMs);
  const overdueCoop = coopScan(paths, config, nowMs);
  const archiveMissingSummary = archiveScan(paths);
  const brokenLinks = brokenLinksScan(paths);
  const ps = pendingSummary(pending, nowMs);

  const metrics = {
    inboxFiles: inboxFiles.length,
    inboxOldestDays: Math.round(inboxOldestDays * 10) / 10,
    staleProjects: projects.stale.length,
    brokenLinks: brokenLinks.length,
    overdueCoop: overdueCoop.length,
    doneNotArchived: projects.doneNotArchived.length,
    archiveMissingSummary: archiveMissingSummary.length,
    pendingCount: ps.count,
    staleTasks: tasks.stale.length,
    taskNoNext: tasks.noNext.length,
    unboundTurns: tasks.unbound.length,
  };
  const limits = {
    inboxFiles: config.health.inboxMaxFiles,
    inboxOldestDays: config.health.inboxMaxAgeDays,
    staleProjects: 0,
    brokenLinks: 0,
    overdueCoop: 0,
    doneNotArchived: 0,
    archiveMissingSummary: 0,
    pendingCount: config.triggers.maxPending,
    staleTasks: 0,
    taskNoNext: 0,
    unboundTurns: 0,
  };
  const notes = {
    inboxFiles: '记录/收件箱 中待整理的 Markdown 文件数（不含 README）',
    inboxOldestDays: '最老收件箱条目距今天数（优先 frontmatter.created，否则 mtime）',
    staleProjects: 'status 不是 done 且 updated 超过 staleProjectDays 的项目数',
    brokenLinks: '记录/项目/协作/归档 内无法解析的 Obsidian wikilink 数',
    overdueCoop: '协作中未关闭且 due 已超过宽限期的条目数',
    doneNotArchived: '项目 status=done 且超过 archiveMaxUnfiledDays 仍在 项目/ 的项目数',
    archiveMissingSummary: '归档中缺少 summary 或 archived_at 的 Markdown 笔记数',
    pendingCount: '等待 curator 消化的自动回合摘录数',
    staleTasks: '未关闭任务中 status 为 active/waiting/blocked 且 updated 超过 staleTaskDays 的数量',
    taskNoNext: 'status 为 active/waiting 且 next 为空的任务数',
    unboundTurns: '超过 unboundTurnHours 仍无 taskId 归属的 pending 回合数',
  };
  const violations = [];
  for (const key of Object.keys(metrics)) {
    if (metrics[key] > limits[key]) {
      violations.push({ key, value: metrics[key], limit: limits[key], message: notes[key] });
    }
  }
  const band = violations.length === 0 ? 'steady' : violations.length === 1 ? 'watch' : 'strained';

  return {
    schema: 'dsh-workspace/health/v2',
    computedAt: now.toISOString(),
    localDay: localDay(now),
    root: paths.root,
    projectKey: paths.projectKey ?? null,
    band,
    violationCount: violations.length,
    metrics,
    limits,
    violations,
    notes,
    details: {
      staleProjects: projects.stale,
      doneNotArchived: projects.doneNotArchived,
      staleTasks: tasks.stale,
      taskNoNext: tasks.noNext,
      unboundTurns: tasks.unbound,
      overdueCoop,
      archiveMissingSummary,
      brokenLinks: brokenLinks.slice(0, 25),
      inbox: inboxFiles.map((file) => toPosix(path.relative(paths.root, file))),
    },
  };
}

export { newestMtimeOf };
