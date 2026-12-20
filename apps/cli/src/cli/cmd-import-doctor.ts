import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BUILTIN_PROVIDERS } from '@goodvibes/driver-native';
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
  CLI_VERSION,
  emitUsageError,
  formatCliHelpText,
  generateShellCompletion,
  type ParsedCliArgs,
} from '../cli-args.ts';
import { readLiveDiscovery } from '../cli-daemon-bootstrap.ts';
import { handleDoctorCommand } from '../cli-management-commands.ts';
import { handleServiceSubcommand } from '../subcommands.ts';
import { stripAllAnsi } from '../tui/ansi-sanitize.ts';
import type { CliRunOptions } from './cmd-mcp.ts';

export type PreDispatchResult =
  | { readonly kind: 'exit'; readonly exitCode: number }
  | { readonly kind: 'continue'; readonly parsed: ParsedCliArgs };

/**
 * Handle early flag validation and non-daemon commands (`version`, `help`, `completion`, `service`, `open`).
 */
export async function handleEarlyCliCommands(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<PreDispatchResult> {
  let parsed = input.parsed;
  const { options, cwd, out, errOut } = input;

  if (parsed.command === 'version') {
    out(`goodvibes ${CLI_VERSION}\n`);
    return { kind: 'exit', exitCode: 0 };
  }

  if (parsed.command === 'help') {
    out(formatCliHelpText(parsed));
    return { kind: 'exit', exitCode: 0 };
  }

  // Reject --port / --hostname outside server-hosting commands (`daemon`, `web`, `relay`) and offline
  // intake inspection (`--intake-status`, `--intake-cancel`) BEFORE early-return subcommands so
  // callers never see invalid flags silently ignored.
  const allowsPortOrHostFlag =
    parsed.command === 'daemon'
    || parsed.command === 'web'
    || parsed.command === 'relay'
    || (parsed.command === 'run' && Boolean(parsed.intakeStatus || parsed.intakeCancel));
  if ((parsed.port !== undefined || parsed.hostname !== undefined) && !allowsPortOrHostFlag) {
    return {
      kind: 'exit',
      exitCode: emitUsageError(
        '--port and --hostname are only valid with `goodvibes daemon`, `goodvibes web`, `goodvibes relay`, or offline `--intake-status`/`--intake-cancel`.',
        parsed.output,
        out,
        errOut,
      ),
    };
  }

  // Reject `-c / --config` overrides on subcommands that do not execute a session (prevents silent no-op).
  const isSessionCommand =
    parsed.command === 'tui'
    || parsed.command === 'run'
    || parsed.command === 'acp'
    || (parsed.command === 'sessions' && parsed.subArgs[0] === 'resume');
  if ((parsed.configOverrides?.length ?? 0) > 0 && !isSessionCommand) {
    return {
      kind: 'exit',
      exitCode: emitUsageError(
        `-c / --config is not supported for \`goodvibes ${parsed.command}\` (only interactive TUI, \`run\`, and \`acp\`).`,
        parsed.output,
        out,
        errOut,
      ),
    };
  }

  if (parsed.command === 'completion') {
    const shell = (parsed.subArgs[0] ?? 'bash').toLowerCase();
    if (shell !== 'bash' && shell !== 'zsh' && shell !== 'fish') {
      return {
        kind: 'exit',
        exitCode: emitUsageError(`Unsupported completion shell "${shell}" (expected bash, zsh, or fish)`, parsed.output, out, errOut),
      };
    }
    out(generateShellCompletion(shell));
    return { kind: 'exit', exitCode: 0 };
  }

  if (parsed.command === 'service') {
    const exitCode = await handleServiceSubcommand(parsed.subArgs, cwd, out, errOut, {
      yes: parsed.yes,
      isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      stdin: options.stdin,
      output: parsed.output,
    });
    return { kind: 'exit', exitCode };
  }

  if (parsed.command === 'open') {
    const target = parsed.subArgs[0]?.trim() ?? '';
    const route = target.replace(/^goodvibes:\/\//i, '').replace(/^\/+/, '');
    const allowedTop = new Set(['chat', 'work', 'library', 'personal', 'places', 'settings']);
    const sessionMatch = /^session\/([A-Za-z0-9_-]{1,80})$/.exec(route);
    const isValidRoute = target.toLowerCase().startsWith('goodvibes://') && (
      route === ''
      || allowedTop.has(route)
      || Boolean(sessionMatch)
    );
    if (!isValidRoute) {
      return {
        kind: 'exit',
        exitCode: emitUsageError('Usage: goodvibes open goodvibes://<chat|work|library|personal|places|settings|session/<id>>', parsed.output, out, errOut),
      };
    }
    const isInteractive = (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)) && parsed.output === 'text';
    if (isInteractive) {
      parsed = {
        ...parsed,
        command: 'tui',
        prompt: undefined,
        ...(sessionMatch ? { resumeSessionId: sessionMatch[1]! } : {}),
        agentPane: parsed.agentPane || route === 'work' || route === 'places',
      };
    } else {
      out(`GoodVibes deep link target: #/${route || 'chat'}\n`);
      return { kind: 'exit', exitCode: 0 };
    }
  }

  return { kind: 'continue', parsed };
}

/**
 * Handle offline `import-v3`, standalone `providers`, `doctor`, offline `fleet`/`ps`,
 * and `support-bundle inspect/import`. Returns an exit code when handled, or `null` otherwise.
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
            throw new Error(`Refused import-v3 --source "${resolvedSource}": cannot import active v4 / GOODVIBES_HOME data directory`);
          }
        }
        for (const h of [homeResolved, homeReal]) {
          const relFromHome = relative(h, norm);
          if (relFromHome && !relFromHome.startsWith('..') && !isAbsolute(relFromHome)) {
            const parts = relFromHome.split(/[\\/]/);
            if (parts[0] === '.goodvibes') {
              const secondSeg = (parts[1] ?? '').toLowerCase();
              if (secondSeg === 'next' || (/^v\d+$/.test(secondSeg) && secondSeg !== 'v3')) {
                throw new Error(`Refused import-v3 --source "${resolvedSource}": cannot target versioned ~/.goodvibes/${secondSeg} directory`);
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
        ? `Cannot run import-v3 while GoodVibes daemon owns "${dataDir}": ${err.message}`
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
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      const providers = BUILTIN_PROVIDERS.map((p) => ({
        id: p.id,
        displayName: p.displayName,
        configured: Boolean((p.apiKeyEnv && process.env[p.apiKeyEnv]) || (p.altApiKeyEnv && process.env[p.altApiKeyEnv])),
        defaultModels: p.defaultModels,
      }));
      out(`${JSON.stringify({ providers }, null, 2)}\n`);
      return 0;
    }
    for (const p of BUILTIN_PROVIDERS) {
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
    const live = await readLiveDiscovery(dataDir);
    if (!live) {
      if (parsed.output === 'json') out(`${JSON.stringify({ daemonRunning: false, nodes: [] }, null, 2)}\n`);
      else if (!parsed.quiet) out('Daemon is not running (0 active fleet nodes).\n');
      return 0;
    }
  }

  if (parsed.command === 'support-bundle' && (parsed.subArgs[0] === 'inspect' || parsed.subArgs[0] === 'import')) {
    if (!parsed.subArgs[1]) {
      return emitUsageError(`Usage: goodvibes support-bundle ${parsed.subArgs[0]} <file>`, parsed.output, out, errOut);
    }
    try {
      const raw = readFileSync(resolve(cwd, parsed.subArgs[1]), 'utf8');
      const parsedBundle = JSON.parse(raw) as unknown;
      if (!parsedBundle || typeof parsedBundle !== 'object' || Array.isArray(parsedBundle)) {
        return emitUsageError('Support bundle file must contain a JSON object', parsed.output, out, errOut);
      }
      const rec = parsedBundle as Record<string, unknown>;
      const summary = {
        action: parsed.subArgs[0],
        file: parsed.subArgs[1],
        keys: Object.keys(rec),
        version: rec['version'] ?? null,
        validated: true,
      };
      out(`${JSON.stringify(summary, null, 2)}\n`);
      return 0;
    } catch (err) {
      return emitUsageError(`Failed to ${parsed.subArgs[0]} support bundle: ${err instanceof Error ? err.message : String(err)}`, parsed.output, out, errOut);
    }
  }

  return null;
}
