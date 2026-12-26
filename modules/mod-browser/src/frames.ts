import { unrefTimer } from '@goodvibes/contracts';
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost, FrameAddress } from './controller-host.ts';
import { leftOutOf, type CollectedPage, type LeftOut, type RawDomControl } from './snapshot.ts';
import { assertSafeBrowserUrl } from './url-guard.ts';

/** One node of Chromium's `Page.getFrameTree` answer. */
export interface FrameTreeNode {
  readonly frame?: { readonly id?: unknown; readonly url?: unknown; readonly securityOrigin?: unknown } | undefined;
  readonly childFrames?: readonly FrameTreeNode[] | undefined;
}

/** What one frame of a page shows, and where the browser finds that frame. */
export interface FrameContent {
  readonly address: FrameAddress;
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
  readonly origin?: string | undefined;
}

/** The frames that a script in the frame around them can't look into. Frames of the same origin are read by that script. */
function framesOfOtherOrigins(node: FrameTreeNode | undefined, around?: FrameAddress): FrameToRead[] {
  if (!node) return [];
  const own = originOf(node.frame?.url);
  return (node.childFrames ?? []).flatMap((child) => {
    const id = child.frame?.id;
    const origin = originOf(child.frame?.url);
    const inside = framesOfOtherOrigins(child, around);
    return typeof id === 'string' && origin !== undefined && origin !== own
      ? [{ address: { ...around, frameId: id }, origin }, ...inside]
      : inside;
  });
}

interface FrameRead {
  readonly content?: FrameContent | undefined;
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

  const readFrame = async ({ address, origin }: FrameToRead): Promise<FrameRead> => {
    let isInHand = false;
    const onBegin = (): void => {
      isInHand = true;
      inHand += 1;
    };
    try {
      const result = await Promise.race([host.evaluateInIsolatedWorld(cdp, script, { ...address, reading: { ...reading, onBegin } }), silence]);
      const raw = (result?.evalRes['result'] as { value?: unknown } | undefined)?.value;
      if (!result || typeof raw !== 'string') throw new Error('no answer');
      const url = assertSafeBrowserUrl(result.frameUrl ?? '');
      const parsed = JSON.parse(raw) as CollectedPage;
      return {
        content: {
          address,
          url: url.toString(),
          host: url.hostname,
          text: [parsed.text ?? '', ...(parsed.frameTexts ?? [])].map((t) => t.trim()).filter(Boolean).join('\n'),
          controls: Array.isArray(parsed.controls) ? parsed.controls : [],
          leftOut: leftOutOf(parsed),
        },
        ...(address.cdpSessionId !== undefined && address.frameId === undefined ? { tree: result.frameTree } : {}),
        missing: parsed.waitingFrames ?? [],
      };
    } catch {
      return { missing: origin !== undefined ? [new URL(origin).hostname] : [] }; // Gone, blocked or not loaded yet.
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
 */
export async function readOtherFrames(
  host: BrowserControllerHost,
  cdp: CdpSessionClient,
  pageId: string,
  pageTree: FrameTreeNode | undefined,
  script: string,
  stop?: AbortSignal,
): Promise<{ readonly frames: readonly FrameContent[]; readonly missing: readonly string[] }> {
  const attached = [...(host.cdpTargetIds.get(pageId)?.childSessions ?? [])]
    .filter(([, child]) => child.type === 'iframe' && child.ready)
    .map(([cdpSessionId, child]) => ({ address: { cdpSessionId }, origin: originOf(child.url) }));
  const first = await readFrames(host, cdp, script, [...framesOfOtherOrigins(pageTree), ...attached], stop);
  const second = await readFrames(host, cdp, script, first.flatMap(({ content, tree }) => framesOfOtherOrigins(tree, content?.address)), stop);
  const all = [...first, ...second];
  return { frames: all.flatMap(({ content }) => content ?? []), missing: all.flatMap(({ missing }) => missing) };
}
