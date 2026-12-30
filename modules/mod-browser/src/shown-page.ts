/** The pictures of one page while somebody looks at it, and how large and sharp it is drawn for that. */
import { unrefTimer } from '@goodvibes/contracts';
import { KEPT_PICTURES } from '@goodvibes/contracts/browser-view';
import type { CdpSessionClient } from './cdp-client.ts';
import { screenDensity } from './page-windows.ts';

/** How the page is laid out and drawn. */
export interface PageSize {
  readonly width: number;
  readonly height: number;
  /** The pixels of the picture in each pixel of the page. */
  readonly density: number;
  readonly isTouch: boolean;
}

/** What the line to the window takes: any picture, a smaller one while something moves, or a coarse one. */
export type Pace = 'fast' | 'slow' | 'slowest';

interface PictureData {
  readonly id: number;
  readonly data: string;
  readonly type: 'image/jpeg' | 'image/webp';
  readonly width: number;
  readonly height: number;
}

export interface Picture extends PictureData {
  readonly version: number;
}

/** After the last scrolling so long, pictures count as those of a page that moves. */
const SCROLLS_FOR_MS = 250;
/** When nothing has changed for this long, what moved has come to rest. */
const RESTS_AFTER_MS: Readonly<Record<Pace, number>> = { fast: 100, slow: 250, slowest: 500 };
/** A sharp picture makes the browser draw the page again, and once more as before. More frames than that come from the page. */
const OWN_FRAMES = 2;
/** So many new pictures one after the other, and the page moves by itself, as with a video. */
const MOVES_AFTER = 2;
const KNOWN_FRAMES = 64;
const TRIES_AGAIN_AFTER_MS = 1_000;
/** Nobody sees more pictures than this gives, and each costs the service time. */
const FRAMES_APART_MS = 30;
/** The part of its size that a coarse picture has. */
const COARSE = 0.6;

type Hash = ReturnType<typeof Bun.hash>;

/** Counts all pictures. It begins with the time, so that a window which still has one from before a restart gets a new one. */
let lastNumber = Date.now();

export class ShownPage {
  picture?: Picture | undefined;
  /** Missing while nobody looks. */
  size?: PageSize | undefined;
  /** The page lies on a screen that has the density, so that the frames are as sharp as it needs. */
  private isOnScreen = false;
  private pace: Pace = 'fast';
  /** Nobody looks right now, but the user has the page and it stays as large as they left it. */
  private isPaused = false;
  /** The last pictures by what is in them, so that one that comes back keeps its ID. */
  private readonly pictures = new Map<Hash, PictureData>();
  /** Which sharp picture showed the same as a frame. Twice the same answer makes it sure. */
  private readonly known = new Map<Hash, { readonly picture: Hash; readonly isSure: boolean }>();
  private lastFrame?: Hash | undefined;
  private lastFrameAt = 0;
  /** The frames since the last sharp picture, and how many of those were given as pictures. */
  private frames = 0;
  private givenFrames = 0;
  /** The new sharp pictures one right after the other. */
  private newOnes = 0;
  private scrollsUntil = 0;
  private isTaking = false;
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private isGone = false;
  private readonly offs: (() => void)[];
  /** One change of the size or the frames after the other, and how many are still to come. */
  private setting: Promise<void> = Promise.resolve();
  private settings = 0;
  private taking: Promise<void> = Promise.resolve();

  constructor(
    private readonly cdp: CdpSessionClient,
    private readonly onPicture: () => void,
    /** Puts the page in front, where the browser draws it. True when it lies on a screen with this density. */
    private readonly wake: (density: number) => Promise<boolean>,
  ) {
    const own = cdp.getDefaultSessionId();
    this.offs = [
      cdp.onEvent('Page.screencastFrame', (params, from) => { if (from === own) this.onFrame(params); }),
      cdp.onEvent('Page.screencastVisibilityChanged', (params, from) => {
        if (from !== own || params['visible'] !== false || !this.isShown) return;
        // Another tab of its window came to the front. Two that are looked at take turns.
        const timer = setTimeout(() => { if (this.isShown) void this.bringBack(); }, TRIES_AGAIN_AFTER_MS);
        unrefTimer(timer);
      }),
      // While a box was open the page took no other size and gave no picture.
      cdp.onEvent('Page.javascriptDialogClosed', (_params, from) => { if (from === own) this.set(); }),
    ];
  }

  private get isShown(): boolean {
    return !this.isGone && !this.isPaused && this.size !== undefined;
  }

  /** The pixels of what the browser draws in each pixel of the page. */
  get density(): number {
    if (!this.size) return 1;
    return this.isOnScreen ? screenDensity(this.size.density) : this.size.density;
  }

  private async bringBack(): Promise<void> {
    if (this.size) await this.wake(screenDensity(this.size.density)).catch(() => false);
  }

  show(size: PageSize, pace: Pace): void {
    const was = this.isPaused ? undefined : this.size;
    if (was && was.width === size.width && was.height === size.height && was.density === size.density && was.isTouch === size.isTouch && pace === this.pace) return;
    this.size = size;
    this.pace = pace;
    this.isPaused = false;
    this.set();
  }

  /** Nobody looks any more. The page gets back the size that the agent has it in, unless the user only looks away. */
  rest(isOnlyPause: boolean): void {
    if (!this.size || (isOnlyPause && this.isPaused)) return;
    if (isOnlyPause) this.isPaused = true;
    else this.size = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.set();
  }

  end(): void {
    this.isGone = true;
    clearTimeout(this.timer);
    for (const off of this.offs) off();
  }

  /** The frames themselves are what the window gets. */
  private get isExact(): boolean {
    return this.pace === 'fast' && this.size !== undefined && (this.isOnScreen || Math.abs(this.size.density - 1) < 0.01);
  }

  private set(): void {
    this.settings += 1;
    this.setting = this.setting.then(async () => {
      // For a picture the browser can change the size itself and put it back. Between the two it would undo this one.
      await this.taking;
      await this.apply();
      this.settings -= 1;
      if (this.settings > 0 || !this.isShown) return;
      // The frame that comes at once is enough at first, or for a start. One that doesn't come is made up for.
      if (this.pace === 'fast' && !this.isExact) this.take();
      else this.after(RESTS_AFTER_MS.slow, () => { if (this.lastFrame === undefined || !this.isExact) this.take(); });
    }).catch(() => {
      this.settings -= 1;
      if (this.isShown && !this.cdp.isClosed()) this.after(TRIES_AGAIN_AFTER_MS, () => this.set());
    });
  }

  private async apply(): Promise<void> {
    const { cdp, size } = this;
    if (this.isGone || cdp.openBox()) return;
    if (!size || this.isPaused) {
      await cdp.send('Page.stopScreencast');
      if (size) return;
      this.isOnScreen = false;
      await cdp.send('Emulation.clearDeviceMetricsOverride');
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      return;
    }
    const { width, height, density, isTouch } = size;
    this.isOnScreen = await this.wake(screenDensity(density));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: this.isOnScreen ? 0 : density, mobile: false });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: isTouch, ...(isTouch ? { maxTouchPoints: 5 } : {}) });
    await cdp.send('Page.stopScreencast');
    if (!this.isShown) return;
    this.known.clear();
    this.lastFrame = undefined;
    await this.cast(size);
  }

  /** From here on the browser sends a frame with each change, and one of how the page is now. */
  private async cast({ width, height, density }: PageSize): Promise<void> {
    const part = this.pace === 'fast' ? density : this.pace === 'slow' ? Math.min(density, 1) : Math.min(density, COARSE);
    await this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.isExact ? 80 : this.pace === 'slowest' ? 35 : 55,
      maxWidth: Math.ceil(width * part),
      maxHeight: Math.ceil(height * part),
    });
  }

  /** Frames that come fast can leave out the last one. Beginning anew brings how the page is now. */
  private castAgain(): void {
    const { size } = this;
    if (!size || this.settings > 0 || this.cdp.openBox()) return;
    this.setting = this.setting.then(async () => {
      if (!this.isShown || this.size !== size) return;
      await this.cdp.send('Page.stopScreencast');
      await this.cast(size);
    }).catch(() => {});
  }

  /** The user scrolls: until that ends, a picture that comes soon is worth more than a sharp one. */
  scrolls(): void {
    this.scrollsUntil = performance.now() + SCROLLS_FOR_MS;
  }

  private get isMoving(): boolean {
    return this.pace !== 'fast' || performance.now() < this.scrollsUntil;
  }

  /** The browser goes on once it knows that a frame has arrived. */
  private acknowledge(sessionId: unknown): void {
    const send = (): void => { void this.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {}); };
    const now = performance.now();
    const early = this.lastFrameAt + FRAMES_APART_MS - now;
    this.lastFrameAt = Math.max(now, this.lastFrameAt + FRAMES_APART_MS);
    // Only where the frame that is left out for that comes in the end.
    if (early > 0 && this.isExact) unrefTimer(setTimeout(send, early));
    else send();
  }

  private onFrame(params: Record<string, unknown>): void {
    this.acknowledge(params['sessionId']);
    const data = params['data'];
    if (!this.isShown || typeof data !== 'string' || !this.isOfThisSize(params['metadata'])) return;
    const hash = Bun.hash(data);
    if (hash === this.lastFrame) return;
    this.lastFrame = hash;
    this.frames += 1;
    if (this.isExact) {
      this.give(hash, data, 'image/jpeg');
      this.after(RESTS_AFTER_MS.slow, () => this.castAgain());
      return;
    }
    if (this.showsKnown()) return;
    if (this.isMoving) {
      this.givenFrames += 1;
      this.give(hash, data, 'image/jpeg');
      this.after(RESTS_AFTER_MS[this.pace], () => this.take());
      return;
    }
    if (this.isTaking) return;
    if (this.newOnes >= MOVES_AFTER || this.frames > OWN_FRAMES) this.take();
    else this.takeSoon();
  }

  /** One from before the page got another size can still come after it. */
  private isOfThisSize(about: unknown): boolean {
    const { deviceWidth, deviceHeight } = (about ?? {}) as { readonly deviceWidth?: unknown; readonly deviceHeight?: unknown };
    if (typeof deviceWidth !== 'number' || typeof deviceHeight !== 'number' || !this.size) return true;
    return Math.abs(deviceWidth - this.size.width) < 2 && Math.abs(deviceHeight - this.size.height) < 2;
  }

  /** What the page shows now was in a sharp picture before. */
  private showsKnown(): boolean {
    const known = this.lastFrame === undefined ? undefined : this.known.get(this.lastFrame);
    const picture = known?.isSure ? this.pictures.get(known.picture) : undefined;
    if (!known || !picture) return false;
    this.give(known.picture, picture.data, picture.type);
    return true;
  }

  private after(ms: number, act: () => void): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.isShown) act();
    }, ms);
    unrefTimer(this.timer);
  }

  private takeSoon(): void {
    if (this.timer === undefined) this.after(RESTS_AFTER_MS[this.pace], () => this.take());
  }

  /** Takes a sharp picture, and goes on as long as the page changes. */
  private take(): void {
    if (this.isTaking || this.settings > 0 || !this.isShown || this.cdp.openBox() || this.showsKnown()) return;
    this.isTaking = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    const before = this.lastFrame;
    const { size } = this;
    const type = this.pace === 'fast' ? 'jpeg' : 'webp';
    this.frames = 0;
    this.givenFrames = 0;
    this.taking = this.shoot(type, this.pace === 'slowest' ? 60 : 80).then((data) => {
      this.isTaking = false;
      if (!this.isShown || typeof data !== 'string') return;
      // The page has moved on since and the window has seen that, or it got another size.
      if (this.givenFrames > 0 || this.size !== size) {
        this.takeSoon();
        return;
      }
      const hash = Bun.hash(data);
      if (before !== undefined) this.note(before, hash);
      this.newOnes = this.give(hash, data, `image/${type}`) ? this.newOnes + 1 : 0;
      const isSettled = before !== undefined && (this.lastFrame === before ? this.known.get(before)?.isSure === true : this.showsKnown());
      if (!isSettled && this.lastFrame !== undefined) this.takeSoon();
    }).catch(() => {
      this.isTaking = false;
      if (this.isShown && !this.cdp.isClosed()) this.after(TRIES_AGAIN_AFTER_MS, () => this.take());
    });
  }

  private async shoot(format: 'jpeg' | 'webp', quality: number): Promise<unknown> {
    const picture = { format, quality };
    if (this.isOnScreen || this.density === 1) return (await this.cdp.send('Page.captureScreenshot', picture)).data;
    // Without a part that is named, the browser shrinks the page meanwhile, and a click in that moment lands elsewhere.
    const { cssVisualViewport } = await this.cdp.send('Page.getLayoutMetrics');
    const { pageX: x, pageY: y, clientWidth: width, clientHeight: height } = (cssVisualViewport ?? {}) as Readonly<Record<string, unknown>>;
    return (await this.cdp.send('Page.captureScreenshot', { ...picture, clip: { x, y, width, height, scale: 1 } })).data;
  }

  private note(frame: Hash, picture: Hash): void {
    this.known.set(frame, { picture, isSure: this.known.get(frame)?.picture === picture });
    if (this.known.size > KNOWN_FRAMES) this.known.delete(this.known.keys().next().value!);
  }

  /** Whether it is another picture than the one before. */
  private give(hash: Hash, data: string, type: PictureData['type']): boolean {
    const { width, height } = this.size!;
    const had = this.pictures.get(hash);
    const picture = had && had.width === width && had.height === height ? had : { id: lastNumber += 1, data, type, width, height };
    this.pictures.delete(hash);
    this.pictures.set(hash, picture);
    if (this.pictures.size > 2 * KEPT_PICTURES) this.pictures.delete(this.pictures.keys().next().value!);
    if (picture.id === this.picture?.id) return false;
    this.picture = { version: lastNumber += 1, ...picture };
    this.onPicture();
    return true;
  }
}
