/**
 * Pure auto-run decision. No filesystem access, so it is easy to test.
 * "Entropy" here is not physics: it is a bounded set of health signals plus
 * hysteresis (cooldown, daily budget) so the keeper does not thrash.
 */
import { localDay } from './util.js';

function ts(value) {
  const t = Date.parse(String(value ?? ''));
  return Number.isFinite(t) ? t : 0;
}

function pendingAgeMs(pending, nowMs) {
  let oldest = 0;
  for (const item of pending) {
    const t = Number.isFinite(item?.atMs) ? item.atMs : ts(item?.at);
    if (t && (!oldest || t < oldest)) oldest = t;
  }
  return oldest ? Math.max(0, nowMs - oldest) : 0;
}

/**
 * @returns {{run: boolean, reason: string, reasons: string[], detail: object}}
 */
export function evaluateAutoTrigger({ pending = [], state = {}, config = {}, runtime = null, nowMs = Date.now(), lastActivityMs = null }) {
  const t = config?.triggers ?? {};
  const day = localDay(new Date(nowMs));
  // v0.2: auto-run budget and cooldown are profile-global (one vault, many
  // tracked DSH workspaces), so a shared runtime ledger wins over the legacy
  // per-project counter when supplied. Without it the old behaviour remains.
  // The curator owns curatorRunsToday / lastCuratorAutoAt; archive
  // counters and timestamps must not consume curator budget or cooldown.
  const runsToday = runtime
    ? (runtime.curatorRunsToday != null
      ? Number(runtime.curatorRunsToday) || 0
      : (runtime.day === day ? Number(runtime.autoRunsToday ?? 0) : 0))
    : (state?.triggers?.autoRunsDay === day ? Number(state?.triggers?.autoRunsToday ?? 0) : 0);
  const detail = {
    pendingCount: pending.length,
    runsToday,
    maxAutoRunsPerDay: t.maxAutoRunsPerDay ?? null,
    afterTurns: t.afterTurns ?? null,
    idleMinutes: t.idleMinutes ?? null,
    cooldownMinutes: t.cooldownMinutes ?? null,
    pendingAgeMinutes: Math.round(pendingAgeMs(pending, nowMs) / 60000),
    lastActivityAt: state?.lastActivityAt ?? null,
  };
  const stop = (reason) => ({ run: false, reason, reasons: [], detail });
  if (config?.enabled === false) return stop('workspace-disabled');
  if (t.auto !== true) return stop('auto-disabled');
  if (pending.length === 0) return stop('no-pending');

  if (runsToday >= Number(t.maxAutoRunsPerDay ?? 0)) return stop('daily-limit');

  const curatorTs = (value) => {
    const t = ts(value);
    return Number.isFinite(t) ? t : 0;
  };
  const runtimeCuratorAt = runtime ? runtime.lastCuratorAutoAt : null;
  const runtimeLast = runtime
    ? Math.max(curatorTs(runtimeCuratorAt ?? runtime.lastAutoAttemptAt), curatorTs(runtimeCuratorAt ?? runtime.lastAutoRunAt))
    : 0;
  const last = Math.max(ts(state?.triggers?.lastAutoAttemptAt), ts(state?.triggers?.lastRunAt), runtimeLast);
  const cooldownMs = Number(t.cooldownMinutes ?? 0) * 60000;
  if (last && nowMs - last < cooldownMs) {
    detail.cooldownRemainingMinutes = Math.ceil((cooldownMs - (nowMs - last)) / 60000);
    return stop('cooldown');
  }

  const reasons = [];
  if (pending.length >= Number(t.maxPending ?? Infinity)) reasons.push('maxPending');
  if (pending.length >= Number(t.afterTurns ?? Infinity)) reasons.push('afterTurns');
  if (pending.length >= Number(t.minPendingForIdle ?? 1)) {
    const activity = Math.max(Number(lastActivityMs ?? 0) || 0, ts(state?.lastActivityAt));
    const idleSince = activity || pendingAgeMs(pending, nowMs);
    detail.idleMinutesMeasured = Math.round((activity ? Math.max(0, nowMs - idleSince) : idleSince) / 60000);
    if ((activity ? nowMs - idleSince : idleSince) >= Number(t.idleMinutes ?? 0) * 60000) reasons.push('idle');
  }
  if (reasons.length === 0) return stop('thresholds-not-reached');
  return { run: true, reason: reasons[0], reasons, detail };
}
