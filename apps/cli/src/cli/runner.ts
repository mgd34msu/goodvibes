import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Closing } from '../shutdown-sequence.ts';
import { stripAllAnsi } from '../tui/ansi-sanitize.ts';
import { takeKeyboard } from '../tui/key-input-buffer.ts';
import {
  CLI_VERSION,
  emitUsageError,
  generateShellCompletion,
  parseCliArgs,
  resolveGoodVibesV4HomeFast,
  type ParsedCliArgs,
} from './args-parse.ts';
import type { CliRunOptions } from './cmd-mcp.ts';
import type { ReadyOnHost } from './default-host.ts';

/** What the web app shows first at the same link. */
const SCREEN_OF_ROUTE: ReadonlyMap<string, ParsedCliArgs['screen']> = new Map([
  ['settings', 'settings'],
  ['library', 'memory'],
  ['personal', 'calendar'],
  ['places', 'mcp'],
  ['plugins', 'plugins'],
  ['assistant', 'assistant-list'],
  ['profile', 'profile'],
]);

async function handleEarlyCliCommandsLazy(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly dataDir: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<{ readonly kind: 'exit'; readonly exitCode: number } | { readonly kind: 'continue'; readonly parsed: ParsedCliArgs }> {
  let parsed = input.parsed;
  const { options, cwd, dataDir, out, errOut } = input;

  if (parsed.command === 'version') {
    out(`goodvibes ${CLI_VERSION}\n`);
    return { kind: 'exit', exitCode: 0 };
  }

  if (parsed.command === 'help') {
    const { formatCliHelpText } = await import('./help-texts.ts');
    out(formatCliHelpText(parsed));
    return { kind: 'exit', exitCode: 0 };
  }

  const allowsPortOrHostFlag =
    parsed.command === 'daemon'
    || parsed.command === 'web'
    || parsed.command === 'relay'
    || (parsed.command === 'run' && Boolean(parsed.intakeStatus || parsed.intakeCancel));
  if ((parsed.port !== undefined || parsed.hostname !== undefined) && !allowsPortOrHostFlag) {
    return {
      kind: 'exit',
      exitCode: emitUsageError(
        '--port and --hostname go only with `goodvibes serve`, `goodvibes web` and `goodvibes relay serve`, and with `goodvibes run` for --intake-status and --intake-cancel.',
        parsed.output,
        out,
        errOut,
      ),
    };
  }

  const isSessionCommand =
    parsed.command === 'tui'
    || parsed.command === 'run'
    || parsed.command === 'acp'
    || (parsed.command === 'sessions' && parsed.subArgs[0] === 'resume');
  if ((parsed.configOverrides?.length ?? 0) > 0 && !isSessionCommand) {
    return {
      kind: 'exit',
      exitCode: emitUsageError(
        `-c and --config go only with the terminal app, \`goodvibes run\` and \`goodvibes acp\`, not with \`goodvibes ${parsed.command}\`.`,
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

  if (parsed.command === 'db') {
    const { runDbCommand } = await import('../cli-db-commands.ts');
    const exitCode = await runDbCommand(parsed.subArgs, {
      cwd,
      dataDir,
      output: parsed.output,
      out,
      errOut,
    });
    return { kind: 'exit', exitCode };
  }

  if (parsed.command === 'backup') {
    const { runBackupCommand } = await import('../cli-backup-commands.ts');
    const exitCode = await runBackupCommand(parsed.subArgs, {
      cwd,
      dataDir,
      output: parsed.output,
      out,
      errOut,
      isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      stdin: options.stdin,
      stdinText: options.stdinText,
    });
    return { kind: 'exit', exitCode };
  }

  // The service may wait for just that.
  if (parsed.command === 'secrets' && parsed.subArgs[0] === 'reset') {
    const [{ resetSecrets }, { confirmDestructiveCliAction }] = await Promise.all([import('../secrets-reset.ts'), import('../subcommands.ts')]);
    const exitCode = await resetSecrets({
      dataDir,
      output: parsed.output,
      out,
      errOut,
      confirm: (prompt) => confirmDestructiveCliAction({
        yes: parsed.yes,
        isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
        output: parsed.output,
        stdin: options.stdin,
        out,
        errOut,
        prompt,
      }),
    });
    return { kind: 'exit', exitCode };
  }

  if (parsed.command === 'service' && parsed.subArgs[0]?.toLowerCase() === 'refresh') {
    const { refreshService } = await import('../service-refresh.ts');
    return { kind: 'exit', exitCode: await refreshService(dataDir, (text) => out(`${text}\n`)) };
  }

  if (parsed.command === 'service') {
    const { handleServiceSubcommand } = await import('../subcommands.ts');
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
    const sessionMatch = /^session\/([A-Za-z0-9_-]{1,80})$/.exec(route);
    const isValidRoute = target.toLowerCase().startsWith('goodvibes://') && (
      route === ''
      || route === 'chat'
      || route === 'work'
      || SCREEN_OF_ROUTE.has(route)
      || Boolean(sessionMatch)
    );
    if (!isValidRoute) {
      return {
        kind: 'exit',
        exitCode: emitUsageError('Usage: goodvibes open goodvibes://<chat|work|library|personal|places|plugins|assistant|profile|settings|session/<id>>', parsed.output, out, errOut),
      };
    }
    const isInteractive = (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY)) && parsed.output === 'text';
    if (isInteractive) {
      parsed = {
        ...parsed,
        command: 'tui',
        prompt: undefined,
        ...(sessionMatch ? { resumeSessionId: sessionMatch[1]! } : {}),
        agentPane: parsed.agentPane || route === 'work',
        screen: SCREEN_OF_ROUTE.get(route),
      };
    } else {
      out(`The link leads to #/${route || 'chat'}. Run in a terminal, this command opens it.\n`);
      return { kind: 'exit', exitCode: 0 };
    }
  }

  return { kind: 'continue', parsed };
}

/**
 * Unified GoodVibes v4 CLI entry point (`goodvibes` + `goodvibes-agent` alias).
 * Uses static-literal dynamic imports AFTER `parseCliArgs` so fast commands (`--version`,
 * `--help`, `completion`, usage errors) never load `@goodvibes/daemon`, `@goodvibes/import-v3`,
 * or interactive TUI modules.
 */
export async function runCli(options: CliRunOptions): Promise<number> {
  const out = options.stdout ?? ((s: string) => { process.stdout.write(s); });
  const errOut = options.stderr ?? ((s: string) => { process.stderr.write(s); });
  const dataDir = options.standaloneDaemonOptions?.dataDir ?? resolveGoodVibesV4HomeFast();
  let parsed = parseCliArgs(options.argv, options.openAgentPaneByDefault ?? false, dataDir);

  if (parsed.parseError) {
    return emitUsageError(parsed.parseError, parsed.output, out, errOut);
  }
  // Only a reply comes in pieces. Everything else is one answer.
  if (parsed.output === 'stream-json' && parsed.command !== 'run') parsed = { ...parsed, output: 'json' };

  if (parsed.command === 'daemon' && !parsed.standalone && !options.standaloneDaemonOptions) {
    const { waitBehindAnother } = await import('../../../daemon/src/supervisor-detection.ts');
    await waitBehindAnother(dataDir);
  }

  let { typedAhead } = options;
  let closing: Closing | undefined;
  /** For the chat that opens. What is typed from now on is for it. */
  const takeTyping = async (): Promise<void> => {
    if (options.isTty === false || options.stdin || options.stdout) return;
    if (parsed.accessible || process.env['TERM'] === 'dumb') (await import('./plain-line-input.ts')).takeLongLines();
    else typedAhead ??= takeKeyboard();
  };
  try {
    const cwd = resolve(parsed.cwd ?? options.cwd ?? process.cwd());
    if (parsed.cwd !== undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      return emitUsageError(`Folder not found: ${cwd}`, parsed.output, out, errOut);
    }

    const earlyResult = await handleEarlyCliCommandsLazy({ parsed, options, cwd, dataDir, out, errOut });
    if (earlyResult.kind === 'exit') return earlyResult.exitCode;
    parsed = earlyResult.parsed;
    if (parsed.command === 'tui') {
      await takeTyping();
    } else {
      typedAhead?.giveBack();
      typedAhead = undefined;
    }

    const { isHomeReplacementReady } = await import('@goodvibes/sandbox');
    if (isHomeReplacementReady(dataDir)) {
      // A backup import was cut off: claiming the home folder finishes it. When someone else has claimed it, they do.
      const { acquireHomeSingleWriterLock, HomeLockBusyError } = await import('@goodvibes/kernel');
      try {
        acquireHomeSingleWriterLock(dataDir).release();
      } catch (err) {
        if (!(err instanceof HomeLockBusyError)) throw err;
      }
    }

    if (parsed.command === 'plugin' || parsed.command === 'mcp') {
      const { handlePreDaemonMcpAndPluginCommand } = await import('./cmd-mcp.ts');
      const preMcpExit = await handlePreDaemonMcpAndPluginCommand({ parsed, options, cwd, dataDir, out, errOut });
      if (preMcpExit !== null) return preMcpExit;
    }

    // Non-TTY refusal for interactive TUI BEFORE starting any daemon (requires BOTH stdin and stdout TTY)
    if (parsed.command === 'tui') {
      const tty = options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
      if (!tty) {
        return emitUsageError(
          'The terminal app needs a terminal to read from and to write to. For a script: goodvibes run "<message>"',
          parsed.output,
          out,
          errOut,
        );
      }
    }

    const { prepareHeadlessIntakeAndPrompt } = await import('../cli-headless.ts');
    const intakePrep = await prepareHeadlessIntakeAndPrompt({
      parsed,
      cwd,
      dataDir,
      stdinText: options.stdinText,
      out,
      errOut,
    });
    if (intakePrep.kind === 'exit') return intakePrep.exitCode;
    parsed = intakePrep.parsed;

    if (
      parsed.command === 'import-v3'
      || parsed.command === 'providers'
      || parsed.command === 'doctor'
      || parsed.command === 'fleet'
      || parsed.command === 'support-bundle'
    ) {
      const { handleOfflineImportAndDoctorCommands } = await import('./cmd-import-doctor.ts');
      const offlineExit = await handleOfflineImportAndDoctorCommands({ parsed, options, cwd, dataDir, out, errOut });
      if (offlineExit !== null) return offlineExit;
    }

    const startsService = (parsed.command === 'daemon' || parsed.command === 'web')
      && !parsed.subArgs[0] && !parsed.standalone && !options.standaloneDaemonOptions;
    // What follows loads the service, and that can already fail.
    const start = startsService ? await (await import('../../../daemon/src/service-start.ts')).beginServiceStart(dataDir) : undefined;
    const {
      cleanupCliDaemonSession,
      connectCliDaemonSession,
      createDaemonSessionLifecycleState,
      handleDaemonRelayAndGuards,
    } = await import('./cmd-daemon-relay.ts');

    const daemonRelayExit = await handleDaemonRelayAndGuards({ parsed, options, cwd, dataDir, start, out, errOut });
    if (daemonRelayExit !== null) return daemonRelayExit;

    const lifecycle = createDaemonSessionLifecycleState();
    const defaultHost = parsed.command === 'tui' ? (await import('./default-host.ts')).callDefaultHost({ parsed, options, dataDir }) : undefined;
    let onHost: ReadyOnHost | undefined;

    try {
      const { wsUrl, token, switchableClient, activeClient, snapshot } = await connectCliDaemonSession({
        parsed,
        options,
        dataDir,
        lifecycle,
        errOut,
      });

      if (parsed.command === 'mcp') {
        const { handleConnectedMcpCommand } = await import('./cmd-mcp.ts');
        return await handleConnectedMcpCommand({
          parsed,
          options,
          cwd,
          dataDir,
          client: activeClient,
          wsUrl,
          out,
          errOut,
        });
      }

      const { handleDaemonManagementCommand } = await import('../cli-management-commands.ts');
      const mgmtResult = await handleDaemonManagementCommand({
        parsed,
        cwd,
        dataDir,
        wsUrl,
        client: activeClient,
        snapshot,
        isTty: options.isTty,
        stdin: options.stdin,
        stdinText: options.stdinText,
        out,
        errOut,
      });
      if (mgmtResult.kind === 'handled') return mgmtResult.exitCode;
      if (mgmtResult.kind === 'resume-tui') {
        parsed = { ...parsed, command: 'tui', resumeSessionId: mgmtResult.resumeSessionId, prompt: undefined };
        await takeTyping();
      }

      // Extended subcommands (`setup`, `auth`, `ps`/`fleet`, `memory`, `knowledge`, `skills`, `hooks`, `schedules`, `workflows`, `channels`, `tailscale`, `ssh`, `cluster`, `browser`, `ci`)
      const { handleExtendedSubcommand } = await import('../subcommands.ts');
      const extCode = await handleExtendedSubcommand({
        command: parsed.command,
        subArgs: parsed.subArgs,
        showAll: parsed.showAll,
        wide: parsed.wide,
        flat: parsed.flat,
        quiet: parsed.quiet,
        watch: parsed.watch,
        sortBy: parsed.sortBy,
        timeoutMs: parsed.timeoutMs,
        readStdin: parsed.readStdin,
        yes: parsed.yes,
        stdin: options.stdin,
        stdinText: options.stdinText,
        isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
        isReadByPerson: options.isTty ?? (options.stdout === undefined && process.stdout.isTTY),
        accessible: parsed.accessible,
        noColor: parsed.noColor,
        pickerImpl: options.pickerImpl,
        output: parsed.output,
        cwd,
        client: activeClient,
        out,
        errOut,
        streams: options.stdout || options.stderr ? undefined : [process.stdout, process.stderr],
      });
      if (extCode !== null) return extCode;

      const { prepareSessionAndMaybeRunHeadless } = await import('./cmd-run.ts');
      const { TypedLines } = await import('./readline-paste.ts');
      const typedLines = typedAhead ? undefined : new TypedLines(options.stdin ?? process.stdin);
      const start = { parsed, options, cwd, dataDir, intakePrep, typedAhead, typedLines, out, errOut };
      const there = await defaultHost?.startThere({ ...start, wsUrl, snapshot });
      if (there?.kind === 'interactive') onHost = there;
      const ready = there ?? await prepareSessionAndMaybeRunHeadless({ ...start, wsUrl, activeClient, snapshot, lifecycle });
      if (ready.kind === 'exit') return ready.exitCode;

      const { runInteractiveCliSession } = await import('./cmd-interactive.ts');
      const { Closing } = await import('../shutdown-sequence.ts');
      closing = new Closing(errOut);
      return await runInteractiveCliSession({
        options,
        parsed: onHost?.parsed ?? parsed,
        cwd,
        dataDir,
        wsUrl,
        token,
        switchableClient,
        activeClient,
        snapshot: onHost?.opened.snapshot ?? snapshot,
        lifecycle,
        startOn: onHost?.opened,
        project: ready.project,
        session: ready.session,
        isNewChat: ready.isNewChat,
        activeAutonomyLevel: ready.activeAutonomyLevel,
        activeModeOverride: ready.activeModeOverride,
        startNote: ready.startNote,
        typedAhead,
        typedLines,
        followDefaultHost: defaultHost && !onHost
          ? (window) => defaultHost.follow(start, {
              ...window,
              goOnThere: (chat, said) => {
                onHost = chat;
                window.goOnThere(chat, said);
              },
            })
          : undefined,
        closing,
        out,
        errOut,
      });
    } finally {
      await defaultHost?.stop();
      if (onHost) await cleanupCliDaemonSession(onHost.lifecycle, errOut);
      await cleanupCliDaemonSession(lifecycle, errOut);
    }
  } catch (err) {
    typedAhead?.giveBack();
    const rawMsg = err instanceof Error ? err.message : String(err);
    const { redactLocalText } = await import('@goodvibes/redaction');
    const msg = redactLocalText(rawMsg);
    if (parsed.output === 'json' || parsed.output === 'stream-json') {
      out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
    } else {
      const wasStopped = err instanceof Error && (err.name === 'StoppedCallError' || err.name === 'StoppedWaitingError');
      errOut(`${wasStopped ? '' : 'Error: '}${stripAllAnsi(msg)}\n`);
    }
    return 1;
  } finally {
    closing?.end();
  }
}
