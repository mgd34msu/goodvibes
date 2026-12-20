import { createContext, memo, useContext, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Image as ImageIcon } from 'lucide-react';
import { openExternalUrl, parseSafeDaemonUrl } from '../lib/desktop-bridge.ts';
import { HighlightedCodeBlock } from '../lib/syntax.tsx';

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
 * - Auto-inlines ONLY safe raster `data:image/(png|jpeg|gif|webp|avif|bmp);base64,...`
 *   OR same-origin daemon artifact URLs strictly under `/api/artifacts/`.
 * - Blocks arbitrary same-origin paths (e.g. `/api/events`, `/health`) from auto-fetching.
 * - Allows explicit click-to-load ONLY for `https:` / `http:` URLs (never `data:image/svg+xml`, `file:`, `blob:`, or `javascript:`).
 */
export function classifyMarkdownImageSource(
  rawSrc: string | undefined,
  pageHref?: string,
): MarkdownImageDecision {
  const src = rawSrc?.trim() ?? '';
  if (!src) return { kind: 'blocked', reason: 'empty image URL' };

  if (SAFE_RASTER_DATA_IMAGE_RE.test(src)) {
    return { kind: 'inline', url: src };
  }

  // Reject any other data:, file:, blob:, javascript:, vbscript: schemes outright
  if (/^(?:data|file|blob|javascript|vbscript):/i.test(src)) {
    return { kind: 'blocked', reason: 'disallowed image scheme' };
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
    return { kind: 'blocked', reason: 'malformed image URL' };
  }

  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    return { kind: 'blocked', reason: `disallowed scheme (${resolved.protocol})` };
  }

  if (resolved.username || resolved.password) {
    return { kind: 'blocked', reason: 'embedded credentials in image URL' };
  }

  try {
    const pageUrl = new URL(baseHref);
    const pageBasePath = pageUrl.pathname
      .replace(/\/index\.html?$/i, '')
      .replace(/\/+$/, '');
    const artifactPrefix = `${pageBasePath}/api/artifacts/`;
    if (
      resolved.origin === pageUrl.origin &&
      resolved.pathname.startsWith(artifactPrefix)
    ) {
      return { kind: 'inline', url: resolved.toString() };
    }
    if (resolved.origin === pageUrl.origin) {
      return { kind: 'blocked', reason: 'non-artifact same-origin path' };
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
        <span>Blocked image ({decision.reason})</span>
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
      <span>Remote image blocked for privacy ({decision.hostLabel})</span>
      <button
        type="button"
        className="gv-btn"
        style={{ padding: '2px 8px', fontSize: 11 }}
        onClick={() => setApprovedUrl(decision.url)}
      >
        Load image
      </button>
    </span>
  );
}

const LiveMarkdownContext = createContext(false);

function MarkdownCode(props: { readonly className?: string | undefined; readonly children?: React.ReactNode }) {
  const live = useContext(LiveMarkdownContext);
  const raw = String(props.children ?? '');
  const isBlock = Boolean(props.className) || raw.includes('\n');
  if (!isBlock) return <code className="gv-inline-code">{props.children}</code>;
  return <HighlightedCodeBlock code={raw} language={props.className} autoDetect={!live} />;
}

const REMARK_PLUGINS = [remarkGfm];

const MARKDOWN_COMPONENTS: Components = {
  a({ href, children }) {
    const safeHref = sanitizeMarkdownHref(href);
    if (!safeHref) {
      return (
        <span className="gv-blocked-link" title="Blocked unsafe link">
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
};

export const MarkdownMessage = memo(function MarkdownMessage(props: {
  readonly content: string;
  readonly streaming?: boolean | undefined;
}) {
  return (
    <LiveMarkdownContext.Provider value={Boolean(props.streaming)}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {props.content}
      </ReactMarkdown>
    </LiveMarkdownContext.Provider>
  );
});
