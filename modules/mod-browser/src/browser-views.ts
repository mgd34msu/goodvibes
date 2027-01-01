/**
 * The user looks at the pages that agents have open, and takes the browser over. Control belongs to a chat: while the user
 * has it, its agent does nothing in the browser. The next step waits, and so does one that has begun, however long that takes,
 * and is told of it afterwards.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { RefusedError, unrefTimer } from '@goodvibes/contracts';
import {
  LOOK_WAIT_MS,
  type BrowsedChat,
  type BrowserAct,
  type BrowserActed,
  type BrowserActs,
  type BrowserControl,
  type BrowserFilePiece,
  type BrowserLook,
  type BrowserSight,
  type BrowserState,
} from '@goodvibes/contracts/browser-view';
import type { BrowserControllerHost } from './controller-host.ts';
import { describeBlockedConnections } from './live-connections.ts';
import type { FilesForPages } from './page-uploads.ts';
import type { PageWindows } from './page-windows.ts';
import type { Pace, PageSize } from './page-screencast.ts';
import type { BrowserPageSession } from './url-guard.ts';
import { WatchedPage } from './page-viewer.ts';

/** How large the browser lays a page out for the agent. */
const AGENT_WIDTH = 780;
const AGENT_HEIGHT = 493;
/** A window that asks for nothing for so long doesn't look any more. Over a slow line a picture can take a while. */
const LOOKS_AWAY_AFTER_MS = 30_000;
/** A window that was closed may only be loading anew. */
const COMES_BACK_WITHIN_MS = 10_000;
const NAMES_EVERY_MS = 500;
/** Sizes and densities beyond these come from nobody's screen. */
const MAX_SIDE = 10_000;
const MAX_DENSITY = 4;
/** A picture may be on its way for so long before the next one is made smaller. */
const FINE_MS = 350;
/** How much a sharp picture has for each of its pixels, and one while something moves as a part of that. */
const SHARP_BYTES = 0.12;
const QUICK_PART = 1 / 6;
/** Of an answer below this size, only the way there and back takes time. */
const SMALL_ANSWER = 2_000;
/** On a line that is too slow for more, letters can still be read with this. */
const COARSE_DENSITY = 1.25;

const NOTHING_CHANGES: ReadonlySet<BrowserAct['kind']> = new Set(['move', 'wheel', 'copy']);
/** What a window can do that has not taken over: it goes to another page, and types and presses nothing. */
const WITHOUT_CONTROL: ReadonlySet<BrowserAct['kind']> = new Set(['back', 'forward', 'reload', 'stop']);

interface Taken {
  readonly since: number;
  /** The windows that have it, with the device each is on. */
  readonly by: Map<string, string>;
}

/** What the agent asked the user to do, and where. A step that waits for it hears with `over` what came of it. */
interface Asked {
  readonly pageId: string;
  readonly text: string;
  readonly at: number;
  readonly over?: ((told: string) => void) | undefined;
}

interface ChatUse {
  /** The page the agent used last. */
  agentPage?: string | undefined;
  taken?: Taken | undefined;
  asks?: Asked | undefined;
  /** The user was there since the agent's last step, and whether they did something. */
  was?: 'there' | 'busy' | undefined;
  /** The steps of the agent that wait. */
  readonly waiting: Set<() => void>;
}

interface LookingWindow {
  readonly viewId: string;
  chat: string;
  /** The tab it stays at. Without one it goes where the agent goes. */
  pinned?: string | undefined;
  pageId?: string | undefined;
  chosenAt: number;
  size: { readonly width: number; readonly height: number; readonly density: number; readonly isTouch: boolean };
  isLooking: boolean;
  /** Counts up with each window that begins to look, or that takes over. */
  order: number;
  /** Counts its calls for something new. */
  turn: number;
  idle?: ReturnType<typeof setTimeout> | undefined;
  wake?: (() => void) | undefined;
  stateKey: string;
  stateVersion: number;
  /** How much the last answer had in it, and what the line of this window takes in a millisecond. */
  sent: number;
  roundTrip: number;
  rate?: number | undefined;
  pace: Pace;
  actsNumber: number;
  acted: Promise<BrowserActed>;
}

export const WAS_THERE = 'The user was in the browser since your last step, and it is yours again. What was typed or chosen there meanwhile is theirs.';
export const WAS_BUSY = `${WAS_THERE} They did something in it, so this step was not done. This is the page as it is now; go on from here, and do only what is still to be done.`;

/** What came of it when the agent waited for the user. */
const WRITTEN_INSTEAD = 'Something was written to you in this chat meanwhile, so this waits no longer, and the user is not asked any more. If you haven\'t read it yet, it comes once your reply has ended.';
const WRITTEN_MEANWHILE = 'Something was written to you in this chat while the user has the browser. If you haven\'t read it yet, it comes once your reply has ended. The next step in the browser waits until they hand it back.';
const NO_BROWSER = 'The browser was closed, so the user can\'t do it there any more.';
/** Often it is done by then: some pages say themselves that they can be closed. */
const pageClosed = (asked: string, wasThere: boolean): string =>
  `You had asked the user: "${asked}" The page for it was closed${wasThere ? ' after they had taken the browser over, so it may be done' : ', and they had not taken the browser over before'}. `
  + 'To see how it stands, open its address again with browser_open, and go on from there.';

/** What the agent is told of the user before its step. */
export interface UserWas {
  /** The user did something in the browser, so what the agent knows of its pages may be wrong. */
  readonly wasBusy: boolean;
}

/** How a step hears of a Stop, and says what it waits for. */
export interface StepCalls {
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((said: string, since?: number) => void) | undefined;
}

/** A step of the agent, for as long as it is being done. */
export interface AgentStep extends StepCalls {
  readonly chat: string;
  /** What the user does in the browser is nothing to it, as to reading a page or opening another one. */
  readonly isRead?: boolean | undefined;
  /** What it has looked at before it presses holds only for that moment, so it ends when the user takes over. */
  readonly isOnlyForNow?: boolean | undefined;
  /** What it found on its way. */
  was?: UserWas | undefined;
  /** It has ended because the user took over. */
  isCutShort?: boolean | undefined;
}

/** The user has taken over in the middle of a step, and the rest of it wasn't done. */
export class UserHasBrowserError extends Error {
  constructor() {
    super('The user has taken the browser over meanwhile, so this was not done.');
    this.name = 'UserHasBrowserError';
  }
}

export interface BrowserViewsOptions {
  /** The device whose call is being worked on. */
  readonly device?: (() => string) | undefined;
  /** What `browser.view.chats` answers is different. */
  readonly onChanged?: (() => void) | undefined;
  /** The user is done with what the agent has asked for, and no step of it waits for that: the chat has to go on by itself. */
  readonly onDone?: ((chat: string, told: string) => void) | undefined;
}

const notInControl = (): RefusedError =>
  new RefusedError('NOT_IN_CONTROL', 'You don\'t have the browser any more, so nothing was done. Take over once more to go on.');

const within = (value: number, least: number, most: number): number => (Number.isFinite(value) ? Math.min(Math.max(value, least), most) : least);

export class BrowserViews {
  private readonly chats = new Map<string, ChatUse>();
  private readonly windows = new Map<string, LookingWindow>();
  private readonly watched = new Map<string, WatchedPage>();
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
  /** What the pages are called right now, by the browser. */
  private names = new Map<string, { readonly title: string; readonly url: string }>();
  private namesTimer?: ReturnType<typeof setTimeout> | undefined;
  private lastNumber = Date.now();
  /** The step of the agent in which something is done. What the user and programs do in the browser belongs to none. */
  private readonly steps = new AsyncLocalStorage<AgentStep>();
  options: BrowserViewsOptions = {};

  constructor(
    private readonly host: () => BrowserControllerHost,
    private readonly pageWindows: PageWindows,
    private readonly files: FilesForPages,
    private readonly closePage: (pageId: string) => void,
  ) {}

  private use(chat: string): ChatUse {
    let use = this.chats.get(chat);
    if (!use) this.chats.set(chat, use = { waiting: new Set() });
    return use;
  }

  private pagesOf(chat: string): readonly BrowserPageSession[] {
    return [...this.host().pages.values()].filter(({ sessionId = '' }) => sessionId === chat);
  }

  /** The page the agent is at: the one it used last, or else the newest. */
  private agentPageOf(chat: string): string | undefined {
    const pages = this.pagesOf(chat);
    const last = this.chats.get(chat)?.agentPage;
    return pages.find(({ pageId }) => pageId === last)?.pageId ?? pages.at(-1)?.pageId;
  }

  private changed(): void {
    this.options.onChanged?.();
  }

  /** The chats with open pages, for the controls that lead to them. */
  list(): readonly BrowsedChat[] {
    const chats = new Set([...this.host().pages.values()].flatMap(({ sessionId }) => (sessionId ? [sessionId] : [])));
    return [...chats].map((sessionId) => {
      const pages = this.pagesOf(sessionId);
      const pageId = this.agentPageOf(sessionId)!;
      const { taken, asks } = this.chats.get(sessionId) ?? {};
      return {
        sessionId,
        pages: pages.length,
        title: this.names.get(pageId)?.title || (pages.find((page) => page.pageId === pageId)?.title ?? ''),
        ...(taken ? { takenOverAt: taken.since } : {}),
        ...(asks ? { asks: asks.text, askedAt: asks.at } : {}),
      };
    });
  }

  /** The user has the browser of this chat, or is to do something in it. */
  isWithUser(chat: string): boolean {
    const use = this.chats.get(chat);
    return use?.taken !== undefined || use?.asks !== undefined;
  }

  hasPages(chat: string): boolean {
    return this.pagesOf(chat).length > 0;
  }

  isTakenOver(chat: string): boolean {
    return this.chats.get(chat)?.taken !== undefined;
  }

  /* What the agent does */

  /**
   * To be awaited before a step of the agent in the browser. While the user has the browser it waits. The answer says that
   * the user was there since the last step, once to each step that waited, or else to the next one.
   */
  async beforeStep(chat: string, step: StepCalls): Promise<UserWas | undefined> {
    const use = this.chats.get(chat);
    if (!use) return undefined;
    // One that waits for the user goes on doing so while the agent does something else at the same time.
    if (use.asks && !use.asks.over) {
      use.asks = undefined;
      this.changed();
      this.wakeChat(chat);
    }
    let was: ChatUse['was'];
    while (use.taken) {
      step.signal?.throwIfAborted();
      step.onProgress?.('Waits while you use the browser', use.taken.since);
      await new Promise<void>((resolve, reject) => {
        const done = (): void => {
          use.waiting.delete(done);
          step.signal?.removeEventListener('abort', stopped);
          was = use.was;
          resolve();
        };
        const stopped = (): void => {
          use.waiting.delete(done);
          this.wakeChat(chat);
          reject(step.signal?.reason);
        };
        use.waiting.add(done);
        step.signal?.addEventListener('abort', stopped, { once: true });
        this.wakeChat(chat);
      });
      step.onProgress?.('');
    }
    was ??= use.was;
    use.was = undefined;
    return was && { wasBusy: was === 'busy' };
  }

  /** Does a step of the agent. `beforeStep` comes first. */
  inStep<T>(step: AgentStep, act: () => Promise<T>): Promise<T> {
    return this.steps.run(step, act);
  }

  /**
   * To be awaited right before anything is done on a page. While the user has the browser, a step of the agent waits here in
   * its middle. True when the user was there since it began, so that the page has to be looked at anew. When they did something,
   * the rest of the step isn't done any more. `isAnswer` is for the box on a page: in a purchase it can come up after the order
   * was sent, and then it is answered as soon as the user is done, if it is still there.
   */
  async untilAgents(isAnswer = false): Promise<boolean> {
    const step = this.steps.getStore();
    const use = step && this.chats.get(step.chat);
    if (!step || !use || (!use.taken && !use.was)) return false;
    const goesOn = step.isRead === true || (step.isOnlyForNow === true && isAnswer);
    if (step.isOnlyForNow && !goesOn && (use.taken || use.was === 'busy')) {
      step.isCutShort = true;
      throw new UserHasBrowserError();
    }
    const wasBusy = (await this.beforeStep(step.chat, step))?.wasBusy === true;
    step.was = { wasBusy: wasBusy || step.was?.wasBusy === true };
    if (wasBusy && !goesOn) throw new UserHasBrowserError();
    return true;
  }

  /**
   * To be awaited before something is read or done on a page: from then on it goes on, until the turn of its chat is over.
   * What the user does there themselves is no such work.
   */
  async isAtWork(pageId: string): Promise<void> {
    const isUsers = !this.steps.getStore() && this.chats.get(this.host().pages.get(pageId)?.sessionId ?? '')?.taken !== undefined;
    if (isUsers) return;
    const stoodStill = this.pageWindows.goOn(pageId, 'agent');
    await this.pageWindows.untilAwake(pageId, stoodStill);
  }

  /** The agent has ended its turn. Its pages stand still now, except the one on which the user is to do something. */
  turnEnds(chat: string): void {
    const asksAt = this.chats.get(chat)?.asks?.pageId;
    for (const pageId of this.atWork(chat)) if (pageId !== asksAt) this.pageWindows.goOn(pageId, 'agent', false);
  }

  private atWork(chat: string): readonly string[] {
    return this.pageWindows.goingFor('agent').filter((pageId) => (this.host().pages.get(pageId)?.sessionId ?? '') === chat);
  }

  /** The bank checks a payment on these pages, also after the turn. */
  banksAt(pages: ReadonlySet<string>): void {
    for (const pageId of this.pageWindows.goingFor('bank')) if (!pages.has(pageId)) this.pageWindows.goOn(pageId, 'bank', false);
    for (const pageId of pages) this.pageWindows.goOn(pageId, 'bank');
  }

  /** The agent is at this page now. */
  agentIsAt(chat: string, pageId: string): void {
    const use = this.use(chat);
    if (use.agentPage === pageId) return;
    use.agentPage = pageId;
    this.placeWindowsOf(chat);
    this.changed();
  }

  /** The agent can't go on without the user. */
  ask(chat: string, pageId: string, text: string, over?: (told: string) => void): void {
    const use = this.use(chat);
    const before = use.asks?.over;
    use.asks = {
      pageId, text, at: Date.now(),
      over: over && before ? (told) => {
        before(told);
        over(told);
      } : over ?? before,
    };
    this.agentIsAt(chat, pageId);
    this.wakeChat(chat);
    this.changed();
  }

  /** Asks, and waits until the user is done with it. Settles with what the agent is told then. */
  async askAndWait(chat: string, pageId: string, text: string, { signal, onProgress }: StepCalls): Promise<string> {
    signal?.throwIfAborted();
    onProgress?.(text);
    return new Promise<string>((resolve, reject) => {
      const over = (told: string): void => {
        signal?.removeEventListener('abort', stopped);
        resolve(told);
      };
      const stopped = (): void => {
        reject(signal?.reason);
        const use = this.chats.get(chat);
        if (use?.asks?.over) this.endAsk(chat, use, '');
      };
      signal?.addEventListener('abort', stopped, { once: true });
      this.ask(chat, pageId, text, over);
    });
  }

  private endAsk(chat: string, use: ChatUse, told: string): void {
    const { asks } = use;
    use.asks = undefined;
    asks?.over?.(told);
    this.wakeChat(chat);
    this.changed();
  }

  /** The chat goes on with something else, as when the user has answered in it. */
  asksNoMore(chat: string): void {
    const use = this.chats.get(chat);
    if (!use?.asks) return;
    if (!use.taken) this.endAsk(chat, use, WRITTEN_INSTEAD);
    // What waits for it goes on and reads what was written, and the agent hears of the browser once that is handed back.
    else if (use.asks.over) {
      const { over, ...asks } = use.asks;
      use.asks = asks;
      over(WRITTEN_MEANWHILE);
    }
  }

  /** Something was written in the chat. That is for a step that waits there; what follows in a reply of its own is told with `asksNoMore`. */
  written(chat: string, at: number): void {
    const asks = this.chats.get(chat)?.asks;
    if (asks?.over && at >= asks.at) this.asksNoMore(chat);
  }

  /* The pages */

  opened(page: BrowserPageSession): void {
    const chat = page.sessionId ?? '';
    const openedBy = this.host().pageTrails.get(page.pageId)?.origin().openedBy;
    if (page.backend === 'cdp') {
      // A tab that a page opens while the agent is at work there is part of that work.
      if (this.atWork(chat).length > 0) this.pageWindows.goOn(page.pageId, 'agent');
      this.pageWindows.opened(page.pageId, openedBy);
    }
    // The user pressed something that opened it, such as a sign-in with an account of another site.
    for (const each of this.windowsOf(chat)) {
      if (openedBy !== undefined && each.pageId === openedBy && this.chats.get(chat)?.taken?.by.has(each.viewId)) each.pinned = page.pageId;
    }
    this.placeWindowsOf(chat);
    this.readNames();
    this.changed();
  }

  /** A page belongs to another chat than before. The windows at it stay there until they ask for that chat. */
  moved(pageId: string, before: string): void {
    for (const each of this.windowsOf(before)) if (each.pageId === pageId) each.pinned = pageId;
    this.placeWindowsOf(before);
    this.changed();
  }

  /** What a page is called, and its address, as far as that is known right now. */
  nowAt({ pageId, title, url }: BrowserPageSession): { readonly title: string; readonly url: string } {
    const now = this.names.get(pageId);
    return { title: now?.title || title, url: now?.url || url };
  }

  /** Something is new about it that stands beside its picture. */
  noted(pageId: string): void {
    for (const each of this.windows.values()) if (each.pageId === pageId) each.wake?.();
  }

  /**
   * A file that a page of the chat downloads has come further. When it isn't only that, it is new, whole or gone. Those of
   * no chat are shown in the list of the open pages.
   */
  downloadsChanged(chat: string, isOnlyFurther: boolean): void {
    this.wakeChat(chat);
    if (!isOnlyFurther || chat === '') this.changed();
  }

  closed(page: BrowserPageSession, openedBy: string | undefined): void {
    const { pageId, sessionId: chat = '' } = page;
    this.pageWindows.closed(pageId);
    this.watched.get(pageId)?.end();
    this.watched.delete(pageId);
    this.names.delete(pageId);
    this.files.forget(pageId);
    for (const each of this.windowsOf(chat)) if (each.pinned === pageId) each.pinned = openedBy !== undefined && this.host().pages.has(openedBy) ? openedBy : undefined;
    const use = this.chats.get(chat);
    const isLast = this.pagesOf(chat).length === 0;
    // Who has taken the browser over goes on in its other pages, and hands it back from there.
    const asks = use && (isLast || (use.asks?.pageId === pageId && !use.taken)) ? use.asks : undefined;
    const isAwaited = use !== undefined && use.waiting.size > 0;
    if (use && asks) use.asks = undefined;
    if (use && isLast) {
      use.agentPage = undefined;
      this.release(chat);
    }
    this.placeWindowsOf(chat);
    if (use && asks) this.tellWhatCame(chat, asks, isAwaited, pageClosed(asks.text, use.was !== undefined));
    this.changed();
  }

  /** The pages that stay when memory is short. */
  inUse(): readonly string[] {
    const asked = [...this.chats.values()].flatMap(({ asks }) => (asks ? [asks.pageId] : []));
    return [...asked, ...[...this.watched.keys()].filter((pageId) => {
      const page = this.host().pages.get(pageId);
      return page !== undefined && (this.chats.get(page.sessionId ?? '')?.taken !== undefined || [...this.windows.values()].some((each) => each.isLooking && each.pageId === pageId));
    })];
  }

  densityOf(pageId: string): number {
    return this.watched.get(pageId)?.pictures.density ?? 1;
  }

  /** To be called before its pages are closed, so that nothing goes on in it because of that. */
  forgetChat(chat: string): void {
    this.release(chat);
    const asks = this.chats.get(chat)?.asks;
    this.chats.delete(chat);
    asks?.over?.(NO_BROWSER);
  }

  /** To be called before all pages are closed, as when GoodVibes stops. */
  forgetChats(): void {
    for (const chat of [...this.chats.keys()]) this.forgetChat(chat);
  }

  /** What the pages are called. The browser tells it of all at once. */
  private readNames(): void {
    this.namesTimer ??= setTimeout(() => {
      this.namesTimer = undefined;
      const host = this.host();
      const cdp = [...this.windows.values()].map(({ pageId }) => (pageId === undefined ? undefined : host.cdpClients.get(pageId))).find((each) => each?.hasOpenSocket());
      if (!cdp) return;
      void cdp.sendRoot('Target.getTargets').then(({ targetInfos }) => {
        const infos = Array.isArray(targetInfos) ? targetInfos as readonly { readonly targetId?: string; readonly title?: string; readonly url?: string }[] : [];
        const byTarget = new Map(infos.map((info) => [info.targetId, info]));
        for (const [pageId, { targetId }] of this.host().cdpTargetIds) {
          const info = byTarget.get(targetId);
          if (info) this.names.set(pageId, { title: info.title ?? '', url: info.url ?? '' });
        }
        this.wakeAll();
      }).catch(() => {});
    }, NAMES_EVERY_MS / 5);
    unrefTimer(this.namesTimer);
  }

  /* The windows */

  private windowsOf(chat: string): readonly LookingWindow[] {
    return [...this.windows.values()].filter((each) => each.chat === chat);
  }

  private wakeChat(chat: string): void {
    for (const each of this.windowsOf(chat)) each.wake?.();
  }

  private wakeAll(): void {
    for (const each of this.windows.values()) each.wake?.();
  }

  private placeWindowsOf(chat: string): void {
    for (const each of this.windowsOf(chat)) this.place(each);
  }

  /** Settles which page a window shows. */
  private place(window: LookingWindow): void {
    const { pages } = this.host();
    if (window.pinned !== undefined && !pages.has(window.pinned)) window.pinned = undefined;
    const pageId = window.pinned ?? this.agentPageOf(window.chat);
    const before = window.pageId;
    window.pageId = pageId;
    if (before !== undefined && before !== pageId) this.settle(before);
    if (pageId !== undefined) this.settle(pageId);
    window.wake?.();
  }

  /** How large a page is laid out: for the agent as always, with the shape of the window, and for the user as large as their window. */
  private static sizeFor({ size }: LookingWindow, isUsed: boolean, pace: Pace): PageSize {
    const isTouch = isUsed && size.isTouch;
    const width = isTouch ? size.width : isUsed ? Math.max(AGENT_WIDTH, size.width) : AGENT_WIDTH;
    const height = Math.round(isTouch ? size.height : Math.max(isUsed ? 1 : AGENT_HEIGHT, width * (size.height / size.width)));
    const density = Math.min((size.width * size.density) / width, (size.height * size.density) / height);
    return { width, height, density: Math.round(within(density, 0.25, pace === 'slowest' ? COARSE_DENSITY : MAX_DENSITY) * 100) / 100, isTouch };
  }

  /** Has a page drawn for the window that uses it, or else for the one that came last, or not at all. */
  private settle(pageId: string): void {
    const page = this.host().pages.get(pageId);
    if (!page || !this.host().cdpClients.has(pageId)) return;
    const taken = this.chats.get(page.sessionId ?? '')?.taken;
    const here = [...this.windows.values()].filter((each) => each.pageId === pageId).sort((a, b) => b.order - a.order);
    const looking = here.find(({ isLooking }) => isLooking);
    // One that has taken over counts also while it looks away, as a phone on which the user reads a code meanwhile.
    const users = here.filter(({ viewId }) => taken?.by.has(viewId));
    const user = users.find(({ isLooking }) => isLooking) ?? users[0];
    let watched = this.watched.get(pageId);
    if (!looking) {
      if (!watched) return;
      if (!user) watched.use(false, false);
      watched.pictures.rest(user !== undefined);
      if (!user) this.pageWindows.leave(pageId);
      return;
    }
    if (!watched) {
      watched = new WatchedPage(this.host, pageId, () => {
        this.readNames();
        for (const each of this.windows.values()) if (each.pageId === pageId) each.wake?.();
      }, (density) => this.pageWindows.look(pageId, density), (isUsed) => void this.pageWindows.goOn(pageId, 'user', isUsed));
      this.watched.set(pageId, watched);
      this.readNames();
    }
    watched.use(user !== undefined, user?.size.isTouch ?? false);
    void watched.show(BrowserViews.sizeFor(user ?? looking, user !== undefined, looking.pace), looking.pace);
  }

  private windowFor(look: Pick<BrowserLook, 'viewId'> & { readonly chat?: string | undefined }): LookingWindow {
    const { viewId, chat = '' } = look;
    let window = this.windows.get(viewId);
    if (!window) {
      window = {
        viewId, chat, chosenAt: 0, isLooking: false, order: 0, turn: 0,
        size: { width: AGENT_WIDTH, height: AGENT_HEIGHT, density: 1, isTouch: false },
        stateKey: '', stateVersion: 0, sent: 0, roundTrip: Infinity, pace: 'slow', actsNumber: 0, acted: Promise.resolve({}),
      };
      this.windows.set(viewId, window);
      this.idleSoon(window);
    }
    if (window.chat !== chat) {
      const { pageId } = window;
      window.chat = chat;
      window.pinned = undefined;
      window.pageId = undefined;
      if (pageId !== undefined) this.settle(pageId);
    }
    return window;
  }

  /** How long the last answer was on its way says how large the next pictures may be. */
  private measure(window: LookingWindow, took: number | undefined): void {
    if (took === undefined || window.sent === 0) return;
    if (window.sent < SMALL_ANSWER) {
      window.roundTrip = Math.min(window.roundTrip, took);
      return;
    }
    const ms = Math.max(1, took - (Number.isFinite(window.roundTrip) ? window.roundTrip : 0));
    const rate = window.sent / ms;
    // A line that has become slow is taken as slow at once: the next large picture would hold up all else on it for seconds.
    window.rate = window.rate === undefined ? rate : Math.min(rate, (window.rate + rate) / 2);
    const { width, height, density } = window.size;
    const forSharp = (width * height * density ** 2 * SHARP_BYTES) / window.rate;
    // It has to be clearly faster before the pictures get larger, so that they don't go back and forth.
    const limit = (isSoNow: boolean): number => (isSoNow ? FINE_MS : FINE_MS * 0.7);
    window.pace = forSharp <= limit(window.pace === 'fast') ? 'fast'
      : forSharp * QUICK_PART <= limit(window.pace !== 'slowest') ? 'slow' : 'slowest';
  }

  private stateOf(window: LookingWindow): Omit<BrowserState, 'version'> {
    const host = this.host();
    const { pageId, viewId } = window;
    const chat = (pageId === undefined ? undefined : host.pages.get(pageId)?.sessionId) ?? window.chat;
    const use = this.chats.get(chat);
    // At the pages of no chat there is no agent, as long as none has done anything there.
    const agentPage = chat === '' ? use?.agentPage : this.agentPageOf(chat);
    const watched = pageId === undefined ? undefined : this.watched.get(pageId);
    const who: BrowserControl['who'] = !use?.taken ? 'agent' : use.taken.by.has(viewId) ? 'here' : 'elsewhere';
    const isUsed = who === 'here';
    const notes = pageId === undefined ? [] : describeBlockedConnections(host, pageId);
    const downloads = host.downloads.list(chat);
    return {
      tabs: this.pagesOf(chat).map((page) => ({
        pageId: page.pageId,
        ...this.nowAt(page),
        ...(page.pageId === agentPage ? { isAgents: true } : {}),
      })),
      pageId,
      ...(pageId !== undefined && !host.cdpClients.has(pageId) ? { isWithoutPicture: true } : {}),
      canGoBack: watched?.canGoBack ?? false,
      canGoForward: watched?.canGoForward ?? false,
      isLoading: watched?.isLoading ?? false,
      control: { who, since: use?.taken?.since, ...(use && use.waiting.size > 0 ? { isAgentWaiting: true } : {}) },
      asks: use?.asks?.text,
      ...(notes.length > 0 ? { notes } : {}),
      ...(downloads.length > 0 ? { downloads } : {}),
      box: watched?.box,
      choice: isUsed ? watched?.choice : undefined,
      files: isUsed ? watched?.files?.asked : undefined,
      field: isUsed ? watched?.field : undefined,
      textPlaces: isUsed ? watched?.textPlaces : undefined,
    };
  }

  private newFor(window: LookingWindow, look: BrowserLook): Omit<BrowserSight, 'waited'> | undefined {
    const state = this.stateOf(window);
    const key = JSON.stringify(state);
    if (key !== window.stateKey) {
      window.stateKey = key;
      window.stateVersion = this.lastNumber += 1;
    }
    const { pageId } = window;
    const picture = pageId === undefined ? undefined : this.watched.get(pageId)?.pictures.picture;
    const isNewPicture = picture !== undefined && picture.version !== look.picture;
    if (window.stateVersion === look.state && !isNewPicture) return undefined;
    const { version, id, width, height, data, type } = picture ?? {};
    const isKept = id !== undefined && look.kept?.includes(id) === true;
    return {
      ...(window.stateVersion === look.state ? {} : { state: { version: window.stateVersion, ...state } }),
      ...(isNewPicture && version !== undefined && id !== undefined
        ? { picture: { version, id, pageId: pageId!, width: width!, height: height!, ...(isKept ? {} : { data, type }) } }
        : {}),
    };
  }

  /** Gives what is new for a window as soon as there is something. Only while it asks are there pictures. */
  async next(look: BrowserLook, signal?: AbortSignal): Promise<BrowserSight> {
    const began = performance.now();
    const window = this.windowFor(look);
    clearTimeout(this.leaving.get(look.viewId));
    this.leaving.delete(look.viewId);
    clearTimeout(window.idle);
    this.measure(window, look.took);
    window.size = {
      width: within(look.width, 50, MAX_SIDE), height: within(look.height, 50, MAX_SIDE), density: within(look.density, 0.5, MAX_DENSITY), isTouch: look.isTouch === true,
    };
    if (!window.isLooking) window.order = this.lastNumber += 1;
    window.isLooking = true;
    if (look.chosen && look.chosen.at > window.chosenAt) {
      const { pageId: chosen, at } = look.chosen;
      window.chosenAt = at;
      const isUsed = this.chats.get(window.chat)?.taken?.by.has(window.viewId) === true;
      // Who only looks at the page of the agent goes along with it.
      if (!isUsed && chosen === this.agentPageOf(window.chat)) window.pinned = undefined;
      else if (this.pagesOf(window.chat).some(({ pageId }) => pageId === chosen)) window.pinned = chosen;
    }
    // A window asks once at a time. What it asked before got lost on the way, and ends now.
    const turn = window.turn += 1;
    this.place(window);
    const stopped = (): void => { window.wake?.(); };
    signal?.addEventListener('abort', stopped, { once: true });
    try {
      for (;;) {
        const isOver = window.turn !== turn || this.windows.get(look.viewId) !== window || signal?.aborted === true;
        const sight = isOver ? undefined : this.newFor(window, look);
        const waited = performance.now() - began;
        if (sight || isOver || waited >= LOOK_WAIT_MS) {
          if (!isOver) window.sent = (sight?.picture?.data?.length ?? 0) + (sight?.state ? window.stateKey.length : 0) + 1;
          return { ...sight, waited: Math.round(waited) };
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, LOOK_WAIT_MS - waited);
          unrefTimer(timer);
          window.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    } finally {
      signal?.removeEventListener('abort', stopped);
      if (window.turn === turn) {
        window.wake = undefined;
        if (this.windows.get(look.viewId) === window) this.idleSoon(window);
      }
    }
  }

  private idleSoon(window: LookingWindow): void {
    clearTimeout(window.idle);
    window.idle = setTimeout(() => this.looksAway(window), LOOKS_AWAY_AFTER_MS);
    unrefTimer(window.idle);
  }

  private looksAway(window: LookingWindow): void {
    window.isLooking = false;
    if (window.pageId !== undefined) this.settle(window.pageId);
    if (!this.chats.get(window.chat)?.taken?.by.has(window.viewId)) this.windows.delete(window.viewId);
  }

  /** A window was closed. With `isGone` it may only be loading anew: what it had stays a little longer. */
  leave(viewId: string, isGone: boolean): void {
    if (isGone) {
      clearTimeout(this.leaving.get(viewId));
      const timer = setTimeout(() => this.leave(viewId, false), COMES_BACK_WITHIN_MS);
      unrefTimer(timer);
      this.leaving.set(viewId, timer);
      return;
    }
    clearTimeout(this.leaving.get(viewId));
    this.leaving.delete(viewId);
    const window = this.windows.get(viewId);
    if (window) {
      clearTimeout(window.idle);
      this.windows.delete(viewId);
      window.isLooking = false;
      window.wake?.();
    }
    for (const [chat, { taken }] of this.chats) {
      if (!taken?.by.delete(viewId)) continue;
      if (taken.by.size === 0) this.handBack(chat);
    }
    if (window?.pageId !== undefined) this.settle(window.pageId);
  }

  /* What the user does */

  takeOver(viewId: string, chat = ''): BrowserControl {
    if (this.pagesOf(chat).length === 0) throw new Error('The browser has no page open for this chat any more.');
    const use = this.use(chat);
    const isNew = !use.taken;
    use.taken ??= { since: Date.now(), by: new Map() };
    use.taken.by.set(viewId, this.options.device?.() ?? '');
    use.was ??= 'there';
    const window = this.windowFor({ viewId, chat });
    window.order = this.lastNumber += 1;
    window.pinned ??= window.pageId ?? use.asks?.pageId;
    this.placeWindowsOf(chat);
    if (isNew) this.changed();
    return { who: 'here', since: use.taken.since };
  }

  /** The agent goes on. */
  handBack(chat = ''): void {
    const use = this.chats.get(chat);
    if (!use?.taken) return;
    const { asks, was, waiting } = use;
    const isAwaited = waiting.size > 0;
    use.asks = undefined;
    for (const viewId of use.taken.by.keys()) {
      const window = this.windows.get(viewId);
      if (window) window.pinned = undefined;
      if (window && !window.isLooking) this.windows.delete(viewId);
    }
    this.release(chat);
    this.placeWindowsOf(chat);
    if (asks) {
      const isClosed = !this.host().pages.has(asks.pageId);
      this.tellWhatCame(chat, asks, isAwaited, `The user has handed the browser back${was === 'busy' ? '' : ', without doing anything on the page'}. You had asked them: "${asks.text}" `
        + `${isClosed ? 'The page for it was closed meanwhile. ' : ''}Look at page ${this.agentPageOf(chat) ?? asks.pageId}${isClosed ? '' : ' again'} with browser_snapshot, and go on from there.`);
    }
    // By then the chat goes on, so nobody takes it to be at rest.
    this.changed();
  }

  /** What came of something that the user was asked to do. An agent whose step waits for the browser goes on with that step. */
  private tellWhatCame(chat: string, asks: Asked, isAwaited: boolean, told: string): void {
    if (asks.over) asks.over(told);
    else if (!isAwaited) this.options.onDone?.(chat, told);
  }

  /** Lets the agent's steps go on that wait. */
  private release(chat: string): void {
    const use = this.chats.get(chat);
    if (!use) return;
    use.taken = undefined;
    for (const goOn of [...use.waiting]) goOn();
    for (const { pageId } of this.pagesOf(chat)) this.settle(pageId);
  }

  private has(viewId: string): { readonly chat: string; readonly device: string } | undefined {
    for (const [chat, { taken }] of this.chats) {
      const device = taken?.by.get(viewId);
      if (device !== undefined) return { chat, device };
    }
    return undefined;
  }

  /** Whether a call only goes on with what this device has taken over. */
  covers(viewId: unknown, device: string): boolean {
    return typeof viewId === 'string' && this.has(viewId)?.device === device;
  }

  /** For devices that were signed out or removed. */
  forgetDevices(isGone: (device: string) => boolean): void {
    const theirs = [...this.chats.values()].flatMap(({ taken }) => [...taken?.by ?? []].filter(([, device]) => isGone(device)));
    for (const [viewId] of theirs) this.leave(viewId, false);
  }

  act({ viewId, chat = '', pageId, number, acts }: BrowserActs): Promise<BrowserActed> {
    const window = this.windowFor({ viewId, chat });
    if (number <= window.actsNumber) return window.acted;
    window.actsNumber = number;
    window.acted = this.doActs(window, pageId, acts);
    window.acted.catch(() => {});
    return window.acted;
  }

  private async doActs(window: LookingWindow, pageId: string, acts: readonly BrowserAct[]): Promise<BrowserActed> {
    const { chat, viewId } = window;
    const isOpen = (id: string): boolean => this.host().pages.get(id)?.sessionId === (chat || undefined);
    let copied: string | undefined;
    for (const act of acts) {
      if (!WITHOUT_CONTROL.has(act.kind) && !this.chats.get(chat)?.taken?.by.has(viewId)) throw notInControl();
      if (!isOpen(pageId)) throw new Error('This page is closed.');
      if (!NOTHING_CHANGES.has(act.kind)) this.use(chat).was = 'busy';
      if (act.kind === 'closeTab') {
        if (isOpen(act.pageId)) this.closePage(act.pageId);
        if (act.pageId === pageId) break;
        continue;
      }
      const watched = this.watched.get(pageId);
      if (!watched) throw new Error('This page was read without a browser, so nothing can be done in it.');
      copied = await watched.act(act, (ids) => this.files.of(pageId, ids)) ?? copied;
    }
    return copied === undefined ? {} : { copied };
  }

  async addFile(piece: BrowserFilePiece): Promise<{ readonly received: number; readonly isWhole: boolean }> {
    if (!this.has(piece.viewId)) throw notInControl();
    return this.files.add(piece);
  }

  clear(): void {
    for (const watched of this.watched.values()) watched.end();
    this.watched.clear();
    this.forgetChats();
    for (const timer of this.leaving.values()) clearTimeout(timer);
    this.leaving.clear();
    clearTimeout(this.namesTimer);
    this.namesTimer = undefined;
    this.names.clear();
    for (const window of this.windows.values()) {
      clearTimeout(window.idle);
      window.wake?.();
    }
    this.windows.clear();
    this.pageWindows.clear();
    this.files.clear();
  }
}
