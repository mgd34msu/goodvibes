import { isLoopbackHostName, parseSafeDaemonUrl } from './desktop-bridge.ts';
import { safeGetLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

export const PAIRING_ORIGIN_STORAGE_KEY = 'gv_pairing_base_origin';

export type PairingOriginPosture = 'https-remote' | 'lan-http' | 'loopback-unreachable' | 'invalid';

export interface PairingOriginAssessment {
  readonly origin: string;
  readonly posture: PairingOriginPosture;
  readonly reachableFromPhone: boolean;
  readonly supportsSecureMobileApis: boolean;
  readonly warning?: string | undefined;
}

export function getDefaultPairingOrigin(): string {
  const saved = safeGetLocalStorage(PAIRING_ORIGIN_STORAGE_KEY)?.trim();
  if (saved) {
    const parsed = parseSafeDaemonUrl(saved);
    if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      return parsed.origin;
    }
  }
  if (typeof window !== 'undefined' && window.location?.protocol?.startsWith('http') && window.location.origin !== 'null') {
    return window.location.origin;
  }
  return 'http://127.0.0.1:4878';
}

export function savePairingOrigin(raw: string): string | null {
  const parsed = parseSafeDaemonUrl(raw);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return null;
  }
  safeSetLocalStorage(PAIRING_ORIGIN_STORAGE_KEY, parsed.origin);
  return parsed.origin;
}

export function assessPairingOrigin(raw: string): PairingOriginAssessment {
  const parsed = parseSafeDaemonUrl(raw);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return {
      origin: raw.trim(),
      posture: 'invalid',
      reachableFromPhone: false,
      supportsSecureMobileApis: false,
      warning: 'Enter a valid http:// or https:// URL without embedded credentials (e.g. https://my-box.tailnet.ts.net).',
    };
  }
  const loopback = isLoopbackHostName(parsed.hostname);
  if (loopback) {
    return {
      origin: parsed.origin,
      posture: 'loopback-unreachable',
      reachableFromPhone: false,
      supportsSecureMobileApis: true,
      warning: `${parsed.origin} is a loopback address and cannot be reached from a phone. Enter your Tailscale HTTPS, Cloudflare Tunnel, or LAN URL before generating a QR code.`,
    };
  }
  if (parsed.protocol === 'https:') {
    return {
      origin: parsed.origin,
      posture: 'https-remote',
      reachableFromPhone: true,
      supportsSecureMobileApis: true,
    };
  }
  return {
    origin: parsed.origin,
    posture: 'lan-http',
    reachableFromPhone: true,
    supportsSecureMobileApis: false,
    warning: `${parsed.origin} uses plaintext HTTP. Phones on the same LAN can connect, but Web Push, Camera QR scanning, and Wake-Word require HTTPS (e.g. tailscale serve or Cloudflare Tunnel).`,
  };
}
