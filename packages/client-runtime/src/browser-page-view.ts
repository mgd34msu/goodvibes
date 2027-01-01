/** A window onto the browser of a chat: what is new in it comes here, and what the user does in the page goes there. */
import {
  KEPT_PICTURES,
  type BrowserAct,
  type BrowserActed,
  type BrowserLook,
  type BrowserSight,
  type BrowserState,
  type DownloadPiece,
  type HeldKeys,
  type PagePicture,
} from '@goodvibes/contracts/browser-view';
import { sendInPieces, type Caller, type FileAtHand, type LargeFileHooks } from './chunked-file-transfer.ts';
import { isUnknownMethod } from './rpc-error.ts';

const TRIES_AGAIN_AFTER_MS = 1_000;
/** While a window is made larger or smaller by hand, the page isn't laid out anew for each step. */
const SETTLES_AFTER_MS = 100;
/** A picture that was longer on its way leaves the line to the chat for as long as half of that, so that what is said there comes in between. */
const LONG_MS = 60;
const LONGEST_PAUSE_MS = 500;

export type LookSize = Pick<BrowserLook, 'width' | 'height' | 'density' | 'isTouch'>;

export interface ShownPicture<Image> extends Pick<PagePicture, 'id' | 'pageId' | 'width' | 'height'> {
  readonly image: Image;
}

export interface PageLookOptions<Image> {
  /** Never asks for the passkey: what goes over it happens without a press. */
  readonly client: Caller;
  /** The chat whose agent has the pages open. Missing for those that no chat has opened. */
  readonly chat?: string | undefined;
  readonly viewId: string;
  /** The tab that was chosen in this window before it was loaded anew. */
  readonly chosen?: BrowserLook['chosen'];
  /** Makes of the data what can be drawn. */
  readonly read: (data: string, type: string) => Promise<Image>;
  readonly drop: (image: Image) => void;
}

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) {
    resolve();
    return;
  }
  const done = (): void => {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done);
});

const isSameHold = ({ keys: one }: { readonly keys?: HeldKeys | undefined }, { keys: other }: { readonly keys?: HeldKeys | undefined }): boolean => (
  one?.alt === other?.alt && one?.ctrl === other?.ctrl && one?.meta === other?.meta && one?.shift === other?.shift
);

/** Puts what the user does behind what still waits to be sent. Of a movement only the last place counts. */
function addAct(waiting: BrowserAct[], act: BrowserAct): void {
  const last = waiting.at(-1);
  if (act.kind === 'move' && last?.kind === 'move' && last.held === act.held && isSameHold(last, act)) {
    waiting[waiting.length - 1] = act;
  } else if (act.kind === 'wheel' && last?.kind === 'wheel' && isSameHold(last, act)) {
    waiting[waiting.length - 1] = { ...act, dx: last.dx + act.dx, dy: last.dy + act.dy };
  } else if (act.kind === 'touch' && act.type === 'move' && last?.kind === 'touch' && last.type === 'move' && last.points.length === act.points.length) {
    waiting[waiting.length - 1] = act;
  } else if (act.kind === 'compose' && last?.kind === 'compose') {
    waiting[waiting.length - 1] = act;
  } else {
    waiting.push(act);
  }
}

export class PageLook<Image> {
  readonly chat: string | undefined;
  readonly viewId: string;
  state: BrowserState | undefined;
  shown: ShownPicture<Image> | undefined;
  /** Why nothing new comes. */
  problem: unknown;
  chosen: BrowserLook['chosen'];
  /** Gets the text that the user copied in the page, and why something they did there failed. */
  onCopied: ((text: string) => void) | undefined;
  onFailed: ((err: unknown) => void) | undefined;
  private size: LookSize | undefined;
  private sizeTimer: ReturnType<typeof setTimeout> | undefined;
  private running: AbortController | undefined;
  private readonly images = new Map<number, Image>();
  private picture: number | undefined;
  private readonly listeners = new Set<() => void>();
  private readonly pictureListeners = new Set<(shown: ShownPicture<Image>) => void>();
  private waiting: { readonly pageId: string; readonly acts: BrowserAct[] }[] = [];
  private sending: Promise<void> | undefined;
  /** Goes on from the time, because the service knows this window from before it was loaded anew. */
  private number = Date.now();

  constructor(private readonly options: PageLookOptions<Image>) {
    this.chat = options.chat;
    this.viewId = options.viewId;
    this.chosen = options.chosen;
  }

  private get about(): { readonly viewId: string; readonly chat?: string } {
    return { viewId: this.viewId, ...(this.chat === undefined ? {} : { chat: this.chat }) };
  }

  /** Whether this window has the browser. */
  get isInControl(): boolean {
    return this.state?.control.who === 'here';
  }

  subscribe = (tell: () => void): (() => void) => {
    this.listeners.add(tell);
    return () => { this.listeners.delete(tell); };
  };

  /** What is shown now comes at once. */
  onPicture(show: (shown: ShownPicture<Image>) => void): () => void {
    this.pictureListeners.add(show);
    if (this.shown) show(this.shown);
    return () => { this.pictureListeners.delete(show); };
  }

  private tell(): void {
    for (const each of this.listeners) each();
  }

  /** The window shows the page in this size. */
  look(size: LookSize): void {
    const before = this.size;
    this.size = size;
    if (!this.running) {
      this.start();
      return;
    }
    if (before && before.width === size.width && before.height === size.height && before.density === size.density && before.isTouch === size.isTouch) return;
    clearTimeout(this.sizeTimer);
    this.sizeTimer = setTimeout(() => { if (this.running) this.start(); }, SETTLES_AFTER_MS);
  }

  /** Nobody sees the window right now. Who has the browser stays the same. */
  rest(): void {
    clearTimeout(this.sizeTimer);
    this.running?.abort();
    this.running = undefined;
  }

  private start(): void {
    clearTimeout(this.sizeTimer);
    this.running?.abort();
    const running = new AbortController();
    this.running = running;
    void this.go(running.signal);
  }

  private async go(signal: AbortSignal): Promise<void> {
    let took: number | undefined;
    while (!signal.aborted) {
      const began = performance.now();
      let sight: BrowserSight;
      try {
        sight = await this.options.client.call<BrowserSight>('browser.view.next', {
          ...this.about,
          ...this.size,
          ...(this.chosen ? { chosen: this.chosen } : {}),
          ...(this.state ? { state: this.state.version } : {}),
          ...(this.picture === undefined ? {} : { picture: this.picture }),
          kept: [...this.images.keys()],
          ...(took === undefined ? {} : { took }),
        }, { isRepeatable: true, isShown: true, signal });
      } catch (err) {
        if (signal.aborted) return;
        took = undefined;
        this.problem = err;
        // The module that brings the browser is switched off, and its pages are closed with it.
        if (isUnknownMethod(err)) this.state = undefined;
        this.tell();
        await pause(TRIES_AGAIN_AFTER_MS, signal);
        continue;
      }
      if (signal.aborted) return;
      took = Math.max(0, Math.round(performance.now() - began - sight.waited));
      const isNews = sight.state !== undefined || this.problem !== undefined;
      this.problem = undefined;
      if (sight.state) this.state = sight.state;
      if (sight.picture) await this.take(sight.picture);
      if (signal.aborted) return;
      if (isNews) this.tell();
      if (sight.picture?.data !== undefined && took > LONG_MS) await pause(Math.min(took / 2, LONGEST_PAUSE_MS), signal);
    }
  }

  private async take({ version, id, pageId, width, height, data, type }: PagePicture): Promise<void> {
    let image = this.images.get(id);
    if (image === undefined) {
      if (data === undefined || type === undefined) return;
      const read = await this.options.read(data, type).catch(() => undefined);
      if (read === undefined) {
        this.picture = version;
        return;
      }
      image = read;
    }
    this.images.delete(id);
    this.images.set(id, image);
    this.picture = version;
    this.shown = { id, pageId, width, height, image };
    for (const show of this.pictureListeners) show(this.shown);
    for (const [old, dropped] of this.images) {
      if (this.images.size <= KEPT_PICTURES) break;
      this.images.delete(old);
      this.options.drop(dropped);
    }
  }

  /** Shows another tab. */
  choose(pageId: string): void {
    this.chosen = { pageId, at: Date.now() };
    if (this.running) this.start();
  }

  /** Does something in the page that the picture shows, after what was done before. */
  act(act: BrowserAct): void {
    const pageId = this.shown?.pageId ?? this.state?.pageId;
    if (pageId === undefined) return;
    const last = this.waiting.at(-1);
    if (last?.pageId === pageId) addAct(last.acts, act);
    else this.waiting.push({ pageId, acts: [act] });
    this.sending ??= this.send().finally(() => { this.sending = undefined; });
  }

  /** Does one thing for a press, such as going back, over a client that may ask for the passkey. */
  async actOnce(client: Caller, act: BrowserAct): Promise<void> {
    const pageId = this.shown?.pageId ?? this.state?.pageId;
    if (pageId === undefined) return;
    await client.call('browser.view.act', { ...this.about, pageId, number: this.number += 1, acts: [act] }, { isRepeatable: true });
  }

  /** What is done meanwhile goes with the next call. After one that failed it is left out, as it was meant for what came of that. */
  private async send(): Promise<void> {
    // What comes with the same press goes along.
    await Promise.resolve();
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) {
      try {
        const { copied } = await this.options.client.call<BrowserActed>(
          'browser.view.act',
          { ...this.about, pageId: next.pageId, number: this.number += 1, acts: next.acts },
          { isRepeatable: true, isShown: true },
        );
        if (copied) this.onCopied?.(copied);
      } catch (err) {
        this.waiting = [];
        // A page that closed while something was still done in it is no news.
        if (this.state?.tabs.some(({ pageId }) => pageId === next!.pageId)) this.onFailed?.(err);
      }
    }
  }

  /** Gives a page a file that it asked for. `fileId` then names it in the act `files`. */
  async addFile(file: FileAtHand & { readonly fileId: string }, hooks: LargeFileHooks): Promise<void> {
    const { fileId, name, sizeBytes } = file;
    const pageId = this.shown?.pageId ?? this.state?.pageId ?? '';
    await sendInPieces(
      file,
      hooks,
      (piece, options) => this.options.client.call<{ readonly received: number; readonly isWhole: boolean }>(
        'browser.view.addFile', { viewId: this.viewId, pageId, fileId, name, sizeBytes, ...piece }, options,
      ),
      ({ isWhole }) => isWhole,
    );
  }

  /** Gets a file that a page has downloaded, in pieces, one after the other, in Base64. */
  async* downloaded(client: Caller, id: string, signal?: AbortSignal): AsyncGenerator<string> {
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const piece: DownloadPiece = await client.call('browser.view.download', { ...this.about, id, offset }, { isRepeatable: true, signal, isShown: true });
      yield piece.dataBase64;
      offset = piece.nextOffset;
    }
  }

  /** Deletes a file that a page has downloaded, or ends its download. Over a client that may ask for the passkey. */
  async dropDownload(client: Caller, id: string): Promise<void> {
    await client.call('browser.view.dropDownload', { ...this.about, id }, { isRepeatable: true });
  }

  /** Over a client that may ask for the passkey. */
  async takeOver(client: Caller): Promise<void> {
    await client.call('browser.view.takeOver', this.about, { isRepeatable: true });
  }

  async handBack(client: Caller): Promise<void> {
    await client.call('browser.view.handBack', this.chat === undefined ? {} : { chat: this.chat }, { isRepeatable: true });
  }

  /** The window is closed, and the agent goes on. With `isGone` it may only be loading anew. */
  leave(isGone = false): void {
    this.rest();
    void this.options.client.call('browser.view.leave', { viewId: this.viewId, ...(isGone ? { isGone } : {}) }, { isRepeatable: true, isShown: true }).catch(() => {});
    if (isGone) return;
    for (const image of this.images.values()) this.options.drop(image);
    this.images.clear();
    this.shown = undefined;
    this.picture = undefined;
  }
}
