/**
 * The documents that a page has asked a site for and that are not here yet, as after a press on a link. The answer can be
 * another page, or a file that is downloaded, and until it comes nothing on the page says so.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { withinLimit } from '@goodvibes/sandbox';
import type { CdpSessionClient } from './cdp-client.ts';

/** When the answer is here, the browser shows it or downloads it within this time. After an empty one nothing follows. */
const FOLLOWS_WITHIN_MS = 500;

interface Asked {
  /** When it was asked for first, by `performance.now()`, and when last. A site can send on from one address to the next. */
  readonly at: number;
  readonly lastAt: number;
  readonly frameId: string;
  /** The host that was asked first. */
  readonly host: string;
  readonly cdpSessionId: string | undefined;
  /** It is to be shown in its frame, and the browser holds back what goes to that until the site answers. */
  readonly isPage: boolean;
  /** The answer is here. */
  follows?: ReturnType<typeof setTimeout> | undefined;
}

/** What became of a document that a frame was to show. */
export interface EndOfDocument {
  /** What the site answered with. */
  readonly status?: number | undefined;
  /** Why the browser doesn't show it, in its own name for that, such as `net::ERR_CONNECTION_RESET`. */
  readonly error?: string | undefined;
}

export interface WaitFor {
  /** Only for what began then or later, by `performance.now()`. */
  readonly since?: number | undefined;
  /** Not after this moment. */
  readonly until?: number | undefined;
  readonly stop?: AbortSignal | undefined;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const hostOf = (request: unknown): string => {
  const address = text((request as { readonly url?: unknown } | undefined)?.url);
  return URL.canParse(address) ? new URL(address).hostname : '';
};
const keyOf = (requestId: string, cdpSessionId: string | undefined): string => `${cdpSessionId ?? ''}\0${requestId}`;

export class DocumentRequests {
  private readonly asked = new Map<string, Asked>();
  private readonly waiting = new Set<() => void>();
  /** The frames whose address leads to a file, with the host of that. They stay empty. */
  private readonly fileFrames = new Map<string, string>();
  /** The frames that show a PDF, with its address. */
  private readonly pdfFrames = new Map<string, string>();
  /** The last document that each frame was to show. */
  private readonly ends = new Map<string, EndOfDocument & { readonly networkId: string }>();

  /** `own` is the page itself, without its frames and the tabs it opens: its session, and the ID of its frame. */
  constructor(cdp: CdpSessionClient, private readonly own: { readonly cdpSessionId: string | undefined; readonly frameId: string | undefined }) {
    cdp.onEvent('Fetch.requestPaused', (params, cdpSessionId) => {
      if (params['resourceType'] !== 'Document') return;
      const networkId = text(params['networkId']);
      const status = params['responseStatusCode'];
      if (networkId) this.ends.set(text(params['frameId']), { networkId, ...(typeof status === 'number' ? { status } : {}) });
      const key = keyOf(text(params['requestId']), cdpSessionId);
      // An answer that breaks off can have been the beginning of a file, and then the browser asks again for the rest.
      if (params['responseErrorReason'] !== undefined || params['responseStatusCode'] !== undefined) this.followed(([each]) => each === key);
      else {
        const frameId = text(params['frameId']);
        // A link with `download` leaves the page where it is. What it asks for has no number in the network.
        const isPage = params['networkId'] !== undefined;
        // The site has sent it on, or the page that the frame was to show before is given up.
        const isBefore = ([, each]: [string, Asked]): boolean => each.frameId === frameId && each.isPage === isPage && (isPage || each.follows !== undefined);
        const lastAt = performance.now();
        const { at, host } = [...this.asked].find(isBefore)?.[1] ?? { at: lastAt, host: hostOf(params['request']) };
        this.asked.set(key, { at, lastAt, frameId, host, cdpSessionId, isPage });
        if (isPage) this.fileFrames.delete(frameId);
        this.end((each) => each[0] !== key && isBefore(each));
        for (const look of [...this.waiting]) look();
      }
    });
    cdp.onEvent('Page.frameNavigated', (params, cdpSessionId) => {
      const { id, parentId, mimeType, url } = (params['frame'] ?? {}) as Readonly<Record<string, unknown>>;
      const isWholePage = cdpSessionId === own.cdpSessionId && !parentId;
      if (isWholePage) this.fileFrames.clear();
      if (isWholePage) this.pdfFrames.clear();
      else if (mimeType === 'application/pdf') this.pdfFrames.set(text(id), text(url));
      else this.pdfFrames.delete(text(id));
      this.end(([, { frameId }]) => isWholePage || frameId === id);
    });
    cdp.onEvent('Network.loadingFailed', (params) => {
      for (const [frameId, end] of this.ends) {
        if (end.networkId === params['requestId']) this.ends.set(frameId, { ...end, error: text(params['errorText']) });
      }
    });
    // The site could not be reached, or the page has changed its mind.
    cdp.onEvent('Page.frameStoppedLoading', (params) => this.followed(([, { frameId }]) => frameId === params['frameId']));
    cdp.onEvent('Page.frameDetached', (params) => {
      if (params['reason'] === 'swap') return;
      this.fileFrames.delete(text(params['frameId']));
      this.pdfFrames.delete(text(params['frameId']));
      this.ends.delete(text(params['frameId']));
      this.end(([, { frameId }]) => frameId === params['frameId']);
    });
    // A tab that was opened for a file closes by itself.
    cdp.onEvent('Target.detachedFromTarget', (params) => this.followed(([, { cdpSessionId }]) => cdpSessionId !== undefined && cdpSessionId === params['sessionId']));
  }

  /** The page may not have it. */
  refused(requestId: string, cdpSessionId: string | undefined): void {
    const refused = keyOf(requestId, cdpSessionId);
    this.end(([key]) => key === refused);
  }

  /** It is a file, which is being downloaded. */
  isFile(frameId: string): void {
    const page = [...this.asked.values()].find((each) => each.frameId === frameId && each.isPage);
    if (page) this.fileFrames.set(frameId, page.host);
    this.end(([, each]) => each.frameId === frameId);
  }

  /** What became of the last document that a frame was to show, by default the page itself. */
  endOf(frameId = this.own.frameId): EndOfDocument | undefined {
    return frameId === undefined ? undefined : this.ends.get(frameId);
  }

  /** The addresses of the PDFs that are shown in the page. */
  get pdfs(): readonly string[] {
    return [...new Set(this.pdfFrames.values())];
  }

  /** Of the empty frames of a page, each named by its host, those for which something can still come. */
  stillToCome(hosts: readonly string[]): readonly string[] {
    const left = [...hosts];
    // What shows a PDF lies in a frame of its own in there, which has no site.
    for (const host of [...this.fileFrames.values(), ...[...this.pdfFrames].map(() => '')]) {
      const at = left.indexOf(host);
      if (at >= 0) left.splice(at, 1);
    }
    return left;
  }

  private followed(isIt: (each: [string, Asked]) => boolean): void {
    for (const [key, each] of this.asked) {
      if (!isIt([key, each]) || each.follows !== undefined) continue;
      each.follows = setTimeout(() => this.end(([, other]) => other === each), FOLLOWS_WITHIN_MS);
      unrefTimer(each.follows);
    }
  }

  private end(isIt: (each: [string, Asked]) => boolean): void {
    let hasEnded = false;
    for (const [key, each] of this.asked) {
      if (!isIt([key, each])) continue;
      clearTimeout(each.follows);
      this.asked.delete(key);
      hasEnded = true;
    }
    if (hasEnded) for (const look of [...this.waiting]) look();
  }

  private isOwn({ frameId, isPage }: Asked): boolean {
    return isPage && frameId === this.own.frameId;
  }

  /** The page has asked for another one in its place. Until the site has answered, nothing can be read or done in it. */
  get isHeldBack(): boolean {
    return [...this.asked.values()].some((each) => this.isOwn(each) && each.follows === undefined);
  }

  /**
   * Waits until it is known what became of what was asked for until now, or with `isOnlyOwn` of the page that is to come in
   * the place of this one. False when that has no answer yet.
   */
  async settled({ since = 0, until, stop }: WaitFor, isOnlyOwn = false): Promise<boolean> {
    const before = performance.now();
    const open = (): readonly Asked[] => [...this.asked.values()].filter((each) => each.at >= since && each.at <= before && (!isOnlyOwn || this.isOwn(each)));
    if (open().length > 0) {
      let look: () => void = () => {};
      let timer: ReturnType<typeof setTimeout> | undefined;
      const isOver = new Promise<void>((resolve) => {
        look = () => { if (open().length === 0) resolve(); };
        this.waiting.add(look);
        if (until === undefined) return;
        timer = setTimeout(resolve, Math.max(0, until - before));
        unrefTimer(timer);
      });
      try {
        await withinLimit(isOver, stop);
      } finally {
        clearTimeout(timer);
        this.waiting.delete(look);
      }
    }
    return !open().some(({ frameId, follows }) => frameId === this.own.frameId && follows === undefined);
  }

  /**
   * What the page answers, or nothing when it has asked for another document in its place since then. Until the site has
   * answered that, the browser holds back what goes to the page. A frame with a session of its own counts as the page for
   * what is asked of it there.
   */
  async orNext<T>(answer: Promise<T>, since: number, cdpSessionId = this.own.cdpSessionId): Promise<T | undefined> {
    const isNext = (each: Asked): boolean => each.lastAt >= since && each.follows === undefined
      && (this.isOwn(each) || (each.isPage && cdpSessionId !== this.own.cdpSessionId && each.cdpSessionId === cdpSessionId));
    let look: () => void = () => {};
    const isAsked = new Promise<undefined>((resolve) => {
      look = () => { if ([...this.asked.values()].some(isNext)) resolve(undefined); };
      this.waiting.add(look);
      look();
    });
    try {
      return await Promise.race([answer, isAsked]);
    } finally {
      this.waiting.delete(look);
    }
  }

  /** The page is closed. */
  clear(): void {
    this.end(() => true);
  }
}
