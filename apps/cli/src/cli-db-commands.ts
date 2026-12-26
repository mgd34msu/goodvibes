import { join, resolve } from 'node:path';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { BootRollbackCoordinator } from '@goodvibes/daemon';
import {
  acquireHomeSingleWriterLock,
  HomeLockBusyError,
  HomeLockUnavailableError,
  salvageGoodVibesHomeDatabase,
  type SalvageDatabaseName,
  type SalvageReport,
} from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { A_LATER_VERSION } from '../../daemon/src/boot-rollback.ts';
import { whatIsKept } from '../../daemon/src/kept-database.ts';
import { newerDataText, newerVersionIn } from '../../daemon/src/newer-data.ts';
import { emitUsageError, resolveGoodVibesV4HomeFast } from './cli/args-parse.ts';
import { sanitizeDisplayText, stripAllAnsi } from './tui/ansi-sanitize.ts';

export interface DbCommandOptions {
  readonly cwd?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly output?: 'text' | 'json' | 'stream-json' | undefined;
  readonly out?: ((s: string) => void) | undefined;
  readonly errOut?: ((s: string) => void) | undefined;
  readonly now?: number | undefined;
}

export function formatDbHelpText(): string {
  return [
    'goodvibes db <check|restore|salvage> — Offline SQLite database recovery & maintenance',
    '',
    'Usage:',
    '  goodvibes db check [--data-dir <dir>] [--json]',
    '      Say whether this version can read the data, or whether a newer one has used it.',
    '  goodvibes db restore [--data-dir <dir>] [--json]',
    '      Put the data back as it was before the update to this version, with what was done since, to install',
    '      the version before again. This works as long as the new version has not yet run without a failure.',
    '  goodvibes db salvage [--db goodvibes|decisions] [--data-dir <dir>] [--allow-foreign-key-violations] [--json]',
    '      Repair a damaged database.',
    '',
    'Notes:',
    '  - GoodVibes must not run during restore and salvage. To end it: goodvibes service stop',
    '  - Salvage preserves the original DB non-destructively as <db>.corrupt.<timestamp> before atomic swap.',
    '  - It quarantines process-bound outbox rows, settles stuck sessions/messages/approvals, and rebuilds FTS5.',
    '',
  ].join('\n');
}

function normalizeSalvageDbName(raw: string): SalvageDatabaseName | null {
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'goodvibes' || lowered === 'goodvibes.db') return 'goodvibes.db';
  if (lowered === 'decisions' || lowered === 'decisions.db') return 'decisions.db';
  return null;
}

function detectRequestedOutput(
  argv: readonly string[],
  fallback: 'text' | 'json' | 'stream-json',
): 'text' | 'json' | 'stream-json' {
  if (fallback !== 'text') return fallback;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === '--json' || tok === '--output=json' || tok === '-o=json') return 'json';
    if (tok === '--output=stream-json' || tok === '-o=stream-json') return 'stream-json';
    if ((tok === '--output' || tok === '-o') && i + 1 < argv.length) {
      const next = argv[i + 1]!.toLowerCase();
      if (next === 'json' || next === 'stream-json') return next;
    }
  }
  return fallback;
}

function formatSalvageReportText(report: SalvageReport): string {
  const lines: string[] = [
    `Database salvage complete (${sanitizeDisplayText(report.dbName)}):`,
    `  Database:           ${sanitizeDisplayText(report.dbPath)}`,
    `  Corrupt backup:     ${sanitizeDisplayText(report.corruptBackupPath)}`,
    `  Preserved sidecars: ${report.preservedSidecars.length > 0 ? report.preservedSidecars.map((p) => sanitizeDisplayText(p)).join(', ') : 'none'}`,
    `  Integrity check:    ${sanitizeDisplayText(report.integrityCheck)}`,
    `  Runtime epoch:      ${report.priorRuntimeEpoch} -> ${report.newRuntimeEpoch}`,
    `  Tables salvaged:    ${report.tables.length} (${report.totalRowsCopied} rows copied, ${report.totalRowsFailed} rows failed)`,
    `  Outbox:             ${report.outboxQuarantined} quarantined, ${report.outboxRequeued} requeued, ${report.outboxDropped} dropped`,
    `  Settled in-flight:  ${report.settledSessions} sessions, ${report.settledMessages} messages, ${report.settledApprovals} approvals`,
    `  Rebuilt FTS5:       ${report.rebuiltFtsTables.length > 0 ? report.rebuiltFtsTables.map((t) => sanitizeDisplayText(t)).join(', ') : 'none'}`,
    `  Foreign key issues: ${report.foreignKeyViolations}`,
  ];
  const nonEmptyTables = report.tables.filter((t) => t.rowsCopied > 0 || t.rowsFailed > 0);
  if (nonEmptyTables.length > 0) {
    lines.push('  Per-table counts:');
    for (const tbl of nonEmptyTables) {
      lines.push(`    - ${sanitizeDisplayText(tbl.table)}: ${tbl.rowsCopied} copied, ${tbl.rowsFailed} failed`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push('  Warnings:');
    for (const warning of report.warnings) {
      lines.push(`    - ${sanitizeDisplayText(warning)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** The data as the version before the update to this one left it, with what was done since. */
function putDataBack(dataDir: string, usedBy: string | undefined): { readonly to: string; readonly message: string } {
  // Only the version that has changed the data knows how it was.
  if (usedBy !== undefined) {
    const user = usedBy === A_LATER_VERSION ? 'A later version of GoodVibes' : `GoodVibes ${usedBy}`;
    throw new Error(`The data was not put back. ${user} has used it last, and only that version can put it back.`);
  }
  const lock = acquireHomeSingleWriterLock(dataDir, { retryMs: 0 });
  try {
    const rollback = new BootRollbackCoordinator({ dataDir, currentVersion: GOODVIBES_VERSION, dbPath: join(dataDir, 'goodvibes.db') });
    const done = rollback.putDataBack();
    if (!done) {
      throw new Error(`There is no copy of the data from before the update to GoodVibes ${GOODVIBES_VERSION}. It goes once that has run without a failure. Nothing was changed.`);
    }
    const { to, databases } = done;
    return { to, message: `GoodVibes ${to} can read the data again. ${whatIsKept(databases, to)}` };
  } finally {
    lock.release();
  }
}

/**
 * Offline `goodvibes db` command handler.
 * Dispatched before `bootstrapDaemonConnection()` so it never spawns a daemon or mutates a live WAL.
 */
export async function runDbCommand(
  argv: readonly string[],
  opts?: DbCommandOptions,
): Promise<number> {
  const cwd = resolve(opts?.cwd ?? process.cwd());
  const out = opts?.out ?? ((s: string) => { process.stdout.write(s); });
  const errOut = opts?.errOut ?? ((s: string) => { process.stderr.write(s); });
  let output: 'text' | 'json' | 'stream-json' = opts?.output ?? 'text';
  const errorOutput = detectRequestedOutput(argv, output);

  const subcommand = argv[0]?.trim().toLowerCase();
  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    out(formatDbHelpText());
    return 0;
  }

  if (subcommand !== 'salvage' && subcommand !== 'check' && subcommand !== 'restore') {
    return emitUsageError(
      `Unknown \`goodvibes db\` subcommand "${argv[0]!}" (expected: check, restore or salvage)`,
      errorOutput,
      out,
      errOut,
    );
  }

  let dbName: SalvageDatabaseName = 'goodvibes.db';
  let dataDir = resolve(opts?.dataDir ?? resolveGoodVibesV4HomeFast());
  let allowForeignKeyViolations = false;

  for (let i = 1; i < argv.length; i += 1) {
    const raw = argv[i]!;
    if (raw === '--help' || raw === '-h') {
      out(formatDbHelpText());
      return 0;
    }
    if (!raw.startsWith('-')) {
      return emitUsageError(
        `Unexpected positional argument "${raw}" for \`goodvibes db ${subcommand}\``,
        errorOutput,
        out,
        errOut,
      );
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    if (subcommand !== 'salvage' && (flag === '--db' || flag === '--allow-foreign-key-violations')) {
      return emitUsageError(`Unknown option "${flag}" for \`goodvibes db ${subcommand}\``, errorOutput, out, errOut);
    }
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;
    const assertNoVal = (): string | null => (
      inlineVal !== undefined ? `Flag "${flag}" does not accept a value` : null
    );
    const takeVal = (): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } => {
      if (inlineVal !== undefined) {
        if (inlineVal.length === 0) return { ok: false, error: `Flag "${flag}" requires a non-empty value` };
        return { ok: true, value: inlineVal };
      }
      const next = argv[++i];
      if (next === undefined || next.length === 0 || next.startsWith('-')) {
        return { ok: false, error: `Flag "${flag}" requires a value` };
      }
      return { ok: true, value: next };
    };

    switch (flag) {
      case '--db': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        const normalized = normalizeSalvageDbName(res.value);
        if (!normalized) {
          return emitUsageError(
            `Invalid --db "${res.value}" (expected goodvibes or decisions)`,
            errorOutput,
            out,
            errOut,
          );
        }
        dbName = normalized;
        break;
      }
      case '--data-dir': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        dataDir = resolve(cwd, res.value);
        break;
      }
      case '--allow-foreign-key-violations': {
        const err = assertNoVal();
        if (err) return emitUsageError(err, errorOutput, out, errOut);
        allowForeignKeyViolations = true;
        break;
      }
      case '--json': {
        const err = assertNoVal();
        if (err) return emitUsageError(err, errorOutput, out, errOut);
        output = 'json';
        break;
      }
      case '--output':
      case '-o': {
        const res = takeVal();
        if (!res.ok) return emitUsageError(res.error, errorOutput, out, errOut);
        if (res.value !== 'text' && res.value !== 'json' && res.value !== 'stream-json') {
          return emitUsageError(`Invalid --output "${res.value}" (expected text, json, or stream-json)`, errorOutput, out, errOut);
        }
        output = res.value;
        break;
      }
      default:
        return emitUsageError(
          `Unknown option "${flag}" for \`goodvibes db ${subcommand}\``,
          errorOutput,
          out,
          errOut,
        );
    }
  }

  const isJson = output === 'json' || output === 'stream-json';
  if (subcommand === 'check') {
    const usedBy = newerVersionIn(dataDir);
    // `scripts/install.sh` reads `usedBy`.
    if (isJson) out(`${JSON.stringify({ schemaVersion: 1, ok: usedBy === undefined, usedBy })}\n`);
    else out(usedBy === undefined ? `GoodVibes ${GOODVIBES_VERSION} can read the data in ${dataDir}.\n` : `${newerDataText(usedBy).join('\n')}\n`);
    return usedBy === undefined ? 0 : 1;
  }

  try {
    const isMain = dbName === 'goodvibes.db';
    const usedBy = isMain ? newerVersionIn(dataDir) : undefined;
    if (subcommand === 'restore') {
      const { to, message } = putDataBack(dataDir, usedBy);
      out(isJson ? `${JSON.stringify({ schemaVersion: 1, ok: true, to, message })}\n` : `${message}\n`);
      return 0;
    }
    if (usedBy !== undefined) throw new Error(`${dbName} was not repaired. ${newerDataText(usedBy).join(' ')}`);
    const report = await salvageGoodVibesHomeDatabase(dataDir, {
      dbName,
      lockRetryMs: 0,
      ...(allowForeignKeyViolations ? { allowForeignKeyViolations: true } : {}),
      ...(opts?.now !== undefined ? { now: opts.now } : {}),
    });

    if (isJson) {
      out(`${JSON.stringify({ schemaVersion: 1, ok: true, ...report }, null, 2)}\n`);
    } else {
      out(formatSalvageReportText(report));
    }
    return 0;
  } catch (err) {
    let rawMsg: string;
    if (err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError) {
      rawMsg = `${subcommand === 'restore' ? 'The data was not put back' : `${dbName} was not repaired`}. ${err.message}`;
    } else {
      rawMsg = err instanceof Error ? err.message : String(err);
    }
    const safeMsg = stripAllAnsi(redactLocalText(rawMsg));
    if (isJson) {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: safeMsg })}\n`);
    } else {
      errOut(`Error: ${safeMsg}\n`);
    }
    return 1;
  }
}
