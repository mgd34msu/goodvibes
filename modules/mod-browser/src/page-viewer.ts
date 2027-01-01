/** One page that the user looks at or uses: its pictures, what the app shows around them, and what the user does in it. */
import { unrefTimer } from '@goodvibes/contracts';
import type { BoxShown, BrowserAct, FilesAsked, FocusedField, PageChoice, TextPlace } from '@goodvibes/contracts/browser-view';
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost } from './controller-host.ts';
import { frameSessions, markedText, putIn, readFields, showFocused, tellOfPaste, type PageFields } from './page-fields.ts';
import { ShownPage, type PageSize } from './page-screencast.ts';
import { closeOwnWindow, doInput, keyEvent, untilBox } from './user-input.ts';

/** Fields are read again this soon at the earliest, while the page changes. */
const FIELDS_EVERY_MS = 200;
/** A tap opens a list a little later, once it is clear that it isn't the first of two. */
const AFTER_A_TAP_MS = [0, 120, 400] as const;
const AFTER_A_PRESS_MS = [0, 120, 400] as const;
/** The keys that open a list or a calendar. */
const OPENS_A_LIST: ReadonlySet<string> = new Set(['Enter', ' ', 'ArrowDown', 'ArrowUp', 'F4']);

interface HistoryEntry {
  readonly id?: unknown;
}

/** What the user typed as an address. A site can be named without `https://`. */
export function asAddress(typed: string): string {
  const text = typed.trim();
  const address = /^[a-z][a-z0-9+.-]*:(?!\d+(?:\/|$))/i.test(text) ? text : `https://${text}`;
  if (!URL.canParse(address)) throw new Error(`"${text}" is not a web address.`);
  return address;
}

export class WatchedPage {
  readonly pictures: ShownPage;
  canGoBack = false;
  canGoForward = false;
  isLoading = false;
  choice?: PageChoice | undefined;
  files?: { readonly asked: FilesAsked; readonly backendNodeId: number; readonly cdpSessionId: string | undefined } | undefined;
  private fields?: PageFields | undefined;
  private history: { readonly at: number; readonly entries: readonly HistoryEntry[] } = { at: 0, entries: [] };
  /** The user has the page. */
  private isUsed = false;
  private isTouch = false;
  private readonly cdp: CdpSessionClient;
  private readonly offs: (() => void)[];
  private fieldTimer?: ReturnType<typeof setTimeout> | undefined;
  private readonly laterReads = new Set<ReturnType<typeof setTimeout>>();
  private isReading = false;
  private isGone = false;
  private lastTap?: { readonly x: number; readonly y: number } | undefined;
  /** The user has pressed something since they answered the last list. Until then, one that is open is only closed. */
  private mayOpen = false;
  private doing: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly host: () => BrowserControllerHost,
    private readonly pageId: string,
    private readonly onChanged: () => void,
    wake: (density: number) => Promise<boolean>,
  ) {
    this.cdp = host().requireCdp(pageId).cdp;
    const { cdp } = this;
    const own = cdp.getDefaultSessionId();
    const frameId = host().cdpTargetIds.get(pageId)?.targetId;
    this.pictures = new ShownPage(cdp, () => {
      if (this.isUsed) this.readSoon();
      onChanged();
    }, wake);
    const ofPage = (act: (params: Record<string, unknown>) => void) => (params: Record<string, unknown>, from?: string): void => {
      if (from === own) act(params);
    };
    const loads = (isLoading: boolean) => ofPage((params) => {
      if (params['frameId'] !== frameId) return;
      this.isLoading = isLoading;
      void this.readHistory();
      onChanged();
    });
    this.offs = [
      cdp.onEvent('Page.frameStartedLoading', loads(true)),
      cdp.onEvent('Page.frameStoppedLoading', loads(false)),
      cdp.onEvent('Page.navigatedWithinDocument', ofPage(() => void this.readHistory())),
      cdp.onEvent('Page.frameNavigated', ofPage((params) => {
        if ((params['frame'] as { readonly parentId?: unknown } | undefined)?.parentId) return;
        this.choice = undefined;
        this.files = undefined;
        this.fields = undefined;
        void this.readHistory();
      })),
      cdp.onEvent('Page.javascriptDialogOpening', ofPage(() => onChanged())),
      cdp.onEvent('Page.javascriptDialogClosed', ofPage(() => onChanged())),
      cdp.onEvent('Page.fileChooserOpened', (params, from) => void this.askForFiles(params, from === own ? undefined : from)),
    ];
    void this.readHistory();
  }

  get box(): BoxShown | undefined {
    return this.cdp.openBox();
  }

  get field(): FocusedField | undefined {
    return this.isUsed ? this.fields?.field : undefined;
  }

  get textPlaces(): readonly TextPlace[] | undefined {
    return this.isUsed && this.isTouch ? this.fields?.places : undefined;
  }

  private async readHistory(): Promise<void> {
    const { currentIndex, entries } = await this.cdp.send('Page.getNavigationHistory').catch(() => ({ currentIndex: undefined, entries: undefined }));
    if (this.isGone || typeof currentIndex !== 'number' || !Array.isArray(entries)) return;
    this.history = { at: currentIndex, entries };
    // A page begins empty, before its first address.
    const first = (entries[0] as { readonly url?: unknown } | undefined)?.url === 'about:blank' ? 1 : 0;
    this.canGoBack = currentIndex > first;
    this.canGoForward = currentIndex < entries.length - 1;
    this.onChanged();
  }

  /** The user takes the page or gives it back. */
  use(isUsed: boolean, isTouch: boolean): void {
    if (isUsed === this.isUsed && isTouch === this.isTouch) return;
    const wasUsed = this.isUsed;
    this.isUsed = isUsed;
    this.isTouch = isTouch;
    if (!isUsed) {
      this.choice = undefined;
      this.files = undefined;
      this.fields = undefined;
    }
    if (isUsed !== wasUsed) {
      void this.catchFiles();
      // So that the page shows its cursor, also when another page has the keyboard.
      void this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: isUsed }).catch(() => {});
    }
    if (isUsed) this.readSoon();
  }

  async show(size: PageSize, pace: Parameters<ShownPage['show']>[1]): Promise<void> {
    const was = this.pictures.size;
    this.pictures.show(size, pace);
    if (this.isUsed && was && size.height < was.height) await showFocused(this.host(), this.pageId, this.fields?.focusedIn).catch(() => {});
  }

  private async catchFiles(): Promise<void> {
    const sessions = [undefined, ...frameSessions(this.host(), this.pageId).keys()];
    await Promise.all(sessions.map((id) => this.cdp.send('Page.setInterceptFileChooserDialog', { enabled: this.isUsed }, id).catch(() => {})));
  }

  private async askForFiles(params: Record<string, unknown>, cdpSessionId: string | undefined): Promise<void> {
    const { backendNodeId, mode } = params;
    if (!this.isUsed || typeof backendNodeId !== 'number') return;
    const { node } = await this.cdp.send('DOM.describeNode', { backendNodeId }, cdpSessionId).catch(() => ({ node: undefined }));
    const attributes = (node as { readonly attributes?: readonly string[] } | undefined)?.attributes ?? [];
    const at = attributes.findIndex((each, i) => i % 2 === 0 && each === 'accept');
    this.files = {
      asked: { isSeveral: mode === 'selectMultiple', ...(at < 0 || !attributes[at + 1] ? {} : { accept: attributes[at + 1] }) },
      backendNodeId,
      cdpSessionId,
    };
    this.onChanged();
  }

  private readSoon(): void {
    this.fieldTimer ??= setTimeout(() => {
      this.fieldTimer = undefined;
      void this.readNow();
    }, FIELDS_EVERY_MS);
    unrefTimer(this.fieldTimer);
  }

  private readAfter(delays: readonly number[]): void {
    for (const ms of delays) {
      const timer = setTimeout(() => {
        this.laterReads.delete(timer);
        void this.readNow();
      }, ms);
      unrefTimer(timer);
      this.laterReads.add(timer);
    }
  }

  private async readNow(): Promise<void> {
    if (this.isGone || !this.isUsed || this.cdp.openBox()) return;
    if (this.isReading) {
      this.readSoon();
      return;
    }
    this.isReading = true;
    try {
      const sessions = frameSessions(this.host(), this.pageId).size;
      const fields = await readFields(this.host(), this.pageId, this.isTouch);
      if (this.isGone || !this.isUsed) return;
      this.fields = fields;
      const tapped = this.lastTap;
      const isTapped = fields.choice !== undefined && fields.choice.kind !== 'list' && tapped !== undefined
        && tapped.x >= fields.choice.x && tapped.x <= fields.choice.x + fields.choice.width
        && tapped.y >= fields.choice.y && tapped.y <= fields.choice.y + fields.choice.height;
      if (fields.isOpen) await closeOwnWindow(this.cdp);
      if (isTapped) this.lastTap = undefined;
      const isAsked = this.mayOpen && (fields.isOpen || isTapped || this.choice?.kind === fields.choice?.kind);
      this.choice = isAsked ? fields.choice : undefined;
      if (frameSessions(this.host(), this.pageId).size !== sessions) void this.catchFiles();
      this.onChanged();
    } catch {
      // The page loads or shows a box. It is read again with its next picture.
    } finally {
      this.isReading = false;
    }
  }

  /** One after the other, whichever window they come from. Gives the text that was copied. */
  act(act: BrowserAct, filesOf: (ids: readonly string[]) => readonly string[]): Promise<string | undefined> {
    const done = this.doing.then(() => this.doOne(act, filesOf));
    this.doing = done.catch(() => {});
    return done;
  }

  private async doOne(act: BrowserAct, filesOf: (ids: readonly string[]) => readonly string[]): Promise<string | undefined> {
    const { cdp, pageId } = this;
    const focusedIn = this.fields?.focusedIn;
    if (this.isGone) return undefined;
    switch (act.kind) {
      case 'back':
      case 'forward': {
        await this.readHistory();
        const entry = this.history.entries[this.history.at + (act.kind === 'back' ? -1 : 1)];
        if (typeof entry?.id === 'number' && (act.kind === 'back' ? this.canGoBack : this.canGoForward)) await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
        return undefined;
      }
      case 'reload':
        await cdp.send('Page.reload');
        return undefined;
      case 'stop':
        await cdp.send('Page.stopLoading');
        return undefined;
      case 'go': {
        const { href } = await this.host().resolveSafeUrl(asAddress(act.address));
        // It answers only once the site does. Until then the page says that it loads.
        void cdp.send('Page.navigate', { url: href }).catch(() => {});
        return undefined;
      }
      case 'box':
        if (cdp.openBox()) await cdp.answerBox(act.accept, act.accept ? act.text : undefined);
        return undefined;
      case 'choose':
        this.mayOpen = false;
        this.choice = undefined;
        this.onChanged();
        if (act.value !== undefined) await untilBox(putIn(this.host(), pageId, focusedIn, act.value));
        return undefined;
      case 'files': {
        const { files } = this;
        this.files = undefined;
        this.onChanged();
        const paths = filesOf(act.fileIds);
        if (files && paths.length > 0) await untilBox(cdp.send('DOM.setFileInputFiles', { files: paths, backendNodeId: files.backendNodeId }, files.cdpSessionId));
        return undefined;
      }
      case 'paste':
        if (!(await tellOfPaste(this.host(), pageId, focusedIn, act.text, act.html)) && act.text) await untilBox(cdp.send('Input.insertText', { text: act.text }));
        this.readAfter(AFTER_A_PRESS_MS);
        return undefined;
      case 'copy':
      case 'cut': {
        const text = await markedText(this.host(), pageId, focusedIn);
        if (act.kind === 'cut' && text) {
          const about = { key: 'Delete', code: 'Delete', keyCode: 46 };
          await untilBox(cdp.send('Input.dispatchKeyEvent', keyEvent({ kind: 'key', type: 'down', ...about })));
          await untilBox(cdp.send('Input.dispatchKeyEvent', keyEvent({ kind: 'key', type: 'up', ...about })));
        }
        return text;
      }
      case 'closeTab':
        return undefined;
      default:
        if (act.kind === 'wheel' || (act.kind === 'touch' && act.type === 'move')) this.pictures.scrolls();
        if (act.kind === 'touch' && act.type === 'start') [this.lastTap] = act.points;
        if (act.kind === 'touch' && act.type === 'move') this.lastTap = undefined;
        // A press elsewhere takes the list away, as in a browser.
        if (act.kind === 'press' || (act.kind === 'touch' && act.type === 'start')) this.choice = undefined;
        if (act.kind === 'press' || act.kind === 'touch' || (act.kind === 'key' && act.type === 'down')) this.mayOpen = true;
        await doInput(cdp, act);
        if (act.kind === 'press') this.readAfter(AFTER_A_PRESS_MS);
        else if (act.kind === 'touch' && act.points.length === 0) this.readAfter(AFTER_A_TAP_MS);
        else if (act.kind === 'key' && act.type === 'down' && OPENS_A_LIST.has(act.key)) this.readAfter(AFTER_A_PRESS_MS);
        else this.readSoon();
        return undefined;
    }
  }

  end(): void {
    this.isGone = true;
    this.pictures.end();
    clearTimeout(this.fieldTimer);
    for (const timer of this.laterReads) clearTimeout(timer);
    for (const off of this.offs) off();
  }
}
