/**
 * Kitty Graphics Protocol (`APC G`) and iTerm2 OSC 1337 inline image rendering with capability
 * probing, APC breakout sanitization, non-PNG guards, size caps, and accessible text fallback,
 * lifted from `main@0793f5bee:terminal-shell/src/renderer/inline-images.ts`.
 */

import { sanitizeDisplayText } from './ansi-sanitize.ts';

export type InlineImageProtocol = 'kitty' | 'iterm2' | 'none';

export const KITTY_CHUNK_SIZE = 4096;
export const MAX_INLINE_IMAGE_BASE64_BYTES = 8 * 1024 * 1024;

export interface InlineImagePayload {
  readonly base64: string;
  readonly mediaType?: string | undefined;
  readonly alt?: string | undefined;
}

export interface InlineImageRenderOptions {
  readonly protocol?: InlineImageProtocol | undefined;
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
  readonly accessible?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export function sanitizeImageAlt(raw: string | undefined): string {
  const clean = sanitizeDisplayText(raw ?? 'image').slice(0, 120);
  return clean || 'image';
}

export function detectInlineImageProtocol(
  env: Readonly<Record<string, string | undefined>> = process.env,
): InlineImageProtocol {
  const override = (env['GOODVIBES_INLINE_IMAGES'] ?? '').trim().toLowerCase();
  if (override === 'off' || override === 'none' || override === '0' || override === 'false') {
    return 'none';
  }
  if (override === 'kitty' || override === 'iterm2') {
    return override;
  }

  const term = (env['TERM'] ?? '').toLowerCase();
  const termProgram = (env['TERM_PROGRAM'] ?? '').toLowerCase();
  if (env['KITTY_WINDOW_ID'] || term.includes('kitty') || termProgram === 'ghostty' || termProgram === 'wezterm') {
    return 'kitty';
  }
  if (env['ITERM_SESSION_ID'] || termProgram === 'iterm.app' || termProgram === 'mintty' || termProgram === 'vscode') {
    return 'iterm2';
  }
  return 'none';
}

function cleanBase64(raw: string): string {
  // Strip everything outside strict base64 alphabet to prevent APC/OSC escape breakout
  return raw.replace(/[^A-Za-z0-9+/=]/g, '');
}

/**
 * Encode a PNG image via Kitty Graphics Protocol (`a=T,f=100,q=2`) split into `<= 4096`-byte chunks.
 */
export function encodeKittyGraphics(
  base64Raw: string,
  opts?: { readonly columns?: number | undefined; readonly rows?: number | undefined },
): string {
  const b64 = cleanBase64(base64Raw);
  if (!b64 || b64.length > MAX_INLINE_IMAGE_BASE64_BYTES) return '';
  const colsPart = opts?.columns !== undefined && Number.isFinite(opts.columns) && opts.columns > 0 ? `,c=${Math.floor(opts.columns)}` : '';
  const rowsPart = opts?.rows !== undefined && Number.isFinite(opts.rows) && opts.rows > 0 ? `,r=${Math.floor(opts.rows)}` : '';

  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += KITTY_CHUNK_SIZE) {
    const slice = b64.slice(i, i + KITTY_CHUNK_SIZE);
    const more = i + KITTY_CHUNK_SIZE < b64.length ? 1 : 0;
    if (i === 0) {
      chunks.push(`\x1b_Ga=T,f=100,q=2${colsPart}${rowsPart},m=${more};${slice}\x1b\\`);
    } else {
      chunks.push(`\x1b_Gm=${more};${slice}\x1b\\`);
    }
  }
  return chunks.join('');
}

/**
 * Encode an inline image via iTerm2 OSC 1337 (`File=inline=1;preserveAspectRatio=1`).
 */
export function encodeITerm2Image(
  base64Raw: string,
  opts?: { readonly columns?: number | undefined; readonly rows?: number | undefined },
): string {
  const b64 = cleanBase64(base64Raw);
  if (!b64 || b64.length > MAX_INLINE_IMAGE_BASE64_BYTES) return '';
  const widthPart = opts?.columns !== undefined && Number.isFinite(opts.columns) && opts.columns > 0 ? `;width=${Math.floor(opts.columns)}` : '';
  const heightPart = opts?.rows !== undefined && Number.isFinite(opts.rows) && opts.rows > 0 ? `;height=${Math.floor(opts.rows)}` : '';
  return `\x1b]1337;File=inline=1;preserveAspectRatio=1${widthPart}${heightPart}:${b64}\x07`;
}

/**
 * Render an inline terminal image or safe text fallback `[Image: <alt>]`.
 * Enforces Kitty PNG-only guard (falls back to iTerm2 on WezTerm, else text) and suppresses
 * escape sequences in `--accessible` screen-reader mode.
 */
export function renderInlineImage(
  payload: InlineImagePayload,
  opts?: InlineImageRenderOptions,
): string {
  const alt = sanitizeImageAlt(payload.alt);
  const env = opts?.env ?? process.env;
  if (opts?.accessible) {
    return `[Image: ${alt}]`;
  }
  const b64 = cleanBase64(payload.base64);
  if (!b64 || b64.length > MAX_INLINE_IMAGE_BASE64_BYTES) {
    return `[Image: ${alt}]`;
  }

  const protocol = opts?.protocol ?? detectInlineImageProtocol(env);
  if (protocol === 'none') {
    return `[Image: ${alt}]`;
  }
  const columns = opts?.columns ?? 48;
  const rows = opts?.rows;
  const media = (payload.mediaType ?? 'image/png').split(';', 1)[0]!.trim().toLowerCase();

  if (protocol === 'kitty') {
    if (media === 'image/png') {
      return encodeKittyGraphics(b64, { columns, rows });
    }
    // Kitty f=100 only accepts PNG; WezTerm also supports iTerm2 OSC 1337 for non-PNG
    if ((env['TERM_PROGRAM'] ?? '').toLowerCase() === 'wezterm') {
      return encodeITerm2Image(b64, { columns, rows });
    }
    return `[Image: ${alt}]`;
  }

  return encodeITerm2Image(b64, { columns, rows });
}

export function emitToolResultImages(
  images: readonly InlineImagePayload[],
  write: (seq: string) => void,
  opts?: InlineImageRenderOptions,
): readonly string[] {
  if (opts?.accessible || images.length === 0) return [];
  const protocol = opts?.protocol ?? detectInlineImageProtocol(opts?.env ?? process.env);
  if (protocol === 'none') return [];
  const emitted: string[] = [];
  for (const img of images) {
    const seq = renderInlineImage(img, { ...opts, protocol });
    // Never write raw fallback text (`[Image: ...]`) out-of-band into an alt-screen compositor
    if (seq.startsWith('\x1b')) {
      write(`${seq}\n`);
      emitted.push(seq);
    }
  }
  return emitted;
}
