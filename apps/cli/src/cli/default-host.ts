import { lastChat, whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import { HostCall, HostNotPairedError, sameEndpointUrl } from '@goodvibes/client-runtime/hosts';
import type { SessionRecord, ShellSnapshot } from '@goodvibes/contracts';
import { emitUsageError, type ParsedCliArgs } from '../cli-args.ts';
import { forgetRemovedHost, keepWhoAnswered, loadSavedHostProfiles, type SavedHostProfile } from '../cli-hosts.ts';
import { createHostClient, openHost, type OpenHost } from '../host-connection.ts';
import { placeOnHost } from '../session-folder.ts';
import { sanitizeDisplayText } from '../tui/ansi-sanitize.ts';
import type { OpenedWindow } from '../tui/tui-state.ts';
import type { TypedAhead } from '../tui/key-input-buffer.ts';
import { answerSoon } from '../command-failure-text.ts';
import { createDaemonSessionLifecycleState, opensFullScreen, undoSettingsOfRun, type DaemonSessionLifecycleState } from './cmd-daemon-relay.ts';
import type { CliRunOptions } from './cmd-mcp.ts';
import {
  prepareSessionAndMaybeRunHeadless,
  type HeadlessIntakePrepContinue,
  type SessionPrepOrRunResult,
} from './cmd-run.ts';
import type { TypedLines } from './readline-paste.ts';

export interface DefaultHostStart {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly dataDir: string;
  readonly intakePrep: HeadlessIntakePrepContinue;
  readonly typedAhead?: TypedAhead | undefined;
  readonly typedLines?: TypedLines | undefined;
  readonly out: (text: string) => void;
  readonly errOut: (text: string) => void;
}

type Ended = Extract<SessionPrepOrRunResult, { readonly kind: 'exit' }>;

/** A chat on another host, ready to be shown. */
export interface ReadyOnHost extends Extract<SessionPrepOrRunResult, { readonly kind: 'interactive' }> {
  readonly opened: OpenHost;
  readonly parsed: ParsedCliArgs;
  /** What holds there for this run only. */
  readonly lifecycle: DaemonSessionLifecycleState;
}

/** A window that opened on this computer, and may go on on the default host as long as nobody has used it. */
export interface WindowBeforeHost extends Omit<OpenedWindow, 'enter'> {
  /** @param said what the host said when the chat was opened. */
  readonly goOnThere: (ready: ReadyOnHost, said: string) => void;
}

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));
const says = (what: string | undefined): boolean => what !== undefined && what.trim() !== '';

/** Whether the command line says something about the chat, which one that was there before doesn't fit. */
const asksForNewChat = (parsed: ParsedCliArgs): boolean =>
  [parsed.prompt, parsed.driver, parsed.model, parsed.mode, parsed.autonomy, parsed.effort, parsed.systemPrompt].some(says)
  || (parsed.allowedTools?.length ?? 0) > 0
  || (parsed.disallowedTools?.length ?? 0) > 0;

/** What the command line asks for, on a host that doesn't have the folder: `--trust` was meant for that one alone. */
function withoutFolder(parsed: ParsedCliArgs, hasChats: boolean): ParsedCliArgs {
  const goesOn = hasChats && !parsed.resumeSessionId && !asksForNewChat(parsed);
  return { ...parsed, trust: false, ...(goesOn ? { continueLast: true } : {}) };
}

/** Opens or makes the chat of this start on another host. */
async function getReadyOnHost(opened: OpenHost, start: DefaultHostStart, isWindowOpen: boolean): Promise<Ended | ReadyOnHost> {
  const { host, access, client, snapshot } = opened;
  const lifecycle = createDaemonSessionLifecycleState();
  lifecycle.client = client;
  lifecycle.connectAgain = () => createHostClient({ environmentId: host.id, ...access, isFullScreen: false });
  try {
    const place = await placeOnHost(client, snapshot, start.cwd);
    const parsed = place.isSame ? start.parsed : withoutFolder(start.parsed, lastChat(snapshot) !== undefined);
    const ready = await prepareSessionAndMaybeRunHeadless({
      ...start,
      parsed,
      cwd: place.folder,
      wsUrl: access.routes[0]!.url,
      activeClient: client,
      snapshot,
      lifecycle,
      host: { label: host.label, isWindowOpen },
    });
    if (ready.kind === 'interactive') return { ...ready, opened, parsed, lifecycle };
    await leaveHost({ lifecycle, client });
    return ready;
  } catch (err) {
    await leaveHost({ lifecycle, client });
    throw err;
  }
}

/** Nobody has written in the chat since it was made. A copy of another chat was never empty. */
async function removeUnusedChat(client: GoodVibesClient, { id: sessionId, updatedAt }: SessionRecord): Promise<void> {
  const { session, messages } = await client.call<{ session: SessionRecord; messages: readonly unknown[] }>('session.detail', { sessionId, maxChars: 1 });
  if (messages.length === 0 || session.updatedAt === updatedAt) await client.call('session.delete', { sessionId });
}

/**
 * The window closes, and nothing was written or done in the chat that was made for it. It would only stand empty in the
 * list, and `--continue` would open it. It stays when anything about it was changed, from whichever app.
 */
export async function removeEmptyChat(client: GoodVibesClient, { id: sessionId, updatedAt }: SessionRecord): Promise<void> {
  try {
    const { session, messages, queued } = await client.call<{
      session: SessionRecord; messages: readonly unknown[]; queued: readonly unknown[];
    }>('session.detail', { sessionId, maxChars: 1 });
    if (messages.length + queued.length === 0 && session.updatedAt === updatedAt) await client.call('session.delete', { sessionId });
  } catch {
    // It can't be reached any more, or the chat is gone already.
  }
}

/** Leaves a computer the window doesn't stay on: what was made and set there for this start goes with it. */
export async function leaveHost({ lifecycle, client, session, isNewChat }: {
  readonly lifecycle: DaemonSessionLifecycleState;
  readonly client: GoodVibesClient;
  readonly session?: SessionRecord | undefined;
  readonly isNewChat?: boolean | undefined;
}): Promise<void> {
  try {
    await undoSettingsOfRun(lifecycle, client);
    if (session && isNewChat) await removeUnusedChat(client, session);
  } catch {
    // It can't be reached any more.
  } finally {
    client.dispose();
  }
}

const findDefaultHost = (dataDir: string): SavedHostProfile | undefined =>
  loadSavedHostProfiles(dataDir).find(({ id, isDefault }) => isDefault === true && id !== 'local');

const nameOf = ({ label }: SavedHostProfile): string => `“${sanitizeDisplayText(label)}”`;

/** What to add when a command that doesn't go to the default host, such as `goodvibes run`, doesn't find a chat: it may be there. */
export function onlyLookedHere(dataDir: string, wsUrl: string): string {
  const host = findDefaultHost(dataDir);
  return host && !sameEndpointUrl(host.url, wsUrl) ? `. This command looks only on this computer, not on ${nameOf(host)}.` : '';
}

/** Calls the default host from the start on, and brings the window there. */
export class DefaultHostCall {
  private readonly call: HostCall<OpenHost>;
  private moving: { readonly client: GoodVibesClient; readonly isOver: Promise<void> } | undefined;

  constructor(private readonly host: SavedHostProfile, private readonly dataDir: string, private readonly isFullScreen: boolean) {
    this.call = new HostCall(nameOf(host), () => this.openAsLongAsDefault(), ({ client }) => client.dispose());
  }

  /** Another window may remove the host meanwhile, choose another default or change the address. */
  private async openAsLongAsDefault(): Promise<OpenHost | undefined> {
    const host = this.hostAsDefault();
    const opened = host && await openHost(this.dataDir, host, (token) => forgetRemovedHost(this.dataDir, host.id, token), this.isFullScreen);
    if (!opened) return undefined;
    const now = this.hostAsDefault();
    if (now?.url === opened.host.url) return { ...opened, host: keepWhoAnswered(this.dataDir, now, opened.snapshot) };
    opened.client.dispose();
    if (now) throw new Error('its address was changed just now');
    return undefined;
  }

  private hostAsDefault(): SavedHostProfile | undefined {
    const host = findDefaultHost(this.dataDir);
    return host?.id === this.host.id ? host : undefined;
  }

  async stop(): Promise<void> {
    this.call.stop();
    // What it has begun there it also takes back.
    if (this.moving) await answerSoon(this.moving.client, this.moving.isOver);
  }

  /** Opens the chat there when the host has answered by now, or when it is needed for what was asked for. */
  async startThere(start: DefaultHostStart & { readonly wsUrl: string; readonly snapshot: ShellSnapshot }): Promise<Ended | ReadyOnHost | undefined> {
    const { call } = this;
    const { parsed, snapshot } = start;
    const isResumedHere = snapshot.sessions.some(({ id }) => id === parsed.resumeSessionId);
    if (isResumedHere || sameEndpointUrl(this.host.url, start.wsUrl)) {
      call.stop();
      return undefined;
    }
    const isOnlyThere = parsed.resumeSessionId !== undefined || (parsed.continueLast === true && !lastChat(snapshot));
    // The full screen opens with the message, and sends it when it is known where to.
    if (!call.hasTried && (isOnlyThere || (says(parsed.prompt) && !opensFullScreen(start)))) {
      start.out(`Calling ${call.name}…\n`);
      await call.firstTry;
    }
    const opened = call.take();
    if (opened) {
      try {
        return await getReadyOnHost(opened, start, false);
      } catch (err) {
        call.problem = asError(err);
      }
    }
    if (!isOnlyThere || call.isStopped) return undefined;
    const isNotHere = parsed.resumeSessionId ? `The chat ${parsed.resumeSessionId} isn't on this computer.` : 'There is no chat on this computer to --continue.';
    return { kind: 'exit', exitCode: emitUsageError(`${isNotHere} ${call.whyNotThere()}`, parsed.output, start.out, start.errOut) };
  }

  /** Says why the window isn't on the default host, and moves it there as soon as that can be reached, unless it is in use by then. */
  async follow(start: DefaultHostStart, window: WindowBeforeHost): Promise<void> {
    const { call } = this;
    const sayWhy = (): void => {
      const more = call.problem instanceof HostNotPairedError ? ` ${window.howToChoose}` : '';
      window.say(`${call.whyNotThere()} This window is on this computer.${more}`);
    };
    if (!call.hasTried) {
      sayWhy();
      await Promise.race([call.firstTry, call.stopped]);
    }
    if (call.isStopped) return;
    const { problem } = call;
    if (problem) {
      sayWhy();
      window.sendPrompt();
    }
    const opened = await call.untilOpen();
    if (!opened) {
      // It has answered by now, but needs a new pairing code
      if (!call.isStopped && call.problem !== problem) sayWhy();
      return;
    }
    this.moving = { client: opened.client, isOver: this.move(opened, start, window) };
    await this.moving.isOver;
  }

  private async move(opened: OpenHost, start: DefaultHostStart, window: WindowBeforeHost): Promise<void> {
    const { name } = this.call;
    const stay = (): void => window.say(`${name} can be reached now. ${window.howToChoose}`);
    if (window.isUsed()) {
      opened.client.dispose();
      stay();
      return;
    }
    let said = '';
    const hear = (text: string): void => { said += text; };
    try {
      const ready = await getReadyOnHost(opened, { ...start, typedAhead: undefined, out: hear, errOut: hear }, true);
      if (ready.kind === 'exit') {
        window.say(`${said.trim()} This window is on this computer.`);
      } else if (window.isUsed()) {
        await leaveHost({ ...ready, client: opened.client });
        stay();
      } else {
        window.goOnThere(ready, said.trim());
      }
    } catch (err) {
      window.say(`${whyNotDone(`${name} can't be used`, asError(err)).trim().replace(/\.$/, '')}. This window is on this computer.`);
    }
  }
}

/** Calls the default host, when there is one and nothing on the command line says where to work. */
export function callDefaultHost(start: Pick<DefaultHostStart, 'parsed' | 'options' | 'dataDir'>): DefaultHostCall | undefined {
  const { parsed, dataDir } = start;
  if (parsed.standalone || parsed.sshTarget) return undefined;
  const host = findDefaultHost(dataDir);
  return host && new DefaultHostCall(host, dataDir, opensFullScreen(start));
}
