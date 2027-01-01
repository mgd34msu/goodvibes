/**
 * The pages that the assistant, its looks and its agents have open in the browser are shown by the apps on all of the user's
 * machines, which can take them over there too. The browser stays where it is: the other machines know which pages are open,
 * and pass on what a window asks for and what the user does in it. A picture only goes over the link when a window asks for it.
 * While that machine can't be reached, the apps say so. What the user hands back meanwhile goes there once it can be.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ASSISTANT_CHAT_ID, RefusedError, type RpcCall, type RpcOutcome } from '@goodvibes/contracts';
import type { BrowsedChat, BrowserAway, BrowserControl, BrowserHandedBack } from '@goodvibes/contracts/browser-view';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import { asDone, DoneSchema, PassedSchema, resultOf } from './assistant-machines.ts';
import { requestPrincipalStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import type { PageContexts } from './mcp-pages.ts';
import { askWhileThere, machineName } from './mesh-request-client.ts';
import { passkeyHolder } from './passkey-gate.ts';

/** A row for each machine, with all pages that are open there. */
const BROWSERS_KIND = 'machine.browsers';
/** What was handed back while its machine couldn't be reached. That one does it, whichever machine it hears it from. */
const HANDED_BACK_KIND = 'browser.handedBack';
/** For a machine that can't be reached: which of its pages the assistant has been told of. */
const TOLD_KIND = 'browser.toldAway';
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
  /** GoodVibes has ended there. */
  isClosed: z.boolean().optional(),
}));
type OpenThere = z.infer<typeof OpenThereSchema>[number];

const HandedBackSchema = z.object({
  nodeId: z.string(),
  /** Its id on that machine. */
  chat: z.string(),
  /** Since when the user had it there. Once they have taken over anew there, this no longer counts. */
  since: z.number().optional(),
  /** Only this window has left, and `isGone` when it may be loading anew. */
  viewId: z.string().optional(),
  isGone: z.boolean().optional(),
});

const TakenSchema = z.object({
  nodeId: z.string(),
  /** Its id on that machine. */
  there: z.string(),
  /** The device on which the user has taken over. */
  device: z.string(),
  /** Since when, as that machine says. */
  since: z.number().optional(),
  /** That machine has said it to all, so once it says something else, it is over. */
  isTold: z.boolean(),
});
type Taken = z.infer<typeof TakenSchema>;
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
  /** Where it looks. */
  nodeId: string;
  /** When it asked for something last. */
  at: number;
  /** Where it has the browser. That can be on a machine that can't be reached, while it looks at a page on another one. */
  taken?: Taken | undefined;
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

const askId = (nodeId: string, { sessionId, askedAt }: Pick<BrowsedChat, 'sessionId' | 'askedAt'>): string => `browser:${nodeId}:${sessionId}:${askedAt}`;
/** Names what the user was asked in the browser, and that they had taken it over. */
const needOf = ({ askedAt, takenOverAt }: BrowsedChat): string => `${askedAt ?? ''} ${takenOverAt ?? ''}`;
const isLinkLost = (err: unknown): boolean => err instanceof RefusedError && err.code === 'LINK_LOST';

/** What the assistant reads when a page is out of reach in which the user was to do something, or was. */
function goneText({ asks, takenOverAt }: BrowsedChat, { machine, isClosed, isHandedBack }: BrowserAway): string {
  const where = `the browser on ${machine}, which ${isClosed ? 'is off' : 'is off or can\'t be reached now'}`;
  const again = 'Don\'t use the pages you had open there. If something is still to be done in them, open them anew with browser_open: that opens them on this computer.';
  const request = asks === undefined ? '' : ` You had asked them to do this there: "${asks}"`;
  if (isHandedBack && !isClosed) return `The user has handed back ${where}. You have it again as soon as that computer can be reached.${request}\n${again}`;
  if (takenOverAt !== undefined) return `The user had taken over ${where}.${request}\n${again}`;
  return `The user can't get to the page in which you asked them to do something: it was open in ${where}.${request}\n${again} Then ask them again.`;
}

export class AssistantBrowsers {
  private svc: ClusterService | undefined;
  private readonly stops: (() => void)[] = [];
  private readonly windows = new Map<string, AppWindow>();
  /** The windows that left while the machine on which they had the browser couldn't be reached. One that was only loading anew comes back. */
  private readonly leftLater = new Set<string>();
  /** What the apps were told last, as text. */
  private told = '';
  /** Set while a call is done here for another machine, which has chosen this one. */
  private readonly passed = new AsyncLocalStorage<true>();

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'live' | 'engine' | 'assistantMachines'> & { readonly pageContexts: Pick<PageContexts, 'note'> },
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
    for (const { viewId } of this.handedBack()) if (viewId !== undefined) this.leftLater.add(viewId);
    const show = (): void => this.show();
    // What was open on that machine before it was off may be closed by now.
    const hear = (nodeId: string): void => { void svc.copies.untilHeard('group', nodeId).then(() => { if (this.svc === svc) this.show(); }); };
    const members = (): void => {
      this.forgetRemoved(svc);
      this.note();
    };
    svc.onMembers.add(members);
    this.stops.push(
      () => { svc.onMembers.delete(members); },
      svc.known.onMet(hear),
      svc.known.onWays(show),
      svc.rows.onTaken(BROWSERS_KIND, show),
      svc.rows.onTaken(HANDED_BACK_KIND, () => {
        this.takeHandedBack(svc);
        this.show();
      }),
      this.daemon.assistantMachines.onMove(show),
      svc.calls.handle(VIEW_CALL, (raw, _from, signal) => this.answerHere(PassedSchema.parse(raw), signal)),
    );
    members();
    this.takeHandedBack(svc);
    for (const nodeId of svc.otherMemberIds()) hear(nodeId);
  }

  private isIts(sessionId: string): boolean {
    return this.daemon.live.assistantHandoff?.whoAsks(sessionId) !== undefined;
  }

  private openHere(): readonly BrowsedChat[] {
    return this.daemon.live.activeBrowserHandle?.views.list() ?? [];
  }

  /** To be called when the pages here have changed: the others are told, and one here can go before one that is out of reach. */
  note(): void {
    if (this.daemon.live.daemonStopped) return;
    this.tellOthers(false);
    this.show();
  }

  /** GoodVibes ends here, and the browser with it. To be called while the others still hear of it. */
  end(): void {
    this.tellOthers(true);
  }

  private tellOthers(isClosed: boolean): void {
    const { svc, daemon: { sink, live, engine } } = this;
    if (!svc?.group.isInGroup() || sink.isClosed()) return;
    const { nodeId } = svc.group;
    const open = this.openHere().filter(({ sessionId }) => this.isIts(sessionId)).map((chat): OpenThere => {
      const { sessionId } = chat;
      const agent = sessionId === ASSISTANT_CHAT_ID ? undefined : sink.getSession(sessionId)?.title;
      const agentId = live.assistantHandoff?.agentElsewhere(sessionId);
      return {
        ...chat,
        ...(agent === undefined ? {} : { agent }),
        ...(agentId === undefined ? {} : { agentId, ...(engine.userSessionOf(sessionId) === sessionId ? {} : { isPart: true }) }),
        ...(isClosed ? { isClosed } : {}),
      };
    });
    if (open.length > 0 || svc.rows.get(BROWSERS_KIND, nodeId)) svc.rows.put(BROWSERS_KIND, nodeId, open);
  }

  /** What the other machines have said. A machine is out of sight when it can't be reached, or hasn't said yet what is so since it can be. */
  private rows(): readonly { readonly nodeId: string; readonly isInSight: boolean; readonly open: readonly OpenThere[] }[] {
    const { svc } = this;
    if (!svc) return [];
    const others = new Set(svc.otherMemberIds());
    return svc.rows.list(BROWSERS_KIND).flatMap(({ id: nodeId, value }) => {
      if (!others.has(nodeId)) return [];
      const isInSight = svc.known.isAnswering(nodeId) && (svc.known.wayTo(nodeId) !== nodeId || svc.copies.isHeard('group', nodeId));
      return [{ nodeId, isInSight, open: OpenThereSchema.safeParse(value).data ?? [] }];
    });
  }

  private openElsewhere(): readonly OpenPages[] {
    const { daemon: { sink }, svc } = this;
    if (!svc) return [];
    const handedBack = this.handedBack();
    return this.rows().flatMap(({ nodeId, isInSight, open }) => open.flatMap(({ agentId, isPart, agent, isClosed, ...chat }): readonly OpenPages[] => {
      const { sessionId: there, asks } = chat;
      const isSentFromHere = agentId !== undefined && sink.getSession(agentId) !== undefined;
      const known = there === ASSISTANT_CHAT_ID ? {}
        : isSentFromHere && !isPart ? { sessionId: agentId }
          : { under: isSentFromHere ? agentId : ASSISTANT_CHAT_ID, ...(agent === undefined ? {} : { agent }) };
      if (isInSight) return isClosed ? [] : [{ nodeId, there, chat: { ...chat, ...known } }];
      const taken = this.takenThere(nodeId, there);
      const backs = handedBack.filter((back) => back.nodeId === nodeId && back.chat === there);
      // A window that took over right before the link was lost knows more than the row of that machine.
      const takenOverAt = chat.takenOverAt ?? [...taken, ...backs].find(({ since }) => since !== undefined)?.since;
      const isHandedBack = takenOverAt !== undefined && backs.some(({ since, viewId }) => since === takenOverAt && (viewId === undefined || taken.length === 0));
      const browsed = { ...chat, ...known, ...(takenOverAt === undefined ? {} : { takenOverAt }) };
      // Of a page that was closed there is something to say until the assistant knows it. Of its agents there, their entries say it.
      if (isClosed && (there !== ASSISTANT_CHAT_ID || (asks === undefined && takenOverAt === undefined) || this.isKnownGone(nodeId, browsed))) return [];
      const away: BrowserAway = { machine: machineName(svc, nodeId), ...(isClosed ? { isClosed } : {}), ...(isHandedBack ? { isHandedBack } : {}) };
      return [{ nodeId, there, chat: { ...browsed, away } }];
    }));
  }

  /**
   * The open pages the apps here show, each chat once. The assistant can have left some open on a machine it worked on before:
   * those the user has taken over come first, then those of the machine its chat is at work on. What is out of reach comes after
   * a page that can be used.
   */
  private all(elsewhere = this.openElsewhere()): ReadonlyMap<string, OpenPages> {
    const own = this.svc?.group.nodeId ?? '';
    const chatIsOn = elsewhere.length === 0 ? undefined : this.daemon.assistantMachines.chatIsOn();
    const rank = ({ nodeId, chat: { away, takenOverAt } }: OpenPages): number => {
      const isTaken = takenOverAt !== undefined;
      if (away) return isTaken ? 1.5 : 0;
      return isTaken ? 3 : nodeId === chatIsOn ? 2 : 1;
    };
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
    const elsewhere = this.openElsewhere();
    const all = this.all(elsewhere);
    this.follow(all);
    this.noteGone(all.get(ASSISTANT_CHAT_ID));
    const text = elsewhere.length === 0 ? '' : JSON.stringify([elsewhere, assistantMachines.chatIsOn()]);
    if (text !== this.told) {
      this.told = text;
      this.port.changed();
    }
    live.assistantWork?.noteElsewhere();
  }

  /** What this chat asks of the user in the browser here, under the name by which the other machines know it. */
  askedHere(sessionId: string): string | undefined {
    const chat = this.openHere().find((each) => each.sessionId === sessionId);
    return chat?.asks === undefined ? undefined : askId(this.svc?.group.nodeId ?? '', chat);
  }

  /** What is asked of the user in the browser of other machines. */
  asked(): readonly AskedInBrowser[] {
    return this.rows().filter(({ isInSight }) => isInSight).flatMap(({ nodeId, open }) => open.flatMap((chat) => (
      chat.asks === undefined || chat.isClosed ? [] : [{ id: askId(nodeId, chat), what: chat.asks, agentId: chat.agentId }])));
  }

  /** Whether this still waits on another machine, as far as is known here. That one may be off. */
  isAsked(id: string): boolean {
    return this.rows().some(({ nodeId, open }) => open.some((chat) => chat.asks !== undefined && !chat.isClosed && askId(nodeId, chat) === id));
  }

  // ---------------------------------------------------------------------------
  // Pages that are out of reach
  // ---------------------------------------------------------------------------

  private isKnownGone(nodeId: string, chat: BrowsedChat): boolean {
    return this.svc?.rows.get(TOLD_KIND, nodeId)?.value === needOf(chat);
  }

  /** The assistant hears with its next message that a page in which it needs the user can't be reached, so that it can open it anew. */
  private noteGone(its: OpenPages | undefined): void {
    const { svc, daemon: { assistantMachines, pageContexts } } = this;
    const { away, asks, takenOverAt } = its?.chat ?? {};
    const isNews = svc && its && away && (asks !== undefined || takenOverAt !== undefined) && assistantMachines.isChatHere() && !this.isKnownGone(its.nodeId, its.chat);
    if (!isNews) {
      pageContexts.note(ASSISTANT_CHAT_ID, 'browser', undefined);
      return;
    }
    const { nodeId, chat } = its;
    pageContexts.note(ASSISTANT_CHAT_ID, 'browser', {
      text: goneText(chat, away),
      told: () => {
        svc.rows.put(TOLD_KIND, nodeId, needOf(chat));
        this.show();
      },
      notTold: () => {
        svc.rows.delete(TOLD_KIND, nodeId);
        this.show();
      },
    });
  }

  private handedBack(): readonly (z.infer<typeof HandedBackSchema> & { readonly id: string })[] {
    return this.svc?.rows.list(HANDED_BACK_KIND).flatMap(({ id, value }) => {
      const back = HandedBackSchema.safeParse(value).data;
      return back ? [{ id, ...back }] : [];
    }) ?? [];
  }

  /** What the windows here have taken over of this chat there. */
  private takenThere(nodeId: string, there: string): readonly Taken[] {
    return [...this.windows.values()].flatMap(({ taken }) => (taken?.nodeId === nodeId && taken.there === there ? [taken] : []));
  }

  /** That machine hears of it as soon as it can be reached, from this one or from another. */
  private handBackLater(svc: ClusterService, back: z.infer<typeof HandedBackSchema>): void {
    const { nodeId, chat, viewId } = back;
    svc.rows.put(HANDED_BACK_KIND, [nodeId, chat, ...(viewId === undefined ? [] : [viewId])].join(':'), back);
    if (viewId !== undefined) this.leftLater.add(viewId);
  }

  /** Does what was handed back on another machine while this one couldn't be reached. */
  private takeHandedBack(svc: ClusterService): void {
    const { live } = this.daemon;
    if (live.daemonStopped) return;
    for (const { id, nodeId, chat, since, viewId, isGone } of this.handedBack()) {
      if (nodeId !== svc.group.nodeId) continue;
      svc.rows.delete(HANDED_BACK_KIND, id);
      const views = live.activeBrowserHandle?.views;
      if (viewId !== undefined) views?.leave(viewId, isGone === true);
      else if (since !== undefined && views?.list().some(({ sessionId, takenOverAt }) => sessionId === chat && takenOverAt === since)) views.handBack(chat);
    }
  }

  private forgetRemoved(svc: ClusterService): void {
    if (this.daemon.sink.isClosed()) return;
    const members = new Set([svc.group.nodeId, ...svc.otherMemberIds()]);
    for (const { id, nodeId } of this.handedBack()) if (!members.has(nodeId)) svc.rows.delete(HANDED_BACK_KIND, id);
    for (const { id: nodeId } of svc.rows.list(TOLD_KIND)) if (!members.has(nodeId)) svc.rows.delete(TOLD_KIND, nodeId);
    for (const window of this.windows.values()) if (window.taken && !members.has(window.taken.nodeId)) window.taken = undefined;
    this.keepTaken();
  }

  // ---------------------------------------------------------------------------
  // The windows of the apps here
  // ---------------------------------------------------------------------------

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
    if (method === `${VIEW}leave`) return viewId === undefined ? undefined : this.leave(svc, viewId, (params as { readonly isGone?: boolean }).isGone === true);
    const chat = textIn(params, 'chat');
    if (method === `${VIEW}handBack`) return chat === undefined ? undefined : this.handBack(svc, chat, call.signal);
    const open = chat === undefined ? undefined : this.all().get(chat);
    // A window goes on asking where it was when all pages there were closed, as the agent may open another one. Nobody does on
    // a machine that is off.
    const before = viewId === undefined ? undefined : this.windows.get(viewId)?.nodeId;
    const nodeId = open?.nodeId ?? (before !== undefined && before !== own && !svc.known.isAnswering(before) ? own : before);
    if (viewId !== undefined && chat !== undefined) this.noteWindow(viewId, chat, nodeId ?? own);
    if (nodeId === undefined || nodeId === own) return undefined;
    return this.passOn(svc, nodeId, { method, params: open ? { ...params as object, chat: open.there } : params }, { viewId, there: open?.there }, call.signal);
  }

  /** On each machine where the user has the browser of this chat. Where that can't be done now it is done later, and the answer says so. */
  private handBack(svc: ClusterService, chat: string, signal: AbortSignal | undefined): Promise<BrowserHandedBack> | undefined {
    const its = this.all().get(chat);
    const elsewhere = this.openElsewhere().filter((each) => each.chat.sessionId === chat && (each.chat.away ? each.chat.takenOverAt !== undefined
      : each.chat.takenOverAt !== undefined || each.nodeId === its?.nodeId));
    if (elsewhere.length === 0) return undefined;
    return (async () => {
      this.daemon.live.activeBrowserHandle?.views.handBack(chat);
      const later: string[] = [];
      await Promise.all(elsewhere.map(async ({ nodeId, there, chat: { away, takenOverAt } }) => {
        const back = (): void => {
          this.handBackLater(svc, { nodeId, chat: there, ...(takenOverAt === undefined ? {} : { since: takenOverAt }) });
          later.push(machineName(svc, nodeId));
        };
        try {
          if (away) back();
          else await this.passOn(svc, nodeId, { method: `${VIEW}handBack`, params: { chat: there } }, undefined, signal);
        } catch (err) {
          if (!isLinkLost(err)) throw err;
          back();
        }
        for (const window of this.windows.values()) if (window.taken?.nodeId === nodeId && window.taken.there === there) window.taken = undefined;
      }));
      this.keepTaken();
      this.show();
      return {
        handedBack: later.length === 0,
        ...(later.length === 0 ? {} : { note: later.map((name) => `${name} can't be reached right now. The agent gets the browser back as soon as it can be.`).join(' ') }),
      };
    })();
  }

  /** A window has closed, here and wherever it has the browser. */
  private leave(svc: ClusterService, viewId: string, isGone: boolean): Promise<unknown> | undefined {
    const window = this.windows.get(viewId);
    // One that may only be loading anew comes back.
    if (!isGone) this.forget(viewId);
    const nodeIds = new Set([window?.nodeId, window?.taken?.nodeId]);
    nodeIds.delete(undefined);
    if (![...nodeIds].some((nodeId) => nodeId !== svc.group.nodeId)) return undefined;
    return Promise.all([...nodeIds].map((nodeId) => this.leaveAt(nodeId!, viewId, window?.taken, isGone))).then(() => ({ left: true }));
  }

  private noteWindow(viewId: string, chat: string, nodeId: string): void {
    const now = Date.now();
    if (this.leftLater.delete(viewId)) for (const { id, viewId: left } of this.handedBack()) if (left === viewId) this.svc?.rows.delete(HANDED_BACK_KIND, id);
    const known = this.windows.get(viewId);
    if (known?.chat === chat) {
      known.at = now;
      this.move(viewId, known, nodeId);
      return;
    }
    if (known) {
      this.forget(viewId);
      for (const at of new Set([known.nodeId, known.taken?.nodeId ?? known.nodeId])) if (at !== nodeId) void this.leaveAt(at, viewId, known.taken);
    }
    for (const [id, { at, taken }] of this.windows) if (now - at > FORGOTTEN_AFTER_MS && !taken?.isTold) this.forget(id);
    this.windows.set(viewId, { chat, nodeId, at: now });
  }

  /** The window looks at the page on another machine from now on. One that has the browser of a machine that can't be reached gets back to that with it. */
  private move(viewId: string, window: AppWindow, nodeId: string): void {
    if (window.nodeId === nodeId) return;
    if (window.taken?.nodeId !== window.nodeId) void this.leaveAt(window.nodeId, viewId, undefined);
    window.nodeId = nodeId;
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
  private follow(all: ReadonlyMap<string, OpenPages>): void {
    if (this.windows.size === 0) return;
    const inSight = new Map(this.rows().filter(({ isInSight }) => isInSight).map(({ nodeId, open }) => [nodeId, open]));
    let isChanged = false;
    for (const [viewId, window] of this.windows) {
      const { taken } = window;
      // While that machine is out of sight, nobody knows whether it was handed back there.
      const there = taken && inSight.get(taken.nodeId);
      if (taken && there) {
        const isSo = taken.since !== undefined && there.some(({ sessionId, takenOverAt }) => sessionId === taken.there && takenOverAt === taken.since);
        if (isSo !== taken.isTold) {
          window.taken = isSo ? { ...taken, isTold: true } : undefined;
          isChanged = true;
        }
      }
      const open = all.get(window.chat);
      if (open) this.move(viewId, window, open.nodeId);
    }
    if (isChanged) this.keepTaken();
  }

  /**
   * The window shows nothing of that machine any more. What it still waits for there comes at once, and then it asks anew. When
   * it had the browser there, the agent goes on, as soon as the machine can be reached.
   */
  private async leaveAt(nodeId: string, viewId: string, taken: Taken | undefined, isGone = false): Promise<void> {
    const { svc } = this;
    if (!svc || nodeId === svc.group.nodeId) {
      this.daemon.live.activeBrowserHandle?.views.leave(viewId, isGone);
      return;
    }
    try {
      await askWhileThere(svc, this.daemon.assistantMachines, nodeId, VIEW_CALL, { method: `${VIEW}leave`, params: { viewId, ...(isGone ? { isGone } : {}) } });
    } catch (err) {
      if (taken?.nodeId !== nodeId || !isLinkLost(err)) return;
      this.handBackLater(svc, { nodeId, chat: taken.there, viewId, ...(taken.since === undefined ? {} : { since: taken.since }), ...(isGone ? { isGone } : {}) });
      this.show();
    }
  }

  private async passOn(
    svc: ClusterService,
    nodeId: string,
    call: z.infer<typeof PassedSchema>,
    from: { readonly viewId: string | undefined; readonly there: string | undefined } | undefined,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    const device = passkeyHolder(requestPrincipalStorage.getStore());
    const setTaken = (taken: Taken | undefined): void => {
      const window = from?.viewId === undefined ? undefined : this.windows.get(from.viewId);
      if (!window || (!taken && window.taken?.nodeId !== nodeId)) return;
      window.taken = taken;
      this.keepTaken();
    };
    try {
      const result = resultOf(DoneSchema.parse(await this.callOnce(svc, nodeId, call, signal)));
      if (call.method === `${VIEW}takeOver` && from?.there !== undefined) {
        const { since } = result as BrowserControl;
        setTaken({ nodeId, there: from.there, device, ...(since === undefined ? {} : { since }), isTold: false });
      }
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
    const { assistantMachines } = this.daemon;
    try {
      return await askWhileThere(svc, assistantMachines, nodeId, VIEW_CALL, call, signal);
    } catch (err) {
      if (!isLinkLost(err) || !svc.known.isAnswering(nodeId)) throw err;
      return askWhileThere(svc, assistantMachines, nodeId, VIEW_CALL, call, signal);
    }
  }

  private async answerHere({ method, params }: z.infer<typeof PassedSchema>, signal: AbortSignal): Promise<z.infer<typeof DoneSchema>> {
    const chat = textIn(params, 'chat');
    if (!method.startsWith(VIEW) || (chat !== undefined && !this.isIts(chat))) throw new Error(`"${method}" has nothing to do with the browser of the assistant`);
    return asDone(await this.passed.run(true, () => this.port.invoke(method, params, signal)));
  }

  /** Whether a call only goes on with what this device has taken over on another machine. */
  covers(viewId: unknown, device: string): boolean {
    const window = typeof viewId === 'string' ? this.windows.get(viewId) : undefined;
    return window?.taken?.device === device && window.taken.nodeId === window.nodeId;
  }

  /** For devices that were signed out or removed. */
  forgetDevices(isGone: (device: string) => boolean): void {
    for (const [viewId, { nodeId, taken }] of [...this.windows]) {
      if (!taken || !isGone(taken.device)) continue;
      this.forget(viewId);
      for (const at of new Set([nodeId, taken.nodeId])) void this.leaveAt(at, viewId, taken);
    }
  }
}
