import { createContext, memo, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Image as ImageIcon } from 'lucide-react';
import { codeFence, endsCode, type CodeFence } from '@goodvibes/contracts/code-fence';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { parseSafeDaemonUrl } from '../lib/desktop-bridge.ts';
import { LateParts, type LatePart } from '../lib/late-parts.tsx';
import { markdownParts, withDefinitions, type MarkdownPart, type MarkdownParts } from '../lib/markdown-parts.ts';
import { withoutNames } from '../lib/named-files.ts';
import { CODE_LINE_PX, HighlightedCodeBlock } from '../lib/syntax.tsx';

const SAFE_RASTER_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_ATTACHMENT_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|gif|webp|avif|bmp)$/i;

export function isSafeAttachmentImageMime(mimeType: string | null | undefined): boolean {
  if (typeof mimeType !== 'string') return false;
  return SAFE_ATTACHMENT_IMAGE_MIME_RE.test(mimeType.trim());
}

export type MarkdownImageDecision =
  | { readonly kind: 'inline'; readonly url: string }
  | { readonly kind: 'remote'; readonly url: string; readonly hostLabel: string }
  | { readonly kind: 'blocked'; readonly reason: string };

/**
 * Strict Markdown image source classifier:
 * - Auto-inlines ONLY safe raster `data:image/(png|jpeg|gif|webp|avif|bmp);base64,...`.
 * - Blocks ALL same-origin paths (e.g. `/api/events`, `/health`) from auto-fetching.
 * - Allows explicit click-to-load ONLY for `https:` / `http:` URLs (never `data:image/svg+xml`, `file:`, `blob:`, or `javascript:`).
 */
export function classifyMarkdownImageSource(
  rawSrc: string | undefined,
  pageHref?: string,
): MarkdownImageDecision {
  const src = rawSrc?.trim() ?? '';
  if (!src) return { kind: 'blocked', reason: 'it has no address' };

  if (SAFE_RASTER_DATA_IMAGE_RE.test(src)) {
    return { kind: 'inline', url: src };
  }

  // Reject any other data:, file:, blob:, javascript:, vbscript: schemes outright
  if (/^(?:data|file|blob|javascript|vbscript):/i.test(src)) {
    return { kind: 'blocked', reason: 'only pictures from web addresses are shown' };
  }

  const baseHref =
    pageHref ??
    (typeof window !== 'undefined' && window.location?.href ? window.location.href : 'http://127.0.0.1:4878/');

  let resolved: URL;
  try {
    if (src.startsWith('//') || src.startsWith('\\\\')) {
      resolved = new URL(`https:${src.replace(/^\\\\/, '//')}`);
    } else {
      resolved = new URL(src, baseHref);
    }
  } catch {
    return { kind: 'blocked', reason: 'its address is not valid' };
  }

  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    return { kind: 'blocked', reason: 'only pictures from web addresses are shown' };
  }

  if (resolved.username || resolved.password) {
    return { kind: 'blocked', reason: 'its address has a password in it' };
  }

  try {
    const pageUrl = new URL(baseHref);
    if (resolved.origin === pageUrl.origin) {
      return { kind: 'blocked', reason: 'its address leads to GoodVibes itself' };
    }
  } catch {
    // Non-standard base href; fall through to remote click-to-load
  }

  return {
    kind: 'remote',
    url: resolved.toString(),
    hostLabel: resolved.hostname || resolved.host || src,
  };
}

/**
 * Strictly allowlist `<a href>` targets in rendered Markdown:
 * ONLY clean `http:` / `https:` URLs with a hostname and no embedded credentials.
 * Rejects `javascript:`, `data:`, `vbscript:`, `file:`, `mailto:`, `tel:`,
 * `#pair=...` fragments, relative paths, and `//` protocol-relative URLs so
 * middle-click or "Open link in new tab" can never bypass `openExternalUrl`.
 */
export function sanitizeMarkdownHref(rawHref: string | undefined): string | null {
  if (typeof rawHref !== 'string') return null;
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  const parsed = parseSafeDaemonUrl(trimmed);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return null;
  }
  return parsed.toString();
}

export const markdownUrlTransform: UrlTransform = (url, key, node) => {
  if (key === 'src' && node.tagName === 'img') {
    const trimmed = url.trim();
    if (SAFE_RASTER_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  }
  if (key === 'href' && node.tagName === 'a') {
    return sanitizeMarkdownHref(url) ?? '';
  }
  return defaultUrlTransform(url);
};

export function isMarkdownImageApproved(
  decision: MarkdownImageDecision,
  approvedUrl: string | null,
): boolean {
  return decision.kind === 'inline' || (decision.kind === 'remote' && approvedUrl === decision.url);
}

export function MarkdownImage(props: { readonly src?: string | undefined; readonly alt?: string | undefined }) {
  const [approvedUrl, setApprovedUrl] = useState<string | null>(null);
  const decision = classifyMarkdownImageSource(props.src);

  if (decision.kind === 'blocked') {
    return (
      <span className="gv-img-guard">
        <ImageIcon size={13} />
        <span>A picture is not shown: {decision.reason}</span>
      </span>
    );
  }

  if (decision.kind === 'inline' || approvedUrl === decision.url) {
    return (
      <img
        src={decision.url}
        alt={props.alt ?? 'Image'}
        referrerPolicy="no-referrer"
        loading="lazy"
        style={{ maxWidth: '100%', borderRadius: 8, margin: '6px 0' }}
      />
    );
  }

  return (
    <span className="gv-img-guard">
      <ImageIcon size={13} />
      <span>A picture from {decision.hostLabel}. Loading it tells that site that you read this.</span>
      <button
        type="button"
        className="gv-btn"
        style={{ padding: '2px 8px', fontSize: 11 }}
        onClick={() => setApprovedUrl(decision.url)}
      >
        Load Picture
      </button>
    </span>
  );
}

export interface StreamingMarkdownSplit {
  readonly completed: readonly string[];
  readonly active: string;
  readonly hasOpenFence: boolean;
}

/** Splits a reply that is still being written into the parts that are finished, which aren't drawn again, and the last one. */
export function splitStreamingMarkdownBlocks(content: string): StreamingMarkdownSplit {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: CodeFence | undefined;
  const endBlock = (): void => {
    while (current.at(-1)?.trim() === '') current.pop();
    if (current.length > 0) blocks.push(current.join('\n'));
    current = [];
  };
  for (const line of content.split('\n')) {
    const end = fence && endsCode(line, fence);
    if (end) fence = undefined;
    if (!fence && end !== 'with') {
      // After a blank line, what is moved to the right still belongs to the entry of a list above it
      if (/^\S/.test(line) && current.at(-1)?.trim() === '') endBlock();
      fence = codeFence(line);
    }
    current.push(line);
  }
  endBlock();
  return { completed: blocks.slice(0, -1), active: blocks.at(-1) ?? '', hasOpenFence: fence !== undefined };
}

interface MarkdownRenderMode {
  readonly live: boolean;
  readonly deferHighlight: boolean;
  /** What a list counts on from that stands at the beginning of a part of a long text. */
  readonly firstNumber?: number | undefined;
}

const DEFAULT_RENDER_MODE: MarkdownRenderMode = { live: false, deferHighlight: false };
const LiveMarkdownContext = createContext<MarkdownRenderMode>(DEFAULT_RENDER_MODE);

function MarkdownCode(props: { readonly className?: string | undefined; readonly children?: React.ReactNode }) {
  const { live, deferHighlight } = useContext(LiveMarkdownContext);
  const raw = String(props.children ?? '');
  const isBlock = Boolean(props.className) || raw.includes('\n');
  if (!isBlock) return <code className="gv-inline-code">{props.children}</code>;
  return (
    <HighlightedCodeBlock
      code={raw}
      language={props.className}
      autoDetect={!live}
      deferHighlight={deferHighlight}
    />
  );
}

const REMARK_PLUGINS = [remarkGfm];

const MARKDOWN_COMPONENTS: Components = {
  a({ href, children }) {
    const safeHref = sanitizeMarkdownHref(href);
    if (!safeHref) {
      return (
        <span className="gv-blocked-link" title="This link can't be opened: only web addresses can">
          {children}
        </span>
      );
    }
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          e.preventDefault();
          void openExternalUrl(safeHref);
        }}
      >
        {children}
      </a>
    );
  },
  img({ src, alt }) {
    return <MarkdownImage src={typeof src === 'string' ? src : undefined} alt={alt} />;
  },
  code({ className, children }) {
    return <MarkdownCode className={className}>{children}</MarkdownCode>;
  },
  ol({ node, start, className, children }) {
    return <NumberedList isFirst={node?.position?.start.offset === 0} start={start} className={className}>{children}</NumberedList>;
  },
};

function NumberedList({ isFirst, start, className, children }: {
  readonly isFirst: boolean;
  readonly start: number | undefined;
  readonly className: string | undefined;
  readonly children?: ReactNode;
}) {
  const { firstNumber } = useContext(LiveMarkdownContext);
  return <ol start={isFirst ? firstNumber ?? start : start} className={className}>{children}</ol>;
}

const MemoMarkdownBlock = memo(function MemoMarkdownBlock(props: {
  readonly content: string;
  readonly live: boolean;
  readonly deferHighlight: boolean;
  readonly firstNumber?: number | undefined;
  readonly names?: ReadonlySet<string> | undefined;
}) {
  const mode = useMemo<MarkdownRenderMode>(
    () => ({ live: props.live, deferHighlight: props.deferHighlight, firstNumber: props.firstNumber }),
    [props.live, props.deferHighlight, props.firstNumber],
  );
  const read = props.names && withoutNames(props.content, props.names);
  return (
    <LiveMarkdownContext.Provider value={mode}>
      <ReactMarkdown
        remarkPlugins={read ? [...REMARK_PLUGINS, read.putBack] : REMARK_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {read?.text ?? props.content}
      </ReactMarkdown>
    </LiveMarkdownContext.Provider>
  );
});

const heights = new WeakMap<MarkdownPart, number>();
/** About how high a part gets: its width is that of the chat, or of a phone. */
function heightOf(part: MarkdownPart): number {
  const known = heights.get(part);
  if (known !== undefined) return known;
  const columns = Math.min(700, (globalThis.innerWidth ?? 1280) - 60) / 7.4;
  let height = part.language === undefined ? 0 : 58;
  let chars = 0;
  let isCode = part.language !== undefined;
  const endParagraph = (): void => {
    height += Math.ceil(chars / columns) * 27;
    chars = 0;
  };
  // A picture in the text has a long address.
  for (const line of part.text.replace(/\]\(data:[^)]*\)/g, '').split('\n')) {
    if (part.language === undefined && /^ {0,3}(?:```|~~~)/.test(line)) {
      endParagraph();
      isCode = !isCode;
      if (isCode) height += 80;
    } else if (isCode) height += CODE_LINE_PX;
    else if (!line.trim()) {
      endParagraph();
      height += 12;
    } else if (/^[ \t]*(?:[-*+|#>]|\d{1,9}[.)])/.test(line)) {
      endParagraph();
      chars = line.length;
      if (line.startsWith('|')) height += 13;
    } else chars += line.length + 1;
  }
  endParagraph();
  heights.set(part, height);
  return height;
}

/** One of the parts of a very long text. */
const LongMarkdownPart = memo(function LongMarkdownPart({ part, all, isWritten, names }: {
  readonly part: MarkdownPart;
  readonly all: MarkdownParts;
  readonly isWritten: boolean;
  readonly names: ReadonlySet<string> | undefined;
}) {
  const text = useMemo(() => withDefinitions(part, all.definitions), [part, all.definitions]);
  if (part.language !== undefined) {
    return <HighlightedCodeBlock code={text} language={part.language || undefined} autoDetect={!isWritten} deferHighlight={isWritten} />;
  }
  return isWritten && part.firstNumber === undefined
    ? <GrowingMarkdown content={text} />
    : <MemoMarkdownBlock content={text} live={isWritten} deferHighlight={isWritten} firstNumber={part.firstNumber} names={names} />;
}, (before, now) => before.part === now.part && before.isWritten === now.isWritten && before.names === now.names
  && (before.all.definitions === now.all.definitions || (before.all.definitions.size === 0 && now.all.definitions.size === 0)));

/** Shorter texts are never drawn in parts. */
const SHORT_CHARS = 10_000;

export const MarkdownMessage = memo(function MarkdownMessage({ content, streaming: isWritten = false, names }: {
  readonly content: string;
  readonly streaming?: boolean | undefined;
  /** For what a person wrote: the files that went with it, which are named in it with an `@`. */
  readonly names?: ReadonlySet<string> | undefined;
}) {
  const before = useRef<MarkdownParts>(undefined);
  const all = useMemo(() => (content.length > SHORT_CHARS ? markdownParts(content, before.current) : undefined), [content]);
  before.current = all;
  const late = useMemo(() => (all && (all.parts.length > 1 || all.parts[0]?.language !== undefined)
    ? all.parts.map((part, i): LatePart => ({
      key: part.at,
      text: part.text,
      height: heightOf(part),
      goesOn: part.goesOn,
      content: <LongMarkdownPart part={part} all={all} isWritten={isWritten && i === all.parts.length - 1} names={names} />,
    }))
    : undefined), [all, isWritten, names]);
  if (late) return <LateParts parts={late} isGrowing={isWritten} />;
  return isWritten ? <GrowingMarkdown content={content} /> : <MemoMarkdownBlock content={content} live={false} deferHighlight={false} names={names} />;
});

/** A text that is still being written: what is finished of it isn't read again with every word. */
function GrowingMarkdown({ content }: { readonly content: string }) {
  const split = useMemo(() => splitStreamingMarkdownBlocks(content), [content]);
  return (
    <>
      {split.completed.map((block, idx) => (
        <MemoMarkdownBlock key={idx} content={block} live={false} deferHighlight={false} />
      ))}
      {split.active.length > 0 && (
        <MemoMarkdownBlock
          content={split.active}
          live={true}
          deferHighlight={split.hasOpenFence}
        />
      )}
    </>
  );
}
