/**
 * What the command line sets only for as long as it runs: the level, the effort and the instructions of a chat, tools for it,
 * and settings. It says so when it ends. When it can't any more, because it was killed or cut off, the service gives all of it
 * back once the connection is gone and the chat isn't at work any more, or at its next start when it was ended too.
 */
import { isDeepStrictEqual } from 'node:util';
import type { AutonomyLevel, PermissionMode } from '@goodvibes/contracts';
import type { RememberedRule } from '@goodvibes/policy';
import { z } from 'zod';
import { requestLoginStorage, requestPrincipalStorage } from './auth-principals.ts';
import { setChatOverrides } from './chat-overrides.ts';
import type { DaemonContext } from './daemon-context.ts';
import { isWorking } from './project-moves.ts';

/** By the run, a `Loan`. */
export const RUN_LOANS_SETTING = 'runs.loans';

export const RunIdSchema = z.string().min(8).max(64).describe('The run of the command line for which alone this counts, as `run.end` names it');

interface Place {
  /** Undefined for a setting. */
  readonly sessionId?: string | undefined;
  /** `level`, `reasoningEffort` or `systemPrompt` of the chat, or the name of the setting. */
  readonly name: string;
}

interface Lent extends Place {
  readonly before: unknown;
  readonly during: unknown;
}

interface Loan {
  /** The run was gone, and everything is as it was before. */
  readonly isBack: boolean;
  readonly lent: readonly Lent[];
  readonly rules: readonly RememberedRule[];
  /** Its messages that had to wait for their turn. */
  readonly sent?: readonly string[] | undefined;
}

const isSamePlace = (a: Place, b: Place): boolean => a.sessionId === b.sessionId && a.name === b.name;

/** Without what isn't set, as it is stored. */
const asStored = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)) as unknown);

const sayNotBack = (why: string): void => {
  console.error(`What was set for one run of the command line could not be taken back: ${why}`);
};

export class RunLoans {
  private readonly loans: Map<string, Loan>;
  /** The connection of each run that is there. */
  private readonly connections = new Map<string, object>();
  private readonly ended = new WeakSet<object>();
  private lastChange: Promise<void> = Promise.resolve();

  constructor(private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'policy' | 'registry' | 'live' | 'narrowSessionCeiling'>) {
    const { sink } = daemon;
    this.loans = new Map(Object.entries(sink.getSetting<Record<string, Loan>>(RUN_LOANS_SETTING, {})));
    sink.subscribe(({ event }) => {
      switch (event.type) {
        case 'session.updated':
          if (!isWorking(event.session)) sink.whenAllTold(() => this.goOnFor(event.session.id));
          break;
        case 'turn.completed':
        case 'turn.cancelled':
        case 'turn.failed':
          this.goOnBeforeNext(event.sessionId);
          break;
        case 'queue.enqueued':
          this.noteWaiting(event.item.id);
          break;
        case 'session.deleted':
          this.forget(event.sessionId);
          break;
      }
    });
  }

  /** What is left of runs that ended together with the service goes back, where no reply goes on. */
  goOnAfterStart(): void {
    for (const [id, loan] of this.loans) {
      const chats = this.chatsOf(loan);
      if (chats.size === 0) this.goOn(id);
      for (const chat of chats) this.daemon.engine.whenTurnsMayBegin(chat, () => this.goOn(id));
    }
  }

  /** Does `set` for this run alone, when one is named. */
  async lend<T>(id: string | undefined, places: readonly Place[], set: () => Promise<T>): Promise<T> {
    if (id === undefined || places.length === 0) return await set();
    const before = places.map((place) => this.read(place));
    const done = await set();
    const { lent, rules, sent } = this.loanOf(id);
    const known = places.map((place) => lent.find((one) => isSamePlace(one, place)));
    this.keep(id, {
      isBack: false,
      rules,
      sent,
      lent: [
        ...lent.filter((one) => !known.includes(one)),
        ...places.map((place, at) => ({ ...place, before: known[at] ? known[at].before : before[at], during: this.read(place) })),
      ],
    });
    this.noteConnection(id);
    return done;
  }

  lendRule(id: string, rule: RememberedRule): void {
    const { rules, ...rest } = this.loanOf(id);
    this.keep(id, { ...rest, isBack: false, rules: [...rules, rule] });
    this.noteConnection(id);
  }

  /** The run is over. */
  async end(id: string): Promise<void> {
    this.connections.delete(id);
    await this.inTurn(async () => {
      if (this.loans.get(id)?.isBack === false) await this.giveBack(id);
      this.keep(id, undefined);
    });
  }

  /** The run was cut off and is there again. It gets what was lent to it, unless something else was chosen meanwhile. */
  async rejoin(id: string): Promise<void> {
    if (!this.loans.has(id)) return;
    this.noteConnection(id);
    await this.inTurn(async () => {
      const loan = this.loans.get(id);
      if (!loan?.isBack || !this.connections.has(id)) return;
      const lent = loan.lent.filter((one) => isDeepStrictEqual(this.read(one), one.before));
      for (const one of lent) await this.write(one, one.during);
      for (const rule of loan.rules) this.daemon.policy.remember(rule as Parameters<DaemonContext['policy']['remember']>[0]);
      this.keep(id, { ...loan, lent, isBack: false });
    });
  }

  connectionEnded(connection: object): void {
    this.ended.add(connection);
    for (const [id, one] of this.connections) {
      if (one !== connection) continue;
      this.connections.delete(id);
      this.goOn(id);
    }
  }

  private noteConnection(id: string): void {
    const connection = requestLoginStorage.getStore()?.connection;
    if (!connection) return;
    if (!this.ended.has(connection)) this.connections.set(id, connection);
    else this.goOn(id);
  }

  /** A message of a run that waits is answered with what the run has, also when the run is gone by then. */
  private noteWaiting(messageId: string): void {
    const connection = requestLoginStorage.getStore()?.connection;
    for (const [id, one] of this.connections) {
      const loan = one === connection ? this.loans.get(id) : undefined;
      if (loan && !loan.isBack) this.keep(id, { ...loan, sent: [...loan.sent ?? [], messageId] });
    }
  }

  private loanOf(id: string): Pick<Loan, 'lent' | 'rules' | 'sent'> {
    const loan = this.loans.get(id);
    return loan && !loan.isBack ? loan : { lent: [], rules: [] };
  }

  private goOnFor(sessionId: string): void {
    for (const [id, loan] of this.loans) if (this.chatsOf(loan).has(sessionId)) this.goOn(id);
  }

  private chatsOf({ lent, rules }: Loan): ReadonlySet<string> {
    return new Set([...lent, ...rules].flatMap(({ sessionId }) => sessionId ?? []));
  }

  /** The same right when a reply has ended: the next message waits for it, and so gets nothing that another run had. */
  private goOnBeforeNext(sessionId: string): void {
    const { engine } = this.daemon;
    const areGone = [...this.loans].filter(([id, loan]) => !loan.isBack && !this.connections.has(id) && this.chatsOf(loan).has(sessionId));
    if (areGone.length === 0) return;
    engine.whenTurnsMayBegin(sessionId, () => {
      void engine.whileNoTurnBegins(sessionId, async () => {
        // Everybody hears that the reply has ended before they hear of this.
        await Promise.resolve();
        for (const [id] of areGone) await this.giveBackIfGone(id);
      }, () => {}).catch((err: unknown) => this.sayUnlessEnding(err));
    });
  }

  private goOn(id: string): void {
    if (this.isGone(id)) void this.giveBackIfGone(id);
  }

  /** Whether the run is gone and the agent no longer at work on what it wrote. */
  private isGone(id: string): boolean {
    const loan = this.loans.get(id);
    if (!loan || loan.isBack || this.connections.has(id) || this.isEnding()) return false;
    const { sink, engine } = this.daemon;
    const { sent = [] } = loan;
    return [...this.chatsOf(loan)].every((chat) => {
      const session = sink.getSession(chat);
      if (!session) return true;
      const isWaitedFor = sent.length > 0 && sink.listQueued(chat).some((message) => sent.includes(message.id));
      return !isWaitedFor && !isWorking(session) && !engine.isCutOffByPause(chat);
    });
  }

  private async giveBackIfGone(id: string): Promise<void> {
    await this.inTurn(async () => { if (this.isGone(id)) await this.giveBack(id); });
  }

  private async giveBack(id: string): Promise<void> {
    const loan = this.loans.get(id);
    if (!loan) return;
    for (const one of loan.lent.toReversed()) {
      // The rest goes back at the next start
      if (this.isEnding()) return;
      if (!this.passOn(id, one) && isDeepStrictEqual(this.read(one), one.during)) await this.write(one, one.before);
    }
    for (const rule of loan.rules) if (rule.id) this.daemon.policy.revokeRule(rule.id);
    this.keep(id, { ...loan, isBack: true });
  }

  /** Another run came after this one and found what this one had set. What was there before that is now what it gives back. */
  private passOn(id: string, lent: Lent): boolean {
    for (const [other, loan] of this.loans) {
      const heir = other === id || loan.isBack ? undefined
        : loan.lent.find((one) => isSamePlace(one, lent) && isDeepStrictEqual(one.before, lent.during));
      if (!heir) continue;
      this.keep(other, { ...loan, lent: loan.lent.map((one) => (one === heir ? { ...one, before: lent.before } : one)) });
      return true;
    }
    return false;
  }

  private forget(sessionId: string): void {
    for (const [id, loan] of this.loans) {
      if (!this.chatsOf(loan).has(sessionId)) continue;
      const lent = loan.lent.filter((one) => one.sessionId !== sessionId);
      const rules = loan.rules.filter((one) => one.sessionId !== sessionId);
      this.keep(id, lent.length + rules.length > 0 ? { ...loan, lent, rules } : undefined);
    }
  }

  private read({ sessionId, name }: Place): unknown {
    const { sink, engine } = this.daemon;
    if (sessionId === undefined) return sink.hasSetting(name) ? { value: sink.getSetting<unknown>(name, null) } : null;
    const { permissionMode, autonomyLevel, ...own } = engine.getSessionOverrides(sessionId) ?? {};
    if (name !== 'level') return asStored(own[name as 'reasoningEffort' | 'systemPrompt']);
    return permissionMode === undefined && autonomyLevel === undefined ? null : asStored({ permissionMode, autonomyLevel });
  }

  private async write({ sessionId, name }: Place, value: unknown): Promise<void> {
    if (sessionId === undefined) {
      if (value === null) await this.call('settings.delete', { key: name });
      else await this.call('settings.set', { key: name, value: (value as { readonly value: unknown }).value });
      return;
    }
    // Nothing counts any more in a chat that was closed
    if (this.daemon.sink.getSession(sessionId)?.status === 'closed') return;
    if (name !== 'level') {
      setChatOverrides(this.daemon, sessionId, { [name]: value });
      return;
    }
    const { permissionMode, autonomyLevel = null } = (value ?? {}) as { readonly permissionMode?: PermissionMode; readonly autonomyLevel?: AutonomyLevel };
    setChatOverrides(this.daemon, sessionId, permissionMode && !autonomyLevel ? { permissionMode } : { autonomyLevel });
  }

  private async call(method: string, params: Readonly<Record<string, unknown>>): Promise<void> {
    // It is the service that asks, not whoever caused this
    const answer = await requestPrincipalStorage.exit(() => this.daemon.registry.invoke(method, params));
    if (!answer.ok) sayNotBack(answer.message);
  }

  private isEnding(): boolean {
    return this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  private async inTurn(change: () => Promise<void>): Promise<void> {
    this.lastChange = this.lastChange.then(change).catch((err: unknown) => this.sayUnlessEnding(err));
    await this.lastChange;
  }

  private sayUnlessEnding(err: unknown): void {
    if (!this.isEnding()) sayNotBack(err instanceof Error ? err.message : String(err));
  }

  private keep(id: string, loan: Loan | undefined): void {
    if (loan) this.loans.set(id, loan);
    else this.loans.delete(id);
    const { sink } = this.daemon;
    if (sink.isClosed()) return;
    const open = [...this.loans].filter(([, { isBack }]) => !isBack);
    if (open.length > 0) sink.setSetting(RUN_LOANS_SETTING, Object.fromEntries(open));
    else if (sink.hasSetting(RUN_LOANS_SETTING)) sink.deleteSetting(RUN_LOANS_SETTING);
  }
}
