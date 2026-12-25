#!/usr/bin/env node
/**
 * Human-facing v0.2 -> v0.3 migration utility.
 *
 *   node scripts/migrate.mjs status  --root <vault>
 *   node scripts/migrate.mjs dry-run --root <vault>
 *   node scripts/migrate.mjs apply   --root <vault>
 *   node scripts/migrate.mjs rollback --root <vault> [--backup <migration-dir-or-abs-path>]
 *
 * The plugin auto-applies the same migration on first load; this CLI exists
 * for preflight, explicit runs, and one-step rollback.
 */
import path from 'node:path';
import process from 'node:process';
import { findWorkspaceRoot, workspacePaths } from '../src/workspace.js';
import { ensureMigrated, migrateV2ToV3, migrationStatus, rollbackMigration } from '../src/migrate.js';

function valueAfter(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
const rawRoot = valueAfter(argv, '--root') || process.env.DSH_WORKSPACE_VAULT || '';
if (!rawRoot) {
  console.error(JSON.stringify({ ok: false, status: 'missing-root', error: '用法：node scripts/migrate.mjs <status|dry-run|apply|rollback> --root <vault>' }, null, 2));
  process.exit(2);
}
const root = findWorkspaceRoot(path.resolve(rawRoot));
if (!root) {
  console.error(JSON.stringify({ ok: false, status: 'invalid-root', error: '找不到 .dsh-workspace/config.json：' + path.resolve(rawRoot) }, null, 2));
  process.exit(2);
}
const paths = workspacePaths(root);
let out;
if (command === 'status') out = migrationStatus(paths);
else if (command === 'dry-run') out = migrateV2ToV3(paths, { dryRun: true });
else if (command === 'apply') out = ensureMigrated(paths);
else if (command === 'rollback') out = rollbackMigration(paths, { backupDir: valueAfter(argv, '--backup') });
else {
  console.error(JSON.stringify({ ok: false, status: 'unknown-command', error: '未知命令：' + command }, null, 2));
  process.exit(2);
}
console.log(JSON.stringify(out, null, 2));
process.exit(out?.ok === false ? 1 : 0);
