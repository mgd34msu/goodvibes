import { unrefTimer } from '@goodvibes/contracts';
import { freeMemory } from '@goodvibes/sandbox';
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost, FrameAddress, FrameAround, PageReading, PlacedFrame } from './controller-host.ts';
import {
  collectPageScript,
  dropPartsScript,
  isCardFieldControl,
  leftOutOf,
  nextPartScript,
  SEEN_HELPER,
  type CollectedPage,
  type LeftOut,
  type PartOfPage,
  type RawDomControl,
} from './snapshot.ts';
import { assertSafeBrowserUrl } from './url-guard.ts';

/** One node of Chromium's `Page.getFrameTree` answer. */
export interface FrameTreeNode {
  readonly frame?: { readonly id?: unknown; readonly parentId?: unknown; readonly url?: unknown; readonly unreachableUrl?: unknown; readonly securityOrigin?: unknown } | undefined;
  readonly childFrames?: readonly FrameTreeNode[] | undefined;
}

/** What one frame of a page shows, and where the browser finds that frame. */
export interface FrameContent {
  readonly placed: PlacedFrame;
  readonly url: string;
  readonly host: string;
  readonly text: string;
  readonly controls: readonly RawDomControl[];
  readonly leftOut: LeftOut;
}

/**
 * When no frame has answered for this long and none is being read, those that are left are still loading or stuck. They are
 * left out and named, so that they can't hold up the page.
 */
const FRAMES_SILENT_MS = 2_000;
/** How often each character of a page is in memory while the page is read, in the browser and here. */
const COPIES_OF_A_PAGE = 16;

/**
 * What reads a page or a frame, as much of it as the free memory has room for. A purchase reads it without the frames that have
 * no address: whom they come from isn't known, and advertisements are often in such frames.
 */
export const readPageScript = (withUnaddressed = true): string => collectPageScript(Math.floor(freeMemory() / COPIES_OF_A_PAGE), withUnaddressed);

const answerOf = (evalRes: Record<string, unknown>): unknown => (evalRes['result'] as { readonly value?: unknown } | undefined)?.value;

/** Reads a page or a frame with `readPageScript`. What of a long one is still in it is fetched part by part. Without an answer there is no `page`. */
export async function readPage(
  host: BrowserControllerHost,
  cdp: CdpSessionClient,
  script: string,
  { reading, ...address }: FrameAddress & { readonly reading: PageReading },
): Promise<{ readonly page?: CollectedPage; readonly frameUrl?: string | undefined; readonly frameId?: string | undefined }> {
  const { evalRes, frameUrl, frameId } = await host.evaluateInIsolatedWorld(cdp, script, { ...address, reading });
  const answer = answerOf(evalRes);
  if (typeof answer !== 'string') return { frameUrl, frameId };
  const page = JSON.parse(answer) as CollectedPage;
  if (!page.rest) return { page, frameUrl, frameId };
  const [id, parts] = [Number(page.rest.id), Number(page.rest.parts)];
  const inFrame = { ...address, reading: { stop: reading.stop } };
  const texts = [page.text ?? '', ...page.frameTexts ?? []];
  const controls = [...page.controls ?? []];
  try {
    for (let i = 0; i < parts; i += 1) {
      const part = answerOf((await host.evaluateInIsolatedWorld(cdp, nextPartScript(id), inFrame)).evalRes);
      if (typeof part !== 'string') throw new Error('The page changed while it was read. Read it again.');
      const { of = 0, text = '', controls: more = [] } = JSON.parse(part) as PartOfPage;
      texts[of] += text;
      for (const control of more) controls.push(control);
    }
  } catch (err) {
    void host.evaluateInIsolatedWorld(cdp, dropPartsScript(id), address).catch(() => undefined);
    throw err;
  }
  const [text, ...frameTexts] = texts;
  return { page: { ...page, text: text!, frameTexts, controls }, frameUrl, frameId };
}

/** A frame with its content in the page itself, such as a mail that the mail service walls off from its page. */
const isUnaddressed = (url: string): boolean => /^(?:about:srcdoc|blob:|data:)/.test(url);

function originOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

export function findFrameNode(node: FrameTreeNode | undefined, frameId: string): FrameTreeNode | undefined {
  if (!node) return undefined;
  if (node.frame?.id === frameId) return node;
  for (const child of node.childFrames ?? []) {
    const found = findFrameNode(child, frameId);
    if (found) return found;
  }
  return undefined;
}

interface FrameToRead {
  readonly address: FrameAddress;
  /** Whom it comes from, to say so when it can't be read. */
  readonly site?: string | undefined;
}

/** The site of a frame: empty while nothing has arrived for it, and none when it doesn't come from the web. */
function siteOf(url = ''): string | undefined {
  const origin = originOf(url);
  if (origin !== undefined) return new URL(origin).hostname;
  return url === '' || url === ':' || url === 'about:blank' ? '' : undefined;
}

/**
 * The frames that a script in the frame around them can't look into. Frames of the same origin are read by that script, and
 * those without an address, except for a `data:` one, which has no rights in the page around it.
 */
function framesOfOtherOrigins(node: FrameTreeNode | undefined, around?: FrameAddress): FrameToRead[] {
  if (!node) return [];
  const own = originOf(node.frame?.url);
  return (node.childFrames ?? []).flatMap((child) => {
    const { id, url } = child.frame ?? {};
    const origin = originOf(url);
    const inside = framesOfOtherOrigins(child, around);
    const isOther = origin !== undefined ? origin !== own : typeof url === 'string' && url.startsWith('data:');
    return typeof id === 'string' && isOther
      ? [{ address: { ...around, frameId: id }, site: siteOf(origin ?? 'data:') }, ...inside]
      : inside;
  });
}

interface KnownFrame {
  readonly url: string;
  readonly parentId?: string | undefined;
  readonly cdpSessionId?: string | undefined;
}

/** Notes the frames of one process. An empty page counts by the site that it got its rights from. */
function noteFrames(known: Map<string, KnownFrame>, node: FrameTreeNode | undefined, cdpSessionId?: string): void {
  const { id, parentId, url, securityOrigin } = node?.frame ?? {};
  if (typeof id !== 'string') return;
  known.set(id, {
    url: originOf(url) !== undefined ? String(url) : originOf(securityOrigin) ?? '',
    ...(typeof parentId === 'string' ? { parentId } : {}),
    ...(cdpSessionId !== undefined ? { cdpSessionId } : {}),
  });
  for (const child of node?.childFrames ?? []) noteFrames(known, child, cdpSessionId);
}

/** The frames around one, up to the page. Undefined when one of them isn't known. */
function framesAround(known: ReadonlyMap<string, KnownFrame>, frameId: string | undefined, pageFrameId: unknown): readonly FrameAround[] | undefined {
  if (frameId === undefined || frameId === pageFrameId) return undefined;
  const around: FrameAround[] = [];
  for (let holds = frameId; holds !== pageFrameId;) {
    const parentId = known.get(holds)?.parentId;
    const parent = parentId === undefined ? undefined : known.get(parentId);
    if (parentId === undefined || !parent || around.length > known.size) return undefined;
    around.push({ url: parent.url, frameId: parentId, cdpSessionId: parent.cdpSessionId, holds });
    holds = parentId;
  }
  return around;
}

interface FrameRead {
  readonly content?: Pick<FrameContent, 'text' | 'controls' | 'leftOut'> & {
    readonly address: FrameAddress;
    readonly frameId?: string | undefined;
    readonly frameUrl: string;
  } | undefined;
  readonly tree?: FrameTreeNode | undefined;
  /** The sites of what could not be read: this frame, or frames in it. */
  readonly missing: readonly string[];
}

/** Reads frames side by side until all have answered or the rest has gone silent. */
async function readFrames(
  host: BrowserControllerHost,
  cdp: CdpSessionClient,
  script: string,
  frames: readonly FrameToRead[],
  stop: AbortSignal | undefined,
): Promise<readonly FrameRead[]> {
  if (frames.length === 0) return [];
  let lastAnswer = performance.now();
  let inHand = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<null>((resolve) => {
    const look = (): void => {
      const left = inHand > 0 ? FRAMES_SILENT_MS : lastAnswer + FRAMES_SILENT_MS - performance.now();
      if (left <= 0) {
        resolve(null);
        return;
      }
      timer = setTimeout(look, left);
      unrefTimer(timer);
    };
    look();
  });
  const over = new AbortController();
  const reading = { stop: stop ? AbortSignal.any([stop, over.signal]) : over.signal };

  const readFrame = async ({ address, site }: FrameToRead): Promise<FrameRead> => {
    let isInHand = false;
    const onBegin = (): void => {
      isInHand = true;
      inHand += 1;
    };
    try {
      const read = (async () => {
        const result = await readPage(host, cdp, script, { ...address, reading: { ...reading, onBegin } });
        // What has come into it while it was read is in the list of its frames only now.
        const tree = address.cdpSessionId !== undefined && address.frameId === undefined
          ? (await host.getAuthoritativeFrameInfo(cdp, address.cdpSessionId)).frameTree
          : undefined;
        return { ...result, tree };
      })();
      const result = await Promise.race([read, silence]);
      if (!result?.page) throw new Error('no answer');
      const { page: parsed, frameUrl = '' } = result;
      if (!isUnaddressed(frameUrl)) assertSafeBrowserUrl(frameUrl);
      const text = [parsed.text ?? '', ...(parsed.frameTexts ?? [])].map((t) => t.trim()).filter(Boolean).join('\n');
      const controls = Array.isArray(parsed.controls) ? parsed.controls : [];
      return {
        content: {
          address,
          frameId: result.frameId,
          frameUrl,
          text,
          controls,
          leftOut: leftOutOf(parsed),
        },
        tree: result.tree,
        // Only its beginning has arrived, and nothing can be seen of it yet.
        missing: [...(parsed.waitingFrames ?? []), ...(parsed.loading && !text && controls.length === 0 && !isUnaddressed(frameUrl) ? [new URL(frameUrl).hostname] : [])],
      };
    } catch {
      return { missing: site !== undefined ? [site] : [] }; // Gone, blocked or not loaded yet.
    } finally {
      if (isInHand) inHand -= 1;
      lastAnswer = performance.now();
    }
  };

  try {
    return await Promise.all(frames.map(readFrame));
  } finally {
    clearTimeout(timer);
    over.abort();
  }
}

/**
 * Reads the frames of a page that come from other origins: those in the page's own process by frame ID, and those that
 * Chromium keeps in a process of their own through the session attached to them. `missing` are the sites of those that could not be read.
 * To be called when the page itself was read: a frame that was empty then is told by the page, and one that has come since is found here.
 * What is in a frame without an address counts as from the site around it. A purchase does without those.
 */
export async function readOtherFrames(
  host: BrowserControllerHost,
  cdp: CdpSessionClient,
  pageId: string,
  options: { readonly stop?: AbortSignal | undefined; readonly forPurchase?: boolean | undefined } = {},
): Promise<{ readonly frames: readonly FrameContent[]; readonly missing: readonly string[] }> {
  const { stop, forPurchase = false } = options;
  const script = readPageScript(!forPurchase);
  const { frameTree: pageTree } = await host.getAuthoritativeFrameInfo(cdp);
  const children = [...(host.cdpTargetIds.get(pageId)?.childSessions ?? [])].filter(([, child]) => child.type === 'iframe');
  const attached = children
    .filter(([, child]) => child.ready)
    .map(([cdpSessionId, child]) => ({ address: { cdpSessionId }, site: siteOf(child.url) }));
  const begun = children.flatMap(([, { ready, url }]) => (ready ? [] : siteOf(url) ?? []));
  const first = await readFrames(host, cdp, script, [...framesOfOtherOrigins(pageTree), ...attached], stop);
  const second = await readFrames(host, cdp, script, first.flatMap(({ content, tree }) => framesOfOtherOrigins(tree, content?.address)), stop);
  const all = [...first, ...second];
  const known = new Map<string, KnownFrame>();
  noteFrames(known, pageTree);
  for (const { content, tree } of first) noteFrames(known, tree, content?.address.cdpSessionId);
  const wanted = all.flatMap(({ content }) => (content && !(forPurchase && isUnaddressed(content.frameUrl)) ? [content] : []));
  const frames = await Promise.all(wanted.map(async ({ address, frameId, frameUrl, ...shown }): Promise<FrameContent> => {
    const placed = { address, url: frameUrl, around: framesAround(known, frameId, pageTree?.frame?.id) };
    const url = isUnaddressed(frameUrl) ? placed.around?.find((each) => each.url)?.url ?? String(pageTree?.frame?.url) : frameUrl;
    // The card goes only into a field that is seen. A frame itself doesn't know whether the page shows it.
    const isUnseen = shown.controls.some(isCardFieldControl) && !await isFrameSeen(cdp, placed).catch(() => false);
    return {
      ...shown,
      placed,
      url,
      host: siteOf(url) ?? '',
      ...(isUnseen ? { controls: shown.controls.map((each) => ({ ...each, unseen: true })) } : {}),
    };
  }));
  return { frames, missing: [...begun, ...all.flatMap(({ missing }) => missing)] };
}

/** Whether a person can see the place where a frame sits in the page. Asked of each frame around it. */
export async function isFrameSeen(cdp: CdpSessionClient, { around }: PlacedFrame): Promise<boolean> {
  for (const { frameId, cdpSessionId, holds } of around ?? []) {
    const { backendNodeId } = await cdp.sendToFrame('DOM.getFrameOwner', { frameId: holds }, cdpSessionId);
    const { executionContextId } = await cdp.sendToFrame('Page.createIsolatedWorld', { frameId, worldName: '__gv_trusted_dom' }, cdpSessionId);
    const { object } = await cdp.sendToFrame('DOM.resolveNode', { backendNodeId, executionContextId }, cdpSessionId);
    const { objectId } = object as { readonly objectId?: unknown };
    const { result } = await cdp.sendToFrame('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function () { ${SEEN_HELPER} return isSeen(this); }`,
      returnByValue: true,
    }, cdpSessionId);
    if ((result as { readonly value?: unknown } | undefined)?.value !== true) return false;
  }
  return true;
}

/** Marks a frame when the card is typed into it, in the browser's own world, which the scripts of the page don't see. */
export const markCardFrame = (mark: string): string => `globalThis.__gv_card = ${JSON.stringify(mark)};`;

/** Whether a frame still shows the page that was marked. Whatever is loaded into it or around it takes the mark away. */
export const isCardFrame = (mark: string | undefined): string => `(globalThis.__gv_card === ${JSON.stringify(mark ?? null)})`;

/** The frames of a page that have a field for a card in them which a person can see. */
export async function framesWithCardFields(host: BrowserControllerHost, pageId: string): Promise<readonly PlacedFrame[]> {
  const { cdp } = host.requireCdp(pageId);
  const { frames } = await readOtherFrames(host, cdp, pageId, { forPurchase: true });
  return frames.filter(({ controls }) => controls.some((each) => !each.unseen && isCardFieldControl(each))).map(({ placed }) => placed);
}
