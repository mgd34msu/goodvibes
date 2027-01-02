import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { askCanAnswer, nameOfProgram, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  autonomyLevelToPermissionMode,
  firstChars,
  permissionModeToAutonomyLevel,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
  type SessionRecord,
  type ShellSnapshot,
} from '@goodvibes/contracts';
import { emitUsageError, formatHostForUrl, type ParsedCliArgs } from '../cli-args.ts';
import {
  executeHeadlessRun,
  reconcileHeadlessIntakeResume,
  type prepareHeadlessIntakeAndPrompt,
} from '../cli-headless.ts';
import { handleAcpCommand } from '../cli-management-commands.ts';
import { exitCodeForStopReason, HEADLESS_SCHEMA_VERSION, type IntakeBinding } from '../intake-journal.ts';
import { setForRun } from '../run-overrides.ts';
import { folderOfSession, inStartFolder, lastChat, projectToStartIn, type StartedIn } from '../session-folder.ts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
import type { TypedAhead } from '../tui/key-input-buffer.ts';
import type { DaemonSessionLifecycleState } from './cmd-daemon-relay.ts';
import type { CliRunOptions } from './cmd-mcp.ts';
import type { TypedLines } from './readline-paste.ts';
import { askWorkspaceTrust, isFolderRefused, withoutYoloText } from './workspace-trust-question.ts';

const onlyOwnAgent = ({ id, driverId }: SessionRecord): string =>
  `--ssh works only with GoodVibes' own agent. This chat (${id}) is with ${nameOfProgram(driverId)}, which would work on this computer.`;

/** What to do first where nothing is set up that could answer. An older service doesn't say whether that is so. */
async function whyNoAnswer(client: GoodVibesClient, driverId: DriverId | undefined): Promise<string | undefined> {
  const said = await askCanAnswer((method, params) => client.call(method, params), { driverId }).catch(() => undefined);
  if (said?.canAnswer !== false) return undefined;
  return said.why ?? [
    'Nothing is set up yet that can answer. Choose one of these, and run this again:',
    '  goodvibes setup                       Use a program of this computer, such as Claude Code',
    '  goodvibes auth set OPENAI_API_KEY     Store the key of a provider. It asks for the key without showing it',
    '  goodvibes                             Sign in with ChatGPT, use a local model, and everything else there is',
  ].join('\n');
}

export const SHARED_DAEMON_RESTRICTED_CONFIG_PREFIXES = [
  'permissions.',
  'autonomy.',
  'remote.',
  'policy.',
  'security.',
  'sandbox.',
  'cluster.',
  'relay.',
  'auth.',
  'decision.',
  'modules.',
  'embeddings.',
  'events.retention.',
  'update.',
  'mcp.',
  'tailscale.',
  'cloudflare.',
  'peers.',
  'peer.',
  'peer_link.',
  'secrets.',
  'hooks.',
  'channels.',
  'email.',
  'calendar.',
  'payments.',
  'push.',
  'owner.',
  'v3.',
  'local.',
  'session.',
  'safety.',
  'drivers.',
];

export type HeadlessIntakePrepContinue = Extract<
  Awaited<ReturnType<typeof prepareHeadlessIntakeAndPrompt>>,
  { readonly kind: 'ready' }
>;

export type SessionPrepOrRunResult =
  | { readonly kind: 'exit'; readonly exitCode: number }
  | {
      readonly kind: 'interactive';
      readonly project: StartedIn;
      readonly session: SessionRecord;
      /** The chat was made for this start. */
      readonly isNewChat: boolean;
      readonly activeAutonomyLevel: AutonomyLevel | undefined;
      readonly activeModeOverride: PermissionMode | undefined;
      /** Something to say about this start once the chat is open. */
      readonly startNote?: string | undefined;
    };

const setsYolo = (override: { readonly key: string; readonly value: unknown }): boolean =>
  ['autonomy.level', 'permissions.mode'].includes(override.key.toLowerCase()) && override.value === 'yolo';

/**
 * Apply transient `-c/--config` overrides, handle `acp`, resolve/create session, apply
 * transient session overrides & tool rules, and execute `goodvibes run` if requested.
 */
export async function prepareSessionAndMaybeRunHeadless(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly dataDir: string;
  readonly wsUrl: string;
  readonly activeClient: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
  readonly lifecycle: DaemonSessionLifecycleState;
  readonly intakePrep: HeadlessIntakePrepContinue;
  /** What was typed since the program started. */
  readonly typedAhead?: TypedAhead | undefined;
  /** The same where the terminal keeps it until it is read. */
  readonly typedLines?: TypedLines | undefined;
  /** The chat is on another computer. */
  readonly host?: { readonly label: string; readonly isWindowOpen: boolean } | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<SessionPrepOrRunResult> {
  const {
    parsed,
    options,
    cwd,
    dataDir,
    wsUrl,
    activeClient,
    snapshot,
    lifecycle,
    intakePrep,
    host,
    out,
    errOut,
  } = input;

  const {
    intakeJournal,
    tryBuildLocalIntakeBinding,
    resolvedRunPrompt,
    parsedSchemaObj,
    resumedIntakeRecord,
    resolvedIntakeBinding,
    explicitResumeSessionId,
  } = intakePrep;

  let isWithoutYolo = false;
  if (parsed.command !== 'run' && parsed.command !== 'acp') {
    const { typedAhead, typedLines } = input;
    const answer = await askWorkspaceTrust({ options, parsed, cwd, client: activeClient, typedAhead, typedLines, host, out });
    if ('exitCode' in answer) return { kind: 'exit', exitCode: answer.exitCode };
    const wantsYolo = parsed.mode === 'yolo' || parsed.autonomy === 'yolo' || (parsed.configOverrides ?? []).some(setsYolo);
    if (wantsYolo && !parsed.trust && !parsed.sshTarget) {
      // Nobody is asked about the folder of a continued session, but what was said about it counts.
      const continuedId = parsed.resumeSessionId ?? (parsed.continueLast ? lastChat(snapshot)?.id : undefined);
      isWithoutYolo = continuedId
        ? await isFolderRefused(activeClient, folderOfSession(activeClient, continuedId, cwd))
        : answer.isRefused;
    }
  }

  // Apply explicit `-c/--config` overrides (restored in `finally`), NEVER mutating global security-sensitive
  // or admin-only runtime settings on a shared daemon where concurrent sessions or SIGKILL/SIGHUP would inherit/persist them.
  for (const ov of parsed.configOverrides ?? []) {
    const lowerKey = ov.key.toLowerCase();
    if (
      !parsed.standalone
      && lifecycle.embeddedDaemon === null
      && SHARED_DAEMON_RESTRICTED_CONFIG_PREFIXES.some((prefix) => lowerKey.startsWith(prefix))
    ) {
      return {
        kind: 'exit',
        exitCode: emitUsageError(
          `-c ${ov.key} is refused here: it would change this setting for all chats of the running GoodVibes service. Use --standalone with it, or --mode and --autonomy for this chat alone.`,
          parsed.output,
          out,
          errOut,
        ),
      };
    }
    if (isWithoutYolo && setsYolo(ov)) continue;
    let prevBaseline: { readonly exists: boolean; readonly value: unknown } | undefined;
    if (!lifecycle.priorConfigToRestore.has(ov.key)) {
      // Fail closed if baseline cannot be read so a transient RPC error never records
      // `{ exists: false }` and deletes pre-existing user configuration during `finally` cleanup.
      const prev = await activeClient.call<{ exists?: boolean; value: unknown }>('settings.get', { key: ov.key });
      prevBaseline = { exists: Boolean(prev.exists), value: prev.value };
    }
    await activeClient.call('settings.set', { key: ov.key, value: ov.value });
    if (prevBaseline !== undefined && !lifecycle.priorConfigToRestore.has(ov.key)) {
      lifecycle.priorConfigToRestore.set(ov.key, prevBaseline);
    }
  }

  // Handle `goodvibes acp` BEFORE project.upsert(cwd) so GUI IDEs launching from `/` don't fail
  if (parsed.command === 'acp') {
    const exitCode = await handleAcpCommand({ parsed, client: activeClient, stdin: options.stdin, out });
    return { kind: 'exit', exitCode };
  }

  const activeHttpEndpoint = (parsed.standalone || lifecycle.embeddedDaemon !== null)
    ? `http://${formatHostForUrl(parsed.hostname ?? '127.0.0.1')}:${parsed.port ?? 4878}`
    : wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '');
  let effectiveIntakeBinding: IntakeBinding;
  if (resolvedIntakeBinding) {
    effectiveIntakeBinding = resolvedIntakeBinding;
  } else {
    const bindingRes = await tryBuildLocalIntakeBinding(activeHttpEndpoint);
    if (!bindingRes.ok) {
      return {
        kind: 'exit',
        exitCode: emitUsageError(`A run can't start here: ${bindingRes.error}`, parsed.output, out, errOut),
      };
    }
    effectiveIntakeBinding = bindingRes.binding;
  }

  if (parsed.command === 'run' && parsed.intakeResume && resumedIntakeRecord) {
    const resumedCode = await reconcileHeadlessIntakeResume({
      client: activeClient,
      parsed,
      intakeJournal,
      effectiveIntakeBinding,
      resumedIntakeRecord,
      parsedSchemaObj,
      isTty: options.isTty,
      out,
      errOut,
    });
    if (resumedCode !== null) return { kind: 'exit', exitCode: resumedCode };
  }

  // In `--ssh` mode, bind the session's project to an empty non-Git directory beside the
  // session's own data so turn auto-checkpointing and `/undo`/`/retry` NEVER create,
  // prune, or restore Git checkpoints against the operator's local working tree.
  const startHere = async (): Promise<StartedIn> => {
    if (!parsed.sshTarget) return projectToStartIn(activeClient, cwd);
    const sshWorkspaceDir = join(lifecycle.ephemeralStandaloneDir ?? dataDir, 'ssh-workspace');
    mkdirSync(sshWorkspaceDir, { recursive: true, mode: 0o700 });
    return activeClient.call<StartedIn>('project.upsert', { name: `ssh:${parsed.sshTarget}`, path: sshWorkspaceDir });
  };
  let startedHere: StartedIn | undefined;
  /** The project of this folder, which it becomes only for what begins here: a run that goes on in a chat works in the folder of that one. */
  const projectHere = async (): Promise<StartedIn> => (startedHere ??= await startHere());

  if (parsed.trust && !parsed.sshTarget) {
    const continuedId = parsed.resumeSessionId ?? (parsed.continueLast ? lastChat(snapshot)?.id : undefined);
    const continued = snapshot.sessions.find((s) => s.id === continuedId);
    await activeClient.call('workspace.trust.set', {
      path: snapshot.projects.find((p) => p.id === continued?.projectId)?.path ?? (await projectHere()).path,
      trusted: true,
    });
  }

  // Resolve or create session (explicit error on --continue when no prior session exists)
  const effectiveDriverForCreate: DriverId | undefined = parsed.sshTarget ? 'native' : parsed.driver;
  const title = firstChars(resolvedRunPrompt || parsed.prompt || '', 48);
  let session: SessionRecord;
  const existingSessions = snapshot.sessions;
  if (parsed.resumeSessionId) {
    const target = existingSessions.find((s) => s.id === parsed.resumeSessionId);
    if (!target) {
      if ((parsed.intakeRetry || parsed.intakeResume) && !explicitResumeSessionId && resumedIntakeRecord?.sessionId === parsed.resumeSessionId) {
        session = await activeClient.call<SessionRecord>('session.create', {
          ...inStartFolder(await projectHere()),
          ...(title ? { title } : {}),
          ...(effectiveDriverForCreate ? { driverId: effectiveDriverForCreate } : {}),
          ...(parsed.model ? { model: parsed.model } : {}),
        });
      } else {
        const where = host
          ? `. It is neither on this computer nor on “${sanitizeDisplayText(host.label)}”.`
          : (await import('./default-host.ts')).onlyLookedHere(dataDir, wsUrl);
        return { kind: 'exit', exitCode: emitUsageError(`There is no chat ${parsed.resumeSessionId}${where}`, parsed.output, out, errOut) };
      }
    } else {
      if (parsed.sshTarget && target.driverId !== 'native') {
        return {
          kind: 'exit',
          exitCode: emitUsageError(
            onlyOwnAgent(target),
            parsed.output,
            out,
            errOut,
          ),
        };
      }
      session = parsed.forkSession
        ? await activeClient.call<SessionRecord>('session.fork', { sessionId: target.id })
        : target;
    }
  } else if (parsed.continueLast) {
    const last = lastChat(snapshot);
    if (!last) {
      return {
        kind: 'exit',
        exitCode: emitUsageError(`There is no earlier chat to --continue${host ? ` on “${sanitizeDisplayText(host.label)}”` : ''}`, parsed.output, out, errOut),
      };
    }
    if (parsed.sshTarget && last.driverId !== 'native') {
      return {
        kind: 'exit',
        exitCode: emitUsageError(
          onlyOwnAgent(last),
          parsed.output,
          out,
          errOut,
        ),
      };
    }
    session = parsed.forkSession
      ? await activeClient.call<SessionRecord>('session.fork', { sessionId: last.id })
      : last;
  } else {
    const nothingAnswers = parsed.command === 'run' && !parsed.model ? await whyNoAnswer(activeClient, effectiveDriverForCreate) : undefined;
    if (nothingAnswers) {
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: HEADLESS_SCHEMA_VERSION, ok: false, stopReason: 'preflight_failed', error: nothingAnswers })}\n`);
      } else {
        errOut(`${sanitizeDisplayText(nothingAnswers)}\n`);
      }
      return { kind: 'exit', exitCode: exitCodeForStopReason('preflight_failed') };
    }
    session = await activeClient.call<SessionRecord>('session.create', {
      ...inStartFolder(await projectHere()),
      ...(title ? { title } : {}),
      ...(effectiveDriverForCreate ? { driverId: effectiveDriverForCreate } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
    });
  }
  // A continued session goes on with the program and model named now; the saved defaults stay as they are.
  if ((parsed.resumeSessionId || parsed.continueLast) && (effectiveDriverForCreate || parsed.model)) {
    const isOtherProgram = effectiveDriverForCreate !== undefined && effectiveDriverForCreate !== session.driverId;
    if (isOtherProgram || (parsed.model && parsed.model !== session.model)) {
      const { notice, ...updated } = await activeClient.call<SessionRecord & { notice?: string }>('session.update', {
        sessionId: session.id,
        ...(isOtherProgram ? { driverId: effectiveDriverForCreate } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
      });
      session = updated;
      if (notice) errOut(`${sanitizeDisplayText(notice)}\n`);
    }
  }
  if (parsed.sshTarget && session.driverId !== 'native') {
    return {
      kind: 'exit',
      exitCode: emitUsageError(
        onlyOwnAgent(session),
        parsed.output,
        out,
        errOut,
      ),
    };
  }

  // Apply transient per-session overrides (`--mode`, `--autonomy`, `--effort`, `--system-prompt`) via owner-only RPCs
  // (NEVER mutate global daemon autonomy/permission settings for transient CLI flags!)
  const mode = isWithoutYolo && parsed.mode === 'yolo' ? undefined : parsed.mode;
  const activeAutonomyLevel: AutonomyLevel | undefined = isWithoutYolo && parsed.autonomy === 'yolo' ? undefined : parsed.autonomy;
  const activeModeOverride: PermissionMode | undefined = mode ?? (activeAutonomyLevel ? autonomyLevelToPermissionMode(activeAutonomyLevel) : undefined);
  if (mode || activeAutonomyLevel || parsed.effort || parsed.systemPrompt) {
    lifecycle.overrideSessionToRestore = await setForRun(activeClient, session.id, {
      ...(mode ? { permissionMode: mode } : {}),
      ...(activeAutonomyLevel ? { autonomyLevel: activeAutonomyLevel } : {}),
      ...(parsed.effort ? { reasoningEffort: parsed.effort } : {}),
      ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
    });
  }

  // Apply transient session-scoped --allowed-tools / --disallowed-tools rules
  /** What doesn't count as it was given. */
  const warnings: string[] = [];
  if ((parsed.allowedTools?.length ?? 0) > 0 || (parsed.disallowedTools?.length ?? 0) > 0) {
    const ranWith = effectiveDriverForCreate ?? session.driverId;
    if (ranWith !== 'native') {
      warnings.push(`--allowed-tools and --disallowed-tools count for GoodVibes' own agent. ${nameOfProgram(ranWith)}, which this chat runs with, goes by rules of its own.`);
    }
    const beforeRules = await activeClient.call<{ rules: Array<{ id: string; scope?: string; sessionId?: string }> }>('permissions.rules.list', {});
    const knownSessionRuleIds = new Set(
      beforeRules.rules
        .filter((r) => r.scope === 'session' && r.sessionId === session.id)
        .map((r) => r.id),
    );
    const addTransientRule = async (toolName: string, action: 'allow' | 'deny'): Promise<void> => {
      const res = await activeClient.call<{
        rules?: Array<{ id: string; scope?: string; sessionId?: string }>;
        saved?: { remark?: string };
      }>('permissions.rules.add', {
        scope: 'session',
        sessionId: session.id,
        toolName,
        action,
        isForRun: true,
      });
      if (res.saved?.remark && ranWith === 'native') {
        warnings.push(`${action === 'allow' ? '--allowed-tools' : '--disallowed-tools'} ${toolName}: ${res.saved.remark}`);
      }
      for (const r of res.rules ?? []) {
        if (r.scope === 'session' && r.sessionId === session.id && !knownSessionRuleIds.has(r.id)) {
          knownSessionRuleIds.add(r.id);
          lifecycle.transientRuleIds.push(r.id);
        }
      }
    };
    for (const toolName of parsed.allowedTools ?? []) {
      await addTransientRule(toolName, 'allow');
    }
    for (const toolName of parsed.disallowedTools ?? []) {
      await addTransientRule(toolName, 'deny');
    }
  }

  if (parsed.command === 'run') {
    const exitCode = await executeHeadlessRun(
      activeClient,
      session.id,
      { ...parsed, prompt: resolvedRunPrompt.trim() },
      out,
      errOut,
      options.stdinText,
      parsedSchemaObj,
      {
        intakeJournal,
        binding: effectiveIntakeBinding,
        resumedRecord: resumedIntakeRecord,
      },
      options.isTty,
      Boolean(parsed.standalone || lifecycle.embeddedDaemon !== null),
      warnings,
    );
    return { kind: 'exit', exitCode };
  }

  const opensAt = activeAutonomyLevel
    ?? (activeModeOverride ? permissionModeToAutonomyLevel(activeModeOverride) : undefined)
    ?? session.autonomyLevel
    ?? snapshot.autonomyLevel
    ?? permissionModeToAutonomyLevel(snapshot.permissionMode);
  const startNotes = [
    ...(isWithoutYolo && opensAt !== 'yolo' ? [withoutYoloText(opensAt)] : []),
    ...warnings.map(sanitizeDisplayText),
  ];
  return {
    kind: 'interactive',
    project: await projectHere(),
    session,
    isNewChat: !snapshot.sessions.some(({ id }) => id === session.id),
    activeAutonomyLevel,
    activeModeOverride,
    ...(startNotes.length > 0 ? { startNote: startNotes.join('\n') } : {}),
  };
}
