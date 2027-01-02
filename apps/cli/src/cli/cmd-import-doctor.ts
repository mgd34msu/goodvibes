import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BUILTIN_PROVIDERS, ModelCatalogService } from '@goodvibes/driver-native';
import { archiveLegacyV3ToSubdir, importFromV3 } from '@goodvibes/import-v3';
import {
  acquireHomeSingleWriterLock,
  EventSink,
  HomeLockBusyError,
  HomeLockUnavailableError,
  type HeldHomeLock,
} from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import {
  emitUsageError,
  SUPPORT_BUNDLE_USAGE,
  type ParsedCliArgs,
} from '../cli-args.ts';
import { runningService } from '../cli-daemon-bootstrap.ts';
import { handleDoctorCommand } from '../cli-management-commands.ts';
import { stripAllAnsi } from '../tui/ansi-sanitize.ts';
import type { CliRunOptions } from './cmd-mcp.ts';

/** Whether a file is what `support-bundle export` writes: by its version, its time and the use of the last day and week. */
function isSupportReport(value: unknown): value is { readonly version: string } {
  if (value === null || typeof value !== 'object') return false;
  const { version, generatedAt, usage24h, usage7d } = value as Record<string, unknown>;
  return typeof version === 'string' && /^\d+\.\d+\.\d+/.test(version)
    && typeof generatedAt === 'string' && !Number.isNaN(Date.parse(generatedAt))
    && [usage24h, usage7d].every((usage) => usage !== null && typeof usage === 'object' && !Array.isArray(usage));
}

/**
 * Handle offline `import-v3`, standalone `providers`, `doctor`, offline `fleet`/`ps`,
 * and `support-bundle inspect`. Returns an exit code when handled, or `null` otherwise.
 */
export async function handleOfflineImportAndDoctorCommands(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly dataDir: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number | null> {
  const { parsed, options, cwd, dataDir, out, errOut } = input;

  if (parsed.command === 'import-v3') {
    const validateImportV3SourceDir = (rawSourceDir: string | undefined): string | undefined => {
      if (!rawSourceDir) return undefined;
      const resolvedSource = resolve(cwd, rawSourceDir);
      let realSource = resolvedSource;
      try { realSource = realpathSync(resolvedSource); } catch { /* may not exist yet */ }
      const homeResolved = resolve(homedir());
      let homeReal = homeResolved;
      try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
      const activeDataDirs = new Set<string>([resolve(dataDir)]);
      const envHome = process.env['GOODVIBES_HOME']?.trim();
      if (envHome) activeDataDirs.add(resolve(envHome));
      for (const d of [...activeDataDirs]) {
        try { activeDataDirs.add(realpathSync(d)); } catch { /* ignore */ }
      }
      const isEqualOrInside = (base: string, target: string): boolean => {
        const b = base.length > 1 ? base.replace(/[\\/]+$/, '') : base;
        const t = target.length > 1 ? target.replace(/[\\/]+$/, '') : target;
        return t === b || t.startsWith(`${b}${sep}`);
      };
      for (const candidate of [resolvedSource, realSource]) {
        const norm = candidate.length > 1 ? candidate.replace(/[\\/]+$/, '') : candidate;
        for (const activeDir of activeDataDirs) {
          if (isEqualOrInside(activeDir, norm)) {
            throw new Error(`Nothing was imported. "${resolvedSource}" holds the data of this GoodVibes, not that of version 3.`);
          }
        }
        for (const h of [homeResolved, homeReal]) {
          const relFromHome = relative(h, norm);
          if (relFromHome && !relFromHome.startsWith('..') && !isAbsolute(relFromHome)) {
            const parts = relFromHome.split(/[\\/]/);
            if (parts[0] === '.goodvibes') {
              const secondSeg = (parts[1] ?? '').toLowerCase();
              if (secondSeg === 'next' || (/^v\d+$/.test(secondSeg) && secondSeg !== 'v3')) {
                throw new Error(`Nothing was imported. ~/.goodvibes/${secondSeg} holds the data of another version, not that of version 3.`);
              }
            }
          }
        }
      }
      return resolvedSource;
    };
    let validatedSourceDir: string | undefined;
    try {
      validatedSourceDir = validateImportV3SourceDir(parsed.sourceDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return emitUsageError(msg, parsed.output, out, errOut);
    }
    let homeLock: HeldHomeLock;
    try {
      homeLock = acquireHomeSingleWriterLock(dataDir);
    } catch (err) {
      const msg = err instanceof HomeLockBusyError || err instanceof HomeLockUnavailableError
        ? `Nothing was imported. ${err.message}`
        : (err instanceof Error ? err.message : String(err));
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: redactLocalText(msg) })}\n`);
      } else {
        errOut(`Error: ${stripAllAnsi(redactLocalText(msg))}\n`);
      }
      return 1;
    }
    let sink: EventSink | null = null;
    try {
      sink = new EventSink(join(dataDir, 'goodvibes.db'));
      const report = importFromV3({ sourceDir: validatedSourceDir, sink });
      const archived = parsed.archiveV3
        ? archiveLegacyV3ToSubdir(validatedSourceDir ?? join(homedir(), '.goodvibes'), { activeDataDir: dataDir })
        : undefined;
      out(`${JSON.stringify(archived ? { ...report, archived } : report, null, 2)}\n`);
      return 0;
    } finally {
      sink?.close();
      homeLock.release();
    }
  }

  if (parsed.command === 'providers' && parsed.standalone && !options.standaloneDaemonOptions && parsed.subArgs.length === 0) {
    const catalog = new ModelCatalogService({ cacheDir: join(dataDir, 'cache'), listProviders: () => [], discoverProviderModels: async () => [] });
    const providers = BUILTIN_PROVIDERS.map((p) => {
      const configured = Boolean((p.apiKeyEnv && process.env[p.apiKeyEnv]) || (p.altApiKeyEnv && process.env[p.altApiKeyEnv]));
      return { id: p.id, displayName: p.displayName, configured, defaultModels: catalog.suggestedModels({ ...p, configured }) };
    });
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ providers }, null, 2)}\n`);
      return 0;
    }
    for (const p of providers) {
      out(`${p.id.padEnd(20)} ${p.displayName.padEnd(26)} ${p.defaultModels[0] ?? ''}\n`);
    }
    return 0;
  }

  if (parsed.command === 'doctor') {
    return handleDoctorCommand({ parsed, cwd, dataDir, out, errOut });
  }

  // `goodvibes ps` / `fleet` when listing stopped state MUST NOT spin up an embedded daemon
  if (
    parsed.command === 'fleet'
    && !parsed.standalone
    && !options.standaloneDaemonOptions
    && (parsed.subArgs[0] === undefined || parsed.subArgs[0] === 'list')
  ) {
    if (!await runningService(dataDir)) {
      if (parsed.output === 'json') out(`${JSON.stringify({ daemonRunning: false, nodes: [] }, null, 2)}\n`);
      else if (!parsed.quiet) out('The GoodVibes service is not running, so no agent is at work.\n');
      return 0;
    }
  }

  if (parsed.command === 'support-bundle') {
    const [action, file] = parsed.subArgs;
    if (action === undefined || action === 'export' || action === 'generate' || action === 'create') return null;
    if (action !== 'inspect' || !file) {
      return emitUsageError(`Usage: ${SUPPORT_BUNDLE_USAGE}`, parsed.output, out, errOut);
    }
    try {
      const report: unknown = JSON.parse(readFileSync(resolve(cwd, file), 'utf8'));
      if (!isSupportReport(report)) {
        return emitUsageError(`${file} is no report of GoodVibes.`, parsed.output, out, errOut);
      }
      const summary = { action, file, keys: Object.keys(report), version: report.version, validated: true };
      out(`${JSON.stringify(summary, null, 2)}\n`);
      return 0;
    } catch (err) {
      return emitUsageError(`The report ${file} could not be read: ${err instanceof Error ? err.message : String(err)}`, parsed.output, out, errOut);
    }
  }

  return null;
}
