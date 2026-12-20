import { parseSafeDaemonUrl } from './desktop-bridge.ts';

export interface ParsedPairingPayload {
  readonly code: string;
  readonly daemonUrl?: string | undefined;
  readonly crossOriginWarning?: boolean | undefined;
}

const BARE_CODE_RE = /^(?:GVP-)?[A-Za-z0-9_-]{6,128}$/;

function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

/**
 * Validates a QR-supplied daemon URL using the same fail-closed trust rules as `consumePairingFragment`:
 * - Only allows same-origin, strict loopback (`127.0.0.1` / `localhost` / `::1`), or TLS (`https:` / `wss:`).
 * - Rejects plaintext remote `http://` / `ws://` URLs.
 * - Flags `crossOriginWarning: true` when the target host differs from the current browser origin.
 */
function sanitizeQrDaemonUrl(
  rawUrl: string | undefined,
): { readonly daemonUrl?: string; readonly crossOriginWarning?: boolean } {
  if (!rawUrl) return {};
  const parsed = parseSafeDaemonUrl(rawUrl);
  if (!parsed) return {};

  const isTls = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const isLoopback = isLoopbackHostname(parsed.hostname);
  const currentOrigin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : undefined;
  const normalizedHttpOrigin = `${isTls ? 'https:' : 'http:'}//${parsed.host}`;
  const isSameOrigin = currentOrigin !== undefined && normalizedHttpOrigin === currentOrigin;

  if (!isTls && !isLoopback && !isSameOrigin) {
    return {};
  }
  const basePath = parsed.pathname.replace(/\/index\.html?$/i, '').replace(/\/+$/, '').replace(/\/ws$/, '');
  return {
    daemonUrl: `${normalizedHttpOrigin}${basePath}`,
    ...(currentOrigin && !isSameOrigin ? { crossOriginWarning: true } : {}),
  };
}

/**
 * Parses a GoodVibes pairing QR payload:
 * - Full URL with `#pair=<code>&daemon=<url>` (or `url=<url>`) or `?pair=<code>`
 * - `goodvibes://pair?code=<code>&daemon=<url>`
 * - Bare `pair=<code>` or `GVP-XXXX-XXXX` code
 */
export function parsePairingPayload(raw: string): ParsedPairingPayload | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (BARE_CODE_RE.test(trimmed)) {
    return { code: trimmed };
  }

  // Handle `#pair=...` or `pair=...` fragment directly
  if (trimmed.startsWith('#') || trimmed.startsWith('pair=') || trimmed.startsWith('code=')) {
    const params = new URLSearchParams(trimmed.replace(/^#/, ''));
    const code = (params.get('pair') ?? params.get('code') ?? '').trim();
    if (!code || !BARE_CODE_RE.test(code)) return null;
    const rawDaemon = (params.get('daemon') ?? params.get('url') ?? '').trim() || undefined;
    const safe = sanitizeQrDaemonUrl(rawDaemon);
    return {
      code,
      ...(safe.daemonUrl ? { daemonUrl: safe.daemonUrl } : {}),
      ...(safe.crossOriginWarning ? { crossOriginWarning: true } : {}),
    };
  }

  try {
    const url = new URL(trimmed);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    const queryParams = url.searchParams;
    const code = (
      hashParams.get('pair')
      ?? hashParams.get('code')
      ?? queryParams.get('pair')
      ?? queryParams.get('code')
      ?? ''
    ).trim();
    if (!code || !BARE_CODE_RE.test(code)) return null;

    const explicitDaemon = (
      hashParams.get('daemon')
      ?? hashParams.get('url')
      ?? queryParams.get('daemon')
      ?? queryParams.get('url')
      ?? ''
    ).trim() || undefined;

    const urlBasePath = url.pathname.replace(/\/+$/, '').replace(/\/index\.html$/i, '');
    const candidateUrl = explicitDaemon ?? ((url.protocol === 'http:' || url.protocol === 'https:') ? `${url.origin}${urlBasePath}` : undefined);
    const safe = sanitizeQrDaemonUrl(candidateUrl);
    return {
      code,
      ...(safe.daemonUrl ? { daemonUrl: safe.daemonUrl } : {}),
      ...(safe.crossOriginWarning ? { crossOriginWarning: true } : {}),
    };
  } catch {
    return null;
  }
}

interface NativeBarcodeDetector {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): NativeBarcodeDetector;
}

let cachedDetector: NativeBarcodeDetector | null | undefined;

function getNativeQrDetector(): NativeBarcodeDetector | null {
  if (cachedDetector !== undefined) return cachedDetector;
  const ctor = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (typeof ctor !== 'function') {
    cachedDetector = null;
    return null;
  }
  try {
    cachedDetector = new ctor({ formats: ['qr_code'] });
  } catch {
    cachedDetector = null;
  }
  return cachedDetector;
}

/**
 * Pure-JS fallback QR decoder dynamically importing `jsqr` so it stays in its own lazy chunk.
 */
export async function decodeQrFromImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<string | null> {
  if (width <= 0 || height <= 0) return null;
  const mod = await import('jsqr');
  const decode = mod.default;
  const result = decode(data, width, height, { inversionAttempts: 'dontInvert' });
  return result?.data?.trim() ? result.data.trim() : null;
}

export async function detectQrFromVideoFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
): Promise<string | null> {
  if (video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) return null;

  const nativeDetector = getNativeQrDetector();
  if (nativeDetector) {
    try {
      const hits = await nativeDetector.detect(video);
      const first = hits.find((h) => typeof h.rawValue === 'string' && h.rawValue.trim().length > 0);
      if (first?.rawValue) return first.rawValue.trim();
    } catch {
      // Fall through to canvas + jsQR
    }
  }

  const width = Math.min(640, video.videoWidth);
  const height = Math.max(1, Math.round((video.videoHeight / video.videoWidth) * width));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);
  const frame = ctx.getImageData(0, 0, width, height);
  return decodeQrFromImageData(frame.data, frame.width, frame.height);
}
