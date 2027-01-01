import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import {
  askCanAnswer,
  isUnknownMethod,
  nameOfProgram,
  readNamesInEnvironment,
  readWholeList,
  stateWords,
  storeKeys,
  whyNotDone,
  type GoodVibesClient,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { bringIn } from '@goodvibes/client-runtime/agent-copies';
import { agentsNow, isOnlyWatched, watchOutsideAgents } from '@goodvibes/client-runtime/agent-list';
import { type AskingPause, askingPauseText, whatFailureDoes, type WatchedCheck } from '@goodvibes/client-runtime/ci-check-text';
import { WATCHED_FORGES } from '@goodvibes/client-runtime/watched-branch-form';
import type { TailscaleState } from '@goodvibes/client-runtime/tailscale';
import {
  aboutDeletingWorkflow,
  deletedKeyNote,
  FOLDER_WITHOUT_PROJECT,
  isAtWork,
  keyInEnvironmentNote,
  listedKeysNotes,
  pastedSecret,
  getAutonomyLevelSpec,
  scheduleTimeText,
  typedSecret,
  type DeletedKey,
  type DriverId,
  type FleetNodeRecord,
  type ListedHook,
  type ListedKeys,
  type AutonomyLevel,
  type ProjectRecord,
  type ScheduleList,
  type WorkflowUse,
} from '@goodvibes/contracts';
import { endAsInterrupted, endSignals, removeUnfinishedFiles, runContained, writeFileAtomic } from '@goodvibes/sandbox';
// Not by way of the whole service, which takes a while to load.
import {
  dropUnreadEntry,
  findServiceFile,
  LAUNCHD_LABEL,
  lifeOfService,
  moveUnreadEntry,
  onceEach,
  SYSTEMD_UNIT,
  systemdCommand,
  systemdVariable,
  watchEndOfService,
  type ServiceFile,
} from '../../daemon/src/service-entry.ts';
import { LinesTogether, takeTerminalLine } from './cli/readline-paste.ts';
import { emitUsageError } from './cli-args.ts';
import { readKnowledge } from './knowledge-entries.ts';
import {
  answeredStepLine,
  askedRunLines,
  cancelledRunLine,
  changedLine,
  changedSkillLine,
  channelLines,
  checkLines,
  endedRunLines,
  foundSkillsLine,
  hookLines,
  knowledgeLines,
  machineForTaskLine,
  machineLines,
  memoryLines,
  pageLines,
  scheduleLines,
  sentLine,
  skillLines,
  sshHostLines,
  startedRunLine,
  tailscaleDeviceLines,
  tailscaleLine,
  watchedChecksLines,
  withProject,
  workflowLines,
  workflowRunLines,
  type AskedStep,
  type ChangedSkill,
  type EndedStep,
  type ListedChannel,
  type ListedMachine,
  type ListedMemory,
  type ListedRun,
  type ListedSshHost,
  type ListedWorkflow,
  type OpenPage,
  type SkillList,
  type TailscaleDevice,
  type WatchedChecks,
} from './module-list-text.ts';
import { renewedEntry } from './service-entry-update.ts';
import type { ServiceRequest } from './service-control.ts';
import { projectToStartIn } from './session-folder.ts';
import { sanitizeDisplayText, stripAllAnsi } from './tui/ansi-sanitize.ts';
import { PASTE_INACTIVITY_TIMEOUT_MS } from './tui/composer.ts';
import { TerminalInputDecoder, type TerminalEvent } from './tui/compositor.ts';
import { runInteractivePicker } from './tui/palette.ts';
import { renderAgentCockpitPane } from './tui/renderer.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { TERM_PASTE_DISABLE, TERM_PASTE_ENABLE } from './tui/key-input-buffer.ts';
import { UnmarkedPastes } from './tui/paste-detection.ts';
import { deleteLastCodePoint } from './tui/width.ts';
import { waitForWatchedChecks } from './watched-checks-wait.ts';
import { isYes, isYesNo, NEEDS_YES_NO } from './yes-no.ts';
import { unrefTimer } from '@goodvibes/contracts';

const TERMINAL_WORKFLOW_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export interface WorkflowRunWaitResult {
  readonly runId: string;
  readonly status: string;
  readonly results?: readonly EndedStep[] | undefined;
  readonly pendingApprovals?: readonly AskedStep[] | undefined;
  readonly [key: string]: unknown;
}

/**
 * Wait for a workflow run started via `workflows.start` to reach a terminal state
 * (`completed`, `failed`, or `cancelled`) by polling `workflows.runDetail` without
 * hitting the 30-second single-RPC timeout on long-running agent workflows.
 * What the steps wrote is read only once, at the end. After `timeoutMs` it returns the
 * run as it is then; the run itself goes on. `onAsked` is told of each step that waits for the person.
 */
export async function waitForWorkflowRunCompletion(
  client: GoodVibesClient,
  runId: string,
  initial?: Partial<WorkflowRunWaitResult>,
  options?: {
    readonly pollIntervalMs?: number | undefined;
    readonly timeoutMs?: number | undefined;
    readonly onAsked?: ((step: AskedStep) => void) | undefined;
  },
): Promise<WorkflowRunWaitResult> {
  const givenUpAt = options?.timeoutMs ? performance.now() + options.timeoutMs : Infinity;
  const initialStatus = typeof initial?.status === 'string' ? initial.status : '';
  if (TERMINAL_WORKFLOW_RUN_STATUSES.has(initialStatus)) {
    return { ...(initial ?? {}), runId, status: initialStatus };
  }
  const pollIntervalMs = Math.max(10, Math.floor(options?.pollIntervalMs ?? 250));
  const told = new Set<string>();
  while (true) {
    const { status, pendingApprovals = [] } = await client.call<WorkflowRunWaitResult>('workflows.runDetail', { runId, withOutput: false });
    const remainingMs = givenUpAt - performance.now();
    if (TERMINAL_WORKFLOW_RUN_STATUSES.has(status) || remainingMs <= 0) {
      return client.call<WorkflowRunWaitResult>('workflows.runDetail', { runId });
    }
    for (const step of pendingApprovals) {
      if (!told.has(step.stepId)) options?.onAsked?.(step);
      told.add(step.stepId);
    }
    await new Promise<void>((resolveWait) => {
      unrefTimer(setTimeout(resolveWait, Math.min(pollIntervalMs, remainingMs)));
    });
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isDedicatedDaemonBinary(binPath: string): boolean {
  const base = basename(binPath).toLowerCase();
  return base === 'goodvibes-daemon' || base === 'goodvibes-daemon.exe';
}

/**
 * Prefer the sibling `goodvibes-daemon` executable when installed alongside `goodvibes`,
 * falling back to `goodvibes` (`goodvibes daemon`) when only the unified CLI is present.
 */
export function resolvePreferredServiceBinary(opts?: {
  readonly which?: ((cmd: string) => string | null) | undefined;
  readonly isFile?: ((path: string) => boolean) | undefined;
}): string | null {
  const whichFn = opts?.which ?? ((cmd: string) => Bun.which(cmd));
  const isFileFn = opts?.isFile ?? ((p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
  const goodvibesBin = whichFn('goodvibes');
  if (goodvibesBin && goodvibesBin.startsWith('/')) {
    const siblingDaemon = join(dirname(goodvibesBin), 'goodvibes-daemon');
    if (isFileFn(siblingDaemon)) {
      return siblingDaemon;
    }
    return goodvibesBin;
  }
  const daemonBin = whichFn('goodvibes-daemon');
  if (daemonBin && daemonBin.startsWith('/')) {
    return daemonBin;
  }
  return goodvibesBin ?? daemonBin ?? null;
}

/**
 * Generate a user-level systemd unit or macOS launchd plist for the GoodVibes daemon. `home` is the folder it keeps
 * its data in, when that is not the usual one: a service does not see what is set in the user's shell.
 */
export function generateServiceConfig(kind: 'systemd' | 'launchd', binPath = 'goodvibes', home?: string): string {
  if (/[\x00-\x1f\x7f]/.test(binPath) || !binPath.trim()) {
    throw new Error('Invalid service binary path');
  }
  const dedicatedDaemon = isDedicatedDaemonBinary(binPath);
  if (kind === 'launchd') {
    const programArgs = dedicatedDaemon
      ? [`    <string>${escapeXml(binPath)}</string>`]
      : [`    <string>${escapeXml(binPath)}</string>`, '    <string>daemon</string>'];
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      ...programArgs,
      '  </array>',
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      '    <key>GOODVIBES_SUPERVISED</key>',
      '    <string>1</string>',
      ...(home ? ['    <key>GOODVIBES_HOME</key>', `    <string>${escapeXml(home)}</string>`] : []),
      '  </dict>',
      '  <key>RunAtLoad</key><true/>',
      ...lifeOfService(kind),
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
  }
  return [
    '[Unit]',
    'Description=GoodVibes',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    'Environment=GOODVIBES_SUPERVISED=1',
    ...(home ? [systemdVariable('GOODVIBES_HOME', home)] : []),
    `ExecStart=${systemdCommand(dedicatedDaemon ? [binPath] : [binPath, 'daemon'])}`,
    'Restart=on-failure',
    ...lifeOfService(kind),
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** `goodvibes auth set` and `goodvibes secrets set`, with the words after that. The key is typed hidden when it is not among them. */
export async function storeKeyCommand(
  client: GoodVibesClient,
  command: 'auth' | 'secrets',
  [key, ...words]: readonly string[],
  { readStdin, stdinText, isTty, output, stdin, out, errOut }: {
    readonly readStdin?: boolean | undefined;
    readonly stdinText?: string | undefined;
    readonly isTty: boolean;
    readonly output: 'text' | 'json' | 'stream-json';
    readonly stdin?: NodeJS.ReadableStream | undefined;
    readonly out: (s: string) => void;
    readonly errOut: (s: string) => void;
  },
): Promise<number> {
  const usage = (): number => emitUsageError(`Usage: goodvibes ${command} set <KEY> [--stdin]. In a terminal you are asked for the value.`, output, out, errOut);
  if (!key) return usage();
  const call: ProgramRpcCall = (method, params) => client.call(method, params);
  const inCommand = words.join(' ').trim();
  let value = '';
  if (readStdin) {
    value = typedSecret(stdinText ?? await new Response(Bun.stdin.stream()).text());
  } else if (inCommand) {
    errOut('Warning: a key or password in the command itself stays in the history of your shell, and other programs can read it. Leave <VALUE> out to type it hidden, or give it with --stdin.\n');
    value = inCommand;
  } else if (isTty && output === 'text') {
    if ((await readNamesInEnvironment(call)).includes(key)) out(`${sanitizeDisplayText(keyInEnvironmentNote(key))}\n`);
    const entered = await readHiddenSecretFromTty(key, out, stdin);
    if (entered === null) return 130;
    value = entered;
  }
  if (!value) return usage();
  const note = await storeKeys(call, { [key]: value });
  out(output === 'json'
    ? `${JSON.stringify({ ok: true, key, ...(note ? { note } : {}) })}\n`
    : `${sanitizeDisplayText([`"${key}" is stored encrypted.`, note].filter(Boolean).join(' '))}\n`);
  return 0;
}

/** Deletes a key and returns what else there is to say; when none was stored, that is an error. */
export async function deleteStoredKey(client: GoodVibesClient, key: string): Promise<string | undefined> {
  const res = await client.call<DeletedKey>('secrets.delete', { key });
  const note = deletedKeyNote(key, res);
  if (!res.deleted) throw new Error(note);
  return note;
}

export async function confirmDestructiveCliAction(opts: {
  readonly yes?: boolean | undefined;
  readonly isTty?: boolean | undefined;
  readonly output?: 'text' | 'json' | 'stream-json' | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  readonly prompt: string;
}): Promise<boolean> {
  if (opts.yes) return true;
  if (opts.isTty && (opts.output ?? 'text') === 'text') {
    const inputStream = opts.stdin ?? process.stdin;
    const question = `${opts.prompt} [y/N]: `;
    opts.out(question);
    const ans = await new Promise<string>((resolveAns) => {
      const askAgain = (): void => opts.out(`${NEEDS_YES_NO}\n${question}`);
      // Lines that are pasted together answer nothing, also when one of them is a y.
      const linesTogether = new LinesTogether(inputStream, () => {
        linesTogether.drop();
        takeTerminalLine(inputStream);
        opts.out('\n');
        askAgain();
      });
      const rl = createInterface({ input: inputStream, terminal: false });
      let done = false;
      const finish = (val: string): void => {
        if (done) return;
        done = true;
        linesTogether.end();
        try { rl.close(); } catch { /* ignore */ }
        resolveAns(val);
      };
      rl.on('line', (line) => {
        const typed = done ? undefined : linesTogether.take(line);
        if (typed === undefined) return;
        if (isYesNo(typed)) finish(typed);
        else askAgain();
      });
      rl.once('close', () => finish(''));
    });
    if (isYes(ans)) return true;
    opts.out('Cancelled.\n');
    return false;
  }
  const msg = `This needs your confirmation: ${opts.prompt} To confirm, run it again with --yes.`;
  if (opts.output === 'json' || opts.output === 'stream-json') {
    opts.out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'usage_error', error: msg })}\n`);
  } else {
    opts.errOut(`Error: ${sanitizeDisplayText(msg)}\n`);
  }
  return false;
}

export async function readHiddenSecretFromTty(
  keyName: string,
  out: (s: string) => void,
  stdinStream?: NodeJS.ReadableStream,
  signal?: AbortSignal,
  /** Keeps spaces at the beginning and the end. */
  isExact = false,
): Promise<string | null> {
  const inputStream = (stdinStream ?? process.stdin) as NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    resume?: () => void;
    pause?: () => void;
  };
  out(`Enter ${sanitizeDisplayText(keyName)} (it is not shown): `);
  if (inputStream.isTTY && typeof inputStream.setRawMode === 'function') {
    return new Promise<string | null>((resolveSecret) => {
      let buf = '';
      let done = false;
      const utf8 = new StringDecoder('utf8');
      const keys = new TerminalInputDecoder();
      const unmarkedPastes = new UnmarkedPastes();
      let waiting: ReturnType<typeof setTimeout> | undefined;
      const cleanup = (val: string | null): void => {
        if (done) return;
        done = true;
        clearTimeout(waiting);
        inputStream.off('data', onData);
        inputStream.off('end', onTerminate);
        inputStream.off('close', onTerminate);
        inputStream.off('error', onTerminate);
        signal?.removeEventListener('abort', onTerminate);
        out(TERM_PASTE_DISABLE);
        try { inputStream.setRawMode?.(false); } catch { /* ignore */ }
        try { inputStream.pause?.(); } catch { /* ignore */ }
        out('\n');
        resolveSecret(val);
      };
      const onTerminate = (): void => {
        cleanup(null);
      };
      /** A pasted private key goes in whole; Enter alone ends the answer. */
      const takePaste = (text: string): void => {
        const pasted = stripAllAnsi(pastedSecret(text));
        buf += pasted;
        const lines = pasted.trimEnd().split('\n').length;
        if (lines > 1) out(`(${lines} lines pasted, press Enter) `);
      };
      const take = (events: readonly TerminalEvent[]): void => {
        for (const event of events) {
          if (done) return;
          if (event.kind === 'paste') takePaste(event.text);
          if (event.kind !== 'key') continue;
          const { name, char, ctrl, alt } = event;
          if (ctrl && (name === 'c' || name === 'd')) cleanup(null);
          else if (name === 'return' || (ctrl && name === 'j')) cleanup(isExact ? buf : typedSecret(buf));
          else if (name === 'backspace') buf = deleteLastCodePoint(buf);
          else if (char && !ctrl && !alt) buf += char;
        }
      };
      const onData = (chunk: Buffer | string): void => {
        const typed = typeof chunk === 'string' ? chunk : utf8.write(chunk);
        if (!keys.isInPaste() && !keys.hasPendingEscape() && unmarkedPastes.isPaste(typed)) takePaste(typed);
        else take(keys.feed(typed));
        clearTimeout(waiting);
        if (done) return;
        const pause = keys.isInPaste() ? PASTE_INACTIVITY_TIMEOUT_MS : keys.getPendingFlushDelayMs();
        // Nothing follows: it was the Esc key, or the end of the paste got lost.
        if (pause !== null) waiting = setTimeout(() => take(keys.isInPaste() ? keys.flushStalePaste() : keys.flushEscape()), pause);
      };
      out(TERM_PASTE_ENABLE);
      try { inputStream.setRawMode?.(true); } catch { /* ignore */ }
      inputStream.resume?.();
      inputStream.on('data', onData);
      inputStream.once('end', onTerminate);
      inputStream.once('close', onTerminate);
      inputStream.once('error', onTerminate);
      signal?.addEventListener('abort', onTerminate, { once: true });
    });
  }
  return new Promise<string | null>((resolveSecret) => {
    const rl = createInterface({ input: inputStream, terminal: false });
    let done = false;
    const finish = (val: string | null): void => {
      if (done) return;
      done = true;
      inputStream.off('error', onError);
      try { rl.close(); } catch { /* ignore */ }
      resolveSecret(val);
    };
    const onError = (): void => finish(null);
    rl.once('line', (line) => finish(isExact ? line : line.trim()));
    rl.once('close', () => finish(null));
    inputStream.once('error', onError);
  });
}

/** Manage user-level daemon service (`print|status|check|install|start|stop|restart|uninstall`). */
export async function handleServiceSubcommand(
  subArgs: readonly string[],
  cwd: string,
  out: (s: string) => void,
  errOut: (s: string) => void,
  opts?: {
    readonly yes?: boolean | undefined;
    readonly isTty?: boolean | undefined;
    readonly stdin?: NodeJS.ReadableStream | undefined;
    readonly output?: 'text' | 'json' | 'stream-json' | undefined;
    readonly runContainedImpl?: typeof runContained | undefined;
    readonly whichImpl?: ((cmd: string) => string | null) | undefined;
    readonly resolveBinaryImpl?: (() => string | null) | undefined;
    readonly unitPathOverride?: string | undefined;
  },
): Promise<number> {
  const action = (subArgs[0] ?? 'print').toLowerCase();
  const explicitKind = subArgs.find((a) => a === 'systemd' || a === 'launchd') as 'systemd' | 'launchd' | undefined;
  const kind: 'systemd' | 'launchd' = explicitKind ?? (process.platform === 'darwin' ? 'launchd' : 'systemd');
  const whichFn = opts?.whichImpl ?? ((cmd: string) => Bun.which(cmd));
  const runContainedFn = opts?.runContainedImpl ?? runContained;
  const resolveBinaryFn = opts?.resolveBinaryImpl ?? (() => resolvePreferredServiceBinary({ which: whichFn }));
  const binPath = resolveBinaryFn() ?? 'goodvibes';
  const ownHome = process.env['GOODVIBES_HOME']?.trim();
  const home = ownHome ? resolve(cwd, ownHome) : undefined;
  /** For what ends when the service has ended, and that has stored everything first. */
  const whileWaiting = async <T>(job: Promise<T>, dataDir: string): Promise<T> => {
    let isDone = false;
    const done = job.then(() => { isDone = true; }, () => { isDone = true; });
    const doneOrLater = async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([done, new Promise<void>((wake) => { timer = setTimeout(wake, 1_000); })]);
      clearTimeout(timer);
    };
    await doneOrLater();
    if (isDone) return job;
    const { claimIn } = await import('@goodvibes/kernel/home-lock');
    const sayOnce = onceEach((line) => errOut(`${sanitizeDisplayText(line)}\n`));
    const watch = watchEndOfService((line) => errOut(`${line}\n`));
    for (; !isDone; await doneOrLater()) {
      const claim = claimIn(dataDir);
      sayOnce(claim?.service === 'ending' && claim.why !== undefined ? claim.why : 'Waiting until GoodVibes has stored everything and ended…');
      if (kind === 'systemd') await watch();
    }
    return job;
  };
  const run = (argv: readonly string[]): ReturnType<typeof runContained> => runContained(argv, { cwd, useBubblewrap: false });

  if (action === 'print' || action === 'systemd' || action === 'launchd') {
    out(generateServiceConfig(kind, binPath, home));
    return 0;
  }
  const serviceFile: ServiceFile = opts?.unitPathOverride === undefined ? await findServiceFile(kind) : { path: opts.unitPathOverride };
  const { path: unitPath } = serviceFile;
  const say = (print: (text: string) => void) => (line: string): void => print(`${sanitizeDisplayText(line)}\n`);
  const request: ServiceRequest = { manager: kind, entry: unitPath, dataDir: home, say: say(out), sayWaiting: say(errOut), whileWaiting };
  /** This part loads the whole service, which takes a while. */
  const control = async (use: (service: typeof import('./service-control.ts')) => Promise<number>): Promise<number> => {
    try {
      return await use(await import('./service-control.ts'));
    } catch (err) {
      errOut(`${sanitizeDisplayText(err instanceof Error ? err.message : String(err))}\n`);
      return 1;
    }
  };
  if (action === 'check') {
    const installed = existsSync(unitPath);
    if (!installed && serviceFile.unread !== undefined) {
      out(`The service is set up in ${serviceFile.unread}, where ${kind} does not look for it. This puts it in the right folder: goodvibes service install\n`);
      return 1;
    }
    out(installed ? `The service is installed with ${kind}: ${unitPath}\n` : `The service is not installed. There is no ${unitPath}\n`);
    return installed ? 0 : 1;
  }
  if (action === 'install') {
    const resolvedBin = resolveBinaryFn();
    if (!resolvedBin || !resolvedBin.startsWith('/')) {
      errOut('The service was not installed: neither `goodvibes` nor `goodvibes-daemon` is in a folder of your PATH.\n');
      return 1;
    }
    mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
    const existing = lstatSync(unitPath, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) {
      errOut(`The service was not installed: "${unitPath}" is a link or no ordinary file, so it was left as it is.\n`);
      return 1;
    }
    const before = existing ? unitPath : serviceFile.unread;
    const fresh = generateServiceConfig(kind, resolvedBin, home);
    const renewed = before === undefined
      ? { text: fresh, own: [] }
      : renewedEntry(kind, readFileSync(before, 'utf8'), { text: fresh, program: resolvedBin, hasDataDir: home !== undefined });
    if (!renewed) {
      errOut(`${before} does not say which program it starts, so it was left as it is. To have a new one, run this first: goodvibes service uninstall\n`);
      return 1;
    }
    removeUnfinishedFiles(dirname(unitPath), 'project');
    writeFileAtomic(unitPath, renewed.text, { mode: 0o600, ensurePrivateParent: false });
    dropUnreadEntry(serviceFile);
    let systemdEnabled = false;
    if (kind === 'systemd' && whichFn('systemctl')) {
      await runContainedFn(['systemctl', '--user', 'daemon-reload'], { cwd, useBubblewrap: false }).catch(() => {});
      const enableRes = await runContainedFn(['systemctl', '--user', 'enable', SYSTEMD_UNIT], { cwd, useBubblewrap: false }).catch(() => null);
      if (enableRes && enableRes.exitCode === 0) {
        systemdEnabled = true;
      } else {
        const detail = enableRes?.stderr?.trim() || enableRes?.stdout?.trim();
        errOut(
          `Warning: the service does not start by itself yet${detail ? ` (${sanitizeDisplayText(detail)})` : ''}. Once you are signed in to this computer, run: systemctl --user enable ${SYSTEMD_UNIT}\n`,
        );
      }
    }
    out(`The service is installed with ${kind}${systemdEnabled ? ' and starts by itself' : ''}: ${unitPath}\n`);
    if (renewed.own.length > 0) out(`What you have written into it stays: ${sanitizeDisplayText(renewed.own.join(', '))}\n`);
    if (kind === 'launchd' ? !Bun.which('launchctl') : !systemdEnabled) return 0;
    return control((service) => service.handOverAfterInstall(request));
  }
  if (action === 'uninstall') {
    const confirmed = await confirmDestructiveCliAction({
      yes: Boolean(opts?.yes),
      isTty: opts?.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      output: opts?.output ?? 'text',
      stdin: opts?.stdin,
      out,
      errOut,
      prompt: `Remove the service (${unitPath})?`,
    });
    if (!confirmed) return 2;
    return control((service) => service.removeService(request, serviceFile));
  }
  if (action === 'status' || action === 'start' || action === 'stop' || action === 'restart') {
    if (kind === 'launchd' && !Bun.which('launchctl')) { errOut('launchctl not found in PATH\n'); return 1; }
    if (kind === 'systemd' && action !== 'status' && moveUnreadEntry(serviceFile)) {
      await run(['systemctl', '--user', 'daemon-reload']);
      await run(['systemctl', '--user', 'enable', SYSTEMD_UNIT]);
    }
    const exitCode = await control((service) => service.controlService(action, request));
    // It has the last lines of the log, too.
    if (action !== 'status' || !existsSync(unitPath)) return exitCode;
    const { stdout, stderr } = await run(kind === 'systemd' ? ['systemctl', '--user', '--no-pager', 'status', SYSTEMD_UNIT] : ['launchctl', 'list', LAUNCHD_LABEL]);
    out(`\n${stdout || stderr}`);
    return exitCode;
  }
  errOut(`Unknown service action "${sanitizeDisplayText(action)}" (expected print|status|check|install|start|stop|restart|refresh|uninstall)\n`);
  return 2;
}

export async function ensureModuleRpc<T>(
  client: GoodVibesClient,
  moduleId: string,
  method: string,
  params: Record<string, unknown> = {},
  opts?: { readonly autoEnable?: boolean | undefined },
): Promise<T> {
  try {
    return await client.call<T>(method, params);
  } catch (err) {
    if (isUnknownMethod(err)) {
      if (opts?.autoEnable === false) {
        throw new Error(
          `The module "${moduleId}" is switched off. This switches it on: goodvibes modules enable ${moduleId}`,
        );
      }
      await client.call('modules.setEnabled', { moduleId, enabled: true });
      return client.call<T>(method, params);
    }
    throw err;
  }
}

/** Starts something in this folder. A folder outside every project becomes one first, as with `goodvibes run`. */
async function startFromFolder<T>(
  client: GoodVibesClient,
  moduleId: string,
  method: string,
  params: Record<string, unknown>,
  cwd: string,
): Promise<T> {
  try {
    return await ensureModuleRpc<T>(client, moduleId, method, { ...params, from: { cwd } });
  } catch (err) {
    if (!(err instanceof Error ? err.message : String(err)).includes(FOLDER_WITHOUT_PROJECT)) throw err;
    const project = await projectToStartIn(client, cwd);
    return ensureModuleRpc<T>(client, moduleId, method, { ...params, projectId: project.id });
  }
}

/** Adds the name of the project to each row of a list that says which project it belongs to. */
async function withProjectNames<T extends { readonly projectId?: string | undefined }>(
  client: GoodVibesClient, rows: readonly T[],
): Promise<Array<T & { readonly project?: string | undefined }>> {
  if (rows.length === 0) return [];
  const { projects } = await client.call<{ projects: readonly ProjectRecord[] }>('shell.snapshot', {});
  return withProject(rows, projects);
}

/**
 * Dispatch extended CLI management & opt-in module subcommands
 * (`setup`, `auth`, `ps`/`fleet`, `memory`, `knowledge`, `skills`, `hooks`,
 * `schedules`, `workflows`, `channels`, `tailscale`, `ssh`, `cluster`, `browser`, `ci`).
 */
export async function handleExtendedSubcommand(input: {
  readonly command: string;
  readonly subArgs: readonly string[];
  readonly showAll?: boolean | undefined;
  readonly wide?: boolean | undefined;
  readonly flat?: boolean | undefined;
  readonly quiet?: boolean | undefined;
  readonly watch?: boolean | undefined;
  readonly sortBy?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly readStdin?: boolean | undefined;
  readonly yes?: boolean | undefined;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly isTty?: boolean | undefined;
  /** The output goes to a terminal, not into a file or another program. */
  readonly isReadByPerson?: boolean | undefined;
  readonly accessible?: boolean | undefined;
  readonly noColor?: boolean | undefined;
  readonly pickerImpl?: typeof runInteractivePicker | undefined;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly cwd: string;
  readonly client: GoodVibesClient;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
  /** Where these two write to, for what isn't text. */
  readonly streams?: readonly [NodeJS.WriteStream, NodeJS.WriteStream] | undefined;
}): Promise<number | null> {
  const { command, subArgs, showAll, wide, flat, quiet, watch, sortBy, timeoutMs, readStdin, yes, stdin, stdinText, isTty, accessible, noColor, pickerImpl, output, cwd, client, out, errOut } = input;
  const printVal = (val: unknown): void => {
    out(`${JSON.stringify(val, null, 2)}\n`);
  };
  const isInWords = output === 'text' && input.isReadByPerson === true;
  /** On a terminal a person reads `inWords`. A file, another program and --json get the value itself. */
  const show = <T>(val: T, inWords: (val: T) => string): void => {
    if (isInWords) out(inWords(val));
    else printVal(val);
  };

  if (command === 'setup') {
    const setupSub = subArgs[0]?.toLowerCase();
    if (setupSub !== undefined && setupSub !== 'status') {
      return emitUsageError(`Unknown setup subcommand "${subArgs[0]}". Usage: goodvibes setup [status]`, output, out, errOut);
    }
    const readState = () => Promise.all([
      client.call<{ providers: Array<{ id: string; configured: boolean }> }>('providers.list', {}),
      client.call<{ drivers: Array<{ id: string; installed: boolean; authenticated: boolean }> }>('drivers.status', {}),
      client.call<{ permissionMode: string; defaultDriver: string }>('shell.snapshot', {}),
      client.call<{ level: AutonomyLevel }>('autonomy.get', {}),
      askCanAnswer((method, params) => client.call(method, params), {}),
    ]);
    let [provs, drvs, snap, { level }, answering] = await readState();
    const interactive = Boolean(isTty && output === 'text' && (subArgs[0] ?? '').toLowerCase() !== 'status');
    if (interactive) {
      const effectiveAccessible = Boolean(accessible || process.env['TERM'] === 'dumb');
      const invokeSetupPicker = pickerImpl ?? runInteractivePicker;
      const setupTheme = (noColor || effectiveAccessible)
        ? resolveTuiTheme('plain', { ...process.env, NO_COLOR: '1' })
        : undefined;
      let sharedSetupRl: ReturnType<typeof createInterface> | null = null;
      let sharedReadLine: (() => Promise<string | null>) | undefined;
      let closeAccessibleReader: (() => void) | undefined;
      let setupAborted = false;
      const onSetupAbort = (signal: NodeJS.Signals): void => {
        endAsInterrupted(signal);
        setupAborted = true;
        closeAccessibleReader?.();
      };
      for (const signal of endSignals()) process.once(signal, onSetupAbort);
      if (effectiveAccessible && !pickerImpl) {
        const queuedLines: string[] = [];
        let pendingResolver: ((line: string | null) => void) | null = null;
        let rlClosed = false;
        const closeReader = (): void => {
          setupAborted = true;
          if (rlClosed) return;
          rlClosed = true;
          queuedLines.length = 0;
          if (pendingResolver) {
            const resolve = pendingResolver;
            pendingResolver = null;
            resolve(null);
          }
          try { sharedSetupRl?.close(); } catch { /* ignore */ }
        };
        closeAccessibleReader = closeReader;
        sharedSetupRl = createInterface({ input: stdin ?? process.stdin, terminal: false });
        sharedSetupRl.on('line', (line) => {
          if (rlClosed) return;
          if (pendingResolver) {
            const resolve = pendingResolver;
            pendingResolver = null;
            resolve(line);
          } else {
            queuedLines.push(line);
          }
        });
        sharedSetupRl.on('close', () => {
          rlClosed = true;
          if (pendingResolver) {
            const resolve = pendingResolver;
            pendingResolver = null;
            resolve(null);
          }
        });
        sharedReadLine = () => {
          if (queuedLines.length > 0) {
            return Promise.resolve(queuedLines.shift()!);
          }
          if (rlClosed) {
            return Promise.resolve(null);
          }
          return new Promise<string | null>((resolve) => {
            pendingResolver = resolve;
          });
        };
      }
      try {
        const driverChoices = drvs.drivers
          .filter((d) => d.id === 'native' || d.installed)
          .map((d) => ({
            id: d.id,
            label: d.id === 'native' ? 'GoodVibes (recommended)' : nameOfProgram(d.id),
            category: d.id === 'native' ? (provs.providers.some((p) => p.configured) ? 'Ready' : 'Needs a key') : d.authenticated ? 'Signed in' : 'Installed',
            detail: d.id === snap.defaultDriver ? 'current' : undefined,
          }));
        const pickedDriver = await invokeSetupPicker({
          title: 'GoodVibes Quick Setup (1/2) — Who Answers in Your Chats',
          items: driverChoices,
          out,
          accessible: effectiveAccessible,
          onAbort: () => { setupAborted = true; },
          ...(setupTheme ? { theme: setupTheme } : {}),
          ...(sharedReadLine ? { readLine: sharedReadLine } : stdin ? { stdin } : {}),
        });
        if (!setupAborted && pickedDriver && pickedDriver.id !== snap.defaultDriver) {
          await client.call('drivers.setDefault', { driverId: pickedDriver.id as DriverId });
        }
        if (!setupAborted) {
          const pickedLevel = await invokeSetupPicker({
            title: 'GoodVibes Quick Setup (2/2) — How Much It May Do on Its Own',
            items: (['medium', 'off', 'low', 'high', 'max'] as const).map((id) => {
              const { label, description } = getAutonomyLevelSpec(id);
              return { id, label: id === 'medium' ? `${label} (recommended)` : label, category: id === level ? 'Current' : 'Autonomy', detail: description };
            }),
            out,
            accessible: effectiveAccessible,
            onAbort: () => { setupAborted = true; },
            ...(setupTheme ? { theme: setupTheme } : {}),
            ...(sharedReadLine ? { readLine: sharedReadLine } : stdin ? { stdin } : {}),
          });
          if (!setupAborted && pickedLevel && pickedLevel.id !== level) await client.call('autonomy.set', { level: pickedLevel.id });
        }
      } finally {
        for (const signal of endSignals()) process.off(signal, onSetupAbort);
        if (sharedSetupRl) {
          try { sharedSetupRl.close(); } catch { /* ignore */ }
        }
      }
      if (setupAborted) {
        return 130;
      }
      [provs, drvs, snap, { level }, answering] = await readState();
    }
    const configuredProviders = provs.providers.filter((p) => p.configured).map((p) => p.id);
    const installedDrivers = drvs.drivers.filter((d) => d.installed).map((d) => d.id);
    const summary = {
      ok: true,
      autonomyLevel: level,
      permissionMode: snap.permissionMode,
      defaultDriver: snap.defaultDriver,
      configuredProviders,
      installedDrivers,
      nextSteps: !answering.canAnswer
        ? ['GoodVibes needs the key of a provider to answer itself, such as `goodvibes auth set OPENAI_API_KEY`. It asks for the key without showing it.']
        : ['GoodVibes is ready. Open it with `goodvibes` here, or with `goodvibes web` in the browser.'],
    };
    if (output === 'json') printVal(summary);
    else {
      out([
        'GoodVibes v4 Setup Check:',
        `  Answers in your chats:   ${sanitizeDisplayText(nameOfProgram(summary.defaultDriver))}`,
        `  Autonomy:                ${getAutonomyLevelSpec(level).label}`,
        `  Programs installed:      ${installedDrivers.map((id) => sanitizeDisplayText(nameOfProgram(id))).join(', ') || nameOfProgram('native')}`,
        `  Providers ready for use: ${configuredProviders.map(sanitizeDisplayText).join(', ') || 'none yet'}`,
        ...summary.nextSteps.map((s) => `  Next: ${s}`),
        '',
      ].join('\n'));
    }
    return 0;
  }

  if (command === 'auth') {
    const action = subArgs[0] ?? 'status';
    if (action === 'set') return storeKeyCommand(client, 'auth', subArgs.slice(1), { readStdin, stdinText, isTty: Boolean(isTty), output, stdin, out, errOut });
    if (action === 'login') {
      const provider = subArgs[1]?.trim() || 'github-copilot';
      if (provider !== 'github-copilot') {
        errOut(`This command signs in to github-copilot only, not to "${sanitizeDisplayText(provider)}". A key is stored with: goodvibes auth set <KEY> --stdin\n`);
        return 2;
      }
      // Keep the raw RFC 8628 device_code secret strictly server-side in the daemon;
      // expose only the public user_code, verification_uri, and opaque flowId handle.
      const flow = await client.call<{
        flowId: string;
        userCode?: string;
        verificationUri?: string;
        expiresInSec?: number;
      }>('auth.subscription.start', { provider: 'github-copilot' });
      const safeFlow = {
        flowId: flow.flowId,
        provider: 'github-copilot',
        userCode: flow.userCode ?? '',
        verificationUri: flow.verificationUri ?? '',
        expiresInSec: flow.expiresInSec ?? 900,
      };
      if (output === 'json') {
        printVal(safeFlow);
      } else {
        out(`Open ${sanitizeDisplayText(safeFlow.verificationUri)} within ${Math.max(1, Math.floor(safeFlow.expiresInSec / 60))} minutes and enter this code: ${sanitizeDisplayText(safeFlow.userCode)}\n`);
        out(`Then run: goodvibes auth poll github-copilot ${sanitizeDisplayText(safeFlow.flowId)}\n`);
      }
      return 0;
    }
    if (action === 'poll') {
      if (subArgs[1] !== 'github-copilot' || !subArgs[2]) {
        return emitUsageError('Usage: goodvibes auth poll github-copilot <flowId>', output, out, errOut);
      }
      const poll = await client.call<{ status: string; message?: string; error?: string; flowId?: string }>(
        'auth.subscription.status',
        { flowId: subArgs[2] },
      );
      if (output === 'json') printVal(poll);
      else out(poll.status === 'authorized'
        ? `${sanitizeDisplayText(poll.message ?? 'You are signed in to GitHub Copilot.')}\n`
        : `You are not signed in to GitHub Copilot: ${sanitizeDisplayText(poll.message || poll.error || (poll.status === 'pending' ? 'the code was not entered yet' : poll.status))}\n`);
      return poll.status === 'authorized' ? 0 : 1;
    }
    if (action === 'delete') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes auth delete <KEY> [--yes]', output, out, errOut);
      }
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(yes),
        isTty,
        output,
        stdin,
        out,
        errOut,
        prompt: `Delete "${sanitizeDisplayText(subArgs[1])}"?`,
      });
      if (!confirmed) return 2;
      const note = await deleteStoredKey(client, subArgs[1]);
      out(output === 'json'
        ? `${JSON.stringify({ ok: true, deleted: subArgs[1], ...(note ? { note } : {}) })}\n`
        : `"${sanitizeDisplayText(subArgs[1])}" is deleted.${note ? ` ${sanitizeDisplayText(note)}` : ''}\n`);
      return 0;
    }
    if (action !== 'status') {
      return emitUsageError(`Unknown auth subcommand "${action}". Usage: goodvibes auth [status|set <KEY>|delete <KEY>|login github-copilot|poll github-copilot <id>]`, output, out, errOut);
    }
    const [secs, provs, drvs] = await Promise.all([
      client.call<ListedKeys>('secrets.list', {}),
      client.call<{ providers: Array<{ id: string; configured: boolean; apiKeyEnv?: string }> }>('providers.list', {}),
      client.call<{ drivers: Array<{ id: string; installed: boolean; authenticated: boolean; signInUnknown?: boolean }> }>('drivers.status', {}),
    ]);
    const report = {
      storedSecrets: secs.secrets,
      inEnvironment: secs.inEnvironment,
      configuredProviders: provs.providers.filter((p) => p.configured).map((p) => p.id),
      drivers: drvs.drivers.map(({ id, installed, authenticated, signInUnknown }) => ({ id, installed, authenticated, ...(signInUnknown ? { signInUnknown } : {}) })),
    };
    if (output === 'json') printVal(report);
    else {
      out(`Stored keys and passwords (${secs.secrets.length}): ${secs.secrets.map((s) => sanitizeDisplayText(s.key)).join(', ') || 'none'}\n`);
      for (const note of listedKeysNotes(secs)) out(`${sanitizeDisplayText(note)}\n`);
      out(`Providers ready for use (${report.configuredProviders.length}): ${report.configuredProviders.map(sanitizeDisplayText).join(', ') || 'none'}\n`);
      out('Programs:\n');
      for (const d of report.drivers) {
        const signedIn = d.signInUnknown ? '' : d.authenticated ? ', signed in' : ', not signed in';
        out(`  ${sanitizeDisplayText(nameOfProgram(d.id)).padEnd(13)} ${d.installed ? `installed${signedIn}` : 'not installed'}\n`);
      }
    }
    return 0;
  }

  if (command === 'fleet') {
    const firstArg = subArgs[0];
    const action = firstArg && !firstArg.startsWith('-') ? firstArg : 'list';
    /** The agent at work whose ID this is, or begins with it when only one does. */
    const findAgent = async (prefix: string): Promise<FleetNodeRecord | { readonly problem: string }> => {
      const nodes = await agentsNow(client, { includeBackground: true, includeResting: true });
      const exact = nodes.find((n) => n.id === prefix);
      const matches = exact ? [exact] : nodes.filter((n) => n.id.startsWith(prefix));
      if (matches.length > 1) return { problem: `More than one ID begins with "${prefix}": ${matches.map(({ id }) => id).join(', ')}` };
      return matches[0] ?? { problem: `No agent at work has the ID "${prefix}". \`goodvibes ps --all --wide\` shows them.` };
    };

    if (action === 'inspect') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes fleet inspect <nodeId>', output, out, errOut);
      }
      const found = await findAgent(subArgs[1]);
      if ('problem' in found) return emitUsageError(found.problem, output, out, errOut);
      printVal(found);
      return 0;
    }
    if (action === 'stop') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes fleet stop <nodeId> [--yes]', output, out, errOut);
      }
      const found = await findAgent(subArgs[1]);
      if ('problem' in found) return emitUsageError(found.problem, output, out, errOut);
      // A program started elsewhere is only watched; the daemon refuses it too.
      if (isOnlyWatched(found)) {
        errOut(`"${sanitizeDisplayText(found.label)}" was started outside GoodVibes, which only watches it. Stop it where it was started.\n`);
        return 1;
      }
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(yes),
        isTty,
        output,
        stdin,
        out,
        errOut,
        prompt: `Stop "${sanitizeDisplayText(found.label)}" (${sanitizeDisplayText(found.id)})?`,
      });
      if (!confirmed) return 2;
      const res = await client.call<{ ok?: boolean }>('fleet.stop', { nodeId: found.id });
      if (res.ok === false) {
        if (output === 'json') out(`${JSON.stringify(res)}\n`);
        errOut(`"${sanitizeDisplayText(found.label)}" was not stopped.\n`);
        return 1;
      }
      out(output === 'json' ? `${JSON.stringify(res)}\n` : `"${sanitizeDisplayText(found.label)}" is stopped.\n`);
      return 0;
    }
    if (action === 'bring') {
      const [, id, whose] = subArgs;
      if (!id || (whose !== undefined && whose !== 'project' && whose !== 'agent')) {
        return emitUsageError('Usage: goodvibes fleet bring <nodeId> [project|agent]', output, out, errOut);
      }
      const found = await findAgent(id);
      if ('problem' in found) return emitUsageError(found.problem, output, out, errOut);
      if (found.sessionId === undefined) {
        errOut(`"${sanitizeDisplayText(found.label)}" has no copy of the project.\n`);
        return 1;
      }
      const brought = await bringIn((method, params) => client.call(method, params), found.sessionId, whose);
      if (output === 'json') out(`${JSON.stringify(brought)}\n`);
      else (brought.ok ? out : errOut)(`${sanitizeDisplayText(brought.text)}\n${brought.conflicts.length > 0 ? `\`goodvibes fleet bring ${found.id} project\` takes the project's files for these, \`goodvibes fleet bring ${found.id} agent\` the agent's.\n` : ''}`);
      return brought.ok ? 0 : 1;
    }
    if (action === 'clean') {
      const res = await client.call<{ cleaned: number }>('fleet.clean', {});
      out(output === 'json' ? `${JSON.stringify(res)}\n` : `Finished agents taken off the list: ${res.cleaned}\n`);
      return 0;
    }
    if (action === 'wait') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes fleet wait <nodeId>', output, out, errOut);
      }
      const noLongerAtWork = (label: string, state?: string): string =>
        `"${sanitizeDisplayText(label)}" is no longer at work${state ? `: ${sanitizeDisplayText(state)}` : ''}.\n`;
      let resolvedTargetId: string | null = null;
      const bufferedEvents: Array<{ readonly kind: 'upserted'; readonly id: string; readonly status: string } | { readonly kind: 'removed'; readonly id: string }> = [];
      let settledWait = false;
      let finishWait!: (code: number, msg?: string) => void;
      const waitPromise = new Promise<{ readonly code: number; readonly msg?: string }>((resolveWait) => {
        finishWait = (code, msg) => {
          if (settledWait) return;
          settledWait = true;
          resolveWait(msg ? { code, msg } : { code });
        };
      });
      const checkBufferedEvent = (ev: { readonly kind: 'upserted'; readonly id: string; readonly status: string } | { readonly kind: 'removed'; readonly id: string }): void => {
        if (!resolvedTargetId || ev.id !== resolvedTargetId) return;
        if (ev.kind === 'removed') {
          finishWait(0);
          return;
        }
        if (ev.status !== 'running' && ev.status !== 'waiting') {
          finishWait(ev.status === 'error' ? 1 : 0, ev.status === 'error' ? `The agent ${ev.id} failed.` : stateWords(ev.status));
        }
      };
      // Subscribe BEFORE calling fleet.list to eliminate lost-wakeup races, buffering until exact targetId resolves
      const unsubEvents = client.subscribeEvents((env) => {
        if (env.event.type === 'fleet.upserted') {
          const item = { kind: 'upserted' as const, id: env.event.node.id, status: env.event.node.status };
          if (resolvedTargetId) checkBufferedEvent(item);
          else bufferedEvents.push(item);
        } else if (env.event.type === 'fleet.removed') {
          const item = { kind: 'removed' as const, id: env.event.nodeId };
          if (resolvedTargetId) checkBufferedEvent(item);
          else bufferedEvents.push(item);
        }
      });
      const unsubState = client.subscribeState((st) => {
        if (st.connection === 'disconnected') {
          finishWait(3, 'The connection to GoodVibes was lost while waiting.');
        }
      });
      const onSig = (signal: NodeJS.Signals): void => {
        endAsInterrupted(signal);
        finishWait(130, 'Stopped waiting. The agent goes on.');
      };
      for (const signal of endSignals()) process.on(signal, onSig);
      const timer = timeoutMs && timeoutMs > 0
        ? setTimeout(() => finishWait(124, 'The time is over. The agent is not done and goes on.'), timeoutMs)
        : null;
      try {
        const found = await findAgent(subArgs[1]);
        if ('problem' in found) return emitUsageError(found.problem, output, out, errOut);
        const { label } = found;
        resolvedTargetId = found.id;
        for (const ev of bufferedEvents) checkBufferedEvent(ev);
        bufferedEvents.length = 0;
        if (found.status !== 'running' && found.status !== 'waiting') {
          const exitCode = found.status === 'error' ? 1 : 0;
          out(output === 'json' ? `${JSON.stringify(found)}\n` : noLongerAtWork(label, stateWords(found.status)));
          return exitCode;
        }
        const endWatch = isOnlyWatched(found) ? watchOutsideAgents(client) : undefined;
        const waited = await waitPromise.finally(endWatch);
        if (waited.code !== 0) {
          if (output === 'json' || output === 'stream-json') {
            out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: waited.code === 124 ? 'timeout' : waited.code === 130 ? 'cancelled' : waited.code === 1 ? 'failed' : 'disconnected', error: waited.msg })}\n`);
          } else if (waited.msg) {
            errOut(`${sanitizeDisplayText(waited.msg)}\n`);
          }
          return waited.code;
        }
        out(output === 'json' ? `${JSON.stringify({ ok: true, nodeId: resolvedTargetId })}\n` : noLongerAtWork(label, waited.msg));
        return 0;
      } finally {
        if (timer) clearTimeout(timer);
        for (const signal of endSignals()) process.off(signal, onSig);
        unsubEvents();
        unsubState();
      }
    }
    if (action !== 'list') {
      return emitUsageError(`Unknown fleet subcommand "${action}". Usage: goodvibes fleet [list|inspect <id>|stop <id>|wait <id>|bring <id>|clean]`, output, out, errOut);
    }
    const includeBackground = Boolean(showAll) || subArgs.includes('--all') || subArgs.includes('-a');
    // A file or another program gets no colors.
    const fleetTheme = (noColor || accessible || !isTty)
      ? resolveTuiTheme('plain', { ...process.env, NO_COLOR: '1' })
      : undefined;
    const renderFleetOnce = (nodes: readonly FleetNodeRecord[]): void => {
      const sorted = [...nodes].sort((a, b) => {
        if (sortBy === 'label') return a.label.localeCompare(b.label);
        if (sortBy === 'kind') return a.kind.localeCompare(b.kind);
        if (sortBy === 'status') return a.status.localeCompare(b.status);
        return 0;
      });
      if (output === 'json') { printVal({ nodes: sorted }); return; }
      const listed = includeBackground ? sorted : sorted.filter(isAtWork);
      if (quiet) {
        for (const n of listed) out(`${sanitizeDisplayText(n.id)}\n`);
        return;
      }
      const ended = sorted.length - listed.length;
      const sayEnded = (): void => {
        if (ended > 0) out(`${ended.toLocaleString('en-US')} ${ended === 1 ? 'has' : 'have'} ended. \`goodvibes ps --all\` shows ${ended === 1 ? 'it' : 'them'} too.\n`);
      };
      if (listed.length === 0) { out('No agent is at work.\n'); sayEnded(); return; }
      if (wide || flat) {
        for (const n of listed) {
          const prefix = !flat && n.parentId ? '  └─ ' : '';
          const safeId = sanitizeDisplayText(n.id);
          const safeStatus = sanitizeDisplayText(stateWords(n.status));
          const safeDriverOrKind = sanitizeDisplayText(n.driverId ?? n.kind);
          const safeLabel = sanitizeDisplayText(n.label);
          const safeSessionId = n.sessionId ? sanitizeDisplayText(n.sessionId) : '';
          out(`${prefix}${safeId.padEnd(20)} ${safeStatus.padEnd(10)} ${safeDriverOrKind.padEnd(14)} ${safeLabel}${wide && safeSessionId ? ` [session:${safeSessionId}]` : ''}\n`);
        }
        sayEnded();
        return;
      }
      out(renderAgentCockpitPane(true, listed, { theme: fleetTheme }));
      sayEnded();
    };

    renderFleetOnce(await agentsNow(client, { includeBackground }));

    if (watch) {
      const endLook = watchOutsideAgents(client);
      return await new Promise<number>((resolveWatch) => {
        let done = false;
        const complain = (error: string, stopReason: string): void => {
          if (output === 'text') errOut(`${sanitizeDisplayText(error)}\n`);
          else out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason, error })}\n`);
        };
        let timer: ReturnType<typeof setTimeout> | null = null;
        let debounceTimer: ReturnType<typeof setTimeout> | null = null;
        let refreshInFlight = false;
        let refreshPending = false;
        const endWatch = (code: number): void => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          if (debounceTimer) clearTimeout(debounceTimer);
          endLook();
          unsub();
          unsubState();
          for (const signal of endSignals()) process.off(signal, finishWatch);
          resolveWatch(code);
        };
        const finishWatch = (): void => endWatch(0);
        const runRefresh = (): void => {
          if (done) return;
          if (refreshInFlight) {
            refreshPending = true;
            return;
          }
          refreshInFlight = true;
          refreshPending = false;
          void client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground })
            .then((next) => {
              if (!done) {
                if (output === 'text' && isTty && !accessible && process.env['TERM'] !== 'dumb') out('\x1b[2J\x1b[H');
                renderFleetOnce(next.nodes);
              }
            })
            .catch((err: unknown) => {
              if (!done) complain(whyNotDone('The agents could not be read', err), 'failed');
            })
            .finally(() => {
              refreshInFlight = false;
              if (!done && refreshPending) {
                refreshPending = false;
                scheduleRefresh();
              }
            });
        };
        const scheduleRefresh = (): void => {
          if (done || debounceTimer) return;
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            runRefresh();
          }, 100);
          unrefTimer(debounceTimer);
        };
        const unsub = client.subscribeEvents((env) => {
          if (env.event.type === 'fleet.upserted' || env.event.type === 'fleet.removed') {
            scheduleRefresh();
          }
        });
        let isAway = false;
        const unsubState = client.subscribeState(({ connection, isRemoved, lastError }) => {
          if (done) return;
          if (isRemoved) {
            complain(lastError?.message ?? 'The connection to GoodVibes was lost while watching.', 'disconnected');
            endWatch(3);
          } else if (connection === 'connected') {
            if (isAway) scheduleRefresh();
            isAway = false;
          } else if (!isAway) {
            isAway = true;
            complain('The connection to GoodVibes is lost. The list comes again when it is back.', 'disconnected');
          }
        });
        for (const signal of endSignals()) process.on(signal, finishWatch);
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(finishWatch, timeoutMs);
        }
      });
    }
    return 0;
  }

  if (command === 'memory') {
    const act = subArgs[0] ?? 'list';
    if (act === 'save') {
      if (!subArgs[1] || !subArgs[2]) {
        return emitUsageError('Usage: goodvibes memory save <title> <content>', output, out, errOut);
      }
      show(
        await ensureModuleRpc<{ readonly id: string }>(client, 'mod-memory', 'memory.save', { title: subArgs[1], content: subArgs.slice(2).join(' ') }),
        ({ id }) => changedLine('memory', id, true, 'saved'),
      );
      return 0;
    }
    if (act === 'delete') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes memory delete <id> [--yes]', output, out, errOut);
      }
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(yes),
        isTty,
        output,
        stdin,
        out,
        errOut,
        prompt: `Delete the memory "${sanitizeDisplayText(subArgs[1])}"?`,
      });
      if (!confirmed) return 2;
      const id = subArgs[1];
      show(
        await ensureModuleRpc<{ readonly deleted?: boolean }>(client, 'mod-memory', 'memory.delete', { id }, { autoEnable: false }),
        ({ deleted }) => changedLine('memory', id, deleted, 'deleted'),
      );
      return 0;
    }
    if (act === 'search') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes memory search <query>', output, out, errOut);
      }
      const found = await readWholeList(async (offset) => {
        const page = await ensureModuleRpc<{ hits: Array<{ record: ListedMemory }>; total?: number }>(
          client, 'mod-memory', 'memory.search', { query: subArgs.slice(1).join(' '), limit: 100, offset }, { autoEnable: false },
        );
        // A daemon up to 4.4.0 gives no total, and only the first ones
        return { items: page.hits.map((hit) => ({ id: hit.record.id, hit })), total: page.total ?? 0 };
      });
      show(
        { memories: found.map(({ hit }) => hit.record), hits: found.map(({ hit }) => hit), total: found.length },
        ({ memories }) => memoryLines(memories, true),
      );
      return 0;
    }
    if (act !== 'list') {
      return emitUsageError(`Unknown memory subcommand "${act}". Usage: goodvibes memory [list|save <title> <content>|delete <id>|search <query>]`, output, out, errOut);
    }
    const memories = await readWholeList(async (offset) => {
      const page = await ensureModuleRpc<{ memories: ListedMemory[]; total?: number }>(
        client, 'mod-memory', 'memory.list', { limit: 500, offset }, { autoEnable: false },
      );
      // A daemon up to 4.4.0 gives no total, and always the first 500
      return { items: page.memories, total: page.total ?? 0 };
    });
    show({ memories }, () => memoryLines(memories, false));
    return 0;
  }

  if (command === 'knowledge') {
    const act = subArgs[0] ?? 'search';
    if (act === 'save') {
      if (!subArgs[1] || !subArgs[2]) {
        return emitUsageError('Usage: goodvibes knowledge save <title> <body>', output, out, errOut);
      }
      show(
        await ensureModuleRpc<{ readonly id: string }>(client, 'mod-knowledge', 'knowledge.upsertNode', { title: subArgs[1], body: subArgs.slice(2).join(' ') }),
        ({ id }) => changedLine('entry', id, true, 'saved'),
      );
      return 0;
    }
    if (act === 'delete') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes knowledge delete <id> [--yes]', output, out, errOut);
      }
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(yes),
        isTty,
        output,
        stdin,
        out,
        errOut,
        prompt: `Delete the entry "${sanitizeDisplayText(subArgs[1])}"?`,
      });
      if (!confirmed) return 2;
      const id = subArgs[1];
      show(
        await ensureModuleRpc<{ readonly deleted?: boolean }>(client, 'mod-knowledge', 'knowledge.deleteNode', { id }, { autoEnable: false }),
        ({ deleted }) => changedLine('entry', id, deleted, 'deleted'),
      );
      return 0;
    }
    if (act !== 'search' && act !== 'list') {
      return emitUsageError(`Unknown knowledge subcommand "${act}". Usage: goodvibes knowledge [search <query>|save <title> <body>|delete <id>]`, output, out, errOut);
    }
    const q = act === 'search' ? subArgs.slice(1).join(' ').trim() : '';
    const found = await readKnowledge(
      (method, params) => ensureModuleRpc(client, 'mod-knowledge', method, params, { autoEnable: false }), q, isInWords ? 0 : undefined,
    );
    show(q ? found : { nodes: found.nodes }, ({ nodes }) => knowledgeLines(nodes, q !== ''));
    return 0;
  }

  if (command === 'skills') {
    const act = subArgs[0];
    if (act === 'discover') {
      show(
        await ensureModuleRpc<{ readonly skills: readonly unknown[] }>(client, 'mod-skills', 'skills.discover', { projectRoot: cwd }, { autoEnable: false }),
        ({ skills }) => foundSkillsLine(skills),
      );
      return 0;
    }
    if (act === 'read') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes skills read <id>', output, out, errOut);
      }
      show(
        await ensureModuleRpc<{ readonly content: string }>(client, 'mod-skills', 'skills.read', { id: subArgs[1], project: cwd, allowUnapproved: true }, { autoEnable: false }),
        ({ content }) => `${stripAllAnsi(content).trimEnd()}\n`,
      );
      return 0;
    }
    if (act === 'approve' || act === 'reject' || act === 'enable' || act === 'disable') {
      if (!subArgs[1]) {
        return emitUsageError(`Usage: goodvibes skills ${act} <id>`, output, out, errOut);
      }
      const patch =
        act === 'approve'
          ? { id: subArgs[1], reviewState: 'approved' }
          : act === 'reject'
            ? { id: subArgs[1], reviewState: 'rejected' }
            : act === 'enable'
              ? { id: subArgs[1], enabled: true }
              : { id: subArgs[1], enabled: false };
      show(await ensureModuleRpc<ChangedSkill>(client, 'mod-skills', 'skills.governance', { ...patch, project: cwd }, { autoEnable: false }), changedSkillLine);
      return 0;
    }
    if (act !== undefined && act !== 'list') {
      return emitUsageError(
        `Unknown skills subcommand "${act}". Usage: goodvibes skills [list|discover|read <id>|approve <id>|reject <id>|enable <id>|disable <id>]`,
        output,
        out,
        errOut,
      );
    }
    await ensureModuleRpc(client, 'mod-skills', 'skills.discover', { projectRoot: cwd }, { autoEnable: false });
    const listed = await ensureModuleRpc<SkillList>(client, 'mod-skills', 'skills.list', { project: cwd }, { autoEnable: false });
    // Always lines without --json, into a file too, as before
    if (output === 'text') out(skillLines(listed));
    else printVal(listed);
    return 0;
  }

  if (command === 'hooks') {
    const act = subArgs[0];
    if (act === 'remove' || act === 'delete') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes hooks remove <id> [--yes]', output, out, errOut);
      }
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(yes),
        isTty,
        output,
        stdin,
        out,
        errOut,
        prompt: `Remove the hook "${sanitizeDisplayText(subArgs[1])}"?`,
      });
      if (!confirmed) return 2;
      const id = subArgs[1];
      show(
        await ensureModuleRpc<{ readonly removed?: boolean }>(client, 'mod-hooks', 'hooks.remove', { id }, { autoEnable: false }),
        ({ removed }) => changedLine('hook', id, removed, 'removed'),
      );
      return 0;
    }
    if (act !== undefined && act !== 'list') {
      return emitUsageError(`Unknown hooks subcommand "${act}". Usage: goodvibes hooks [list|remove <id>]`, output, out, errOut);
    }
    show(
      await ensureModuleRpc<{ readonly rules: readonly ListedHook[] }>(client, 'mod-hooks', 'hooks.list', {}, { autoEnable: false }),
      ({ rules }) => hookLines(rules),
    );
    return 0;
  }

  if (command === 'schedules') {
    const act = subArgs[0];
    if (act === 'delete') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes schedules delete <id> [--yes]', output, out, errOut);
      }
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(yes),
        isTty,
        output,
        stdin,
        out,
        errOut,
        prompt: `Delete the schedule "${sanitizeDisplayText(subArgs[1])}"?`,
      });
      if (!confirmed) return 2;
      const id = subArgs[1];
      show(
        await ensureModuleRpc<{ readonly deleted?: boolean }>(client, 'mod-schedules', 'schedules.delete', { id }, { autoEnable: false }),
        ({ deleted }) => changedLine('schedule', id, deleted, 'deleted'),
      );
      return 0;
    }
    if (act === 'toggle') {
      if (!subArgs[1] || (subArgs[2] !== 'on' && subArgs[2] !== 'off')) {
        return emitUsageError('Usage: goodvibes schedules toggle <id> <on|off>', output, out, errOut);
      }
      const id = subArgs[1];
      const enabled = subArgs[2] === 'on';
      show(
        await ensureModuleRpc<{ readonly ok?: boolean }>(client, 'mod-schedules', 'schedules.toggle', { id, enabled }, { autoEnable: false }),
        ({ ok }) => changedLine('schedule', id, ok, enabled ? 'switched on' : 'switched off'),
      );
      return 0;
    }
    if (act !== undefined && act !== 'list') {
      return emitUsageError(`Unknown schedules subcommand "${act}". Usage: goodvibes schedules [list|delete <id>|toggle <id> <on|off>]`, output, out, errOut);
    }
    const listed = await ensureModuleRpc<ScheduleList>(client, 'mod-schedules', 'schedules.list', {}, { autoEnable: false });
    const schedules = await withProjectNames(client, listed.schedules.map((s) => ({ ...s, when: scheduleTimeText(s, listed.defaultTimeZone) })));
    show({ ...listed, schedules }, scheduleLines);
    return 0;
  }

  if (command === 'trust' || command === 'untrust') {
    if (subArgs.length > 1) {
      return emitUsageError(`Usage: goodvibes ${command} [path]`, output, out, errOut);
    }
    const targetPath = subArgs[0]?.trim() ? resolve(cwd, subArgs[0].trim()) : cwd;
    const trusted = command === 'trust';
    const res = await client.call<{
      path: string;
      trusted: boolean;
      status: 'trusted' | 'untrusted';
      decidedAt: number;
      promotedSkills?: number;
      demotedSkills?: number;
    }>('workspace.trust.set', { path: targetPath, trusted });
    if (output === 'json' || output === 'stream-json') {
      printVal(res);
    } else if (trusted) {
      const skills = res.promotedSkills ? ` Its skills are on (${res.promotedSkills}).` : '';
      out(`GoodVibes trusts this folder now: ${sanitizeDisplayText(res.path)}${skills && `.${skills}`}\n`);
    } else {
      const skills = res.demotedSkills ? ` Its skills are off (${res.demotedSkills}).` : '';
      out(`GoodVibes doesn't trust this folder any more: ${sanitizeDisplayText(res.path)}${skills && `.${skills}`}\n`);
    }
    return 0;
  }

  if (command === 'workflows') {
    const act = subArgs[0];
    if (act === 'run') {
      const waitMode = subArgs.includes('--wait');
      const wfArgs = subArgs.slice(1).filter((a) => a !== '--wait');
      const workflowId = wfArgs[0];
      if (!workflowId) {
        return emitUsageError('Usage: goodvibes workflows run <workflowId> [--wait [--timeout <dur>]]', output, out, errOut);
      }
      const started = await startFromFolder<{ readonly runId: string; readonly status: string }>(
        client,
        'mod-workflows',
        'workflows.start',
        { workflowId },
        cwd,
      );
      if (!waitMode) {
        show(started, ({ runId }) => startedRunLine(runId, 'goodvibes workflows runs'));
        return 0;
      }
      const run = await waitForWorkflowRunCompletion(client, started.runId, started, {
        timeoutMs,
        onAsked: (step) => errOut(askedRunLines(started.runId, step)),
      });
      show(run, endedRunLines);
      if (run.status === 'completed') return 0;
      if (run.status === 'failed') return 1;
      if (run.status === 'cancelled') return 130;
      errOut(`Stopped waiting. The run goes on; \`goodvibes workflows runs\` shows how it ends.\n`);
      return 124;
    }
    if (act === 'runs') {
      const runs = await readWholeList(async (offset) => {
        const page = await ensureModuleRpc<{ readonly runs: readonly ListedRun[]; readonly total?: number }>(
          client, 'mod-workflows', 'workflows.runs', { limit: 100, offset, ...(isInWords ? { withOutput: false } : {}) }, { autoEnable: false },
        );
        return { items: page.runs.map((run) => ({ id: run.runId, run })), total: page.total ?? page.runs.length };
      });
      show({ runs: runs.map(({ run }) => run) }, (all) => workflowRunLines(all.runs));
      return 0;
    }
    if (act === 'approve' || act === 'reject') {
      const [, runId, stepId, ...choice] = subArgs;
      if (!runId || !stepId || (act === 'reject' && choice.length > 0)) {
        return emitUsageError(`Usage: goodvibes workflows ${act} <runId> <stepId>${act === 'approve' ? ' [<choice>]' : ''}`, output, out, errOut);
      }
      show(
        await ensureModuleRpc<WorkflowRunWaitResult>(
          client,
          'mod-workflows',
          'workflows.approveStep',
          { runId, stepId, decision: act, ...(choice.length > 0 ? { choice: choice.join(' ') } : {}), wait: false },
          { autoEnable: false },
        ),
        () => answeredStepLine(stepId, act === 'approve'),
      );
      return 0;
    }
    if (act === 'cancel') {
      const runId = subArgs[1];
      if (!runId) return emitUsageError('Usage: goodvibes workflows cancel <runId>', output, out, errOut);
      show(
        await ensureModuleRpc<{ readonly cancelled: boolean }>(client, 'mod-workflows', 'workflows.cancel', { runId }, { autoEnable: false }),
        ({ cancelled }) => cancelledRunLine(runId, cancelled),
      );
      return 0;
    }
    if (act === 'delete') {
      const id = subArgs[1];
      if (!id) {
        return emitUsageError('Usage: goodvibes workflows delete <workflowId> [--yes]', output, out, errOut);
      }
      const use = await ensureModuleRpc<WorkflowUse>(client, 'mod-workflows', 'workflows.usedBy', { id }, { autoEnable: false });
      const confirmed = await confirmDestructiveCliAction({
        yes: Boolean(yes),
        isTty,
        output,
        stdin,
        out,
        errOut,
        prompt: sanitizeDisplayText([`Delete the workflow "${id}"?`, ...aboutDeletingWorkflow(use)].join(' ')),
      });
      if (!confirmed) return 2;
      show(
        await ensureModuleRpc<{ readonly deleted?: boolean }>(client, 'mod-workflows', 'workflows.delete', { id }, { autoEnable: false }),
        ({ deleted }) => changedLine('workflow', id, deleted, 'deleted'),
      );
      return 0;
    }
    if (act !== undefined && act !== 'list') {
      return emitUsageError(`Unknown workflows subcommand "${act}". Usage: goodvibes workflows [list|run <workflowId> [--wait]|runs|approve <runId> <stepId> [<choice>]|reject <runId> <stepId>|cancel <runId>|delete <workflowId>]`, output, out, errOut);
    }
    const listed = await ensureModuleRpc<{ readonly workflows: ReadonlyArray<ListedWorkflow & { readonly projectId?: string }> }>(
      client, 'mod-workflows', 'workflows.list', {}, { autoEnable: false },
    );
    show({ ...listed, workflows: await withProjectNames(client, listed.workflows) }, ({ workflows }) => workflowLines(workflows));
    return 0;
  }

  if (command === 'channels') {
    const act = subArgs[0];
    if (act === 'send') {
      if (!subArgs[1] || subArgs.length < 3) {
        return emitUsageError('Usage: goodvibes channels send <channelId> <text>', output, out, errOut);
      }
      const channelId = subArgs[1];
      const sent = await ensureModuleRpc<{ readonly delivered?: boolean; readonly error?: string }>(
        client, 'mod-channels', 'channels.send', { channelId, text: subArgs.slice(2).join(' ') },
      );
      if (sent.delivered === false) throw new Error(sent.error ?? 'It was not delivered.');
      show(sent, () => sentLine(channelId));
      return 0;
    }
    if (act !== undefined && act !== 'list') {
      return emitUsageError(`Unknown channels subcommand "${act}". Usage: goodvibes channels [list|send <channelId> <text>]`, output, out, errOut);
    }
    show(
      await ensureModuleRpc<{ readonly profiles: readonly ListedChannel[] }>(client, 'mod-channels', 'channels.listProfiles', {}, { autoEnable: false }),
      ({ profiles }) => channelLines(profiles),
    );
    return 0;
  }

  if (command === 'tailscale') {
    const act = subArgs[0];
    if (act === 'peers') {
      show(
        await ensureModuleRpc<{ readonly peers: readonly TailscaleDevice[] }>(client, 'mod-tailscale', 'tailscale.peers', {}, { autoEnable: false }),
        ({ peers }) => tailscaleDeviceLines(peers),
      );
      return 0;
    }
    if (act !== undefined && act !== 'status') {
      return emitUsageError(`Unknown tailscale subcommand "${act}". Usage: goodvibes tailscale [status|peers]`, output, out, errOut);
    }
    show(await ensureModuleRpc<TailscaleState>(client, 'mod-tailscale', 'tailscale.status', {}, { autoEnable: false }), tailscaleLine);
    return 0;
  }

  if (command === 'ssh') {
    const act = subArgs[0];
    if (act === 'exec') {
      if (!subArgs[1] || subArgs.length < 3) {
        return emitUsageError('Usage: goodvibes ssh exec <hostId> <command>', output, out, errOut);
      }
      await ensureModuleRpc(client, 'mod-ssh', 'ssh.hosts.list');
      const { runSshHostCommand } = await import('./ssh-host-command.ts');
      return runSshHostCommand({
        client,
        hostId: subArgs[1],
        command: subArgs.slice(2).join(' '),
        isJson: output !== 'text',
        streams: input.streams,
        out,
        errOut,
        confirm: isTty ? (prompt) => confirmDestructiveCliAction({ isTty, stdin, out, errOut, prompt }) : undefined,
      });
    }
    if (act !== undefined && act !== 'list' && act !== 'hosts') {
      return emitUsageError(`Unknown ssh subcommand "${act}". Usage: goodvibes ssh [list|exec <hostId> <command>]`, output, out, errOut);
    }
    show(
      await ensureModuleRpc<{ readonly hosts: readonly ListedSshHost[] }>(client, 'mod-ssh', 'ssh.hosts.list', {}, { autoEnable: false }),
      ({ hosts }) => sshHostLines(hosts),
    );
    return 0;
  }

  if (command === 'cluster') {
    const act = subArgs[0];
    if (act === 'route') {
      show(
        await ensureModuleRpc<{ readonly node: { readonly label: string } | null }>(
          client, 'mod-cluster', 'cluster.routeJob', { requiredCapabilities: subArgs.slice(1) }, { autoEnable: false },
        ),
        ({ node }) => machineForTaskLine(node),
      );
      return 0;
    }
    if (act !== undefined && act !== 'list' && act !== 'nodes') {
      return emitUsageError(`Unknown cluster subcommand "${act}". Usage: goodvibes cluster [list|route [capabilities...]]`, output, out, errOut);
    }
    show(
      await ensureModuleRpc<{ readonly nodes: readonly ListedMachine[] }>(client, 'mod-cluster', 'cluster.listNodes', {}, { autoEnable: false }),
      ({ nodes }) => machineLines(nodes),
    );
    return 0;
  }

  if (command === 'browser') {
    const act = subArgs[0];
    if (act === 'open') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes browser open <url>', output, out, errOut);
      }
      show(await ensureModuleRpc<OpenPage>(client, 'mod-browser', 'browser.open', { url: subArgs[1] }), (page) => pageLines([page]));
      return 0;
    }
    if (act === 'close') {
      if (!subArgs[1]) {
        return emitUsageError('Usage: goodvibes browser close <pageId>', output, out, errOut);
      }
      const pageId = subArgs[1];
      show(
        await ensureModuleRpc<{ readonly closed?: boolean }>(client, 'mod-browser', 'browser.close', { pageId }, { autoEnable: false }),
        ({ closed }) => changedLine('page', pageId, closed, 'closed'),
      );
      return 0;
    }
    if (act !== undefined && act !== 'list') {
      return emitUsageError(`Unknown browser subcommand "${act}". Usage: goodvibes browser [list|open <url>|close <pageId>]`, output, out, errOut);
    }
    show(
      await ensureModuleRpc<{ readonly pages: readonly OpenPage[] }>(client, 'mod-browser', 'browser.list', {}, { autoEnable: false }),
      ({ pages }) => pageLines(pages),
    );
    return 0;
  }

  if (command === 'ci') {
    const isWaiting = subArgs.includes('--wait');
    const [act, ...given] = subArgs.filter((one) => one !== '--wait');
    const waitFor = async (id: string): Promise<number> => {
      const { watch, code } = await waitForWatchedChecks(
        <T>(method: string, params: Record<string, unknown>) => ensureModuleRpc<T>(client, 'mod-ci-watch', method, params, { autoEnable: false }),
        id,
        { timeoutMs, tell: (line) => errOut(`${sanitizeDisplayText(line)}\n`) },
      );
      const [row = watch] = await withProjectNames(client, [watch]);
      show({ target: watch }, () => watchedChecksLines([row]));
      if (code !== undefined) return code;
      errOut('Stopped waiting. The checks are still watched; `goodvibes ci` shows how they end.\n');
      return 124;
    };
    if (act === 'add') {
      const [owner, repo, ref, at] = given;
      const forge = WATCHED_FORGES.find(({ id }) => id === at?.toLowerCase())?.id;
      if (!owner || !repo || (at !== undefined && forge === undefined)) {
        return emitUsageError(
          `Usage: goodvibes ci add <owner> <repository> [<branch> [${WATCHED_FORGES.map(({ id }) => id).join('|')}]] [--wait [--timeout <time>]]`, output, out, errOut,
        );
      }
      const added = await ensureModuleRpc<WatchedChecks & { readonly projectId?: string }>(
        client, 'mod-ci-watch', 'ci.watch.add', { ...(forge ? { forge } : {}), owner, repo, ...(ref ? { ref } : {}), from: { cwd } },
      );
      const rows = await withProjectNames(client, [added]);
      if (isInWords || !isWaiting) {
        show(added, () => `${watchedChecksLines(rows)}${sanitizeDisplayText(whatFailureDoes(rows[0]?.project ?? (added.projectId && 'its project')))}\n`);
      }
      return isWaiting ? waitFor(added.id) : 0;
    }
    if (act === 'check') {
      const [id] = given;
      if (!id) {
        return emitUsageError('Usage: goodvibes ci check <id> [--wait [--timeout <time>]]', output, out, errOut);
      }
      if (isWaiting) return waitFor(id);
      show(
        await ensureModuleRpc<{ readonly target: WatchedChecks; readonly checks: readonly WatchedCheck[] }>(
          client, 'mod-ci-watch', 'ci.watch.check', { id }, { autoEnable: false },
        ),
        checkLines,
      );
      return 0;
    }
    if (isWaiting || (act !== undefined && act !== 'list')) {
      const problem = isWaiting ? '--wait stands behind `goodvibes ci add` and `goodvibes ci check`.' : `Unknown ci subcommand "${act}".`;
      return emitUsageError(`${problem} Usage: goodvibes ci [list|add <owner> <repository> [<branch>]|check <id>]`, output, out, errOut);
    }
    const listed = await ensureModuleRpc<{ readonly targets: ReadonlyArray<WatchedChecks & { readonly projectId?: string }>; readonly pauses?: readonly AskingPause[] }>(
      client, 'mod-ci-watch', 'ci.watch.list', { isOpened: true }, { autoEnable: false },
    );
    show({ ...listed, targets: await withProjectNames(client, listed.targets) }, ({ targets, pauses = [] }) =>
      pauses.map((pause) => `${sanitizeDisplayText(askingPauseText(pause))}\n`).join('') + watchedChecksLines(targets));
    return 0;
  }

  return null;
}
