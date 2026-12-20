import { resolve } from 'node:path';
import {
  HomeLockBusyError,
  HomeLockUnavailableError,
  salvageGoodVibesHomeDatabase,
  type SalvageDatabaseName,
  type SalvageReport,
} from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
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
    'goodvibes db <salvage> — Offline SQLite database recovery & maintenance',
    '',
    'Usage:',
    '  goodvibes db salvage [--db goodvibes|decisions] [--data-dir <dir>] [--allow-foreign-key-violations] [--json]',
    '',
    'Notes:',
    '  - Runs strictly offline without starting a daemon (refuses if a live daemon holds the writer lock).',
    '  - Preserves the original DB non-destructively as <db>.corrupt.<timestamp> before atomic swap.',
    '  - Quarantines process-bound outbox rows, settles stuck sessions/messages/approvals, and rebuilds FTS5.',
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

/**
 * Offline `goodvibes db` command handler (`WL-P4-C2-01`).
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

  if (subcommand !== 'salvage') {
    return emitUsageError(
      `Unknown \`goodvibes db\` subcommand "${argv[0]!}" (expected: salvage)`,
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
        `Unexpected positional argument "${raw}" for \`goodvibes db salvage\``,
        errorOutput,
        out,
        errOut,
      );
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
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
          `Unknown option "${flag}" for \`goodvibes db salvage\``,
          errorOutput,
          out,
          errOut,
        );
    }
  }

  try {
    const report = await salvageGoodVibesHomeDatabase(dataDir, {
      dbName,
      lockRetryMs: 0,
      ...(allowForeignKeyViolations ? { allowForeignKeyViolations: true } : {}),
      ...(opts?.now !== undefined ? { now: opts.now } : {}),
    });

    if (output === 'json' || output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: true, ...report }, null, 2)}\n`);
    } else {
      out(formatSalvageReportText(report));
    }
    return 0;
  } catch (err) {
    let rawMsg: string;
    if (err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError) {
      rawMsg = `Cannot salvage "${dbName}" in "${dataDir}" while a live GoodVibes daemon holds the single-writer lock. Stop the daemon first (e.g. \`goodvibes service stop\`), then retry. (${err.message})`;
    } else {
      rawMsg = err instanceof Error ? err.message : String(err);
    }
    const safeMsg = stripAllAnsi(redactLocalText(rawMsg));
    if (output === 'json' || output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: safeMsg })}\n`);
    } else {
      errOut(`Error: ${safeMsg}\n`);
    }
    return 1;
  }
}
