/**
 * The pages that the assistant, its looks and its agents have open in the browser are shown by the apps on all of the user's
 * machines, which can take them over there too. The browser stays where it is: the other machines know which pages are open,
 * and pass on what a window asks for and what the user does in it. A picture only goes over the link when a window asks for it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ASSISTANT_CHAT_ID, RefusedError, type RpcCall, type RpcOutcome } from '@goodvibes/contracts';
import type { BrowsedChat, BrowserControl } from '@goodvibes/contracts/browser-view';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import { asDone, DoneSchema, PassedSchema, resultOf } from './assistant-machines.ts';
import { requestPrincipalStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { machineName } from './mesh-asker.ts';
import { passkeyHolder } from './passkey-gate.ts';

/** A row for each machine, with all pages that are open there. */
const BROWSERS_KIND = 'machine.browsers';
const VIEW_CALL = 'assistant.browser';
const VIEW = 'browser.view.';
/** The setting with the windows that have taken over on another machine. */
const TAKEN_ELSEWHERE = 'assistant.browsersTakenElsewhere';
/** A window that asks for nothing for so long is closed, unless it has taken over. */
const FORGOTTEN_AFTER_MS = 60_000;

const OpenThereSchema = z.array(z.object({
  sessionId: z.string().min(1),
  pages: z.number(),
  title: z.string(),
  takenOverAt: z.number().optional(),
  asks: z.string().optional(),
  askedAt: z.number().optional(),
  /** What the session there is called. */
  agent: z.string().optional(),
  /** The agent it is on the machine that sent it, or that it works for when it is only a part of that one. */
  agentId: z.string().optional(),
  isPart: z.boolean().optional(),
}));
type OpenThere = z.infer<typeof OpenThereSchema>[number];

const TakenSchema = z.object({
  /** The device on which the user has taken over. */
  device: z.string(),
  /** Since when, as that machine says. */
  since: z.number().optional(),
  /** That machine has said it to all, so once it says something else, it is over. */
  isTold: z.boolean(),
});
const TakenWindowsSchema = z.array(z.object({ viewId: z.string(), chat: z.string(), nodeId: z.string(), taken: TakenSchema }));

/** A chat with open pages, as the apps here know it. */
interface OpenPages {
  readonly nodeId: string;
  /** Its id on that machine. */
  readonly there: string;
  readonly chat: BrowsedChat;
}

/** A window of an app on this machine. */
interface AppWindow {
  readonly chat: string;
  nodeId: string;
  /** When it asked for something last. */
  at: number;
  taken?: z.infer<typeof TakenSchema> | undefined;
}

export interface AskedInBrowser {
  readonly id: string;
  readonly what: string;
  readonly agentId: string | undefined;
}

const textIn = (params: unknown, name: string): string | undefined => {
  const value = params !== null && typeof params === 'object' ? (params as Readonly<Record<string, unknown>>)[name] : undefined;
  return typeof value === 'string' ? value : undefined;
};

const askId = (nodeId: string, { sessionId, askedAt }: OpenThere): string => `browser:${nodeId}:${sessionId}:${askedAt}`;

export class AssistantBrowsers {
  private svc: ClusterService | undefined;
  private readonly stops: (() => void)[] = [];
  private readonly windows = new Map<string, AppWindow>();
  /** What the apps were told last, as text. */
  private told = '';
  /** Set while a call is done here for another machine, which has chosen this one. */
  private readonly passed = new AsyncLocalStorage<true>();

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'live' | 'engine' | 'assistantMachines'>,
    private readonly port: {
      invoke(method: string, params: unknown, signal: AbortSignal): Promise<RpcOutcome>;
      /** What `browser.view.chats` answers is different. */
      changed(): void;
    },
  ) {
    const kept = TakenWindowsSchema.safeParse(daemon.sink.getSetting<unknown>(TAKEN_ELSEWHERE, [])).data ?? [];
    for (const { viewId, chat, nodeId, taken } of kept) this.windows.set(viewId, { chat, nodeId, at: Date.now(), taken });
  }

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.svc = svc ?? undefined;
    if (!svc) {
      this.show();
      return;
    }
    const show = (): void => this.show();
    // What was open on that machine before it was off may be closed by now.
    const hear = (nodeId: string): void => { void svc.copies.untilHeard('group', nodeId).then(() => { if (this.svc === svc) this.show(); }); };
    const members = (): void => {
      this.note();
      this.show();
    };
    svc.onMembers.add(members);
    this.stops.push(
      () => { svc.onMembers.delete(members); },
      svc.known.onMet(hear),
      svc.known.onWays(show),
      svc.rows.onTaken(BROWSERS_KIND, show),
      this.daemon.assistantMachines.onMove(show),
      svc.calls.handle(VIEW_CALL, (raw, _from, signal) => this.answerHere(PassedSchema.parse(raw), signal)),
    );
    members();
    for (const nodeId of svc.otherMemberIds()) hear(nodeId);
  }

  private isIts(sessionId: string): boolean {
    return this.daemon.live.assistantHandoff?.whoAsks(sessionId) !== undefined;
  }

  private openHere(): readonly BrowsedChat[] {
    return this.daemon.live.activeBrowserHandle?.views.list() ?? [];
  }

  /** Has the others know which pages are open here now. */
  note(): void {
    const { svc, daemon: { sink, live, engine } } = this;
    if (!svc?.group.isInGroup() || live.daemonStopped || sink.isClosed()) return;
    const { nodeId } = svc.group;
    const open = this.openHere().filter(({ sessionId }) => this.isIts(sessionId)).map((chat): OpenThere => {
      const { sessionId } = chat;
      const agent = sessionId === ASSISTANT_CHAT_ID ? undefined : sink.getSession(sessionId)?.title;
      const agentId = live.assistantHandoff?.agentElsewhere(sessionId);
      return {
        ...chat,
        ...(agent === undefined ? {} : { agent }),
        ...(agentId === undefined ? {} : { agentId, ...(engine.userSessionOf(sessionId) === sessionId ? {} : { isPart: true }) }),
      };
    });
    if (open.length > 0 || svc.rows.get(BROWSERS_KIND, nodeId)) svc.rows.put(BROWSERS_KIND, nodeId, open);
  }

  /** What the other machines have said. A machine is out of sight when it is off, or hasn't said yet what is so since it is on. */
  private rows(): readonly { readonly nodeId: string; readonly isInSight: boolean; readonly open: readonly OpenThere[] }[] {
    const { svc } = this;
    if (!svc) return [];
    return svc.rows.list(BROWSERS_KIND).flatMap(({ id: nodeId, value }) => {
      if (nodeId === svc.group.nodeId) return [];
      const way = svc.known.wayTo(nodeId);
      const isInSight = way !== undefined && (way !== nodeId || svc.copies.isHeard('group', nodeId));
      return [{ nodeId, isInSight, open: OpenThereSchema.safeParse(value).data ?? [] }];
    });
  }

  private openElsewhere(): readonly OpenPages[] {
    const { sink } = this.daemon;
    return this.rows().filter(({ isInSight }) => isInSight).flatMap(({ nodeId, open }) => open.map(({ agentId, isPart, agent, ...chat }): OpenPages => {
      const isSentFromHere = agentId !== undefined && sink.getSession(agentId) !== undefined;
      const known = chat.sessionId === ASSISTANT_CHAT_ID ? {}
        : isSentFromHere && !isPart ? { sessionId: agentId }
          : { under: isSentFromHere ? agentId : ASSISTANT_CHAT_ID, ...(agent === undefined ? {} : { agent }) };
      return { nodeId, there: chat.sessionId, chat: { ...chat, ...known } };
    }));
  }

  /**
   * The open pages the apps here show, each chat once. The assistant can have left some open on a machine it worked on before:
   * those the user has taken over come first, then those of the machine it is on.
   */
  private all(): ReadonlyMap<string, OpenPages> {
    const elsewhere = this.openElsewhere();
    const own = this.svc?.group.nodeId ?? '';
    const assistantIsOn = elsewhere.length === 0 ? undefined : this.daemon.assistantMachines.where()?.nodeId;
    const rank = ({ nodeId, chat }: OpenPages): number => (chat.takenOverAt !== undefined ? 2 : nodeId === assistantIsOn ? 1 : 0);
    const first = new Map<string, OpenPages>();
    for (const each of [...this.openHere().map((chat): OpenPages => ({ nodeId: own, there: chat.sessionId, chat })), ...elsewhere]) {
      const before = first.get(each.chat.sessionId);
      if (!before || rank(each) > rank(before)) first.set(each.chat.sessionId, each);
    }
    return first;
  }

  private show(): void {
    const { live, sink, assistantMachines } = this.daemon;
    if (live.daemonStopped || sink.isClosed()) return;
    this.follow();
    const elsewhere = this.openElsewhere();
    const text = elsewhere.length === 0 ? '' : JSON.stringify([elsewhere, assistantMachines.where()?.nodeId]);
    if (text !== this.told) {
      this.told = text;
      this.port.changed();
    }
    live.assistantWork?.noteElsewhere();
  }

  /** What is asked of the user in the browser of other machines. */
  asked(): readonly AskedInBrowser[] {
    return this.rows().filter(({ isInSight }) => isInSight).flatMap(({ nodeId, open }) => open.flatMap((chat) => (
      chat.asks === undefined ? [] : [{ id: askId(nodeId, chat), what: chat.asks, agentId: chat.agentId }])));
  }

  /** Whether this still waits on another machine, as far as is known here. That one may be off. */
  isAsked(id: string): boolean {
    return this.rows().some(({ nodeId, open }) => open.some((chat) => chat.asks !== undefined && askId(nodeId, chat) === id));
  }

  /** What another machine says to a call about its pages. Undefined when the call is for the browser here. */
  answer(method: string, params: unknown, call: RpcCall): Promise<unknown> | undefined {
    const { svc } = this;
    if (!svc || !method.startsWith(VIEW) || this.passed.getStore()) return undefined;
    const own = svc.group.nodeId;
    if (method === `${VIEW}chats`) {
      const open = [...this.all().values()];
      return open.some(({ nodeId }) => nodeId !== own) ? Promise.resolve({ chats: open.map(({ chat }) => chat) }) : undefined;
    }
    const viewId = textIn(params, 'viewId');
    const chat = textIn(params, 'chat');
    const open = chat === undefined ? undefined : this.all().get(chat);
    // A window goes on asking where it was when all pages there were closed, as the agent may open another one.
    const nodeId = open?.nodeId ?? (viewId === undefined ? undefined : this.windows.get(viewId)?.nodeId);
    if (viewId !== undefined && chat !== undefined) this.noteWindow(viewId, chat, nodeId ?? own);
    // One that may only be loading anew comes back.
    if (viewId !== undefined && method === `${VIEW}leave` && !(params as { readonly isGone?: boolean }).isGone) this.forget(viewId);
    if (nodeId === undefined || nodeId === own) return undefined;
    return this.passOn(svc, nodeId, { method, params: open ? { ...params as object, chat: open.there } : params }, viewId, call.signal);
  }

  private noteWindow(viewId: string, chat: string, nodeId: string): void {
    const now = Date.now();
    const known = this.windows.get(viewId);
    if (known?.chat === chat && known.nodeId === nodeId) {
      known.at = now;
      return;
    }
    if (known) this.forget(viewId);
    if (known && known.nodeId !== nodeId) this.leaveAt(known.nodeId, viewId);
    for (const [id, { at, taken }] of this.windows) if (now - at > FORGOTTEN_AFTER_MS && !taken?.isTold) this.forget(id);
    this.windows.set(viewId, { chat, nodeId, at: now });
  }

  private forget(viewId: string): void {
    const window = this.windows.get(viewId);
    this.windows.delete(viewId);
    if (window?.taken) this.keepTaken();
  }

  /** After a restart, a window that has taken over still has the browser there, and needs no passkey for what is done in it. */
  private keepTaken(): void {
    const { sink } = this.daemon;
    if (sink.isClosed()) return;
    const taken = [...this.windows].flatMap(([viewId, { at: _at, ...window }]) => (window.taken ? [{ viewId, ...window }] : []));
    if (taken.length > 0) sink.setSetting(TAKEN_ELSEWHERE, taken);
    else sink.deleteSetting(TAKEN_ELSEWHERE);
  }

  /** Has the windows ask where the pages are now, as when the assistant works on another machine. */
  private follow(): void {
    if (this.windows.size === 0) return;
    const all = this.all();
    const inSight = new Set(this.rows().filter(({ isInSight }) => isInSight).map(({ nodeId }) => nodeId));
    let isChanged = false;
    for (const [viewId, window] of this.windows) {
      const open = all.get(window.chat);
      const { nodeId, taken } = window;
      // While that machine is out of sight, nobody knows whether it was handed back.
      if (taken && inSight.has(nodeId)) {
        const isSo = open?.nodeId === nodeId && open.chat.takenOverAt !== undefined && open.chat.takenOverAt === taken.since;
        if (isSo !== taken.isTold) {
          window.taken = isSo ? { ...taken, isTold: true } : undefined;
          isChanged = true;
        }
      }
      if (!open || open.nodeId === nodeId) continue;
      this.leaveAt(nodeId, viewId);
      window.nodeId = open.nodeId;
    }
    if (isChanged) this.keepTaken();
  }

  /** The window shows nothing of that machine any more. What it still waits for there comes at once, and then it asks anew. */
  private leaveAt(nodeId: string, viewId: string): void {
    const { svc } = this;
    if (nodeId === svc?.group.nodeId) this.daemon.live.activeBrowserHandle?.views.leave(viewId, false);
    else void svc?.known.call(nodeId, VIEW_CALL, { method: `${VIEW}leave`, params: { viewId } }).catch(() => {});
  }

  private async passOn(
    svc: ClusterService, nodeId: string, call: z.infer<typeof PassedSchema>, viewId: string | undefined, signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const device = passkeyHolder(requestPrincipalStorage.getStore());
    const setTaken = (taken: AppWindow['taken']): void => {
      const window = viewId === undefined ? undefined : this.windows.get(viewId);
      if (!window || (!window.taken && !taken)) return;
      window.taken = taken;
      this.keepTaken();
    };
    try {
      const result = resultOf(DoneSchema.parse(await this.callOnce(svc, nodeId, call, signal)));
      if (call.method === `${VIEW}takeOver`) setTaken({ device, since: (result as BrowserControl).since, isTold: false });
      return result;
    } catch (err) {
      if (!(err instanceof RefusedError)) throw err;
      if (err.code === 'NOT_IN_CONTROL') setTaken(undefined);
      if (err.code === 'LINK_LOST') throw new RefusedError('LINK_LOST', `${machineName(svc, nodeId)} can't be reached at the moment.`);
      throw err;
    }
  }

  /** Each of these calls can be repeated, so one whose answer was lost goes again when that machine can still be reached. */
  private async callOnce(svc: ClusterService, nodeId: string, call: z.infer<typeof PassedSchema>, signal: AbortSignal | undefined): Promise<unknown> {
    try {
      return await svc.known.call(nodeId, VIEW_CALL, call, signal);
    } catch (err) {
      if (!(err instanceof RefusedError) || err.code !== 'LINK_LOST' || !svc.known.isOn(nodeId)) throw err;
      return svc.known.call(nodeId, VIEW_CALL, call, signal);
    }
  }

  private async answerHere({ method, params }: z.infer<typeof PassedSchema>, signal: AbortSignal): Promise<z.infer<typeof DoneSchema>> {
    const chat = textIn(params, 'chat');
    if (!method.startsWith(VIEW) || (chat !== undefined && !this.isIts(chat))) throw new Error(`"${method}" has nothing to do with the browser of the assistant`);
    return asDone(await this.passed.run(true, () => this.port.invoke(method, params, signal)));
  }

  /** Whether a call only goes on with what this device has taken over on another machine. */
  covers(viewId: unknown, device: string): boolean {
    return typeof viewId === 'string' && this.windows.get(viewId)?.taken?.device === device;
  }

  /** For devices that were signed out or removed. */
  forgetDevices(isGone: (device: string) => boolean): void {
    for (const [viewId, { nodeId, taken }] of [...this.windows]) {
      if (!taken || !isGone(taken.device)) continue;
      this.forget(viewId);
      this.leaveAt(nodeId, viewId);
    }
  }
}
