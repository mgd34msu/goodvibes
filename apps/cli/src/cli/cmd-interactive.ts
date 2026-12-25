import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { approvalChoices, approvedText, unofferedApprovalText, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  permissionModeToAutonomyLevel,
  type ApprovalScope,
  type AttachmentRecord,
  type AutonomyLevel,
  type PermissionMode,
  type ProgramCommands,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { runContained } from '@goodvibes/sandbox';
import {
  CLI_VERSION,
  emitUsageError,
  type ParsedCliArgs,
} from '../cli-args.ts';
import {
  createLiveSshPolicyEvaluator,
  createSshToolAuthorizer,
} from '../cli-daemon-bootstrap.ts';
import {
  CliMultiHostController,
  type createSwitchableGoodVibesClient,
} from '../cli-hosts.ts';
import {
  buildSlashCommandMap,
  createBuiltinSlashCommands,
  executeWriteQuit,
  type SlashCommandContext,
} from '../commands.ts';
import {
  installSshToolOverrides,
  parseSshTarget,
  SshToolShimClient,
} from '../ssh-remote.ts';
import {
  folderOfSession,
  folderOfSessionHere,
  inStartFolder,
  placeOfSession,
  projectToStartIn,
  type StartedIn,
} from '../session-folder.ts';
import { sanitizeDisplayText, stripAllAnsi, stripDangerousAnsi } from '../tui/ansi-sanitize.ts';
import { runFullScreenTuiSession } from '../tui/session-loop.ts';
import { getAllTuiThemes, resolveTuiTheme } from '../tui/themes.ts';
import { attachedFilesNotice, expandAtFileMentions, loadCliHistory } from '../tui-helpers.ts';
import { TerminalUsageMachines } from '../usage-machines.ts';
import type { DaemonSessionLifecycleState } from './cmd-daemon-relay.ts';
import {
  runInlineReplSession,
  type InteractiveMutableState,
} from './cmd-interactive-repl.ts';
import { tryInvokePluginSlashCommand, type CliRunOptions } from './cmd-mcp.ts';

export interface RunInteractiveCliSessionInput {
  readonly options: CliRunOptions;
  readonly parsed: ParsedCliArgs;
  readonly cwd: string;
  readonly dataDir: string;
  readonly wsUrl: string;
  readonly token: string | undefined;
  readonly switchableClient: ReturnType<typeof createSwitchableGoodVibesClient>;
  readonly activeClient: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
  readonly lifecycle: DaemonSessionLifecycleState;
  readonly project: StartedIn;
  readonly session: SessionRecord;
  readonly activeAutonomyLevel: AutonomyLevel | undefined;
  readonly activeModeOverride: PermissionMode | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}

let isReadyForClosedTerminal = false;

/**
 * When a terminal is closed, reading and writing fail and the hangup signal comes. A window ends in its own way then:
 * it keeps what was typed and puts back what it had set for this run. Neither of the two may end the process before that.
 */
function getReadyForClosedTerminal(): void {
  if (isReadyForClosedTerminal) return;
  isReadyForClosedTerminal = true;
  for (const stream of [process.stdin, process.stdout, process.stderr]) stream.on('error', () => {});
  process.on('SIGHUP', () => {});
}

export async function runInteractiveCliSession(input: RunInteractiveCliSessionInput): Promise<number> {
  const {
    options,
    parsed,
    cwd,
    dataDir,
    wsUrl,
    token,
    switchableClient,
    activeClient,
    snapshot,
    lifecycle,
    project,
    session,
    out,
    errOut,
  } = input;
  const embeddedDaemon = lifecycle.embeddedDaemon;

  const state: InteractiveMutableState = {
    startedIn: project,
    activeSessionId: session.id,
    activeAutonomyLevel: input.activeAutonomyLevel,
    activeModeOverride: input.activeModeOverride,
    agentPaneOpen: parsed.agentPane,
    themeId: 'goodvibes-dark',
    checkpointCounter: 0,
    activeConfirmDirectSshExec: null,
    pendingLineScopeConfirm: null,
  };

  // Over SSH, the project of a session only stands in for the one over there.
  const folderOf = (sessionId: string): string => (parsed.sshTarget ? cwd : folderOfSession(activeClient, sessionId, cwd));
  const folderHereOf = (sessionId: string): string => (parsed.sshTarget ? cwd : folderOfSessionHere(activeClient, sessionId, cwd));

  if (parsed.resumeSessionId || parsed.continueLast) {
    await activeClient.loadSessionDetail(state.activeSessionId).catch(() => {});
  }
  const hostController = new CliMultiHostController({
    client: switchableClient.getCurrent(),
    initialWsUrl: wsUrl,
    dataDir,
    token,
    renewAccess: lifecycle.renewAccess,
    onClientSwapped: (nextClient) => {
      switchableClient.swap(nextClient);
    },
  });
  const usageMachines = new TerminalUsageMachines(hostController);
  lifecycle.isStillOnBootstrapHost = () => hostController.isOnInitialHost();
  const switchInteractiveHost = async (
    target: string,
    onHostSwitched: (nextSid: string | undefined) => Promise<void> | void,
  ) => {
    if (parsed.sshTarget) {
      throw new Error('Refused switching hosts while --ssh is active: remote-only SSH tool overrides are bound to the local isolated daemon.');
    }
    const switched = await hostController.switchHost(target);
    let switchedSessionId: string | undefined;
    const peerSessions = switched.snapshot?.sessions ?? activeClient.getState().sessions;
    const stillExists = peerSessions.some((s) => s.id === state.activeSessionId);
    let nextSid: string | undefined = stillExists ? state.activeSessionId : undefined;
    if (!stillExists) {
      const peerProj = await projectToStartIn(activeClient, cwd).catch(() => null);
      if (peerProj?.id) {
        state.startedIn = peerProj;
      }
      const candidateSession = peerSessions[0]
        ?? (await activeClient.call<SessionRecord>('session.create', {
          ...inStartFolder(state.startedIn),
          title: 'Terminal session',
        }).catch(() => null));
      if (candidateSession?.id) {
        switchedSessionId = candidateSession.id;
        nextSid = candidateSession.id;
      }
    } else {
      const matchedPeerSession = peerSessions.find((s) => s.id === state.activeSessionId);
      if (matchedPeerSession?.projectId && matchedPeerSession.projectId !== state.startedIn.id) {
        state.startedIn = { id: matchedPeerSession.projectId, path: folderOfSession(activeClient, matchedPeerSession.id, cwd) };
      }
    }
    if (nextSid) {
      await activeClient.loadSessionDetail(nextSid).catch(() => {});
    }
    // Always reset host-bound prompt/command/session state on every host switch,
    // even when the peer happens to share the same session ID.
    await onHostSwitched(nextSid);
    return {
      ...switched,
      ...(switchedSessionId ? { switchedSessionId } : {}),
    };
  };
  const savedThemeSetting = await activeClient.call<{ value: unknown }>('settings.get', { key: 'display.theme' }).catch(() => ({ value: null }));
  const allThemeIds = [...getAllTuiThemes(dataDir).map((t) => t.id), 'system', 'auto'];
  if (parsed.theme && !allThemeIds.includes(parsed.theme)) {
    return emitUsageError(`Invalid --theme "${parsed.theme}" (expected one of: ${allThemeIds.join(', ')})`, parsed.output, out, errOut);
  }
  state.themeId = parsed.theme
    ?? (typeof savedThemeSetting.value === 'string' && allThemeIds.includes(savedThemeSetting.value) ? savedThemeSetting.value : 'goodvibes-dark');
  const getEffectiveTheme = (tid: string = state.themeId, probedMode?: 'light' | 'dark') =>
    resolveTuiTheme(tid, parsed.noColor ? { ...process.env, NO_COLOR: '1' } : process.env, dataDir, probedMode);
  const undoStack: string[] = [];
  const pendingShellContext: string[] = [];
  const commands = createBuiltinSlashCommands();
  const slashMap = buildSlashCommandMap(commands);
  const persistedHistory = loadCliHistory(dataDir);
  const prevSession = snapshot.sessions.find((s) => s.id !== state.activeSessionId);
  const liveToolsRes = await activeClient.call<{ tools: unknown[] }>('tools.list', {}).catch(() => null);
  const liveToolCount = Array.isArray(liveToolsRes?.tools) ? liveToolsRes.tools.length : 16;

  // Optional `--ssh [user@]host[:/path]` remote tool transport:
  // - Always overrides embedded daemon `ToolRegistry` (`read`, `write`, `edit`, `multi_edit`, `exec`, `glob`, `grep`)
  //   and unregisters local-only disk/shell tools (fail-closed: refuses to fall back to local tools!)
  // - Enforces persisted daemon PolicyGate & never-run rules, and NEVER bypasses `ask`-mode confirmation!
  // - Starts inside `try ... finally { await sshClient.close(); }` so startup failure never leaks an SSH process.
  let sshClient: SshToolShimClient | undefined;
  const evaluateSshPolicy = createLiveSshPolicyEvaluator(activeClient, {
    ...(options.standaloneDaemonOptions?.managedPolicy !== undefined
      ? { managedPolicy: options.standaloneDaemonOptions.managedPolicy }
      : {}),
    ...(options.standaloneDaemonOptions?.managedPolicyPath !== undefined
      ? { managedPolicyPath: options.standaloneDaemonOptions.managedPolicyPath }
      : {}),
  });
  let sshTargetDestination = '';
  const confirmDirectSshExec = async (summary: string): Promise<boolean> => {
    if (state.activeConfirmDirectSshExec) {
      return state.activeConfirmDirectSshExec(summary);
    }
    return false;
  };

  try {
  if (parsed.sshTarget) {
    if (!embeddedDaemon) {
      throw new Error(`Could not attach --ssh remote tool shim for "${parsed.sshTarget}": isolated daemon unavailable. Refusing to fall back to local tools.`);
    }
    const sshTargetParsed = parseSshTarget(parsed.sshTarget);
    sshTargetDestination = sshTargetParsed.destination;
    sshClient = new SshToolShimClient(
      sshTargetParsed,
      createSshToolAuthorizer({
        evaluateSshPolicy,
        getSessionId: () => state.activeSessionId,
        getMode: () => state.activeModeOverride ?? activeClient.getState().permissionMode,
        workspaceRoot: cwd,
        destination: sshTargetParsed.destination,
      }),
      {
        cwd,
        ...(options.sshSpawnImpl ? { spawnImpl: options.sshSpawnImpl } : {}),
      },
    );
    try {
      await sshClient.start();
      installSshToolOverrides(embeddedDaemon.tools, sshClient);
    } catch (err) {
      await sshClient.close().catch(() => {});
      sshClient = undefined;
      throw new Error(
        `Could not attach --ssh remote tool shim for "${parsed.sshTarget}": ${err instanceof Error ? err.message : String(err)}. Refusing to fall back to local tools.`,
      );
    }
  }

  const lineApprovalFirstSeenAt = new Map<string, number>();

  const executeSharedInteractiveLine = async (
    line: string,
    hooks: {
      readonly out: (s: string) => void;
      readonly errOut: (s: string) => void;
      readonly onSend?: ((content: string, messageId?: string) => void) | undefined;
      readonly getSessionId: () => string;
      readonly buildContext: () => SlashCommandContext;
      readonly getApprovalShownAt?: ((approvalId: string) => number | undefined) | undefined;
      readonly markApprovalShown?: ((approvalId: string, at: number) => void) | undefined;
      readonly onApprovalResolved?: ((approvalId: string) => void) | undefined;
      readonly getVisibleApprovalId?: (() => string | undefined) | undefined;
      /** Images pasted into this message. */
      readonly attachments?: readonly AttachmentRecord[] | undefined;
    },
  ): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const curSid = hooks.getSessionId();

    const pendingApproval = activeClient.getState().approvals.find((a) => a.sessionId === curSid);
    // A capital A is an answer only where the card offers always; otherwise it is text.
    if (pendingApproval && (trimmed === 'y' || trimmed === 'a' || trimmed === 'w' || trimmed === 'n'
      || (trimmed === 'A' && approvalChoices(pendingApproval).includes('always')))) {
      const now = Date.now();
      if (hooks.getVisibleApprovalId) {
        const visibleId = hooks.getVisibleApprovalId();
        if (visibleId !== pendingApproval.id) {
          hooks.out(
            `Approval ${sanitizeDisplayText(pendingApproval.id)} is not currently unobstructed on screen — close overlays or resize terminal to review before resolving.\n`,
          );
          return;
        }
      }
      let shownAt: number;
      if (hooks.getApprovalShownAt) {
        const recorded = hooks.getApprovalShownAt(pendingApproval.id);
        if (recorded === undefined) {
          shownAt = now;
          hooks.markApprovalShown?.(pendingApproval.id, shownAt);
        } else {
          shownAt = recorded;
        }
      } else {
        const seenAt = lineApprovalFirstSeenAt.get(pendingApproval.id);
        if (seenAt === undefined) {
          shownAt = now;
          lineApprovalFirstSeenAt.set(pendingApproval.id, shownAt);
        } else {
          shownAt = seenAt;
        }
      }
      if (shownAt <= 0 || now - shownAt < 600) {
        hooks.out(`Approval ${sanitizeDisplayText(pendingApproval.id)} just appeared — review and re-enter "${trimmed}" to confirm.\n`);
        return;
      }
      const wanted = trimmed === 'y' ? 'once' : trimmed === 'a' ? 'session' : trimmed === 'w' ? 'workspace' : trimmed === 'A' ? 'always' : undefined;
      if (wanted && !approvalChoices(pendingApproval).includes(wanted)) {
        hooks.out(`${unofferedApprovalText(pendingApproval, wanted)}\n`);
        return;
      }
      if (wanted && wanted !== 'once') {
        const targetScope = wanted;
        const lasting = targetScope === 'always' ? 'lasting' : `persistent ${targetScope}`;
        const curLineConfirm = state.pendingLineScopeConfirm;
        const sameArmed =
          curLineConfirm !== null
          && curLineConfirm.approvalId === pendingApproval.id
          && curLineConfirm.scope === targetScope
          && now <= curLineConfirm.expiresAt;
        if (!sameArmed) {
          state.pendingLineScopeConfirm = {
            approvalId: pendingApproval.id,
            scope: targetScope,
            armedAt: now,
            expiresAt: now + 5_000,
          };
          hooks.out(`Submit "${trimmed}" again within 5s to confirm ${lasting} approval for "${sanitizeDisplayText(pendingApproval.toolName)}" (submit "n" to deny).\n`);
          return;
        }
        if (now - curLineConfirm.armedAt < 250) {
          hooks.out(`Pause briefly and submit "${trimmed}" again to confirm ${lasting} approval.\n`);
          return;
        }
      }
      state.pendingLineScopeConfirm = null;
      lineApprovalFirstSeenAt.delete(pendingApproval.id);
      const res = await activeClient.call<{ scope?: ApprovalScope }>('approval.resolve', {
        approvalId: pendingApproval.id,
        approved: trimmed !== 'n',
        scope: wanted ?? 'once',
      });
      hooks.onApprovalResolved?.(pendingApproval.id);
      hooks.out(`Resolved approval ${pendingApproval.id} (${trimmed === 'n' ? 'denied' : approvedText(res?.scope).toLowerCase()}).\n`);
      return;
    }
    state.pendingLineScopeConfirm = null;

    // `!!cmd` runs locally WITHOUT attaching output to model context; `!cmd` attaches `<shell_context>` to next user turn
    if (trimmed.startsWith('!')) {
      const isLocalOnly = trimmed.startsWith('!!');
      const rawCmd = (isLocalOnly ? trimmed.slice(2) : trimmed.replace(/^!(?:shell\s+)?/, '')).trim();
      if (!rawCmd) { hooks.out('Usage: !<shell command> (attach to next prompt) or !!<shell command> (local only)\n'); return; }
      const res = sshClient
        ? await (async () => {
            const level = activeClient.getState();
            const curMode = state.activeModeOverride ?? level.permissionMode;
            const isHigh = !state.activeModeOverride && curMode === 'jev-decides' && level.autonomyLevel === 'high';
            // Medium acts like Max while no decision model answers.
            const withoutModel = curMode === 'jev-decides' && !isHigh
              && (await activeClient.call<{ decisionModelAvailable?: boolean }>('autonomy.get', {}).catch(() => null))?.decisionModelAvailable === false;
            const dec = await evaluateSshPolicy({
              sessionId: curSid,
              toolName: 'ssh.exec',
              riskClass: 'exec',
              summary: `SSH remote exec on ${sshTargetDestination}`,
              workspaceRoot: cwd,
              mode: curMode,
              command: rawCmd,
              sandboxed: false,
              typedByUser: true,
              ...(isHigh || withoutModel || curMode === 'just-vibes' || curMode === 'yolo' ? { turnInputParty: { party: 'owner' as const } } : {}),
              rawInput: { command: rawCmd },
            });
            if (dec.action === 'deny') {
              throw new Error(`SSH policy denied exec: ${dec.reason}`);
            }
            if (dec.action === 'ask') {
              if (curMode === 'plan') {
                throw new Error('SSH policy denied exec: Blocked in read-only plan mode');
              }
              const approved = await confirmDirectSshExec(`Remote exec "${rawCmd.slice(0, 80)}" on ${sshTargetDestination}`);
              if (!approved) {
                throw new Error('SSH policy denied exec: Owner declined remote SSH execution in ask mode');
              }
            }
            const outRemote = await sshClient.invokeTool('exec', { command: rawCmd }) as { stdout?: string; stderr?: string; exitCode?: number };
            return {
              stdout: typeof outRemote?.stdout === 'string' ? outRemote.stdout : '',
              stderr: typeof outRemote?.stderr === 'string' ? outRemote.stderr : '',
              exitCode: typeof outRemote?.exitCode === 'number' ? outRemote.exitCode : 0,
            };
          })()
        : await runContained(['sh', '-c', rawCmd], {
            cwd: folderHereOf(curSid),
            workspaceRoot: folderHereOf(curSid),
            timeoutMs: 60_000,
            maxOutputBytes: 256 * 1024,
          });
      const isRemoteSsh = Boolean(sshClient);
      const sanitizeShellOut = (text: string): string =>
        isRemoteSsh ? stripAllAnsi(text) : stripDangerousAnsi(text);
      const safeStdout = res.stdout ? sanitizeShellOut(res.stdout) : '';
      const safeStderr = res.stderr ? sanitizeShellOut(res.stderr) : '';
      if (safeStdout) hooks.out(`${safeStdout}${safeStdout.endsWith('\n') ? '' : '\n'}`);
      if (safeStderr) hooks.errOut(`${safeStderr}${safeStderr.endsWith('\n') ? '' : '\n'}`);
      if (res.exitCode !== 0) hooks.out(`[exit ${res.exitCode}]\n`);
      if (!isLocalOnly) {
        const safeCmdAttr = rawCmd
          .replace(/[\r\n]+/g, ' ')
          .replace(/&/g, '&amp;')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        const combined = [safeStdout, safeStderr]
          .filter(Boolean)
          .join('\n')
          .slice(0, 16 * 1024)
          .replace(/<\/shell_context>/gi, '<\\/shell_context>');
        pendingShellContext.push(`<shell_context command="${safeCmdAttr}" exitCode="${res.exitCode}">\n${combined}\n</shell_context>`);
        if (pendingShellContext.length > 5) pendingShellContext.shift();
        if (!parsed.quiet) hooks.out('[Shell output buffered for next prompt; use !!cmd to run without attaching]\n');
      }
      return;
    }

    if (trimmed === ':wq') {
      await executeWriteQuit(hooks.buildContext());
      return;
    }
    if (trimmed === ':q') {
      const quitCmd = slashMap.get('quit');
      if (quitCmd) {
        await quitCmd.run([], hooks.buildContext());
      } else {
        hooks.buildContext().exit();
      }
      return;
    }

    if (trimmed.startsWith('/')) {
      const [cmdName, ...rest] = trimmed.slice(1).split(/\s+/);
      const cmd = cmdName ? slashMap.get(cmdName.toLowerCase()) : undefined;
      if (!cmd) {
        const handledByPlugin = cmdName && !parsed.sshTarget
          ? await tryInvokePluginSlashCommand({
              client: activeClient,
              cmdName,
              args: rest.join(' '),
              sessionId: curSid,
              cwd: folderOf(curSid),
              out: hooks.out,
              errOut: hooks.errOut,
            })
          : false;
        if (handledByPlugin) return;
        // An outside program has commands of its own, and answers itself when it does not know one.
        const own = cmdName
          ? await activeClient.call<ProgramCommands>('session.commands', { sessionId: curSid }).catch(() => undefined)
          : undefined;
        if (!own?.program) {
          hooks.out(`Unknown command "/${sanitizeDisplayText(cmdName ?? '')}". Press Ctrl+K (or /menu) for the Command Palette, or /help.\n`);
          return;
        }
      } else {
        await cmd.run(rest, hooks.buildContext());
        return;
      }
    }

    // A program takes a command only as it was typed; the shell output waits for the next message.
    const isProgramCommand = trimmed.startsWith('/');
    let contentToSend = trimmed;
    if (parsed.sshTarget) {
      if (!isProgramCommand && /(?:^|\s)@[A-Za-z0-9._/-]+/.test(trimmed)) {
        hooks.errOut('Local @file expansion is disabled while --ssh is active; ask the model to read remote files instead.\n');
      }
    } else if (!isProgramCommand) {
      const expanded = expandAtFileMentions(trimmed, folderHereOf(curSid));
      for (const w of expanded.warnings) hooks.errOut(`${stripAllAnsi(w)}\n`);
      // With `onSend`, the message shown says which files it came with.
      if (expanded.attachedFiles.length > 0 && !parsed.quiet && !hooks.onSend) {
        hooks.out(`${attachedFilesNotice(expanded.attachedFiles)}\n`);
      }
      contentToSend = expanded.expanded;
    }
    const shellContext = isProgramCommand ? [] : [...pendingShellContext];
    const prefix = shellContext.length > 0 ? `${shellContext.join('\n\n')}\n\n` : '';
    const content = `${prefix}${contentToSend}`;
    hooks.onSend?.(content);
    const { messageId } = await activeClient.call<{ messageId: string }>('turn.send', {
      sessionId: curSid,
      content,
      ...(hooks.attachments && hooks.attachments.length > 0 ? { attachments: [...hooks.attachments] } : {}),
    });
    // Kept until now, to go with the message when it has to be sent again.
    for (const sent of shellContext) if (pendingShellContext[0] === sent) pendingShellContext.shift();
    hooks.onSend?.(content, messageId);
  };

  const isDumbTerm = process.env['TERM'] === 'dumb';
  const isInteractiveTty = options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const inputStreamForTrust = (options.stdin ?? process.stdin) as NodeJS.ReadableStream & {
    isTTY?: boolean;
    readableEnded?: boolean;
    pause?: () => void;
    resume?: () => void;
    unshift?: (chunk: Buffer | string) => void;
  };
  const isRealTtyInput = options.stdin === undefined
    ? Boolean(process.stdin.isTTY && process.stdout.isTTY)
    : Boolean(inputStreamForTrust.isTTY);
  // What is trusted is the project, whichever folder in it the window was started in.
  const hasRepoLocalSkills =
    existsSync(join(project.path, '.goodvibes', 'skills'))
    || existsSync(join(project.path, '.agents', 'skills'));

  // One-time interactive workspace folder trust prompt for unseen directories on real TTYs
  // (or whenever repo-local skills exist). Never blocks `--resume`, `--continue`, `--trust`,
  // SSH sessions, or piped/synthetic non-TTY streams without repo-local skills.
  if (
    isInteractiveTty
    && !parsed.sshTarget
    && !parsed.trust
    && !parsed.resumeSessionId
    && !parsed.continueLast
    && (isRealTtyInput || hasRepoLocalSkills)
  ) {
    const trustCheck = await activeClient
      .call<{ status?: 'trusted' | 'untrusted' | 'unknown'; trusted?: boolean }>('workspace.trust.status', { path: project.path })
      .catch(() => null);
    if (trustCheck?.status === 'unknown') {
      const inputStream = inputStreamForTrust;
      out(`Trust workspace ${sanitizeDisplayText(project.path)}? [Y/n] `);
      let interrupted = false;
      // Ctrl+D ends the input: that is a No, and no key could reach the app any more.
      let ended = Boolean(inputStream.readableEnded);
      const answer = ended
        ? ''
        : await new Promise<string>((resolveAns) => {
            const chunks: Buffer[] = [];
            let settled = false;
            const cleanup = (val: string): void => {
              if (settled) return;
              settled = true;
              inputStream.off('data', onData);
              inputStream.off('end', onEnd);
              inputStream.off('close', onEnd);
              inputStream.off('error', onEnd);
              try { inputStream.pause?.(); } catch { /* ignore */ }
              resolveAns(val);
            };
            const onEnd = (): void => {
              ended = true;
              cleanup('');
            };
            const onData = (rawChunk: Buffer | string): void => {
              const buf = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk;
              if (buf.includes(0x03)) {
                interrupted = true;
                cleanup('');
                return;
              }
              if (buf.includes(0x04)) {
                onEnd();
                return;
              }
              const lfIdx = buf.indexOf(0x0a);
              const crIdx = buf.indexOf(0x0d);
              const nlIdx = lfIdx === -1 ? crIdx : crIdx === -1 ? lfIdx : Math.min(lfIdx, crIdx);
              if (nlIdx !== -1) {
                chunks.push(buf.subarray(0, nlIdx));
                const skipBytes = buf[nlIdx] === 0x0d && buf[nlIdx + 1] === 0x0a ? 2 : 1;
                const rest = buf.subarray(nlIdx + skipBytes);
                inputStream.off('data', onData);
                inputStream.off('end', onEnd);
                inputStream.off('close', onEnd);
                inputStream.off('error', onEnd);
                try { inputStream.pause?.(); } catch { /* ignore */ }
                if (rest.byteLength > 0 && typeof inputStream.unshift === 'function') {
                  inputStream.unshift(rest);
                }
                settled = true;
                resolveAns(Buffer.concat(chunks).toString('utf8'));
                return;
              }
              chunks.push(buf);
            };
            inputStream.on('data', onData);
            inputStream.once('end', onEnd);
            inputStream.once('close', onEnd);
            inputStream.once('error', onEnd);
            inputStream.resume?.();
          });
      if (interrupted) {
        return 130;
      }
      const normAns = answer.trim().toLowerCase();
      const trusted = !ended && (normAns === '' || normAns === 'y' || normAns === 'yes');
      if (ended) out('\n');
      await activeClient.call('workspace.trust.set', { path: project.path, trusted }).catch(() => {});
      if (!parsed.quiet) {
        out(
          trusted
            ? `Trusted workspace ${sanitizeDisplayText(project.path)} (repo-local skills enabled, Git hooks run on commits).\n`
            : `Kept workspace ${sanitizeDisplayText(project.path)} restricted (repo-local skills and Git hooks inactive).\n`,
        );
      }
      if (ended || inputStream.readableEnded) {
        return 0;
      }
    }
  }

  if (isInteractiveTty) getReadyForClosedTerminal();

  const useFullScreenCompositor = isInteractiveTty
    && !parsed.noAltScreen
    && !isDumbTerm
    && !options.stdout;

  if (useFullScreenCompositor) {
    const initialPluginRes = parsed.sshTarget
      ? null
      : await activeClient
          .call<{
            readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
          }>('plugins.list', {})
          .catch(() => null);
    const initialPluginCommands = Array.isArray(initialPluginRes?.commands)
      ? initialPluginRes.commands
          .filter((c): c is { readonly name: string; readonly pluginId?: string; readonly description?: string } => typeof c?.name === 'string' && c.name.trim().length > 0)
          .map((c) => ({
            name: c.name.trim().replace(/^\/+/, ''),
            summary: typeof c.description === 'string' && c.description.trim()
              ? c.description.trim()
              : (c.pluginId ? `Plugin command (${c.pluginId})` : 'Plugin command'),
            ...(c.pluginId ? { pluginId: c.pluginId } : {}),
          }))
      : [];
    let noteAfterExit: string | undefined;
    await runFullScreenTuiSession({
      client: activeClient,
      cwd,
      dataDir,
      cliVersion: CLI_VERSION,
      initialSession: session,
      initialAgentPaneOpen: state.agentPaneOpen,
      initialThemeId: state.themeId,
      initialModeOverride: state.activeModeOverride,
      initialAutonomyLevel: state.activeAutonomyLevel,
      noColor: Boolean(parsed.noColor),
      quiet: Boolean(parsed.quiet),
      verbose: Boolean(parsed.verbose),
      sshActive: Boolean(parsed.sshTarget),
      toolCount: liveToolCount,
      lastSessionId: prevSession?.id,
      initialHistory: persistedHistory,
      commands,
      slashMap,
      initialPluginCommands,
      syncRender: false,
      getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, parsed.noColor ? { ...process.env, NO_COLOR: '1' } : process.env, dataDir, probedMode),
      executeLine: async (line, io, attachments) => {
        const prevConfirm = state.activeConfirmDirectSshExec;
        state.activeConfirmDirectSshExec = (summary) => io.confirmAction('SSH Policy Ask — Confirm Remote Command', summary);
        try {
          await executeSharedInteractiveLine(line, {
            attachments,
            out: io.out,
            errOut: io.errOut,
            onSend: io.onSend,
            getSessionId: io.getSessionId,
            getApprovalShownAt: io.getApprovalShownAt,
            getVisibleApprovalId: io.getVisibleApprovalId,
            buildContext: () => ({
              client: activeClient,
              sessionId: io.getSessionId(),
              ...placeOfSession(activeClient, io.getSessionId(), state.startedIn),
              cwd: folderOf(io.getSessionId()),
              dataDir,
              sshActive: Boolean(parsed.sshTarget),
              nextCheckpointNum: () => ++state.checkpointCounter,
              write: io.out,
              toggleAgentPane: () => {
                const next = !io.getAgentPaneOpen();
                io.setAgentPaneOpen(next);
                return next;
              },
              setSessionId: (id) => {
                state.activeSessionId = id;
                state.activeModeOverride = undefined;
                state.activeAutonomyLevel = undefined;
                state.pendingLineScopeConfirm = null;
                io.setModeOverride(undefined);
                pendingShellContext.length = 0;
                io.setSessionId(id);
              },
              getTheme: io.getTheme,
              setTheme: (nextTheme) => { state.themeId = nextTheme; io.setThemeId(nextTheme); },
              onModeChanged: async (nextMode) => {
                const mappedAutonomy = permissionModeToAutonomyLevel(nextMode);
                const prevMode = state.activeModeOverride;
                const prevAutonomy = state.activeAutonomyLevel;
                const prevIoMode = io.getModeOverride();
                if (prevIoMode !== undefined) {
                  try {
                    await activeClient.call('session.setOverrides', {
                      sessionId: io.getSessionId(),
                      permissionMode: nextMode,
                      autonomyLevel: mappedAutonomy,
                    });
                    state.activeModeOverride = nextMode;
                    io.setModeOverride(nextMode);
                  } catch (err) {
                    state.activeModeOverride = prevMode;
                    state.activeAutonomyLevel = prevAutonomy;
                    io.setModeOverride(prevIoMode);
                    throw err;
                  }
                }
                state.activeAutonomyLevel = mappedAutonomy;
                io.setAutonomyLevel(mappedAutonomy, nextMode);
              },
              onAutonomyChanged: async (nextLvl, nextMode) => {
                const prevMode = state.activeModeOverride;
                const prevAutonomy = state.activeAutonomyLevel;
                const prevIoMode = io.getModeOverride();
                if (prevIoMode !== undefined) {
                  try {
                    await activeClient.call('session.setOverrides', {
                      sessionId: io.getSessionId(),
                      permissionMode: nextMode,
                      autonomyLevel: nextLvl,
                    });
                    state.activeModeOverride = nextMode;
                    io.setModeOverride(nextMode);
                  } catch (err) {
                    state.activeModeOverride = prevMode;
                    state.activeAutonomyLevel = prevAutonomy;
                    io.setModeOverride(prevIoMode);
                    throw err;
                  }
                }
                state.activeAutonomyLevel = nextLvl;
                io.setAutonomyLevel(nextLvl, nextMode);
              },
              pushUndoPrompt: (p) => { undoStack.push(p); },
              popUndoPrompt: () => undoStack.pop(),
              openPalette: io.openPalette,
              openWorkspaceModal: io.openWorkspaceModal,
              clearScreen: io.clearTranscript,
              onPluginsReloaded: async () => {
                await io.refreshTools?.();
              },
              listHosts: () => hostController.refreshFromClusterRoutes(),
              switchHost: (target) => switchInteractiveHost(target, async (nextSid) => {
                state.activeModeOverride = undefined;
                state.activeAutonomyLevel = undefined;
                pendingShellContext.length = 0;
                io.resetHostState?.();
                io.setModeOverride(undefined);
                if (nextSid) {
                  state.activeSessionId = nextSid;
                  io.setSessionId(nextSid);
                }
                await io.refreshTools?.();
              }),
              refreshStatus: () => {},
              exit: (note) => {
                noteAfterExit = note;
                io.exitTui();
              },
            }),
          });
        } catch (err) {
          // The app says why a message was not sent, and puts it back where it was written.
          if (io.onSend) throw err;
          io.errOut(`Error: ${stripAllAnsi(err instanceof Error ? err.message : String(err))}\n`);
        } finally {
          state.activeConfirmDirectSshExec = prevConfirm;
        }
      },
      ...(parsed.prompt?.trim()
        ? { initialPrompt: parsed.prompt.trim() }
        : {}),
      onSessionChanged: (id) => {
        state.activeSessionId = id;
        state.activeModeOverride = undefined;
        state.activeAutonomyLevel = undefined;
        pendingShellContext.length = 0;
      },
      onModeOverrideChanged: (mode) => {
        state.activeModeOverride = mode;
      },
      onAutonomyLevelChanged: (level) => {
        state.activeAutonomyLevel = level;
      },
      getActiveHostSummary: () => hostController.getActiveHostSummary(),
      listHosts: () => hostController.refreshFromClusterRoutes(),
      switchHost: (target) => switchInteractiveHost(target, async (nextSid) => {
        state.activeModeOverride = undefined;
        state.activeAutonomyLevel = undefined;
        pendingShellContext.length = 0;
        if (nextSid) {
          state.activeSessionId = nextSid;
        }
      }),
      saveHostProfile: (profile) => hostController.saveHostProfile(profile),
      removeHostProfile: (id) => hostController.removeHostProfile(id),
      ...(parsed.sshTarget ? {} : { usageMachines: () => usageMachines.list() }),
    });
    if (noteAfterExit) out(noteAfterExit);
    return 0;
  }
    return await runInlineReplSession({
      options,
      parsed,
      folderOf,
      folderHereOf,
      dataDir,
      activeClient,
      snapshot,
      session,
      prevSession,
      liveToolCount,
      isDumbTerm,
      state,
      hostController,
      switchInteractiveHost,
      getEffectiveTheme,
      executeSharedInteractiveLine,
      undoStack,
      pendingShellContext,
      commands,
      slashMap,
      persistedHistory,
      out,
      errOut,
    });
  } finally {
    usageMachines.disconnect();
    hostController.dispose();
    if (sshClient) {
      try { await sshClient.close(); } catch { /* ignore */ }
    }
  }
}
