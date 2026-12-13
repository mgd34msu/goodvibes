import {
  safeGetLocalStorage,
  safeRemoveLocalStorage,
  safeSetLocalStorage,
} from './safe-browser.ts';

export type DeviceCapabilityId = 'camera' | 'screen' | 'location' | 'clipboard';
export type DeviceGrantDecision = 'ask' | 'allow' | 'deny';
export type ExecutedWorkStatus = 'completed' | 'failed';

export type DeviceGrants = Readonly<Record<DeviceCapabilityId, DeviceGrantDecision>>;

export interface PhoneNodeIdentity {
  readonly nodeId: string;
  readonly label: string;
}

export interface PhoneNodeActivity {
  readonly at: number;
  readonly workId: string;
  readonly capability: DeviceCapabilityId;
  readonly ok: boolean;
  readonly detail: string;
}

export interface PhoneNodeCapabilityBindings {
  readonly readClipboard?: () => Promise<string>;
  readonly getLocation?: () => Promise<{ readonly latitude: number; readonly longitude: number; readonly accuracy?: number }>;
  readonly captureCamera?: () => Promise<{ readonly width: number; readonly height: number; readonly mimeType: string }>;
  readonly captureScreen?: () => Promise<{ readonly width: number; readonly height: number; readonly mimeType: string }>;
}

export interface PhoneNodeWorkItem {
  readonly workId: string;
  readonly capability: DeviceCapabilityId;
}

export interface PhoneNodeWorkOutcome {
  readonly workId: string;
  readonly status: ExecutedWorkStatus;
  readonly deduplicated: boolean;
  readonly result?: unknown;
  readonly error?: string | undefined;
}

export const PHONE_NODE_IDENTITY_KEY = 'gv_phone_node_identity';
export const PHONE_NODE_EXECUTED_KEY = 'gv_phone_node_executed';
export const PHONE_NODE_GRANTS_KEY = 'gv_phone_node_grants';

const MAX_EXECUTED_MARKERS = 200;
const MAX_ACTIVITY_ENTRIES = 50;

export const DEFAULT_DEVICE_GRANTS: DeviceGrants = {
  camera: 'ask',
  screen: 'ask',
  location: 'ask',
  clipboard: 'ask',
};

export const DEVICE_CAPABILITIES: readonly DeviceCapabilityId[] = ['camera', 'screen', 'location', 'clipboard'];

export function loadPhoneNodeIdentity(): PhoneNodeIdentity | null {
  const raw = safeGetLocalStorage(PHONE_NODE_IDENTITY_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PhoneNodeIdentity>;
    if (typeof parsed.nodeId !== 'string' || !parsed.nodeId.trim()) return null;
    return {
      nodeId: parsed.nodeId.trim(),
      label: typeof parsed.label === 'string' && parsed.label.trim() ? parsed.label.trim() : 'Phone Node',
    };
  } catch {
    return null;
  }
}

export function savePhoneNodeIdentity(identity: PhoneNodeIdentity): void {
  safeSetLocalStorage(PHONE_NODE_IDENTITY_KEY, JSON.stringify({ nodeId: identity.nodeId, label: identity.label }));
}

export function clearPhoneNodeIdentity(): void {
  safeRemoveLocalStorage(PHONE_NODE_IDENTITY_KEY);
  safeRemoveLocalStorage(PHONE_NODE_EXECUTED_KEY);
}

export function loadDeviceGrants(): DeviceGrants {
  const raw = safeGetLocalStorage(PHONE_NODE_GRANTS_KEY);
  if (!raw) return { ...DEFAULT_DEVICE_GRANTS };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const valid = (v: unknown): DeviceGrantDecision => (v === 'allow' || v === 'deny' || v === 'ask' ? v : 'ask');
    return {
      camera: valid(parsed['camera']),
      screen: valid(parsed['screen']),
      location: valid(parsed['location']),
      clipboard: valid(parsed['clipboard']),
    };
  } catch {
    return { ...DEFAULT_DEVICE_GRANTS };
  }
}

export function saveDeviceGrants(grants: DeviceGrants): void {
  safeSetLocalStorage(PHONE_NODE_GRANTS_KEY, JSON.stringify(grants));
}

export function loadExecutedWorkMarkers(): Array<readonly [string, ExecutedWorkStatus]> {
  const raw = safeGetLocalStorage(PHONE_NODE_EXECUTED_KEY);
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

export function saveExecutedWorkMarkers(entries: ReadonlyArray<readonly [string, ExecutedWorkStatus]>): void {
  safeSetLocalStorage(PHONE_NODE_EXECUTED_KEY, JSON.stringify(entries.slice(-MAX_EXECUTED_MARKERS)));
}

export function createBrowserCapabilityBindings(): PhoneNodeCapabilityBindings {
  return {
    async readClipboard(): Promise<string> {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
        throw new Error('Clipboard read API is unavailable in this browser context.');
      }
      return navigator.clipboard.readText();
    },
    async getLocation(): Promise<{ readonly latitude: number; readonly longitude: number; readonly accuracy?: number }> {
      if (typeof navigator === 'undefined' || !navigator.geolocation) {
        throw new Error('Geolocation API is unavailable in this browser.');
      }
      return new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
          }),
          (err) => reject(new Error(err.message || 'Geolocation permission denied.')),
          { timeout: 10_000, maximumAge: 30_000 },
        );
      });
    },
    async captureCamera(): Promise<{ readonly width: number; readonly height: number; readonly mimeType: string }> {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera capture API is unavailable in this browser context.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      try {
        const track = stream.getVideoTracks()[0];
        const settings = track?.getSettings();
        return {
          width: settings?.width ?? 0,
          height: settings?.height ?? 0,
          mimeType: 'image/jpeg',
        };
      } finally {
        for (const t of stream.getTracks()) t.stop();
      }
    },
    async captureScreen(): Promise<{ readonly width: number; readonly height: number; readonly mimeType: string }> {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
        throw new Error('Screen capture API is unavailable in this browser context.');
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      try {
        const track = stream.getVideoTracks()[0];
        const settings = track?.getSettings();
        return {
          width: settings?.width ?? 0,
          height: settings?.height ?? 0,
          mimeType: 'image/png',
        };
      } finally {
        for (const t of stream.getTracks()) t.stop();
      }
    },
  };
}

/**
 * Idempotent phone-node capability runner with persisted executed-work markers,
 * per-capability DeviceGrants enforcement, and bounded operator activity log.
 */
export class PhoneNodeExecutor {
  private readonly executed = new Map<string, { readonly status: ExecutedWorkStatus; readonly result?: unknown; readonly error?: string | undefined }>();
  private readonly activity: PhoneNodeActivity[] = [];
  private grants: DeviceGrants;

  constructor(
    initialGrants?: DeviceGrants,
    private readonly bindings: PhoneNodeCapabilityBindings = createBrowserCapabilityBindings(),
    private readonly persistMarkers: (entries: ReadonlyArray<readonly [string, ExecutedWorkStatus]>) => void = saveExecutedWorkMarkers,
    seedMarkers: ReadonlyArray<readonly [string, ExecutedWorkStatus]> = loadExecutedWorkMarkers(),
  ) {
    this.grants = initialGrants ? { ...initialGrants } : loadDeviceGrants();
    for (const [id, status] of seedMarkers.slice(-MAX_EXECUTED_MARKERS)) {
      this.executed.set(id, { status });
    }
  }

  getGrants(): DeviceGrants {
    return this.grants;
  }

  setGrant(cap: DeviceCapabilityId, decision: DeviceGrantDecision): DeviceGrants {
    this.grants = { ...this.grants, [cap]: decision };
    saveDeviceGrants(this.grants);
    return this.grants;
  }

  getActivity(): readonly PhoneNodeActivity[] {
    return [...this.activity];
  }

  getExecutedCount(): number {
    return this.executed.size;
  }

  clearExecutedMarkers(): void {
    this.executed.clear();
    this.persistMarkers([]);
  }

  private recordActivity(entry: PhoneNodeActivity): void {
    this.activity.unshift(entry);
    if (this.activity.length > MAX_ACTIVITY_ENTRIES) {
      this.activity.length = MAX_ACTIVITY_ENTRIES;
    }
  }

  private saveMarkers(): void {
    const entries: Array<readonly [string, ExecutedWorkStatus]> = [];
    for (const [id, rec] of this.executed.entries()) {
      entries.push([id, rec.status] as const);
    }
    this.persistMarkers(entries.slice(-MAX_EXECUTED_MARKERS));
  }

  async executeWork(
    item: PhoneNodeWorkItem,
    confirmAsk?: (cap: DeviceCapabilityId) => Promise<boolean>,
  ): Promise<PhoneNodeWorkOutcome> {
    const existing = this.executed.get(item.workId);
    if (existing) {
      return {
        workId: item.workId,
        status: existing.status,
        deduplicated: true,
        ...(existing.result !== undefined ? { result: existing.result } : {}),
        ...(existing.error
          ? { error: existing.error }
          : existing.status === 'completed' && existing.result === undefined
            ? { error: 'Already executed on this device before reload; not re-executed.' }
            : {}),
      };
    }

    const grant = this.grants[item.capability];
    if (grant === 'deny') {
      const error = `Capability "${item.capability}" is denied by local device grants.`;
      this.executed.set(item.workId, { status: 'failed', error });
      this.saveMarkers();
      this.recordActivity({ at: Date.now(), workId: item.workId, capability: item.capability, ok: false, detail: error });
      return { workId: item.workId, status: 'failed', deduplicated: false, error };
    }

    if (grant === 'ask') {
      const approved = confirmAsk ? await confirmAsk(item.capability) : false;
      if (!approved) {
        const error = `Capability "${item.capability}" requires operator confirmation on this device.`;
        this.executed.set(item.workId, { status: 'failed', error });
        this.saveMarkers();
        this.recordActivity({ at: Date.now(), workId: item.workId, capability: item.capability, ok: false, detail: error });
        return { workId: item.workId, status: 'failed', deduplicated: false, error };
      }
    }

    try {
      let result: unknown;
      if (item.capability === 'clipboard') {
        if (!this.bindings.readClipboard) throw new Error('Clipboard binding unavailable');
        result = await this.bindings.readClipboard();
      } else if (item.capability === 'location') {
        if (!this.bindings.getLocation) throw new Error('Location binding unavailable');
        result = await this.bindings.getLocation();
      } else if (item.capability === 'camera') {
        if (!this.bindings.captureCamera) throw new Error('Camera binding unavailable');
        result = await this.bindings.captureCamera();
      } else {
        if (!this.bindings.captureScreen) throw new Error('Screen binding unavailable');
        result = await this.bindings.captureScreen();
      }
      this.executed.set(item.workId, { status: 'completed', result });
      this.saveMarkers();
      this.recordActivity({
        at: Date.now(),
        workId: item.workId,
        capability: item.capability,
        ok: true,
        detail: `${item.capability} capability executed`,
      });
      return { workId: item.workId, status: 'completed', deduplicated: false, result };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.executed.set(item.workId, { status: 'failed', error });
      this.saveMarkers();
      this.recordActivity({
        at: Date.now(),
        workId: item.workId,
        capability: item.capability,
        ok: false,
        detail: error,
      });
      return { workId: item.workId, status: 'failed', deduplicated: false, error };
    }
  }
}
