/**
 * Terminal inline image rendering for Kitty Graphics Protocol and iTerm2 OSC 1337,
 * with automatic capability detection and clean text fallback for unsupported terminals.
 */

import { stripAllAnsi } from '../ansi-sanitize.js';
import { allowTerminalWrite } from '../terminal-write.js';

export type InlineImageProtocol = 'kitty' | 'iterm2' | 'none';

export interface InlineImageInput {
  readonly base64: string;
  readonly mediaType?: string | undefined;
  readonly alt?: string | undefined;
  readonly columns?: number | undefined;
  readonly rows?: number | undefined;
}

/**
 * Detect whether the current terminal supports Kitty Graphics Protocol or iTerm2 OSC 1337.
 */
export function detectInlineImageProtocol(
  env: Readonly<Record<string, string | undefined>> = process.env,
): InlineImageProtocol {
  const override = env['GOODVIBES_INLINE_IMAGES']?.trim().toLowerCase();
  if (override === 'off' || override === 'none' || override === '0' || override === 'false') {
    return 'none';
  }
  if (override === 'kitty') return 'kitty';
  if (override === 'iterm2') return 'iterm2';

  const term = (env['TERM'] ?? '').toLowerCase();
  const termProgram = (env['TERM_PROGRAM'] ?? '').toLowerCase();
  if (
    env['KITTY_WINDOW_ID']
    || term.includes('kitty')
    || termProgram === 'ghostty'
    || termProgram === 'wezterm'
  ) {
    return 'kitty';
  }
  if (
    termProgram === 'iterm.app'
    || env['ITERM_SESSION_ID']
    || termProgram === 'mintty'
    || termProgram === 'vscode'
  ) {
    return 'iterm2';
  }
  return 'none';
}

/**
 * Encode PNG/raw base64 image data into Kitty Graphics Protocol APC chunks (`\x1b_G...`).
 * Splits payloads into <=4096-byte chunks per the Kitty specification.
 */
export function encodeKittyGraphics(input: InlineImageInput): string {
  // Restrict payload to valid base64 characters so untrusted data cannot break out of the APC sequence.
  const payload = input.base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const chunkSize = 4096;
  const chunks: string[] = [];
  const total = Math.max(1, Math.ceil(payload.length / chunkSize));
  for (let i = 0; i < total; i++) {
    const slice = payload.slice(i * chunkSize, (i + 1) * chunkSize);
    const more = i < total - 1 ? 1 : 0;
    if (i === 0) {
      const dims: string[] = [];
      if (input.columns && Number.isFinite(input.columns) && input.columns > 0) dims.push(`c=${Math.floor(input.columns)}`);
      if (input.rows && Number.isFinite(input.rows) && input.rows > 0) dims.push(`r=${Math.floor(input.rows)}`);
      const header = ['a=T', 'f=100', 'q=2', ...dims, `m=${more}`].join(',');
      chunks.push(`\x1b_G${header};${slice}\x1b\\`);
    } else {
      chunks.push(`\x1b_Gm=${more};${slice}\x1b\\`);
    }
  }
  return chunks.join('');
}

/**
 * Encode image data into an iTerm2 OSC 1337 inline image escape sequence.
 */
export function encodeITerm2Image(input: InlineImageInput): string {
  // Restrict payload to valid base64 characters so untrusted data cannot break out of the OSC 1337 sequence.
  const payload = input.base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const params: string[] = ['inline=1', 'preserveAspectRatio=1'];
  if (input.columns && Number.isFinite(input.columns) && input.columns > 0) params.push(`width=${Math.floor(input.columns)}`);
  if (input.rows && Number.isFinite(input.rows) && input.rows > 0) params.push(`height=${Math.floor(input.rows)}`);
  return `\x1b]1337;File=${params.join(';')}:${payload}\x07`;
}

/**
 * Render an image inline using the detected terminal graphics protocol, or return
 * a clean readable text label when inline graphics are unsupported.
 */
function isPngMediaType(mediaType?: string): boolean {
  if (!mediaType) return true;
  const normalized = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return normalized === '' || normalized === 'image/png';
}

/**
 * Render an image inline using the detected terminal graphics protocol, or return
 * a clean readable text label when inline graphics are unsupported.
 *
 * Kitty Graphics `f=100` only accepts PNG payloads. For non-PNG media types
 * (JPEG, WebP, GIF, etc.) on a Kitty-detected terminal, fall back to iTerm2 OSC 1337
 * when the terminal supports it (WezTerm) or emit a safe text label rather than
 * sending invalid PNG frames.
 */
export function renderInlineImage(
  input: InlineImageInput,
  options?: { readonly protocol?: InlineImageProtocol | undefined; readonly env?: Readonly<Record<string, string | undefined>> | undefined },
): { readonly protocol: InlineImageProtocol; readonly output: string } {
  const env = options?.env ?? process.env;
  const protocol = options?.protocol ?? detectInlineImageProtocol(env);
  if (protocol === 'kitty') {
    if (isPngMediaType(input.mediaType)) {
      return { protocol, output: encodeKittyGraphics(input) };
    }
    const termProgram = (env['TERM_PROGRAM'] ?? '').toLowerCase();
    if (termProgram === 'wezterm') {
      return { protocol: 'iterm2', output: encodeITerm2Image(input) };
    }
    const rawLabel = input.alt?.trim() || input.mediaType || 'image';
    const label = stripAllAnsi(rawLabel).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '') || 'image';
    return { protocol: 'none', output: `[Image: ${label}]` };
  }
  if (protocol === 'iterm2') {
    return { protocol, output: encodeITerm2Image(input) };
  }
  const rawLabel = input.alt?.trim() || input.mediaType || 'image';
  const label = stripAllAnsi(rawLabel).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '') || 'image';
  return { protocol: 'none', output: `[Image: ${label}]` };
}

/**
 * Emit inline terminal graphics sequences for tool-result images (Kitty or iTerm2)
 * when the active terminal supports them. Safe no-op on unsupported terminals.
 */
export function emitToolResultImages(
  images: readonly { readonly base64: string; readonly mediaType: string; readonly path?: string | undefined }[],
  stdout: Pick<NodeJS.WriteStream, 'write'> = process.stdout,
  options?: {
    readonly protocol?: InlineImageProtocol | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly columns?: number | undefined;
    readonly rows?: number | undefined;
    readonly accessible?: boolean | undefined;
  },
): readonly { readonly protocol: InlineImageProtocol; readonly output: string }[] {
  if (options?.accessible === true || images.length === 0) return [];
  const protocol = options?.protocol ?? detectInlineImageProtocol(options?.env);
  const rendered = images.map((image) => renderInlineImage(
    {
      base64: image.base64,
      mediaType: image.mediaType,
      alt: image.path ?? image.mediaType,
      columns: options?.columns ?? 48,
      rows: options?.rows,
    },
    { protocol, env: options?.env },
  ));
  const writable = rendered.filter((item) => item.protocol !== 'none');
  if (writable.length > 0) {
    allowTerminalWrite(() => {
      for (const item of writable) {
        stdout.write(`${item.output}\n`);
      }
    });
  }
  return rendered;
}
