/**
 * Each page the service opens has a window of its own, so that pages of several chats can be looked at at once. Chromium
 * draws the page in front of each window that isn't put away. In front are the page that was opened last and those somebody
 * looks at. The windows of the others are put away.
 *
 * A page whose window is put away stands still: no fades, no lists that load as they come into sight, and slow timers. So each
 * page that an agent is at work on in a turn goes on as if it was in front (`goOn`). The others cost nothing while they wait.
 *
 * The browser has no window that a person could see, and can be given screens. One with the density of the user's makes it
 * draw the page as sharp as they see it.
 */
import type { BrowserControllerHost } from './controller-host.ts';

/** As large as the first window of the browser, whichever one was used before. */
export const OWN_WINDOW = { left: 0, top: 0, width: 780, height: 580 } as const;

/** A screen for each density that somebody has would be too many. */
const DENSITIES = [1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4] as const;
/** Far from each other, and larger than any window. */
const SCREENS_APART = 20_000;
const SCREEN_SIDE = 6_000;
const DRAWN_WITHIN_MS = 500;

export const screenDensity = (needed: number): number => DENSITIES.find((each) => each >= needed - 0.02) ?? DENSITIES.at(-1)!;

interface WindowPlace {
  readonly windowId: number;
  readonly isPutAway: boolean;
  readonly bounds: Readonly<Record<string, unknown>>;
}

interface ScreenInfo {
  readonly left: number;
  readonly devicePixelRatio: number;
  readonly isPrimary: boolean;
}

/** Until a page has drawn what has changed on it. One that isn't drawn at all is not waited for. */
export async function untilDrawn(host: BrowserControllerHost, pageId: string): Promise<void> {
  const cdp = host.cdpClients.get(pageId);
  const frameId = host.cdpTargetIds.get(pageId)?.targetId;
  if (!cdp || !frameId) return;
  try {
    const { executionContextId: contextId } = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: '__gv_trusted_dom' });
    await cdp.send('Runtime.evaluate', {
      expression: `document.hidden ? 0 : new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
        setTimeout(resolve, ${DRAWN_WITHIN_MS});
      })`,
      contextId,
      awaitPromise: true,
    });
  } catch { /* A box is open, or the page is another one by now. */ }
}

/** An agent at work on it, the user who has it, or the bank that checks a payment on it. */
export type GoesOnFor = 'agent' | 'user' | 'bank';

export class PageWindows {
  /** In the order they were opened. */
  private readonly pages: string[] = [];
  private readonly lookedAt = new Set<string>();
  /** Those whose window was put away. */
  private readonly away = new Set<string>();
  /** The windows on another screen, by where they were before. */
  private readonly moved = new Map<number, Readonly<Record<string, unknown>>>();
  /** The pages that go on wherever their window is, and for whom. */
  private readonly going = new Map<string, ReadonlySet<GoesOnFor>>();
  /** For each tab that a page opened, the page that its window was made for. */
  private readonly firstIn = new Map<string, string>();
  /** The pages with another tab in front of them. */
  private readonly behind = new Set<string>();

  constructor(private readonly host: () => BrowserControllerHost) {}

  /** Has a page go on with what it shows as if it was in front, also with the cursor in its fields. True when it did not before. */
  goOn(pageId: string, forWhom: GoesOnFor, isOn = true): boolean {
    const before = this.going.get(pageId);
    if ((before?.has(forWhom) ?? false) === isOn) return false;
    const now = new Set(before);
    if (isOn) now.add(forWhom);
    else now.delete(forWhom);
    if (now.size > 0) this.going.set(pageId, now);
    else this.going.delete(pageId);
    if ((before !== undefined) === now.size > 0) return false;
    void this.host().cdpClients.get(pageId)?.send('Emulation.setFocusEmulationEnabled', { enabled: isOn }).catch(() => {});
    return isOn;
  }

  /** The pages that go on for somebody. */
  goingFor(forWhom: GoesOnFor): readonly string[] {
    return [...this.going].flatMap(([pageId, whom]) => (whom.has(forWhom) ? [pageId] : []));
  }

  /**
   * To be awaited before something is done on a page that goes on. One that stood still draws first what it was waiting to
   * show. One behind another tab, which is drawn only once a second or so, comes in front, unless somebody looks at the other.
   */
  async untilAwake(pageId: string, stoodStill: boolean): Promise<void> {
    const host = this.host();
    const isBehind = this.behind.has(pageId) && host.hasOwnWindows() && !this.besides(pageId).some((each) => this.lookedAt.has(each));
    if (isBehind) await this.bringToFront(pageId).catch(() => {});
    if (isBehind || (stoodStill && pageId !== this.newest && !this.lookedAt.has(pageId))) await untilDrawn(host, pageId);
  }

  private get newest(): string | undefined {
    return this.pages.at(-1);
  }

  /** The other pages in the same window. */
  private besides(pageId: string): readonly string[] {
    const firstOf = (each: string): string => this.firstIn.get(each) ?? each;
    return this.pages.filter((each) => each !== pageId && firstOf(each) === firstOf(pageId));
  }

  private isInFront(pageId: string): void {
    for (const each of this.besides(pageId)) this.behind.add(each);
    this.behind.delete(pageId);
  }

  private async bringToFront(pageId: string): Promise<void> {
    this.isInFront(pageId);
    await this.host().cdpClients.get(pageId)?.send('Page.bringToFront');
  }

  /** `openedBy` is the page that opened it, in the same window. */
  opened(pageId: string, openedBy?: string): void {
    const before = this.newest;
    this.pages.push(pageId);
    if (openedBy !== undefined) this.firstIn.set(pageId, this.firstIn.get(openedBy) ?? openedBy);
    this.isInFront(pageId);
    if (before !== undefined) this.rest(before);
  }

  closed(pageId: string): void {
    this.going.delete(pageId);
    this.firstIn.delete(pageId);
    this.behind.delete(pageId);
    const at = this.pages.indexOf(pageId);
    if (at < 0) return;
    const wasNewest = this.newest === pageId;
    this.pages.splice(at, 1);
    this.lookedAt.delete(pageId);
    this.away.delete(pageId);
    const { newest } = this;
    if (wasNewest && newest !== undefined && this.away.has(newest)) void this.wake(newest).catch(() => {});
  }

  clear(): void {
    this.pages.length = 0;
    this.lookedAt.clear();
    this.away.clear();
    this.moved.clear();
    this.going.clear();
    this.firstIn.clear();
    this.behind.clear();
  }

  /** Has the page drawn. False when the browser has no screen with this density, which is then to be set for the page. */
  async look(pageId: string, density: number): Promise<boolean> {
    this.lookedAt.add(pageId);
    const own = await this.wake(pageId);
    return own !== undefined && await this.moveTo(pageId, own, density).catch(() => false);
  }

  leave(pageId: string): void {
    if (this.lookedAt.delete(pageId)) this.rest(pageId);
  }

  private rest(pageId: string): void {
    void this.putAway(pageId).catch(() => { /* It stays awake. */ });
  }

  private async windowOf(pageId: string): Promise<WindowPlace | undefined> {
    const host = this.host();
    const cdp = host.cdpClients.get(pageId);
    const target = host.cdpTargetIds.get(pageId);
    if (!cdp || !target?.targetId || !target.isBrowserSession) return undefined;
    const { windowId, bounds } = await cdp.sendRoot('Browser.getWindowForTarget', { targetId: target.targetId });
    if (typeof windowId !== 'number') return undefined;
    const place = (bounds ?? {}) as Readonly<Record<string, unknown>>;
    return { windowId, isPutAway: place['windowState'] === 'minimized', bounds: place };
  }

  private async place(pageId: string, windowId: number, bounds: Readonly<Record<string, unknown>>): Promise<void> {
    await this.host().cdpClients.get(pageId)?.sendRoot('Browser.setWindowBounds', { windowId, bounds });
  }

  /** Puts the window on a screen that has the density. */
  private async moveTo(pageId: string, { windowId, bounds }: WindowPlace, density: number): Promise<boolean> {
    const cdp = this.host().cdpClients.get(pageId);
    if (!cdp) return false;
    const read = async (): Promise<readonly ScreenInfo[]> => {
      const { screenInfos } = await cdp.send('Emulation.getScreenInfos');
      return Array.isArray(screenInfos) ? screenInfos as readonly ScreenInfo[] : [];
    };
    const screens = await read();
    if (screens.find(({ isPrimary }) => isPrimary)?.devicePixelRatio === density) {
      await this.moveBack(pageId, windowId);
      return true;
    }
    let screen = screens.find(({ isPrimary, devicePixelRatio }) => !isPrimary && Math.abs(devicePixelRatio - density) < 0.01);
    if (!screen) {
      const left = SCREENS_APART * (1 + screens.length);
      await cdp.send('Emulation.addScreen', { left, top: 0, width: SCREEN_SIDE, height: SCREEN_SIDE, devicePixelRatio: density });
      screen = { left, devicePixelRatio: density, isPrimary: false };
    }
    if (!this.moved.has(windowId)) this.moved.set(windowId, bounds);
    const { width, height } = OWN_WINDOW;
    await this.place(pageId, windowId, { left: screen.left + 100, top: 100, width: Math.ceil(width * density), height: Math.ceil(height * density) });
    return true;
  }

  private async moveBack(pageId: string, windowId: number): Promise<void> {
    const before = this.moved.get(windowId);
    if (!before) return;
    this.moved.delete(windowId);
    const { width = OWN_WINDOW.width, height = OWN_WINDOW.height } = before;
    await this.place(pageId, windowId, { ...OWN_WINDOW, width, height });
  }

  /** A tab that a page opened lies in the window of that page: it stays while one of them is awake. */
  private async putAway(pageId: string): Promise<void> {
    // The window of a browser that the user started is theirs.
    if (!this.host().hasOwnWindows()) return;
    const own = await this.windowOf(pageId);
    if (!own || own.isPutAway) return;
    const isIn = async (id: string): Promise<boolean> => id !== pageId && (await this.windowOf(id).catch(() => undefined))?.windowId === own.windowId;
    const seen = await Promise.all([...this.lookedAt].map(isIn));
    if (!seen.includes(true) && !this.lookedAt.has(pageId)) await this.moveBack(pageId, own.windowId);
    const awake = [...new Set([...this.lookedAt, ...(this.newest === undefined ? [] : [this.newest])])];
    const inIt = await Promise.all(awake.map(isIn));
    if (this.newest === pageId || this.lookedAt.has(pageId)) return;
    const next = awake[inIt.indexOf(true)];
    if (next !== undefined) {
      await this.bringToFront(next);
      return;
    }
    this.away.add(pageId);
    await this.place(pageId, own.windowId, { windowState: 'minimized' });
  }

  private async wake(pageId: string): Promise<WindowPlace | undefined> {
    const own = this.host().hasOwnWindows() ? await this.windowOf(pageId) : undefined;
    if (own?.isPutAway) await this.place(pageId, own.windowId, { windowState: 'normal' });
    this.away.delete(pageId);
    await this.bringToFront(pageId);
    // Where it lies while it is put away isn't where it was.
    return own?.isPutAway ? this.windowOf(pageId) : own;
  }
}
