import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { DeviceAbility, LentDevice, WhyNotDone } from '@goodvibes/contracts';
import { isPasskeyMissing } from './sequential-passkey.ts';
import { matchesCurrentSwScope } from './desktop-bridge.ts';
import { showNote } from './browser-notifications.ts';
import {
  getPushOwnerScope,
  isPushOwnedByClient,
  resolvePushHostScope,
} from './push-client.ts';
import {
  safeGetLocalStorage,
  safeRemoveLocalStorage,
  safeSetLocalStorage,
} from './safe-browser.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

export type DeviceCapabilityId = DeviceAbility;
export type DeviceGrantDecision = 'ask' | 'allow' | 'deny';
export type ExecutedWorkStatus = 'completed' | 'failed';

export type DeviceGrants = Readonly<Record<DeviceCapabilityId, DeviceGrantDecision>>;

export interface PhoneNodeIdentity {
  readonly nodeId: string;
  readonly label: string;
  readonly hostScope?: string | undefined;
  /** GoodVibes has it in its list of lent devices. In version 4.4.0 and before there was none. */
  readonly isListed?: boolean | undefined;
}

export interface PhoneNodeActivity {
  readonly at: number;
  readonly workId: string;
  readonly capability: DeviceCapabilityId;
  readonly ok: boolean;
  readonly detail: string;
}

export interface MediaCaptureOptions {
  readonly maxWidth?: number | undefined;
  readonly maxHeight?: number | undefined;
  readonly quality?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface MediaCaptureResult {
  readonly width: number;
  readonly height: number;
  readonly mimeType: string;
  readonly imageDataUrl?: string | undefined;
  readonly byteLength?: number | undefined;
  readonly captureUnavailableReason?: string | undefined;
}

export interface PhoneNodeNotifyParams {
  readonly title?: string | undefined;
  readonly body?: string | undefined;
  readonly tag?: string | undefined;
}

export interface PhoneNodeNotifyResult {
  readonly delivered: boolean;
  readonly title: string;
  readonly body?: string | undefined;
  readonly tag?: string | undefined;
}

export interface PhoneNodeCapabilityBindings {
  readonly readClipboard?: () => Promise<string>;
  readonly getLocation?: () => Promise<{ readonly latitude: number; readonly longitude: number; readonly accuracy?: number }>;
  readonly captureCamera?: (options?: MediaCaptureOptions) => Promise<MediaCaptureResult>;
  readonly captureScreen?: (options?: MediaCaptureOptions) => Promise<MediaCaptureResult>;
  readonly sendNotification?: (params?: PhoneNodeNotifyParams) => Promise<PhoneNodeNotifyResult>;
}

export interface PhoneNodeWorkItem {
  readonly workId: string;
  readonly capability: DeviceCapabilityId;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  readonly expiresAtMs?: number | undefined;
}

export interface PhoneNodeWorkOutcome {
  readonly workId: string;
  readonly status: ExecutedWorkStatus;
  readonly deduplicated: boolean;
  readonly result?: unknown;
  readonly error?: string | undefined;
  /** This device did it or tried to. False when it was not allowed, or its time was over. */
  readonly wasTried?: boolean | undefined;
  /** Why the agent gets nothing of this device. That is no answer, so it needs no passkey. */
  readonly why?: WhyNotDone | undefined;
}

/** What the agent asks for and the person decides about on this page. */
export interface DeviceQuestion {
  readonly workId: string;
  readonly capability: DeviceCapabilityId;
  /** The notification it wants to show. */
  readonly notification?: string | undefined;
}

export type PhoneNodeDispatchEventType = 'phone.command' | 'node.dispatch';
export type PhoneNodeResultRpcMethod = 'phone.commandResult' | 'device.commandResult';

/** What this device has for the agent and only sends when the person presses, because the passkey is needed for it. */
export interface UnsentPhoneAnswer {
  readonly workId: string;
  readonly capability: DeviceCapabilityId;
  /** After that the agent doesn't wait for it any more. */
  readonly expiresAtMs?: number | undefined;
  readonly method: PhoneNodeResultRpcMethod;
  readonly result: {
    readonly commandId: string;
    readonly ok: boolean;
    readonly output?: unknown;
    readonly error?: string | undefined;
    readonly deviceId: string;
  };
}

const WANTED_FROM_DEVICE: Readonly<Record<DeviceCapabilityId, string>> = {
  camera: 'for a picture from its camera',
  screen: 'for a picture of its screen',
  location: 'for its location',
  clipboard: 'for what was copied on it last',
  notify: 'to show a notification',
};

const NOT_POSSIBLE: Readonly<Record<DeviceCapabilityId, string>> = {
  camera: "This browser doesn't let GoodVibes use the camera.",
  screen: "This browser can't show GoodVibes the screen.",
  location: "This browser doesn't tell GoodVibes where the device is.",
  clipboard: "This browser doesn't let GoodVibes read what was copied.",
  notify: "This browser can't show notifications.",
};
const NOT_SHARED = 'The screen was not shared.';
const NO_CAMERA = 'This device has no camera.';
const CAMERA_IN_USE = 'The camera could not be started. Another app may be using it.';
const NO_LOCATION = 'This device could not find out where it is.';
const NO_PICTURE = "This browser can't make a picture of what the camera or the screen shows.";
const TOO_LARGE = 'The picture is too large to be sent.';
const LEFT = 'The device was no longer connected before this could be done.';
const DONE_BEFORE = 'This was done already before the page was loaded again, and not a second time.';
export const TOO_LATE = 'This came too late and was not done.';
export const NOT_ALLOWED = 'This is not allowed on this device.';
const NOT_CONFIRMED = 'This was not allowed on the device when it asked.';

const NOT_WAITED_FOR = 'The agent no longer waited for it.';

export const askedOfDevice = (capability: DeviceCapabilityId): string => `The agent asked this device ${WANTED_FROM_DEVICE[capability]}.`;

const nameOf = (err: unknown): unknown => (err && typeof err === 'object' ? Reflect.get(err, 'name') : undefined);

/** Some browsers show the picker for the screen and what was copied only right after a press on the page. */
function needsPress(capability: DeviceCapabilityId, err: unknown): boolean {
  const name = nameOf(err);
  if (capability === 'screen') return name === 'InvalidStateError' || name === 'InvalidAccessError';
  return capability === 'clipboard' && name === 'NotAllowedError';
}

/** What went wrong on this device, and why the agent gets nothing where that is already all there is to say. */
function problemOf(capability: DeviceCapabilityId, err: unknown): { readonly error: string; readonly why?: WhyNotDone | undefined } {
  const name = nameOf(err);
  if (name === 'NotAllowedError') return capability === 'screen' ? { error: NOT_SHARED, why: 'notAllowed' } : { error: NOT_POSSIBLE[capability], why: 'notPossible' };
  if (capability === 'camera' && name === 'NotFoundError') return { error: NO_CAMERA };
  if (capability === 'camera' && name === 'NotReadableError') return { error: CAMERA_IN_USE };
  const error = err instanceof Error ? err.message : String(err);
  return { error, why: error === NOT_POSSIBLE[capability] ? 'notPossible' : undefined };
}

export interface PhoneNodeDispatchCommand {
  readonly eventType: PhoneNodeDispatchEventType;
  readonly workId: string;
  readonly capability: DeviceCapabilityId;
  readonly targetDeviceId?: string | undefined;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  readonly expiresAtMs?: number | undefined;
}

export interface PhoneNodeDispatchClient {
  subscribeEvents(fn: (envelope: unknown) => void): () => void;
  getActiveRoute?: GoodVibesClient['getActiveRoute'] | undefined;
  call<TResult = unknown>(
    method: string,
    params?: unknown,
    idempotencyKey?: string,
    timeoutMs?: number,
  ): Promise<TResult>;
}

export interface AttachDaemonDispatchOptions {
  readonly nodeId?: string | undefined;
  readonly deviceId?: string | undefined;
  readonly hostScope?: string | undefined;
  readonly isPushOwnerHost?: boolean | undefined;
  readonly executor?: PhoneNodeExecutor | undefined;
  readonly confirmAsk?: ((capability: DeviceCapabilityId, command: PhoneNodeDispatchCommand) => Promise<boolean>) | undefined;
  readonly requireConsentOnDispatch?: boolean | undefined;
  readonly resultRpcMethod?: PhoneNodeResultRpcMethod | undefined;
  readonly drainOnAttach?: boolean | undefined;
  readonly listenWakeEvents?: boolean | undefined;
  readonly onOutcome?: ((outcome: PhoneNodeWorkOutcome, command: PhoneNodeDispatchCommand) => void) | undefined;
  readonly onReportError?: ((error: Error, command: PhoneNodeDispatchCommand) => void) | undefined;
}

export type PhoneNodeScopeInput = Pick<GoodVibesClient, 'getActiveRoute'> | string | null | undefined;

export function resolvePhoneNodeHostScope(clientOrScope?: PhoneNodeScopeInput): string | null {
  return resolvePushHostScope(clientOrScope);
}

function scopedKey(base: string, scope: string | null): string {
  return scope ? `${base}:${scope}` : base;
}

export const PHONE_NODE_IDENTITY_KEY = 'gv_phone_node_identity';
export const PHONE_NODE_EXECUTED_KEY = 'gv_phone_node_executed';
export const PHONE_NODE_GRANTS_KEY = 'gv_phone_node_grants';

const MAX_EXECUTED_MARKERS = 200;
const DEFAULT_CAPTURE_MAX_WIDTH = 1280;
const DEFAULT_CAPTURE_MAX_HEIGHT = 1280;
const DEFAULT_CAPTURE_MAX_BYTES = 512 * 1024; // 512 KiB
const DEFAULT_CAMERA_QUALITY = 0.82;
const DEFAULT_SCREEN_QUALITY = 0.9;
/** A camera that is covered or switched off by the device never gives a picture. One that starts slowly is done long before. */
const DEFAULT_VIDEO_READY_TIMEOUT_MS = 30_000;
const MAX_RETAINED_RESULT_STRING_CHARS = 4_096;

export const DEFAULT_DEVICE_GRANTS: DeviceGrants = {
  camera: 'ask',
  screen: 'ask',
  location: 'ask',
  clipboard: 'ask',
  notify: 'ask',
};

export const DEVICE_CAPABILITIES: readonly DeviceCapabilityId[] = [
  'camera',
  'screen',
  'location',
  'clipboard',
  'notify',
];

const DEVICE_CAPABILITY_SET: ReadonlySet<string> = new Set(DEVICE_CAPABILITIES);

function isDeviceCapabilityId(value: unknown): value is DeviceCapabilityId {
  return typeof value === 'string' && DEVICE_CAPABILITY_SET.has(value);
}

function parseIdentityJson(raw: string | null, expectedScope: string | null): PhoneNodeIdentity | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PhoneNodeIdentity>;
    if (typeof parsed.nodeId !== 'string' || !parsed.nodeId.trim()) return null;
    const storedScope = typeof parsed.hostScope === 'string' && parsed.hostScope.trim()
      ? parsed.hostScope.trim()
      : undefined;
    if (expectedScope && storedScope && storedScope !== expectedScope) {
      return null;
    }
    return {
      nodeId: parsed.nodeId.trim(),
      label: typeof parsed.label === 'string' && parsed.label.trim() ? parsed.label.trim() : 'Phone',
      ...(storedScope ? { hostScope: storedScope } : expectedScope ? { hostScope: expectedScope } : {}),
      ...(parsed.isListed === true ? { isListed: true } : {}),
    };
  } catch {
    return null;
  }
}

export function loadPhoneNodeIdentity(
  clientOrScope?: PhoneNodeScopeInput,
  opts?: { readonly allowLegacyDefault?: boolean | undefined },
): PhoneNodeIdentity | null {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  if (scope) {
    const scoped = parseIdentityJson(safeGetLocalStorage(scopedKey(PHONE_NODE_IDENTITY_KEY, scope)), scope);
    if (scoped) return scoped;
    if (opts?.allowLegacyDefault) {
      return parseIdentityJson(safeGetLocalStorage(PHONE_NODE_IDENTITY_KEY), scope);
    }
    return null;
  }
  return parseIdentityJson(safeGetLocalStorage(PHONE_NODE_IDENTITY_KEY), null);
}

export function savePhoneNodeIdentity(
  identity: PhoneNodeIdentity,
  clientOrScope?: PhoneNodeScopeInput,
): void {
  const scope = resolvePhoneNodeHostScope(clientOrScope) ?? (identity.hostScope?.trim() || null);
  safeSetLocalStorage(
    scopedKey(PHONE_NODE_IDENTITY_KEY, scope),
    JSON.stringify({
      nodeId: identity.nodeId,
      label: identity.label,
      ...(scope ? { hostScope: scope } : {}),
      ...(identity.isListed ? { isListed: true } : {}),
    }),
  );
}

export function clearDeviceGrants(
  clientOrScope?: PhoneNodeScopeInput,
  opts?: { readonly allowLegacyDefault?: boolean | undefined },
): void {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  safeRemoveLocalStorage(scopedKey(PHONE_NODE_GRANTS_KEY, scope));
  if (scope && opts?.allowLegacyDefault !== false) {
    safeRemoveLocalStorage(PHONE_NODE_GRANTS_KEY);
  }
}

export function clearPhoneNodeIdentity(
  clientOrScope?: PhoneNodeScopeInput,
  opts?: { readonly allowLegacyDefault?: boolean | undefined },
): void {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  safeRemoveLocalStorage(scopedKey(PHONE_NODE_IDENTITY_KEY, scope));
  safeRemoveLocalStorage(scopedKey(PHONE_NODE_EXECUTED_KEY, scope));
  safeRemoveLocalStorage(scopedKey(PHONE_NODE_GRANTS_KEY, scope));
  if (scope) {
    // Also clean legacy unscoped key if it belonged to this scope OR had no hostScope
    // (when unbinding the default/legacy identity).
    const rawLegacy = safeGetLocalStorage(PHONE_NODE_IDENTITY_KEY);
    if (rawLegacy) {
      try {
        const parsed = JSON.parse(rawLegacy) as Partial<PhoneNodeIdentity>;
        const legacyScope = typeof parsed.hostScope === 'string' && parsed.hostScope.trim()
          ? parsed.hostScope.trim()
          : undefined;
        if (legacyScope === scope || (!legacyScope && opts?.allowLegacyDefault !== false)) {
          safeRemoveLocalStorage(PHONE_NODE_IDENTITY_KEY);
          safeRemoveLocalStorage(PHONE_NODE_EXECUTED_KEY);
          safeRemoveLocalStorage(PHONE_NODE_GRANTS_KEY);
        }
      } catch {
        if (opts?.allowLegacyDefault !== false) {
          safeRemoveLocalStorage(PHONE_NODE_IDENTITY_KEY);
          safeRemoveLocalStorage(PHONE_NODE_EXECUTED_KEY);
          safeRemoveLocalStorage(PHONE_NODE_GRANTS_KEY);
        }
      }
    }
  }
}

export function loadDeviceGrants(clientOrScope?: PhoneNodeScopeInput): DeviceGrants {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  const raw = safeGetLocalStorage(scopedKey(PHONE_NODE_GRANTS_KEY, scope));
  if (!raw) return { ...DEFAULT_DEVICE_GRANTS };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const valid = (v: unknown): DeviceGrantDecision => (v === 'allow' || v === 'deny' || v === 'ask' ? v : 'ask');
    return {
      camera: valid(parsed['camera']),
      screen: valid(parsed['screen']),
      location: valid(parsed['location']),
      clipboard: valid(parsed['clipboard']),
      notify: valid(parsed['notify']),
    };
  } catch {
    return { ...DEFAULT_DEVICE_GRANTS };
  }
}

export function saveDeviceGrants(grants: DeviceGrants, clientOrScope?: PhoneNodeScopeInput): void {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  safeSetLocalStorage(scopedKey(PHONE_NODE_GRANTS_KEY, scope), JSON.stringify(grants));
}

export function loadExecutedWorkMarkers(
  clientOrScope?: PhoneNodeScopeInput,
): Array<readonly [string, ExecutedWorkStatus]> {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  const raw = safeGetLocalStorage(scopedKey(PHONE_NODE_EXECUTED_KEY, scope));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: Array<readonly [string, ExecutedWorkStatus]> = [];
    for (const item of parsed) {
      if (
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === 'string' &&
        (item[1] === 'completed' || item[1] === 'failed')
      ) {
        out.push([item[0], item[1]] as const);
      }
    }
    return out.slice(-MAX_EXECUTED_MARKERS);
  } catch {
    return [];
  }
}

export function saveExecutedWorkMarkers(
  entries: ReadonlyArray<readonly [string, ExecutedWorkStatus]>,
  clientOrScope?: PhoneNodeScopeInput,
): void {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  safeSetLocalStorage(scopedKey(PHONE_NODE_EXECUTED_KEY, scope), JSON.stringify(entries.slice(-MAX_EXECUTED_MARKERS)));
}

// ─── Real Frame Capture Helpers (ImageCapture / Video + Canvas / OffscreenCanvas) ─

interface ImageCaptureLike {
  grabFrame(): Promise<ImageBitmapLike>;
}

interface ImageCaptureConstructorLike {
  new (track: MediaStreamTrack): ImageCaptureLike;
}

interface ImageBitmapLike {
  readonly width: number;
  readonly height: number;
  close?: (() => void) | undefined;
}

interface Canvas2DContextLike {
  drawImage(image: unknown, dx: number, dy: number, dWidth: number, dHeight: number): void;
}

interface CanvasLike {
  width: number;
  height: number;
  getContext(type: '2d'): Canvas2DContextLike | null;
  toDataURL?: ((mimeType?: string, quality?: number) => string) | undefined;
  convertToBlob?: ((options?: { readonly type?: string; readonly quality?: number }) => Promise<Blob>) | undefined;
}

interface OffscreenCanvasConstructorLike {
  new (width: number, height: number): CanvasLike;
}

interface VideoElementLike {
  muted: boolean;
  playsInline: boolean;
  srcObject: MediaStream | null;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly readyState: number;
  play?: (() => Promise<void>) | undefined;
  pause?: (() => void) | undefined;
  addEventListener?: ((type: string, listener: () => void, options?: { readonly once?: boolean }) => void) | undefined;
  removeEventListener?: ((type: string, listener: () => void) => void) | undefined;
}

function fitDimensions(
  srcW: number,
  srcH: number,
  maxW: number,
  maxH: number,
): { readonly width: number; readonly height: number } {
  const safeW = Math.max(1, Math.round(srcW));
  const safeH = Math.max(1, Math.round(srcH));
  const scale = Math.min(1, maxW / safeW, maxH / safeH);
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function estimateDataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return new TextEncoder().encode(dataUrl).byteLength;
  const header = dataUrl.slice(0, comma).toLowerCase();
  const body = dataUrl.slice(comma + 1);
  if (header.includes(';base64')) {
    const clean = body.replace(/\s+/g, '');
    const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
  }
  return new TextEncoder().encode(body).byteLength;
}

function createCanvasSurface(width: number, height: number): CanvasLike | null {
  const doc: unknown = Reflect.get(globalThis, 'document');
  if (doc && typeof doc === 'object') {
    const createElement: unknown = Reflect.get(doc, 'createElement');
    if (typeof createElement === 'function') {
      const el = (createElement as (tag: string) => unknown).call(doc, 'canvas') as CanvasLike | null;
      if (el && typeof el.getContext === 'function') {
        el.width = width;
        el.height = height;
        return el;
      }
    }
  }
  const OffscreenCtor: unknown = Reflect.get(globalThis, 'OffscreenCanvas');
  if (typeof OffscreenCtor === 'function') {
    return new (OffscreenCtor as OffscreenCanvasConstructorLike)(width, height);
  }
  return null;
}

async function encodeCanvasToDataUrl(
  canvas: CanvasLike,
  mimeType: string,
  quality: number,
): Promise<{ readonly imageDataUrl: string; readonly byteLength: number; readonly mimeType: string } | null> {
  if (typeof canvas.toDataURL === 'function') {
    const dataUrl = canvas.toDataURL(mimeType, quality);
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
      return {
        imageDataUrl: dataUrl,
        byteLength: estimateDataUrlBytes(dataUrl),
        mimeType,
      };
    }
  }
  if (typeof canvas.convertToBlob === 'function') {
    const blob = await canvas.convertToBlob({ type: mimeType, quality });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const effectiveMime = blob.type || mimeType;
    const imageDataUrl = `data:${effectiveMime};base64,${bytesToBase64(bytes)}`;
    return {
      imageDataUrl,
      byteLength: bytes.byteLength,
      mimeType: effectiveMime,
    };
  }
  return null;
}

async function renderBoundedFrame(
  source: unknown,
  srcW: number,
  srcH: number,
  preferredMime: string,
  options?: MediaCaptureOptions,
): Promise<MediaCaptureResult> {
  const maxW = Math.max(16, Math.trunc(options?.maxWidth ?? DEFAULT_CAPTURE_MAX_WIDTH));
  const maxH = Math.max(16, Math.trunc(options?.maxHeight ?? DEFAULT_CAPTURE_MAX_HEIGHT));
  const maxBytes = Math.max(1024, Math.trunc(options?.maxBytes ?? DEFAULT_CAPTURE_MAX_BYTES));
  const initialQuality = Math.min(1, Math.max(0.1, options?.quality ?? (preferredMime === 'image/jpeg' ? DEFAULT_CAMERA_QUALITY : DEFAULT_SCREEN_QUALITY)));

  let { width, height } = fitDimensions(srcW, srcH, maxW, maxH);
  const canvas = createCanvasSurface(width, height);
  if (!canvas) {
    return {
      width,
      height,
      mimeType: preferredMime,
      captureUnavailableReason: NO_PICTURE,
    };
  }
  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.drawImage !== 'function') {
    return {
      width,
      height,
      mimeType: preferredMime,
      captureUnavailableReason: NO_PICTURE,
    };
  }

  ctx.drawImage(source, 0, 0, width, height);
  let encoded = await encodeCanvasToDataUrl(canvas, preferredMime, initialQuality);
  if (!encoded) {
    return {
      width,
      height,
      mimeType: preferredMime,
      captureUnavailableReason: NO_PICTURE,
    };
  }

  // Enforce bounded byteLength: step down JPEG quality or downscale dimensions if needed
  if (encoded.byteLength > maxBytes) {
    const qualitySteps = preferredMime === 'image/jpeg' ? [0.6, 0.4, 0.25] : [0.75, 0.5, 0.3];
    const fallbackMime = preferredMime === 'image/png' ? 'image/jpeg' : preferredMime;
    for (const q of qualitySteps) {
      const candidate = await encodeCanvasToDataUrl(canvas, fallbackMime, q);
      if (candidate) {
        encoded = candidate;
        if (encoded.byteLength <= maxBytes) break;
      }
    }
    while (encoded.byteLength > maxBytes && width > 64 && height > 64) {
      width = Math.max(32, Math.round(width * 0.5));
      height = Math.max(32, Math.round(height * 0.5));
      canvas.width = width;
      canvas.height = height;
      const scaledCtx = canvas.getContext('2d');
      if (!scaledCtx) break;
      scaledCtx.drawImage(source, 0, 0, width, height);
      const scaled = await encodeCanvasToDataUrl(canvas, fallbackMime, 0.5);
      if (!scaled) break;
      encoded = scaled;
    }
  }

  if (encoded.byteLength > maxBytes) {
    return {
      width,
      height,
      mimeType: encoded.mimeType,
      captureUnavailableReason: TOO_LARGE,
    };
  }

  return {
    width,
    height,
    mimeType: encoded.mimeType,
    imageDataUrl: encoded.imageDataUrl,
    byteLength: encoded.byteLength,
  };
}

interface TrackEndedLike {
  readonly readyState?: string | undefined;
  addEventListener?: ((type: string, listener: () => void, options?: { readonly once?: boolean }) => void) | undefined;
  removeEventListener?: ((type: string, listener: () => void) => void) | undefined;
}

async function waitForVideoReady(
  video: VideoElementLike,
  opts?: { readonly track?: TrackEndedLike | undefined; readonly timeoutMs?: number | undefined },
): Promise<void> {
  if (video.readyState >= 2 || (video.videoWidth > 0 && video.videoHeight > 0)) return;
  const track = opts?.track;
  if (track?.readyState === 'ended') return;
  if (typeof video.addEventListener !== 'function') return;
  const rawTimeout = opts?.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(30_000, Math.max(10, Math.trunc(rawTimeout)))
      : DEFAULT_VIDEO_READY_TIMEOUT_MS;
  await new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      video.removeEventListener?.('loadeddata', finish);
      video.removeEventListener?.('loadedmetadata', finish);
      video.removeEventListener?.('error', finish);
      track?.removeEventListener?.('ended', finish);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    video.addEventListener?.('loadeddata', finish, { once: true });
    video.addEventListener?.('loadedmetadata', finish, { once: true });
    video.addEventListener?.('error', finish, { once: true });
    track?.addEventListener?.('ended', finish, { once: true });
    if (track?.readyState === 'ended' || video.readyState >= 2 || (video.videoWidth > 0 && video.videoHeight > 0)) {
      finish();
      return;
    }
    if (typeof video.play === 'function') {
      void Promise.resolve(video.play()).then(
        () => {
          if (video.readyState >= 2 || (video.videoWidth > 0 && video.videoHeight > 0)) {
            finish();
          }
        },
        () => {
          // Ignore autoplay restriction errors; loadedmetadata/loadeddata/track ended/timeout will settle
        },
      );
    }
  });
}

async function captureFrameFromStream(
  stream: MediaStream,
  preferredMime: 'image/jpeg' | 'image/png',
  options?: MediaCaptureOptions,
): Promise<MediaCaptureResult> {
  try {
    const track = stream.getVideoTracks()[0];
    const settings = track?.getSettings?.();
    const fallbackWidth = settings?.width ?? 0;
    const fallbackHeight = settings?.height ?? 0;

    // 1. Prefer ImageCapture.grabFrame() when available
    const ImageCaptureCtor: unknown = Reflect.get(globalThis, 'ImageCapture');
    if (track && typeof ImageCaptureCtor === 'function') {
      const capturer = new (ImageCaptureCtor as ImageCaptureConstructorLike)(track);
      const bitmap = await capturer.grabFrame();
      try {
        const srcW = bitmap.width || fallbackWidth;
        const srcH = bitmap.height || fallbackHeight;
        if (srcW > 0 && srcH > 0) {
          return await renderBoundedFrame(bitmap, srcW, srcH, preferredMime, options);
        }
      } finally {
        bitmap.close?.();
      }
    }

    // 2. Fall back to HTMLVideoElement + HTMLCanvasElement/OffscreenCanvas
    const doc: unknown = Reflect.get(globalThis, 'document');
    const createElement: unknown = doc && typeof doc === 'object' ? Reflect.get(doc, 'createElement') : undefined;
    if (doc && typeof doc === 'object' && typeof createElement === 'function') {
      const video = (createElement as (tag: string) => unknown).call(doc, 'video') as VideoElementLike | null;
      if (video) {
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        try {
          await waitForVideoReady(video, {
            track,
            ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          });
          const srcW = video.videoWidth || fallbackWidth;
          const srcH = video.videoHeight || fallbackHeight;
          if (srcW <= 0 || srcH <= 0) {
            return {
              width: fallbackWidth,
              height: fallbackHeight,
              mimeType: preferredMime,
              captureUnavailableReason: 'The camera or the screen gave an empty picture.',
            };
          }
          return await renderBoundedFrame(video, srcW, srcH, preferredMime, options);
        } finally {
          try { video.pause?.(); } catch { /* ignore */ }
          video.srcObject = null;
        }
      }
    }

    // 3. Explicit headless / no-DOM fallback (never silently pretends an image was captured)
    return {
      width: fallbackWidth,
      height: fallbackHeight,
      mimeType: preferredMime,
      captureUnavailableReason: NO_PICTURE,
    };
  } finally {
    for (const t of stream.getTracks()) {
      try { t.stop(); } catch { /* ignore */ }
    }
  }
}

export function createBrowserCapabilityBindings(): PhoneNodeCapabilityBindings {
  return {
    async readClipboard(): Promise<string> {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
        throw new Error(NOT_POSSIBLE.clipboard);
      }
      return navigator.clipboard.readText();
    },
    async getLocation(): Promise<{ readonly latitude: number; readonly longitude: number; readonly accuracy?: number }> {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        throw new Error(NOT_POSSIBLE.location);
      }
      return new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
          }),
          (err) => reject(new Error(err.code === 1 ? NOT_POSSIBLE.location : NO_LOCATION)),
          { maximumAge: 30_000 },
        );
      });
    },
    async captureCamera(options?: MediaCaptureOptions): Promise<MediaCaptureResult> {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error(NOT_POSSIBLE.camera);
      }
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      return captureFrameFromStream(stream, 'image/jpeg', options);
    },
    async captureScreen(options?: MediaCaptureOptions): Promise<MediaCaptureResult> {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
        throw new Error(NOT_POSSIBLE.screen);
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      return captureFrameFromStream(stream, 'image/png', options);
    },
    async sendNotification(params?: PhoneNodeNotifyParams): Promise<PhoneNodeNotifyResult> {
      if (typeof Notification === 'undefined') {
        throw new Error(NOT_POSSIBLE.notify);
      }
      let permission: NotificationPermission = Notification.permission;
      if (permission === 'default' && typeof Notification.requestPermission === 'function') {
        permission = await Notification.requestPermission();
      }
      if (permission !== 'granted') {
        throw new Error("This browser doesn't let GoodVibes show notifications. They can be allowed in its settings for this page.");
      }
      const title = typeof params?.title === 'string' && params.title.trim()
        ? params.title.trim()
        : 'GoodVibes';
      const body = typeof params?.body === 'string' ? params.body : undefined;
      const tag = typeof params?.tag === 'string' ? params.tag : undefined;
      await showNote(title, { ...(body !== undefined ? { body } : {}), ...(tag !== undefined ? { tag } : {}) });
      return {
        delivered: true,
        title,
        ...(body !== undefined ? { body } : {}),
        ...(tag !== undefined ? { tag } : {}),
      };
    },
  };
}

function extractMediaCaptureOptions(params?: Readonly<Record<string, unknown>>): MediaCaptureOptions | undefined {
  if (!params) return undefined;
  const maxWidth = typeof params['maxWidth'] === 'number' && Number.isFinite(params['maxWidth']) ? params['maxWidth'] : undefined;
  const maxHeight = typeof params['maxHeight'] === 'number' && Number.isFinite(params['maxHeight']) ? params['maxHeight'] : undefined;
  const quality = typeof params['quality'] === 'number' && Number.isFinite(params['quality']) ? params['quality'] : undefined;
  const maxBytes = typeof params['maxBytes'] === 'number' && Number.isFinite(params['maxBytes']) ? params['maxBytes'] : undefined;
  if (maxWidth === undefined && maxHeight === undefined && quality === undefined && maxBytes === undefined) {
    return undefined;
  }
  return { maxWidth, maxHeight, quality, maxBytes };
}

function extractNotifyParams(params?: Readonly<Record<string, unknown>>): PhoneNodeNotifyParams | undefined {
  if (!params) return undefined;
  const title = typeof params['title'] === 'string' ? params['title'] : undefined;
  const body = typeof params['body'] === 'string' ? params['body'] : undefined;
  const tag = typeof params['tag'] === 'string' ? params['tag'] : undefined;
  if (title === undefined && body === undefined && tag === undefined) return undefined;
  return { title, body, tag };
}

function normalizeCapabilityName(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim().toLowerCase();
  if (DEVICE_CAPABILITY_SET.has(trimmed)) return trimmed;
  const stripped = trimmed.replace(/^(?:phone|device)\./, '');
  if (DEVICE_CAPABILITY_SET.has(stripped)) return stripped;
  return raw;
}

export function parseDispatchEnvelope(rawEnvelope: unknown): {
  readonly eventType: PhoneNodeDispatchEventType;
  readonly workId: string;
  readonly rawCapability: unknown;
  readonly targetDeviceId?: string | undefined;
  readonly hostScope?: string | undefined;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  readonly expiresAtMs?: number | undefined;
} | null {
  if (!rawEnvelope || typeof rawEnvelope !== 'object' || Array.isArray(rawEnvelope)) return null;
  const top = rawEnvelope as Record<string, unknown>;
  let candidate: Record<string, unknown> = top;
  if (top['event'] && typeof top['event'] === 'object' && !Array.isArray(top['event'])) {
    candidate = top['event'] as Record<string, unknown>;
  } else if (top['data'] && typeof top['data'] === 'object' && !Array.isArray(top['data'])) {
    candidate = top['data'] as Record<string, unknown>;
  }

  const rawType = candidate['type'] ?? candidate['event'] ?? candidate['kind'];
  const effectiveType = rawType === 'goodvibes:phone-command' || rawType === 'goodvibes-phone-command'
    ? (candidate['event'] === 'node.dispatch' || candidate['kind'] === 'node.dispatch' ? 'node.dispatch' : 'phone.command')
    : rawType;
  if (effectiveType !== 'phone.command' && effectiveType !== 'node.dispatch') return null;
  const eventType: PhoneNodeDispatchEventType = effectiveType;

  // Support EventSink/WS envelopes where fields live under `payload`
  const payloadObj = candidate['payload'] && typeof candidate['payload'] === 'object' && !Array.isArray(candidate['payload'])
    ? (candidate['payload'] as Record<string, unknown>)
    : undefined;

  const workIdRaw = candidate['commandId'] ?? candidate['workId'] ?? candidate['id']
    ?? payloadObj?.['commandId'] ?? payloadObj?.['workId'] ?? payloadObj?.['id'];
  if (typeof workIdRaw !== 'string' || !workIdRaw.trim()) return null;

  const targetRaw = candidate['deviceId'] ?? candidate['targetDeviceId'] ?? candidate['targetNodeId'] ?? candidate['nodeId']
    ?? payloadObj?.['deviceId'] ?? payloadObj?.['targetDeviceId'] ?? payloadObj?.['targetNodeId'] ?? payloadObj?.['nodeId'];
  const targetDeviceId = typeof targetRaw === 'string' && targetRaw.trim() ? targetRaw.trim() : undefined;

  const hostScopeRaw = candidate['hostScope'] ?? candidate['daemonOrigin']
    ?? payloadObj?.['hostScope'] ?? payloadObj?.['daemonOrigin']
    ?? top['hostScope'] ?? top['daemonOrigin'];
  const hostScope = typeof hostScopeRaw === 'string' && hostScopeRaw.trim() ? hostScopeRaw.trim() : undefined;

  const rawParams = candidate['args'] ?? candidate['params']
    ?? payloadObj?.['args'] ?? payloadObj?.['params']
    ?? (candidate['command'] !== undefined || candidate['capability'] !== undefined ? payloadObj : undefined);
  const params = rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
    ? (rawParams as Readonly<Record<string, unknown>>)
    : undefined;

  const rawCapability = normalizeCapabilityName(
    candidate['command'] ?? candidate['capability'] ?? payloadObj?.['command'] ?? payloadObj?.['capability'],
  );

  const rawExpiresAt = candidate['expiresAtMs'] ?? payloadObj?.['expiresAtMs'];
  const expiresAtMs = typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt)
    ? rawExpiresAt
    : undefined;

  return {
    eventType,
    workId: workIdRaw.trim(),
    rawCapability,
    ...(targetDeviceId !== undefined ? { targetDeviceId } : {}),
    ...(hostScope !== undefined ? { hostScope } : {}),
    ...(params !== undefined ? { params } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
  };
}

interface ExecutedWork {
  readonly status: ExecutedWorkStatus;
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly wasTried?: boolean | undefined;
  readonly why?: WhyNotDone | undefined;
}

/** The request the agent has given up, when an event says that. */
function givenUpBy(envelope: unknown): string | undefined {
  const { event = envelope }: { readonly event?: unknown } = envelope && typeof envelope === 'object' ? envelope : {};
  if (!event || typeof event !== 'object' || Reflect.get(event, 'type') !== 'phone.command.over') return undefined;
  const id: unknown = Reflect.get(event, 'commandId');
  return typeof id === 'string' ? id : undefined;
}

const resultKey = (workId: string): string => `phone_cmd_res_${workId}`;

/**
 * Idempotent phone-node capability runner with persisted executed-work markers,
 * per-capability DeviceGrants enforcement, real daemon dispatch subscription,
 * and bounded operator activity log.
 */
export class PhoneNodeExecutor {
  private readonly executed = new Map<string, ExecutedWork>();
  private readonly unsent = new Map<string, UnsentPhoneAnswer>();
  /** Answers GoodVibes has not got yet, whole. They are sent again as soon as it is there. */
  private readonly undelivered = new Map<string, UnsentPhoneAnswer>();
  private readonly questions = new Map<string, DeviceQuestion & { readonly decide: (isAllowed: boolean) => void }>();
  private readonly atWork = new Set<string>();
  /** The agent gave these up while this device was at work on them. */
  private readonly givenUp = new Set<string>();
  /** Looks what is asked of this device, over the connection that is there now. */
  private lookAgain: (() => void) | undefined;
  private readonly activity: PhoneNodeActivity[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly hostScope: string | null;
  private readonly persistMarkers: (entries: ReadonlyArray<readonly [string, ExecutedWorkStatus]>) => void;
  private readonly nowFn: () => number;
  private grants: DeviceGrants;

  constructor(
    initialGrants?: Partial<DeviceGrants>,
    private readonly bindings: PhoneNodeCapabilityBindings = createBrowserCapabilityBindings(),
    persistMarkers?: (entries: ReadonlyArray<readonly [string, ExecutedWorkStatus]>) => void,
    seedMarkers?: ReadonlyArray<readonly [string, ExecutedWorkStatus]>,
    hostScope?: string | null,
    options?: { readonly nowFn?: (() => number) | undefined },
  ) {
    this.hostScope = hostScope ? resolvePhoneNodeHostScope(hostScope) : null;
    this.persistMarkers = persistMarkers ?? ((entries) => saveExecutedWorkMarkers(entries, this.hostScope));
    this.nowFn = options?.nowFn ?? (() => Date.now());
    this.grants = initialGrants
      ? { ...DEFAULT_DEVICE_GRANTS, ...initialGrants }
      : loadDeviceGrants(this.hostScope);
    const effectiveSeed = seedMarkers ?? loadExecutedWorkMarkers(this.hostScope);
    for (const [id, status] of effectiveSeed.slice(-MAX_EXECUTED_MARKERS)) {
      this.executed.set(id, { status, wasTried: status === 'completed' });
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // Isolate observer errors
      }
    }
  }

  getGrants(): DeviceGrants {
    return this.grants;
  }

  setGrant(cap: DeviceCapabilityId, decision: DeviceGrantDecision): DeviceGrants {
    this.grants = { ...this.grants, [cap]: decision };
    saveDeviceGrants(this.grants, this.hostScope);
    this.notifyListeners();
    return this.grants;
  }

  /** Asks again for what was allowed. What is never allowed stays so. */
  endAllowing(opts?: { readonly allowLegacyDefault?: boolean | undefined }): DeviceGrants {
    const askAgain = (decision: DeviceGrantDecision): DeviceGrantDecision => (decision === 'allow' ? 'ask' : decision);
    const { camera, screen, location, clipboard, notify } = this.grants;
    this.grants = { camera: askAgain(camera), screen: askAgain(screen), location: askAgain(location), clipboard: askAgain(clipboard), notify: askAgain(notify) };
    clearDeviceGrants(this.hostScope, opts);
    saveDeviceGrants(this.grants, this.hostScope);
    this.notifyListeners();
    return this.grants;
  }

  getActivity(): readonly PhoneNodeActivity[] {
    return [...this.activity];
  }

  getExecutedCount(): number {
    return this.executed.size;
  }

  /** Forgets what was asked here, with the answers that are not sent yet. */
  clearExecutedMarkers(): void {
    this.executed.clear();
    this.persistMarkers([]);
    this.undelivered.clear();
    this.unsent.clear();
    this.notifyListeners();
  }

  private recordActivity(entry: PhoneNodeActivity): void {
    this.activity.unshift(entry);
    this.notifyListeners();
  }

  private saveMarkers(): void {
    const entries: Array<readonly [string, ExecutedWorkStatus]> = [];
    for (const [id, rec] of this.executed.entries()) {
      entries.push([id, rec.status] as const);
    }
    this.persistMarkers(entries.slice(-MAX_EXECUTED_MARKERS));
  }

  private compactRetainedResult(result: unknown): unknown {
    if (result === undefined || result === null) return result;
    if (typeof result === 'string') {
      return result.length <= MAX_RETAINED_RESULT_STRING_CHARS ? result : undefined;
    }
    if (typeof result === 'object' && !Array.isArray(result)) {
      const compact: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(result as Record<string, unknown>)) {
        if (key === 'imageDataUrl') continue;
        if (typeof val === 'string' && (val.length > MAX_RETAINED_RESULT_STRING_CHARS || val.startsWith('data:'))) {
          continue;
        }
        compact[key] = val;
      }
      return compact;
    }
    return result;
  }

  /** What waits for a press to be sent, the oldest first. */
  getUnsentAnswers(): readonly UnsentPhoneAnswer[] {
    return [...this.unsent.values()];
  }

  /** Asks for the passkey. The answer stays here when the person closes that question. */
  async sendAnswer(client: PhoneNodeDispatchClient, workId: string): Promise<void> {
    const answer = this.unsent.get(workId);
    if (!answer || this.atWork.has(workId)) return;
    this.atWork.add(workId);
    try {
      await client.call(answer.method, answer.result, resultKey(workId));
      this.unsent.delete(workId);
    } finally {
      this.atWork.delete(workId);
      if (this.givenUp.delete(workId)) this.unsent.delete(workId);
      this.notifyListeners();
    }
  }

  /** Tells the agent that it doesn't get the answer. */
  async dropAnswer(client: PhoneNodeDispatchClient, workId: string): Promise<void> {
    const answer = this.unsent.get(workId);
    if (!answer) return;
    const error = 'You did not send the answer.';
    this.unsent.delete(workId);
    this.recordExecuted(workId, { status: 'failed', error, wasTried: false, why: 'notSent' });
    this.recordActivity({ at: this.nowFn(), workId, capability: answer.capability, ok: false, detail: error });
    // When this doesn't get through, the agent hears it as soon as this device is connected again.
    await this.decline(unwrapStepUpRawClient(client), answer.result, 'notSent').catch(() => {});
  }

  /** What the person has to decide now, the oldest first. */
  getQuestions(): readonly DeviceQuestion[] {
    return [...this.questions.values()];
  }

  /** Asks on this page. False also when the agent gives it up or the connection is gone meanwhile. */
  askOnPage({ workId, capability, params }: Pick<PhoneNodeDispatchCommand, 'workId' | 'capability' | 'params'>): Promise<boolean> {
    const { title, body } = (capability === 'notify' && extractNotifyParams(params)) || {};
    return new Promise((resolve) => {
      this.questions.set(workId, {
        workId,
        capability,
        notification: [title, body].filter(Boolean).join(': ') || undefined,
        decide: (isAllowed) => {
          this.questions.delete(workId);
          resolve(isAllowed);
          this.notifyListeners();
        },
      });
      this.notifyListeners();
    });
  }

  decide(workId: string, isAllowed: boolean): void {
    this.questions.get(workId)?.decide(isAllowed);
  }

  private async decline(
    quiet: PhoneNodeDispatchClient,
    { commandId, deviceId }: Pick<UnsentPhoneAnswer['result'], 'commandId' | 'deviceId'>,
    why: WhyNotDone,
  ): Promise<void> {
    await quiet.call('phone.decline', { commandId, deviceId, why }, resultKey(commandId));
  }

  /** The agent waits for this no longer: it has the answer, also from another page of this device, or gave it up. */
  private giveUp(workId: string): void {
    this.undelivered.delete(workId);
    if (this.atWork.has(workId)) {
      this.givenUp.add(workId);
      this.decide(workId, false);
      return;
    }
    const unsent = this.unsent.get(workId);
    if (!unsent) return;
    this.unsent.delete(workId);
    this.recordActivity({ at: this.nowFn(), workId, capability: unsent.capability, ok: false, detail: NOT_WAITED_FOR });
  }

  /** The agent doesn't wait for these any more. */
  forgetOverdueAnswers(): void {
    const now = this.nowFn();
    for (const { workId, capability, expiresAtMs } of this.getUnsentAnswers()) {
      if (expiresAtMs === undefined || now < expiresAtMs) continue;
      this.unsent.delete(workId);
      this.recordActivity({ at: now, workId, capability, ok: false, detail: 'The answer was not sent in time.' });
    }
  }

  private recordExecuted(workId: string, record: ExecutedWork): void {
    const retainedResult = record.result !== undefined ? this.compactRetainedResult(record.result) : undefined;
    const retainedEntry: ExecutedWork = {
      status: record.status,
      wasTried: record.wasTried,
      why: record.why,
      ...(retainedResult !== undefined ? { result: retainedResult } : {}),
      ...(record.error !== undefined ? { error: record.error } : {}),
    };
    if (this.executed.has(workId)) {
      this.executed.delete(workId);
    }
    this.executed.set(workId, retainedEntry);
    while (this.executed.size > MAX_EXECUTED_MARKERS) {
      const oldest = this.executed.keys().next();
      if (oldest.done) break;
      this.executed.delete(oldest.value);
    }
    this.saveMarkers();
  }

  async executeWork(
    item: PhoneNodeWorkItem,
    confirmAsk?: (cap: DeviceCapabilityId) => Promise<boolean>,
    options?: {
      readonly forceAsk?: boolean | undefined;
      readonly isCancelled?: (() => boolean) | undefined;
    },
  ): Promise<PhoneNodeWorkOutcome> {
    const { workId, capability } = item;
    const hasLeft = (): boolean => options?.isCancelled?.() === true;
    const left: PhoneNodeWorkOutcome = { workId, status: 'failed', deduplicated: false, error: LEFT };
    const notDone = (error: string, { why, wasTried }: { readonly why?: WhyNotDone | undefined; readonly wasTried?: boolean } = {}): PhoneNodeWorkOutcome => {
      this.recordExecuted(workId, { status: 'failed', error, wasTried, why });
      this.recordActivity({ at: this.nowFn(), workId, capability, ok: false, detail: error });
      return { workId, status: 'failed', deduplicated: false, error, wasTried, why };
    };
    const isTooLate = (): boolean => item.expiresAtMs !== undefined && this.nowFn() >= item.expiresAtMs;
    if (hasLeft()) return left;

    const existing = this.executed.get(item.workId);
    if (existing) {
      // Refresh LRU recency on deduplication hit
      this.executed.delete(item.workId);
      this.executed.set(item.workId, existing);
      return {
        workId: item.workId,
        status: existing.status,
        deduplicated: true,
        wasTried: existing.wasTried,
        // After the page was loaded again only that it was dealt with is known.
        why: existing.why ?? (existing.result === undefined && existing.error === undefined ? 'gone' : undefined),
        ...(existing.result !== undefined ? { result: existing.result } : {}),
        ...(existing.error
          ? { error: existing.error }
          : existing.status === 'completed' && existing.result === undefined
            ? { error: DONE_BEFORE }
            : {}),
      };
    }

    if (isTooLate()) return notDone(TOO_LATE);
    const grant = this.grants[capability];
    if (grant === 'deny') return notDone(NOT_ALLOWED, { why: 'never' });

    /** The outcome when it doesn't go on after that. */
    const ask = async (): Promise<PhoneNodeWorkOutcome | undefined> => {
      const isAllowed = confirmAsk ? await confirmAsk(capability) : false;
      if (hasLeft()) return left;
      if (!isAllowed) return notDone(NOT_CONFIRMED, { why: 'notAllowed' });
      if (isTooLate()) return notDone(TOO_LATE);
      return this.grants[capability] === 'deny' ? notDone(NOT_ALLOWED, { why: 'never' }) : undefined;
    };
    const isAsked = grant === 'ask' || options?.forceAsk === true;
    if (isAsked) {
      const refused = await ask();
      if (refused) return refused;
    }
    if (hasLeft()) return left;

    let result: unknown;
    try {
      try {
        result = await this.run(item);
      } catch (err) {
        if (isAsked || !confirmAsk || !needsPress(capability, err)) throw err;
        const refused = await ask();
        if (refused) return refused;
        result = await this.run(item);
      }
    } catch (err) {
      const { error, why } = problemOf(capability, err);
      return notDone(error, { why, wasTried: true });
    }
    this.recordExecuted(workId, { status: 'completed', result, wasTried: true });
    this.recordActivity({ at: this.nowFn(), workId, capability, ok: true, detail: 'Done.' });
    return { workId, status: 'completed', deduplicated: false, result, wasTried: true };
  }

  private async run({ capability, params }: PhoneNodeWorkItem): Promise<unknown> {
    const { readClipboard, getLocation, captureCamera, captureScreen, sendNotification } = this.bindings;
    switch (capability) {
      case 'clipboard': if (readClipboard) return readClipboard(); break;
      case 'location': if (getLocation) return getLocation(); break;
      case 'camera': if (captureCamera) return captureCamera(extractMediaCaptureOptions(params)); break;
      case 'screen': if (captureScreen) return captureScreen(extractMediaCaptureOptions(params)); break;
      case 'notify': if (sendNotification) return sendNotification(extractNotifyParams(params)); break;
    }
    throw new Error(NOT_POSSIBLE[capability]);
  }

  private dispatchRawCommand(
    client: PhoneNodeDispatchClient,
    rawEnvelope: unknown,
    opts: Omit<AttachDaemonDispatchOptions, 'executor'> | undefined,
    isDetached: () => boolean,
  ): Promise<boolean> {
    if (isDetached()) return Promise.resolve(false);
    const parsed = parseDispatchEnvelope(rawEnvelope);
    if (!parsed) return Promise.resolve(false);

    const attachedScope = opts?.hostScope
      ? resolvePhoneNodeHostScope(opts.hostScope)
      : typeof client.getActiveRoute === 'function'
        ? resolvePhoneNodeHostScope(client as Pick<GoodVibesClient, 'getActiveRoute'>)
        : this.hostScope;
    const explicit = opts?.nodeId?.trim() || opts?.deviceId?.trim();
    const localNodeId = explicit || loadPhoneNodeIdentity(attachedScope)?.nodeId;

    // Require BOTH a local bound device ID and an explicit matching targetDeviceId on every command;
    // untargeted envelopes can never execute local capabilities.
    if (!localNodeId || !parsed.targetDeviceId || parsed.targetDeviceId !== localNodeId) {
      return Promise.resolve(false);
    }

    if (parsed.hostScope && attachedScope) {
      const envelopeScope = resolvePhoneNodeHostScope(parsed.hostScope);
      if (envelopeScope && envelopeScope !== attachedScope) {
        return Promise.resolve(false);
      }
    }

    const { workId } = parsed;
    if (this.atWork.has(workId) || this.unsent.has(workId)) {
      return Promise.resolve(false);
    }
    const quiet = unwrapStepUpRawClient(client);
    const about = { commandId: workId, deviceId: localNodeId } as const;

    const rpcMethod: PhoneNodeResultRpcMethod = opts?.resultRpcMethod
      ?? (parsed.eventType === 'node.dispatch' ? 'device.commandResult' : 'phone.commandResult');

    if (!isDeviceCapabilityId(parsed.rawCapability)) {
      this.atWork.add(workId);
      return this.decline(quiet, about, 'unknown').then(() => true, () => false).finally(() => this.atWork.delete(workId));
    }

    const command: PhoneNodeDispatchCommand = {
      eventType: parsed.eventType,
      workId: parsed.workId,
      capability: parsed.rawCapability,
      ...(parsed.targetDeviceId !== undefined ? { targetDeviceId: parsed.targetDeviceId } : {}),
      ...(parsed.params !== undefined ? { params: parsed.params } : {}),
      ...(parsed.expiresAtMs !== undefined ? { expiresAtMs: parsed.expiresAtMs } : {}),
    };

    this.atWork.add(workId);
    return (async (): Promise<boolean> => {
      let isAllowedByPress = false;
      const isOver = (): boolean => isDetached() || this.givenUp.has(workId);
      try {
        let answer = this.undelivered.get(workId);
        let wasPressed = false;
        if (!answer) {
          const outcome = await this.executeWork(
            {
              workId,
              capability: command.capability,
              ...(command.params ? { params: command.params } : {}),
              ...(command.expiresAtMs !== undefined ? { expiresAtMs: command.expiresAtMs } : {}),
            },
            opts?.confirmAsk ? async (cap) => {
              isAllowedByPress = await opts.confirmAsk!(cap, command);
              return isAllowedByPress;
            } : undefined,
            {
              ...(opts?.requireConsentOnDispatch ? { forceAsk: true } : {}),
              isCancelled: isOver,
            },
          );
          const isDone = outcome.status === 'completed';
          answer = {
            workId,
            capability: command.capability,
            expiresAtMs: command.expiresAtMs,
            method: rpcMethod,
            result: {
              commandId: workId,
              ok: isDone,
              ...(outcome.result !== undefined ? { output: outcome.result } : {}),
              ...(outcome.error !== undefined ? { error: outcome.error } : {}),
              deviceId: localNodeId,
            },
          };
          if (this.givenUp.has(workId)) return false;
          if (outcome.wasTried && outcome.why === undefined) this.undelivered.set(workId, answer);
          if (isDetached()) return false;
          try {
            opts?.onOutcome?.(outcome, command);
          } catch {
            // Observer error never blocks RPC result reporting
          }
          if (isDetached()) return false;
          if (outcome.why !== undefined) {
            await this.decline(quiet, about, outcome.why);
            return true;
          }
          // Browsers let nobody share the screen without a press.
          wasPressed = isAllowedByPress || (command.capability === 'screen' && isDone && !outcome.deduplicated);
        }
        try {
          await (wasPressed ? client : quiet).call(rpcMethod, answer.result, resultKey(workId));
        } catch (err) {
          if (!this.undelivered.has(workId) || !isPasskeyMissing(err)) throw err;
          this.undelivered.delete(workId);
          this.unsent.set(workId, answer);
          this.notifyListeners();
          return false;
        }
        this.undelivered.delete(workId);
        return true;
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        try {
          opts?.onReportError?.(errorObj, command);
        } catch {
          // Ignore observer errors
        }
        return false;
      } finally {
        this.atWork.delete(workId);
        this.givenUp.delete(workId);
        // The connection it was asked over is gone. The one that is there now takes it on.
        if (isDetached()) this.lookAgain?.();
      }
    })();
  }

  /**
   * Poll `phone.pendingCommands` on the daemon and execute/report any queued commands
   * targeting this phone node (covers offline/backgrounded push wakeups and reconnects).
   */
  async drainPendingCommands(
    client: PhoneNodeDispatchClient,
    opts?: Omit<AttachDaemonDispatchOptions, 'executor'>,
    isDetached: () => boolean = () => false,
  ): Promise<number> {
    if (isDetached()) return 0;
    const attachedScope = opts?.hostScope
      ? resolvePhoneNodeHostScope(opts.hostScope)
      : typeof client.getActiveRoute === 'function'
        ? resolvePhoneNodeHostScope(client as Pick<GoodVibesClient, 'getActiveRoute'>)
        : this.hostScope;
    const explicit = opts?.nodeId?.trim() || opts?.deviceId?.trim();
    const localNodeId = explicit || loadPhoneNodeIdentity(attachedScope)?.nodeId;
    if (!localNodeId) return 0;
    const known = [...this.unsent.keys(), ...this.undelivered.keys(), ...this.questions.keys()];
    const res = await client.call<{ readonly commands?: readonly unknown[] }>(
      'phone.pendingCommands',
      { deviceId: localNodeId },
    );
    const commands = Array.isArray(res?.commands) ? res.commands : [];
    if (Array.isArray(res?.commands)) {
      const wanted = new Set(commands.map((command) => parseDispatchEnvelope(command)?.workId));
      for (const workId of known) if (!wanted.has(workId)) this.giveUp(workId);
    }
    // Each may wait for the person, so none of them holds up the others.
    const handled = await Promise.all(commands.map((command) => this.dispatchRawCommand(client, command, opts, isDetached)));
    return handled.filter(Boolean).length;
  }

  /**
   * Subscribe to daemon `phone.command` / `node.dispatch` events targeting this device,
   * poll `phone.pendingCommands` on connect/wake/push wakeup, enforce explicit per-capability
   * consent, execute the requested capability, and report the structured outcome back via
   * daemon-compatible RPC (`phone.commandResult` / `device.commandResult` using `{ commandId, ok, output?, error?, deviceId? }`).
   */
  attachDaemonDispatch(
    client: PhoneNodeDispatchClient,
    opts?: Omit<AttachDaemonDispatchOptions, 'executor'>,
  ): () => void {
    let detached = false;
    const isDetached = (): boolean => detached;

    const triggerDrain = (): void => {
      if (detached) return;
      void this.drainPendingCommands(client, opts, isDetached).catch(() => {});
    };
    this.lookAgain = triggerDrain;

    const unsubscribe = client.subscribeEvents((rawEnvelope) => {
      const givenUp = givenUpBy(rawEnvelope);
      if (givenUp === undefined) void this.dispatchRawCommand(client, rawEnvelope, opts, isDetached);
      else this.giveUp(givenUp);
    });

    if (opts?.drainOnAttach !== false) {
      triggerDrain();
    }

    const cleanups: Array<() => void> = [];
    if (opts?.listenWakeEvents !== false) {
      type WakeEventTargetLike = {
        addEventListener?: ((type: string, cb: () => void) => void) | undefined;
        removeEventListener?: ((type: string, cb: () => void) => void) | undefined;
      };
      type WakeDocumentLike = WakeEventTargetLike & {
        visibilityState?: string | undefined;
      };
      type WakeServiceWorkerLike = {
        addEventListener?: ((type: string, cb: (ev: MessageEvent) => void) => void) | undefined;
        removeEventListener?: ((type: string, cb: (ev: MessageEvent) => void) => void) | undefined;
      };
      const rawWin: unknown = Reflect.get(globalThis, 'window');
      const winObj = rawWin && typeof rawWin === 'object' ? (rawWin as WakeEventTargetLike) : undefined;
      const rawDoc: unknown = Reflect.get(globalThis, 'document');
      const docObj = rawDoc && typeof rawDoc === 'object' ? (rawDoc as WakeDocumentLike) : undefined;
      const rawNav: unknown = Reflect.get(globalThis, 'navigator');
      const rawSw: unknown = rawNav && typeof rawNav === 'object' ? Reflect.get(rawNav, 'serviceWorker') : undefined;
      const swObj = rawSw && typeof rawSw === 'object' ? (rawSw as WakeServiceWorkerLike) : undefined;
      const onWake = (): void => triggerDrain();
      const onVisibility = (): void => {
        if (docObj?.visibilityState === 'visible') {
          triggerDrain();
        }
      };
      const onSwMessage = (ev: MessageEvent): void => {
        if (detached) return;
        const data = ev.data as Record<string, unknown> | null | undefined;
        if (!data || typeof data !== 'object') return;
        if (!matchesCurrentSwScope(data['swScope'])) {
          return;
        }
        const attachedScope = opts?.hostScope
          ? resolvePhoneNodeHostScope(opts.hostScope)
          : typeof client.getActiveRoute === 'function'
            ? resolvePhoneNodeHostScope(client as Pick<GoodVibesClient, 'getActiveRoute'>)
            : this.hostScope;
        const rawMsgScope = typeof data['hostScope'] === 'string' && data['hostScope'].trim()
          ? data['hostScope'].trim()
          : typeof data['daemonOrigin'] === 'string' && data['daemonOrigin'].trim()
            ? data['daemonOrigin'].trim()
            : undefined;
        const msgScope = rawMsgScope ? resolvePhoneNodeHostScope(rawMsgScope) : null;
        if (attachedScope) {
          if (msgScope && msgScope !== attachedScope) {
            return;
          }
          if (!msgScope) {
            const ownerScope = getPushOwnerScope();
            const isPushOwner = opts?.isPushOwnerHost !== undefined
              ? opts.isPushOwnerHost
              : (ownerScope ? ownerScope === attachedScope : isPushOwnedByClient(attachedScope));
            if (!isPushOwner) {
              return;
            }
          }
        } else if (opts?.isPushOwnerHost === false) {
          return;
        }
        // SECURITY: Never execute commands directly from Service Worker push postMessage
        // payloads (non-admin paired devices can dispatch arbitrary push data via
        // `remote.dispatchPush`). Treat SW messages strictly as wakeup signals and
        // pull daemon-authorized commands exclusively via `phone.pendingCommands`.
        if (
          data['type'] === 'goodvibes:phone-command'
          || data['type'] === 'goodvibes-phone-command'
          || data['kind'] === 'phone.command'
          || data['event'] === 'phone.command'
          || data['kind'] === 'node.dispatch'
          || data['event'] === 'node.dispatch'
          || parseDispatchEnvelope(data) !== null
        ) {
          triggerDrain();
        }
      };
      if (typeof winObj?.addEventListener === 'function') {
        winObj.addEventListener('focus', onWake);
        winObj.addEventListener('online', onWake);
        cleanups.push(() => {
          winObj.removeEventListener?.('focus', onWake);
          winObj.removeEventListener?.('online', onWake);
        });
      }
      if (typeof docObj?.addEventListener === 'function') {
        docObj.addEventListener('visibilitychange', onVisibility);
        cleanups.push(() => {
          docObj.removeEventListener?.('visibilitychange', onVisibility);
        });
      }
      if (typeof swObj?.addEventListener === 'function') {
        swObj.addEventListener('message', onSwMessage);
        cleanups.push(() => {
          swObj.removeEventListener?.('message', onSwMessage);
        });
      }
    }

    return () => {
      if (detached) return;
      detached = true;
      if (this.lookAgain === triggerDrain) this.lookAgain = undefined;
      for (const workId of this.questions.keys()) this.decide(workId, false);
      unsubscribe();
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { /* ignore */ }
      }
    };
  }
}

/** The page hears by this that the device it is open on was lent to the agent or taken back. */
export const LENDING_CHANGED = 'goodvibes:phone-node-changed';

type KeptWithoutScope = { readonly allowLegacyDefault?: boolean | undefined };

/** The lent device this page is open on, as GoodVibes has it in its list. */
export const lentDeviceOf = ({ nodeId, label }: PhoneNodeIdentity, grants: DeviceGrants): LentDevice => ({
  deviceId: nodeId, name: label, never: DEVICE_CAPABILITIES.filter((ability) => grants[ability] === 'deny'),
});

/** Nothing of the lending stays in this browser but what the agent is never allowed here. */
export function endLendingHere(client: GoodVibesClient | null, executor: PhoneNodeExecutor, kept: KeptWithoutScope): void {
  executor.clearExecutedMarkers();
  clearPhoneNodeIdentity(client, kept);
  executor.endAllowing(kept);
  window.dispatchEvent(new CustomEvent(LENDING_CHANGED));
}

async function matchLentList(client: GoodVibesClient, executor: PhoneNodeExecutor, kept: KeptWithoutScope, onTakenBack: () => void): Promise<void> {
  if (!loadPhoneNodeIdentity(client, kept)) return;
  const quiet = unwrapStepUpRawClient(client);
  const { devices, deviceId } = await quiet.call<{ readonly devices: readonly LentDevice[]; readonly deviceId?: string }>('phone.lent', {});
  const lent = loadPhoneNodeIdentity(client, kept);
  if (!lent) return;
  const isListed = devices.some((device) => device.deviceId === lent.nodeId);
  if (lent.isListed && !isListed) {
    endLendingHere(client, executor, kept);
    onTakenBack();
    return;
  }
  const now = { ...lent, nodeId: isListed ? lent.nodeId : deviceId ?? lent.nodeId, isListed: true };
  await quiet.call('phone.lend', lentDeviceOf(now, executor.getGrants()));
  const { nodeId, label } = loadPhoneNodeIdentity(client, kept) ?? {};
  // Changed on the page meanwhile, which told it itself.
  if (nodeId !== lent.nodeId || label !== lent.label) return;
  savePhoneNodeIdentity(now, client);
  if (now.nodeId !== lent.nodeId) window.dispatchEvent(new CustomEvent(LENDING_CHANGED));
}

/**
 * Keeps this browser and GoodVibes' list of lent devices together while they are connected. A device lent in an earlier
 * version puts itself on the list, and one that was taken back somewhere else stops here too.
 */
export function followLentList(client: GoodVibesClient, executor: PhoneNodeExecutor, kept: KeptWithoutScope, onTakenBack: () => void): () => void {
  let isOver = false;
  let last = Promise.resolve();
  const match = (): void => {
    // What fails now, for the lack of a connection, is done with the next one.
    last = last.then(() => (isOver ? undefined : matchLentList(client, executor, kept, onTakenBack))).catch(() => {});
  };
  match();
  const off = client.subscribeEvents(({ event }) => {
    if (event.type === 'list.updated' && event.list === 'devices') match();
  });
  return () => {
    isOver = true;
    off();
  };
}

const sharedPhoneNodeExecutors = new Map<string, PhoneNodeExecutor>();

/**
 * Return a host-scoped singleton `PhoneNodeExecutor` shared between `App.tsx`
 * (live daemon dispatch) and `PhoneNodeView.tsx` (operator grants & activity log) so
 * grant revocations and unbind actions take effect immediately without cross-host leakage.
 */
export function getSharedPhoneNodeExecutor(clientOrScope?: PhoneNodeScopeInput): PhoneNodeExecutor {
  const scope = resolvePhoneNodeHostScope(clientOrScope);
  const key = scope ?? '__default__';
  let existing = sharedPhoneNodeExecutors.get(key);
  if (!existing) {
    existing = new PhoneNodeExecutor(undefined, undefined, undefined, undefined, scope);
    sharedPhoneNodeExecutors.set(key, existing);
  }
  return existing;
}

/** Reset the shared singleton map (intended for isolated unit tests). */
export function resetSharedPhoneNodeExecutorForTests(): void {
  sharedPhoneNodeExecutors.clear();
}

/**
 * Standalone helper to attach daemon `phone.command` / `node.dispatch` dispatch handling
 * using an existing or fresh `PhoneNodeExecutor`.
 */
export function attachDaemonDispatch(
  client: PhoneNodeDispatchClient,
  opts?: AttachDaemonDispatchOptions,
): () => void {
  const executor = opts?.executor ?? new PhoneNodeExecutor();
  return executor.attachDaemonDispatch(client, opts);
}

/**
 * Standalone helper to poll and execute queued `phone.pendingCommands` on connect/wake.
 */
export function drainPendingPhoneCommands(
  client: PhoneNodeDispatchClient,
  opts?: AttachDaemonDispatchOptions,
): Promise<number> {
  const executor = opts?.executor ?? new PhoneNodeExecutor();
  return executor.drainPendingCommands(client, opts);
}
