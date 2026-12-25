/**
 * Defaults and shallow helpers for .dsh-workspace/config.json.
 * The file is human-editable: unknown keys are kept, bad numbers fall back.
 */

export const CONFIG_SCHEMA = 'dsh-workspace/config/v1';

export const DEFAULT_CONFIG = {
  schema: CONFIG_SCHEMA,
  title: '我的 DSH 工作区',
  enabled: true,
  capture: {
    enabled: true,
    dailyLog: true,
    includeToolNames: true,
    maxMessageChars: 1200,
    maxTurnChars: 4000,
    excludeSessions: [],
  },
  triggers: {
    auto: true,
    afterTurns: 4,
    idleMinutes: 20,
    minPendingForIdle: 1,
    maxPending: 20,
    cooldownMinutes: 20,
    maxAutoRunsPerDay: 6,
    sweepIntervalSeconds: 60,
    subagentTimeoutMinutes: 8,
  },
  health: {
    inboxMaxFiles: 20,
    inboxMaxAgeDays: 7,
    staleProjectDays: 14,
    coopOverdueGraceDays: 2,
    archiveMaxUnfiledDays: 3,
    staleTaskDays: 7,
    unboundTurnHours: 24,
  },
  tracking: {
    excludePaths: [],
    excludeWorkspaceIds: [],
  },
  curator: {
    maxPendingInPacket: 12,
  },
  mnemon: {
    enabled: true,
    mode: 'optional',
    packageName: 'dsh-mnemon',
  },
  archive: {
    autoSessionArchive: true,
    maxAutoRunsPerDay: 6,
    sessionStaleDays: 7,
    laterSessionsMax: 3,
    laterAnchorsPerSession: 2,
    autoSessionArchive: true,
    autoAttemptsPerSession: 1,
    summarySoftLimit: 1800,
    summaryHardLimit: 3000,
    reasonMinChars: 4,
    reasonMaxChars: 500,
    authorTimeoutMinutes: 6,
    verifierTimeoutMinutes: 4,
  },
};

const isPlain = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

/** Deep-merge plain objects (arrays replace; undefined ignored). Unknown user keys survive. */
export function mergeConfig(base, extra) {
  if (!isPlain(extra)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(extra)) {
    if (isPlain(value) && isPlain(out[key])) out[key] = mergeConfig(out[key], value);
    else if (value !== undefined) out[key] = structuredClone(value);
  }
  return out;
}

/** Clamp one numeric field; non-finite values fall back to the default. */
export function numberIn(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Validate enough shape to keep a typo from crashing a keeper sweep. */
export function normalizeConfig(raw) {
  const cfg = mergeConfig(DEFAULT_CONFIG, raw && typeof raw === 'object' ? raw : {});
  const t = cfg.triggers;
  t.afterTurns = Math.round(numberIn(t.afterTurns, 4, 1, 100000));
  t.idleMinutes = numberIn(t.idleMinutes, 20, 1, 10080);
  t.minPendingForIdle = Math.round(numberIn(t.minPendingForIdle, 1, 1, 1000));
  t.maxPending = Math.round(numberIn(t.maxPending, 20, 1, 1000));
  t.cooldownMinutes = numberIn(t.cooldownMinutes, 20, 0, 10080);
  t.maxAutoRunsPerDay = Math.round(numberIn(t.maxAutoRunsPerDay, 6, 0, 1000));
  t.sweepIntervalSeconds = Math.round(numberIn(t.sweepIntervalSeconds, 60, 15, 3600));
  t.subagentTimeoutMinutes = numberIn(t.subagentTimeoutMinutes, 8, 1, 60);
  t.auto = Boolean(t.auto);

  const c = cfg.capture;
  c.maxMessageChars = Math.round(numberIn(c.maxMessageChars, 1200, 80, 8000));
  c.maxTurnChars = Math.round(numberIn(c.maxTurnChars, 4000, 200, 20000));
  if (!Array.isArray(c.excludeSessions)) c.excludeSessions = [];
  c.excludeSessions = c.excludeSessions.filter((v) => typeof v === 'string' && v !== '');

  const h = cfg.health;
  h.inboxMaxFiles = Math.round(numberIn(h.inboxMaxFiles, 20, 1, 100000));
  h.inboxMaxAgeDays = numberIn(h.inboxMaxAgeDays, 7, 0, 3650);
  h.staleProjectDays = numberIn(h.staleProjectDays, 14, 1, 3650);
  h.coopOverdueGraceDays = numberIn(h.coopOverdueGraceDays, 2, 0, 3650);
  h.archiveMaxUnfiledDays = numberIn(h.archiveMaxUnfiledDays, 3, 0, 3650);
  h.staleTaskDays = numberIn(h.staleTaskDays, 7, 1, 3650);
  h.unboundTurnHours = numberIn(h.unboundTurnHours, 24, 1, 8760);
  if (!Array.isArray(cfg.tracking.excludePaths)) cfg.tracking.excludePaths = [];
  cfg.tracking.excludePaths = cfg.tracking.excludePaths.filter((v) => typeof v === 'string' && v !== '');
  if (!Array.isArray(cfg.tracking.excludeWorkspaceIds)) cfg.tracking.excludeWorkspaceIds = [];
  cfg.tracking.excludeWorkspaceIds = cfg.tracking.excludeWorkspaceIds.filter((v) => typeof v === 'string' && v !== '');

  cfg.curator.maxPendingInPacket = Math.round(numberIn(cfg.curator.maxPendingInPacket, 12, 1, 100));
  cfg.mnemon.packageName = typeof cfg.mnemon.packageName === 'string' && cfg.mnemon.packageName
    ? cfg.mnemon.packageName : 'dsh-mnemon';

  const a = cfg.archive;
  a.maxAutoRunsPerDay = Math.round(numberIn(a.maxAutoRunsPerDay, 6, 0, 1000));
  a.sessionStaleDays = numberIn(a.sessionStaleDays, 7, 0, 3650);
  a.laterSessionsMax = Math.round(numberIn(a.laterSessionsMax, 3, 0, 20));
  a.laterAnchorsPerSession = Math.round(numberIn(a.laterAnchorsPerSession, 2, 0, 10));
  a.autoAttemptsPerSession = Math.round(numberIn(a.autoAttemptsPerSession, 1, 0, 10));
  a.summarySoftLimit = Math.round(numberIn(a.summarySoftLimit, 1800, 200, 20000));
  a.summaryHardLimit = Math.round(numberIn(a.summaryHardLimit, 3000, a.summarySoftLimit, 40000));
  a.reasonMinChars = Math.round(numberIn(a.reasonMinChars, 4, 1, 200));
  a.reasonMaxChars = Math.round(numberIn(a.reasonMaxChars, 500, a.reasonMinChars, 2000));
  a.authorTimeoutMinutes = numberIn(a.authorTimeoutMinutes, 6, 1, 60);
  a.verifierTimeoutMinutes = numberIn(a.verifierTimeoutMinutes, 4, 1, 60);
  a.autoSessionArchive = a.autoSessionArchive !== false;
  cfg.enabled = Boolean(cfg.enabled);
  return cfg;
}
