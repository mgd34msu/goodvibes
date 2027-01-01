/** What the agent asks of a device the user has lent to it, from the question to the answer, also over a restart. */
import { randomBytes } from 'node:crypto';
import { unrefTimer, type LentDevice } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import { StoreWhenPossible } from '@goodvibes/sandbox';
import type { DaemonLiveServices, PhoneCommandResultRecord } from './daemon-context.ts';
import type { NoticeAbout } from './device-notices.ts';
import { answerCutOffCalls } from './model-conversation.ts';
import { NO_END, NO_PHONE_ANSWER, type PhoneCommandStore, type StoredPhoneCommand } from './phone-command-store.ts';

/** The tool GoodVibes' own agent asks with. */
export const ASK_DEVICE = 'ask_device';
/** Tells the pages of a device that this needs no answer any more. */
export const PHONE_COMMAND_OVER = 'phone.command.over';

const NOT_WAITED_FOR = 'The agent no longer waits for this.';
const GOODVIBES_ENDED = 'GoodVibes was closed before an answer came from the device.';
const NOT_LENT_ANY_MORE = 'The user has taken this device back, or it is not paired any more.';
const ASK_AGAIN = 'GoodVibes was restarted while it waited for the device. The device still has the request: ask it for the same once more, and you get the answer to that.';

type Args = Readonly<Record<string, unknown>>;

interface Waiting {
  readonly request: StoredPhoneCommand;
  readonly resolve: (answer: PhoneCommandResultRecord) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
  /** The device has got the question. */
  readonly seen: (() => void) | undefined;
}

/** As the device gets it. */
export function requestForDevice({ commandId, deviceId, command, args, issuedAtMs, expiresAtMs }: StoredPhoneCommand): Readonly<Record<string, unknown>> {
  return {
    event: 'phone.command',
    commandId,
    deviceId,
    command,
    ...(args ? { args } : {}),
    issuedAtMs,
    ...(expiresAtMs === NO_END ? {} : { expiresAtMs }),
    createdAt: issuedAtMs,
  };
}

export class DeviceRequests {
  private readonly waiting = new Map<string, Waiting>();
  /** What has become of requests. */
  private readonly ends = new StoreWhenPossible('Storing what has become of a request to a device', () => this.isEnding());

  constructor(
    private readonly store: PhoneCommandStore,
    private readonly sink: EventSink,
    private readonly live: Pick<DaemonLiveServices, 'daemonStopped' | 'remoteAccessService'>,
    private readonly now: () => number,
    /** To the pages that are open on this device. */
    private readonly tell: (deviceId: string, event: Readonly<Record<string, unknown>>) => void,
  ) {}

  /** `lastsMs` is how long it waits for an answer; without it for as long as the device needs. */
  send({ deviceId, command, args, sessionId, lastsMs }: {
    readonly deviceId: string;
    readonly command: string;
    readonly args?: Args | undefined;
    readonly sessionId?: string | undefined;
    readonly lastsMs?: number | undefined;
  }): StoredPhoneCommand {
    const issuedAtMs = this.now();
    const request = this.store.insertPending({
      commandId: `phcmd_${issuedAtMs.toString(36)}_${randomBytes(4).toString('hex')}`,
      deviceId,
      command,
      args,
      issuedAtMs,
      expiresAtMs: lastsMs === undefined ? NO_END : issuedAtMs + lastsMs,
      sessionId,
    });
    this.live.remoteAccessService?.notify({
      deviceId,
      about: `request:${request.commandId}` satisfies NoticeAbout,
      scopes: [],
      title: 'The agent asks this device for something',
      body: 'Open GoodVibes to answer it.',
      // A push holds less than 4 KB. GoodVibes gets the request itself once it is open there.
      data: { kind: 'phone.command', commandId: request.commandId, deviceId },
    });
    this.tell(deviceId, { type: 'phone.command', ...requestForDevice(request) });
    return request;
  }

  waitFor(request: StoredPhoneCommand, seen?: () => void): Promise<PhoneCommandResultRecord> {
    const { commandId, expiresAtMs } = request;
    return new Promise((resolve) => {
      const timer = expiresAtMs === NO_END ? undefined : setTimeout(() => {
        const at = this.now();
        this.ends.keep(() => { this.store.markExpired(commandId, at); });
        this.answer(commandId, { ok: false, error: NO_PHONE_ANSWER });
      }, Math.max(0, expiresAtMs - this.now()));
      if (timer !== undefined) unrefTimer(timer);
      this.waiting.set(commandId, { request, resolve, timer, seen });
    });
  }

  /** Waits until the device has answered. A session that asked for the same before a restart gets the answer to that. */
  async ask(
    sessionId: string,
    { deviceId }: LentDevice,
    command: string,
    args: Args | undefined,
    { signal, seen }: { readonly signal: AbortSignal; readonly seen: () => void },
  ): Promise<PhoneCommandResultRecord> {
    const wanted = JSON.stringify(args ?? {});
    // While that fails, one the session has the answer to already would be taken for this one.
    const before = this.ends.storeAll() ? this.store.listAsked(sessionId).find((asked) => asked.deviceId === deviceId && asked.command === command
      && asked.status !== 'expired' && !this.waiting.has(asked.commandId) && JSON.stringify(asked.args ?? {}) === wanted) : undefined;
    const request = before ?? this.send({ deviceId, command, args, sessionId });
    if (request.status !== 'pending') {
      this.ends.keep(() => this.store.handOver(request.commandId));
      return {
        commandId: request.commandId, deviceId, command, ok: request.status === 'completed',
        output: request.result, error: request.error, completedAt: request.updatedAtMs,
      };
    }
    const answered = this.waitFor(request, seen);
    const stop = (): void => this.giveUp(request, NOT_WAITED_FOR);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    try {
      const answer = await answered;
      this.ends.keep(() => this.store.handOver(request.commandId));
      return answer;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /** The device has looked what is asked of it. */
  seenBy(requests: readonly StoredPhoneCommand[]): void {
    for (const { commandId } of requests) this.waiting.get(commandId)?.seen?.();
  }

  /** The device has answered, and that is stored. Its other pages needn't any more. */
  answered(answer: PhoneCommandResultRecord): void {
    const { commandId, deviceId } = answer;
    this.answer(commandId, answer);
    this.tell(deviceId, { type: PHONE_COMMAND_OVER, commandId, deviceId });
  }

  private answer(commandId: string, { ok, output, error }: Pick<PhoneCommandResultRecord, 'ok' | 'output' | 'error'>): void {
    const waiting = this.waiting.get(commandId);
    if (!waiting) return;
    this.waiting.delete(commandId);
    clearTimeout(waiting.timer);
    const { deviceId, command } = waiting.request;
    waiting.resolve({ commandId, deviceId, command, ok, output, error, completedAt: this.now() });
  }

  /** A turn of the session is over: what it had asked before a restart and not taken up again is wanted no more. */
  endOf(sessionId: string): void {
    if (this.isEnding()) return;
    for (const request of this.store.listAsked(sessionId)) if (!this.waiting.has(request.commandId)) this.giveUp(request, NOT_WAITED_FOR);
  }

  /** This device is lent to the agent no longer. */
  takenBack(deviceId: string): void {
    if (this.isEnding()) return;
    for (const request of this.store.listAsked()) if (request.deviceId === deviceId) this.giveUp(request, NOT_LENT_ANY_MORE);
  }

  /** Call before the sessions go on that a restart cut off: the agent reads at its call how it gets the answer. */
  tellCutOff(): void {
    for (const sessionId of new Set(this.store.listAsked().map((request) => request.sessionId))) {
      answerCutOffCalls(this.sink, sessionId, ({ toolName, status }) => toolName === ASK_DEVICE && (status === 'running' || status === 'cancelled'), ASK_AGAIN);
    }
  }

  /** Call when they go on: nobody waits for what the others had asked. */
  endUnwaited(): void {
    for (const sessionId of new Set(this.store.listAsked().map((request) => request.sessionId))) {
      if (this.sink.getSession(sessionId)?.activeTurnId || this.sink.listQueued(sessionId).length > 0) continue;
      this.endOf(sessionId);
      answerCutOffCalls(this.sink, sessionId, ({ toolName, error }) => toolName === ASK_DEVICE && error === ASK_AGAIN, GOODVIBES_ENDED);
    }
  }

  /** GoodVibes ends. What sessions have asked stays for the next start. */
  stop(): void {
    for (const commandId of [...this.waiting.keys()]) this.answer(commandId, { ok: false, error: GOODVIBES_ENDED });
  }

  private giveUp({ commandId, deviceId, status }: StoredPhoneCommand, error: string): void {
    if (this.isEnding()) return;
    const at = this.now();
    this.ends.keep(() => {
      if (status === 'pending' && this.store.markExpired(commandId, at, error)) {
        this.tell(deviceId, { type: PHONE_COMMAND_OVER, commandId, deviceId });
      }
      this.store.handOver(commandId);
    });
    this.answer(commandId, { ok: false, error });
  }

  private isEnding(): boolean {
    return this.live.daemonStopped || this.sink.isClosed();
  }
}
