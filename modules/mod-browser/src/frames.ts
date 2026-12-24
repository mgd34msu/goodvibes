import { unrefTimer } from '@goodvibes/contracts';
import type { CdpSessionClient } from './cdp-client.ts';
import type { BrowserControllerHost, FrameAddress } from './controller-host.ts';
import { COLLECT_CONTROLS_CDP_SCRIPT, type RawDomControl } from './snapshot.ts';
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
}

const MAX_FRAMES = 12;
const MAX_FRAME_CONTROLS = 80;
/** A frame that is still loading or stuck is left out after this time, so that it can't hold up the page. */
const FRAME_READ_TIMEOUT_MS = 2_000;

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

/** The frames that a script in the frame around them can't look into. Frames of the same origin are read by that script. */
function framesOfOtherOrigins(node: FrameTreeNode | undefined): string[] {
  if (!node) return [];
  const own = originOf(node.frame?.url);
  return (node.childFrames ?? []).flatMap((child) => {
    const id = child.frame?.id;
    const origin = originOf(child.frame?.url);
    const inside = framesOfOtherOrigins(child);
    return typeof id === 'string' && origin !== undefined && origin !== own ? [id, ...inside] : inside;
  });
}

/**
 * Reads the frames of a page that come from other origins: those in the page's own process by frame ID, and those that
 * Chromium keeps in a process of their own through the session attached to them.
 */
export async function readOtherFrames(
  host: BrowserControllerHost,
  cdp: CdpSessionClient,
  pageId: string,
  pageTree: FrameTreeNode | undefined,
): Promise<FrameContent[]> {
  const readFrame = async (address: FrameAddress): Promise<{ readonly content?: FrameContent; readonly tree?: FrameTreeNode | undefined }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        host.evaluateInIsolatedWorld(cdp, COLLECT_CONTROLS_CDP_SCRIPT, address),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), FRAME_READ_TIMEOUT_MS);
          unrefTimer(timer);
        }),
      ]);
      const raw = (result?.evalRes['result'] as { value?: unknown } | undefined)?.value;
      if (!result || typeof raw !== 'string') return {};
      const url = assertSafeBrowserUrl(result.frameUrl ?? '');
      const parsed = JSON.parse(raw) as { text?: string; frameTexts?: string[]; controls?: RawDomControl[] };
      return {
        content: {
          address,
          url: url.toString(),
          host: url.hostname,
          text: [parsed.text ?? '', ...(parsed.frameTexts ?? [])].map((t) => t.trim()).filter(Boolean).join('\n'),
          controls: Array.isArray(parsed.controls) ? parsed.controls : [],
        },
        ...(address.cdpSessionId !== undefined && address.frameId === undefined ? { tree: result.frameTree } : {}),
      };
    } catch {
      return {}; // Gone, blocked or not loaded yet.
    } finally {
      clearTimeout(timer);
    }
  };

  const attached = [...(host.cdpTargetIds.get(pageId)?.childSessions ?? [])]
    .filter(([, child]) => child.type === 'iframe' && child.ready)
    .map(([cdpSessionId]) => ({ cdpSessionId }));
  const first = await Promise.all(
    [...framesOfOtherOrigins(pageTree).map((frameId) => ({ frameId })), ...attached].slice(0, MAX_FRAMES).map(readFrame),
  );
  const inside = first.flatMap(({ content, tree }) =>
    framesOfOtherOrigins(tree).map((frameId) => ({ ...content?.address, frameId })));
  const second = await Promise.all(inside.slice(0, Math.max(0, MAX_FRAMES - first.length)).map(readFrame));

  let left = MAX_FRAME_CONTROLS;
  return [...first, ...second].flatMap(({ content }) => {
    if (!content) return [];
    const controls = content.controls.slice(0, left);
    left -= controls.length;
    return [{ ...content, controls }];
  });
}
