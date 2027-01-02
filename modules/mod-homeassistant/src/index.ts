import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { cantBeRead, chatsOf, defineModule, firstChars, foldedSearchTerms, foldSearchText, type GoodVibesModule, holdsEveryTerm, homeAssistantSignIn, ledFromChannel, type OutsideKey, readableErrorBody, type SecretChanges, shortTitle, StoppedError, whyNotRead } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isAtHome,
  isCloudMetadataHost,
  isRestrictedHost,
  jsonOfAnswer,
  jsonOfNeededAnswer,
  openlyOnInternet,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  readFittingText,
  requestUntilSilent,
  resolveSafeServiceDestination,
  SILENCE_MS,
  UnreadableAnswerError,
  wasConnectionLost,
  wasNeverSent,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { addressToSave, SAVED_ADDRESS, savedAddress } from './saved-address.ts';

export { SAVED_ADDRESS, savedAddress } from './saved-address.ts';

export interface HomeAssistantEntityState {
  readonly entity_id: string;
  readonly state: string;
  readonly attributes?: Record<string, unknown> | undefined;
}

export interface HomeAssistantExposurePort {
  record(sessionId: string, source: string, detail?: string): void;
}

export interface HomeAssistantTaintLedgerPort {
  recordRead(sessionId: string, source: string, origin: string, text: string): void;
}

export interface HomeAssistantSecretStorePort {
  get(key: string): string | undefined;
  getAsync?(key: string): Promise<string | undefined>;
  /** Also of one whose value can't be read from where it is kept. */
  has?(key: string): boolean;
  setAll(changes: SecretChanges): void;
}

export interface HomeAssistantClientOptions {
  readonly exposure?: HomeAssistantExposurePort | undefined;
  readonly taintLedger?: HomeAssistantTaintLedgerPort | undefined;
  readonly secretStore?: HomeAssistantSecretStorePort | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  /** What is known of a key that another password manager keeps, without waiting for that one. */
  readonly outsideKey?: ((key: string) => OutsideKey | undefined) | undefined;
  readonly db?: Database | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  /** Explicit `"domain.service"` allowlist for otherwise-blocked RCE, Supervisor, core lifecycle, or physical-security services. */
  readonly allowedDangerousServices?: readonly string[] | undefined;
  /** Explicit event type allowlist for otherwise-blocked reserved Home Assistant core bus events. */
  readonly allowedReservedEvents?: readonly string[] | undefined;
}

export type HaFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const httpsNeeded = (host: string): string => `The address of Home Assistant has to begin with https:// because ${host} is on the internet.`;

const SWITCHED_OFF = 'Home Assistant was switched off in GoodVibes meanwhile, or GoodVibes stopped.';
const NO_TOKEN_IN_IT = 'That is not a token of Home Assistant. Make one there in your profile, under Security.';

/** Nobody entered where Home Assistant is, or the token for it. */
class NotConfiguredError extends Error {
  constructor() {
    super('Home Assistant is not set up yet: its address and token are missing.');
    this.name = 'NotConfiguredError';
  }
}

/** For an action that Home Assistant takes long over. */
export interface ActionWait {
  /** Ends the waiting. What was begun goes on in Home Assistant. */
  readonly signal?: AbortSignal | undefined;
  /** Called when the action is not over at once, with the time since when it is waited for. */
  readonly onWaiting?: ((since: number) => void) | undefined;
}

/** Home Assistant was given an action, and how that ended is not known here. It must not count as failed: it would be done again. */
class OpenEndError extends Error {}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Most actions are over before this, and need no word about waiting. */
const SHOWN_AFTER_MS = 2_000;
/** What a proxy in front of Home Assistant says when it got no answer from there, or gave up waiting for it. */
const IN_BETWEEN_STATUS: ReadonlySet<number> = new Set([408, 502, 503, 504, 520, 521, 522, 523, 524]);

/** More than any reason why a request is refused. */
const MAX_HA_REASON_BYTES = 64 * 1024;
const MAX_ADDRESS_CHARS = 300;
/** More than any action needs that is still read before it is approved. */
const MAX_ACTION_CHARS = 2_000;
/** Devices the agent gets at a time. */
const AGENT_DEVICE_ROWS = 60;
/** Home Assistant tells which room a device is in only through a template. */
const ROOMS_TEMPLATE = '{% set ns = namespace(rooms=[]) %}{% for a in areas() %}{% set ns.rooms = ns.rooms + [[area_name(a), area_entities(a)]] %}{% endfor %}{{ ns.rooms | to_json }}';
/** The entities in rooms, devices and the like. In a room an action of an integration only reaches those of that integration. */
const ENTITIES_TEMPLATE = `{% set own = integration_entities(domain) %}{% set ns = namespace(areas=areas, ids=own if all else []) %}
{% for id in floors %}{% set ns.areas = ns.areas + floor_areas(id) %}{% endfor %}
{% for id in ns.areas %}{% set ns.ids = ns.ids + area_entities(id) %}{% endfor %}
{% for id in labels %}{% set ns.ids = ns.ids + label_entities(id) %}{% endfor %}
{% if own %}{% set ns.ids = ns.ids | select('in', own) | list %}{% endif %}
{% for id in devices %}{% set ns.ids = ns.ids + device_entities(id) %}{% endfor %}{{ ns.ids | to_json }}`;
// Tokens must never be unresolved secret references of any URI scheme (op://, secret://, goodvibes://, vault://, aws-sm://, custom://, etc.) or env:/file: refs.
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-z][a-z0-9+.-]*:\/\/|(?:env|file):)/i;
// URLs legitimately use http:// or https://, so only non-HTTP(S) URI schemes or env:/file: refs are external secret references.
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-z][a-z0-9+.-]*:\/\/|(?:env|file):)/i;
// Internal vault URIs (secret://, goodvibes://) and env:/file: refs are never allowed to be dereferenced.
const DISALLOWED_INTERNAL_HA_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
const ALLOWED_OP_HA_REF_RE = /^op:\/\//i;
/** Of the names under which something is entered for Home Assistant, whether it is the one of its address. */
const isAddress = (name: string): boolean => name.endsWith('_URL');

const BLOCKED_HA_RCE_DOMAINS = new Set([
  'shell_command',
  'command_line',
  'python_script',
  'pyscript',
  'rest_command',
  'hassio',
  'backup',
  'downloader',
]);

const BLOCKED_HA_LIFECYCLE_SERVICES = new Set([
  'homeassistant.stop',
  'homeassistant.restart',
  'homeassistant.set_location',
  'recorder.purge',
  'recorder.purge_entities',
  'recorder.disable',
  'update.install',
]);

const PHYSICAL_SECURITY_HA_SERVICES = new Set([
  'lock.unlock',
  'lock.open',
  'lock.toggle',
  'alarm_control_panel.alarm_disarm',
  'alarm_control_panel.alarm_trigger',
  'alarm_control_panel.alarm_arm_custom_bypass',
  'cover.open_cover',
  'cover.open_cover_tilt',
  'cover.set_cover_position',
  'cover.set_cover_tilt_position',
  'cover.toggle',
  'cover.toggle_cover_tilt',
  'garage_door.open',
  'garage_door.toggle',
  'valve.open_valve',
  'valve.set_valve_position',
  'valve.toggle',
  'siren.turn_on',
  'siren.turn_off',
  'siren.toggle',
  'camera.turn_off',
  'camera.toggle',
  'camera.disable_motion_detection',
  'camera.snapshot',
  'camera.record',
]);

const PHYSICAL_SECURITY_HA_DOMAINS = new Set([
  'lock',
  'alarm_control_panel',
  'cover',
  'garage_door',
  'valve',
  'siren',
  'camera',
]);

const PHYSICAL_SECURITY_HA_FULL_DOMAINS = new Set([
  'siren',
]);

const GENERIC_ACTUATION_HA_SERVICES = new Set([
  'homeassistant.turn_on',
  'homeassistant.turn_off',
  'homeassistant.toggle',
]);

const INDIRECT_HA_ENTITY_DOMAINS = new Set([
  'group',
  'scene',
  'script',
  'automation',
  'conversation',
  'assist_satellite',
  'mqtt',
  'zwave_js',
  'zha',
  'esphome',
]);

/** The other domains whose actions are Home Assistant's own. All that are in none of these lists come from an integration. */
const OTHER_OWN_HA_DOMAINS = new Set([
  'ai_task', 'air_quality', 'binary_sensor', 'button', 'calendar', 'climate', 'cloud', 'counter', 'date', 'datetime',
  'device_tracker', 'event', 'fan', 'frontend', 'homeassistant', 'humidifier', 'image', 'image_processing', 'input_boolean',
  'input_button', 'input_datetime', 'input_number', 'input_select', 'input_text', 'lawn_mower', 'light', 'logbook', 'logger',
  'media_player', 'notify', 'number', 'persistent_notification', 'person', 'recorder', 'remote', 'schedule', 'select', 'sensor',
  'stt', 'switch', 'system_log', 'tag', 'text', 'time', 'timer', 'todo', 'tts', 'update', 'vacuum', 'wake_word', 'water_heater',
  'weather', 'zone',
]);

/** What integrations call the actions that only lock, close or arm something. Home Assistant's own ones like them need no user either. */
const SECURING_ACTION_RE = /^(?:(?:alarm_)?arm(?:_(?:home|away|night|vacation))?|lock|close(?:_(?:cover|cover_tilt|valve))?)$/;

/** The ones that open something whatever they are given. */
const UNLOCKING_ACTION_RE = /unlock|unlatch|disarm|lock_n_go/;

const isFromIntegration = (domain: string): boolean =>
  ![PHYSICAL_SECURITY_HA_DOMAINS, INDIRECT_HA_ENTITY_DOMAINS, BLOCKED_HA_RCE_DOMAINS, OTHER_OWN_HA_DOMAINS].some((known) => known.has(domain));

/** Whether an action of an integration can do more to a lock or an alarm than to lock or arm it. An alarm that is forced leaves out what is open. */
const canUnprotect = (domain: string, service: string, data: Record<string, unknown>): boolean => isFromIntegration(domain)
  && !(SECURING_ACTION_RE.test(service) && !Object.keys(data).some((name) => /force|bypass/i.test(name)));

const isPhysicalSecurityEntity = (entityId: string): boolean => PHYSICAL_SECURITY_HA_DOMAINS.has(entityId.split('.', 1)[0]!);

const OPAQUE_HA_TARGET_SELECTORS = new Set([
  'area_id',
  'device_id',
  'floor_id',
  'label_id',
]);

function hasOpaqueSelectorValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function inspectServiceTargets(data: Record<string, unknown>): {
  readonly entityIds: string[];
  readonly hasOpaqueOrInvalidTarget: boolean;
} {
  const entityIds: string[] = [];
  let hasOpaqueOrInvalidTarget = false;

  const collectEntityIds = (raw: unknown): void => {
    if (raw === undefined || raw === null) return;
    if (typeof raw === 'string') {
      for (const part of raw.split(',')) {
        const trimmed = part.trim().toLowerCase();
        if (trimmed) entityIds.push(trimmed);
      }
      return;
    }
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item !== 'string') {
          hasOpaqueOrInvalidTarget = true;
          continue;
        }
        for (const part of item.split(',')) {
          const trimmed = part.trim().toLowerCase();
          if (trimmed) entityIds.push(trimmed);
        }
      }
      return;
    }
    hasOpaqueOrInvalidTarget = true;
  };

  for (const [k, v] of Object.entries(data)) {
    const lk = k.toLowerCase();
    if (OPAQUE_HA_TARGET_SELECTORS.has(lk) && hasOpaqueSelectorValue(v)) {
      hasOpaqueOrInvalidTarget = true;
    }
    if (lk === 'entity_id') {
      collectEntityIds(v);
    }
  }

  if (Object.prototype.hasOwnProperty.call(data, 'target') && data['target'] !== undefined && data['target'] !== null) {
    const target = data['target'];
    if (typeof target !== 'object' || Array.isArray(target)) {
      hasOpaqueOrInvalidTarget = true;
    } else {
      for (const [tk, tv] of Object.entries(target as Record<string, unknown>)) {
        const ltk = tk.toLowerCase();
        if (ltk === 'entity_id') {
          collectEntityIds(tv);
        } else if (hasOpaqueSelectorValue(tv)) {
          hasOpaqueOrInvalidTarget = true;
        }
      }
    }
  }

  return { entityIds, hasOpaqueOrInvalidTarget };
}

function targetsPhysicalSecurityEntity(data: Record<string, unknown>): boolean {
  const { entityIds, hasOpaqueOrInvalidTarget } = inspectServiceTargets(data);
  // Fail closed on generic actuation when opaque selectors (area_id/device_id/floor_id/label_id),
  // unrecognized target keys, malformed entity_id values, or missing entity_id are supplied.
  if (hasOpaqueOrInvalidTarget || entityIds.length === 0) return true;
  for (const entityId of entityIds) {
    if (entityId === 'all') return true;
    if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(entityId)) return true;
    const domain = entityId.slice(0, entityId.indexOf('.'));
    if (PHYSICAL_SECURITY_HA_DOMAINS.has(domain) || INDIRECT_HA_ENTITY_DOMAINS.has(domain)) {
      return true;
    }
  }
  return false;
}

/** What an action aims at without naming the entities, by the names `ENTITIES_TEMPLATE` has for them; undefined when it names them all. */
function wideTargetsOf(domain: string, data: Record<string, unknown>): Record<string, unknown> | undefined {
  const { target } = data;
  const aims = [data, ...(typeof target === 'object' && target !== null ? [target as Record<string, unknown>] : [])];
  const of = (selector: string): string[] => aims.flatMap((aim) => aim[selector] ?? []).flatMap((value) => String(value).split(','))
    .map((value) => value.trim()).filter(Boolean);
  const wide = { devices: of('device_id'), areas: of('area_id'), floors: of('floor_id'), labels: of('label_id'), all: of('entity_id').includes('all') };
  return wide.all || [wide.devices, wide.areas, wide.floors, wide.labels].some((ids) => ids.length > 0) ? { ...wide, domain } : undefined;
}

const RESERVED_HA_CORE_EVENTS = new Set([
  'call_service',
  'state_changed',
  'homeassistant_start',
  'homeassistant_started',
  'homeassistant_stop',
  'homeassistant_close',
  'homeassistant_final_write',
  'core_config_updated',
  'service_registered',
  'service_removed',
  'component_loaded',
  'automation_reloaded',
  'scene_reloaded',
  'script_started',
  'themes_updated',
  'entity_registry_updated',
  'device_registry_updated',
  'area_registry_updated',
  'config_entry_discovered',
  'panels_updated',
  'lovelace_updated',
  'user_added',
  'user_removed',
  'user_updated',
  'auth_token_created',
  'auth_token_revoked',
]);

function validateHaBaseUrl(raw: string): string {
  const typed = URL.canParse(raw.trim()) ? new URL(raw.trim()) : undefined;
  if (!typed || !/^https?:$/.test(typed.protocol) || typed.search || typed.hash) {
    throw new Error('That is no address of Home Assistant. Write it like http://homeassistant.local:8123.');
  }
  if (typed.username || typed.password) throw new Error("The address of Home Assistant can't have a user name or password in it.");
  const safe = assertSafeServiceBaseUrl(raw, 'the address of Home Assistant');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    const isPublicHost = !isRestrictedHost(host) || isCloudMetadataHost(host);
    if (isIpLiteral && isPublicHost) throw new Error(httpsNeeded(host));
  }
  return safe;
}

function validateHaToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error(NO_TOKEN_IN_IT);
  }
  return trimmed;
}

function validateResolvedHaToken(raw: string): string {
  const trimmed = validateHaToken(raw);
  if (UNRESOLVED_TOKEN_REF_RE.test(trimmed)) {
    throw new Error(cantBeRead('HOME_ASSISTANT_TOKEN'));
  }
  return trimmed;
}

function assertSafeHaSlug(val: string, label: string): string {
  if (!/^[a-z0-9_]+$/.test(val)) {
    throw new Error(`Invalid Home Assistant ${label}: "${val}"`);
  }
  return val;
}

function assertSafeHaEntityId(val: string): string {
  if (!/^[a-z0-9_]+\.[a-z0-9_]+$/.test(val)) {
    throw new Error(`Invalid Home Assistant entity_id: "${val}"`);
  }
  return val;
}

/** An action with everything it is given: what the user approves on a card is exactly this. */
function actionLine({ domain = '', service = '', data = {} }: { readonly domain?: string; readonly service?: string; readonly data?: Record<string, unknown> }): string {
  const given = Object.entries(data).map(([name, value]) => {
    if (name === 'entity_id') return [value].flat().join(', ');
    // With spaces, so that a card can break its lines.
    return `${name} ${typeof value === 'string' ? value : JSON.stringify(value, null, 1).replace(/\n\s*/g, ' ')}`;
  });
  return shortTitle(`Home Assistant ${domain}.${service}${given.length > 0 ? `: ${given.join(', ')}` : ''}`, MAX_ACTION_CHARS);
}

/** Where the user can still run an action that a level started without asking them. */
const WHERE_TO_CONFIRM = 'They can run it themselves: in the web app under Personal, Home Assistant, Something Else, or in the terminal app under Home Assistant in the menu, Run another action.';
const protectsHome = (action: string): string =>
  `"${action}" of Home Assistant can open, unlock or switch off something that protects the home, directly or through what it starts. It only runs once the user confirms it. ${WHERE_TO_CONFIRM}`;

/** Why Home Assistant refused a request, in its own words where it gives some. */
async function refusalOf(resp: Response): Promise<Error> {
  const said = readableErrorBody((await readBoundedTextStream(resp, MAX_HA_REASON_BYTES)).text);
  return new Error(resp.status === 401
    ? 'Home Assistant does not accept the access token. Enter a new one.'
    : `Home Assistant answered HTTP ${resp.status}${said ? `: ${said}` : ''}`);
}

/** Home Assistant has a page for every address below that of a dashboard, so it answers there with a web page instead of refusing. */
async function assertIsNoPage(resp: Response, { origin, pathname }: URL): Promise<void> {
  const isPage = resp.ok && /^text\/html\b/i.test(resp.headers.get('content-type') ?? '');
  const isBelowPage = pathname !== '/' && (isPage || resp.status === 405);
  if (!isPage && !isBelowPage) return;
  await resp.body?.cancel().catch(() => {});
  throw new Error(isBelowPage
    ? `The address of Home Assistant leads to one of its pages. Enter ${origin} instead.`
    : `A web page answered at ${origin}, not Home Assistant. Check the address.`);
}

/** What the rooms template gives: each room's name with the entity_ids in it. */
const roomListSchema = z.array(z.tuple([z.string(), z.array(z.string())]));

/** All of it, however long it is: a home with many devices has megabytes of states and actions. */
const answerIn = (resp: Response): Promise<string> => readFittingText(resp, 'The answer of Home Assistant');

async function readAnswer(resp: Response, mayBeEmpty = false): Promise<unknown> {
  return (mayBeEmpty ? jsonOfAnswer : jsonOfNeededAnswer)(await answerIn(resp), 'Home Assistant');
}

function roomsIn(answer: string): z.infer<typeof roomListSchema> {
  try {
    return roomListSchema.parse(JSON.parse(answer));
  } catch {
    throw new Error('Home Assistant answered with something else than a list of rooms');
  }
}

function isHomeAssistantState(value: unknown): value is HomeAssistantEntityState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (typeof rec['entity_id'] !== 'string' || typeof rec['state'] !== 'string') return false;
  if (rec['attributes'] !== undefined && (typeof rec['attributes'] !== 'object' || rec['attributes'] === null || Array.isArray(rec['attributes']))) {
    return false;
  }
  return true;
}

export class HomeAssistantClient {
  private baseUrl?: string | undefined;
  private token?: string | undefined;
  private configTableReady = false;
  private disposed = false;
  private generation = 0;
  private fallbackIsKnownSession?: ((sessionId: string) => boolean) | undefined;
  private readonly inFlightControllers = new Set<AbortController>();

  setFallbackSessionVerifier(fn?: (sessionId: string) => boolean): void {
    this.fallbackIsKnownSession = fn;
  }

  constructor(
    private readonly fetchImpl: HaFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly options?: HomeAssistantClientOptions,
  ) {}

  private ensureConfigTable(): Database | undefined {
    const db = this.options?.db;
    if (!db) return undefined;
    if (!this.configTableReady) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mod_homeassistant_config (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          base_url TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      this.configTableReady = true;
    }
    return db;
  }

  hasSessionsTable(): boolean {
    const db = this.options?.db;
    if (!db) return false;
    try {
      const row = db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  isKnownSessionInDb(sessionId: string): boolean {
    const db = this.options?.db;
    if (!db) return false;
    try {
      const row = db.query<{ status: string }, [string]>(
        'SELECT status FROM sessions WHERE id = ?',
      ).get(sessionId);
      return row !== null && row.status !== 'closed';
    } catch {
      return false;
    }
  }

  private isAllowedRecordSession(sessionId: string): boolean {
    const verifier = this.options?.isKnownSession ?? this.fallbackIsKnownSession;
    if (verifier) {
      return Boolean(verifier(sessionId));
    }
    if (this.hasSessionsTable()) {
      return this.isKnownSessionInDb(sessionId);
    }
    return true;
  }

  private recordStateRead(sessionId: string | undefined, origin: string, states: readonly HomeAssistantEntityState[]): void {
    if (!sessionId || states.length === 0) return;
    if (!this.isAllowedRecordSession(sessionId)) return;
    this.options?.exposure?.record(sessionId, 'homeassistant', origin);
    const summary = states
      .map((s) => `${s.entity_id}=${s.state}${s.attributes ? ` ${JSON.stringify(s.attributes)}` : ''}`)
      .join('\n');
    this.options?.taintLedger?.recordRead(sessionId, 'homeassistant', origin, summary);
  }

  private recordResponseRead(sessionId: string | undefined, origin: string, answer: unknown): void {
    if (!sessionId || answer === null || answer === undefined) return;
    if (!this.isAllowedRecordSession(sessionId)) return;
    if (Array.isArray(answer) && answer.length === 0) return;
    if (typeof answer === 'string' && answer.trim().length === 0) return;
    if (typeof answer === 'object' && !Array.isArray(answer) && Object.keys(answer).length === 0) return;
    const serialized = JSON.stringify(answer);
    if (typeof serialized !== 'string' || serialized.length === 0) return;
    this.options?.exposure?.record(sessionId, 'homeassistant', origin);
    this.options?.taintLedger?.recordRead(sessionId, 'homeassistant', origin, serialized);
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
  }

  private assertRequestActive(signal: AbortSignal, gen: number): void {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    if (gen !== this.generation || signal.aborted) {
      throw new Error('Home Assistant request aborted');
    }
  }

  private isServiceExplicitlyAllowed(domain: string, service: string): boolean {
    const allowed = this.options?.allowedDangerousServices;
    if (!allowed || allowed.length === 0) return false;
    const key = `${domain}.${service}`;
    return allowed.includes(key) || allowed.includes(`${domain}.*`);
  }

  /** Whether an action can open, unlock or switch off something that protects the home. It only runs once the user has confirmed it. */
  needsUser(domain: string, service: string, data: Record<string, unknown>): boolean {
    const key = `${domain}.${service}`;
    return !this.isServiceExplicitlyAllowed(domain, service) && (
      PHYSICAL_SECURITY_HA_SERVICES.has(key)
      || PHYSICAL_SECURITY_HA_FULL_DOMAINS.has(domain)
      || INDIRECT_HA_ENTITY_DOMAINS.has(domain)
      || (GENERIC_ACTUATION_HA_SERVICES.has(key) && targetsPhysicalSecurityEntity(data))
      || (canUnprotect(domain, service, data)
        && (UNLOCKING_ACTION_RE.test(service) || inspectServiceTargets(data).entityIds.some(isPhysicalSecurityEntity)))
    );
  }

  /**
   * The same for an action of an integration on a device, a room or the like, when Home Assistant has to say what is there.
   * It only tells an administrator; without that, the name of the action decides alone.
   */
  private async assertHarmlessThere(domain: string, service: string, data: Record<string, unknown>): Promise<void> {
    if (!canUnprotect(domain, service, data) || this.isServiceExplicitlyAllowed(domain, service)) return;
    const wide = wideTargetsOf(domain, data);
    if (!wide) return;
    const entities = await this.fillIn(ENTITIES_TEMPLATE, wide).then((answer) => z.array(z.string()).parse(JSON.parse(answer))).catch(() => []);
    const protecting = entities.filter(isPhysicalSecurityEntity);
    if (protecting.length > 0) {
      throw new Error(`${protectsHome(`${domain}.${service}`)} There it would reach ${protecting.slice(0, AGENT_DEVICE_ROWS).join(', ')}. Name what you mean with entity_id.`);
    }
  }

  private assertServicePermitted(
    domain: string,
    service: string,
    data: Record<string, unknown>,
    ownerConfirmedPhysicalSecurity?: boolean,
  ): void {
    const key = `${domain}.${service}`;
    if (this.isServiceExplicitlyAllowed(domain, service)) return;
    if (
      BLOCKED_HA_RCE_DOMAINS.has(domain)
      || BLOCKED_HA_LIFECYCLE_SERVICES.has(key)
      || ((domain === 'homeassistant' || INDIRECT_HA_ENTITY_DOMAINS.has(domain)) && (service === 'reload' || service.startsWith('reload_')))
    ) {
      throw new Error(
        `GoodVibes doesn't use "${key}" of Home Assistant: actions that run programs on its computer, change its backups, or reload, stop or restart it are blocked.`,
      );
    }
    if (ownerConfirmedPhysicalSecurity !== true && this.needsUser(domain, service, data)) throw new Error(protectsHome(key));
  }

  private assertEventPermitted(eventType: string): void {
    const allowed = this.options?.allowedReservedEvents;
    if (allowed?.includes(eventType)) return;
    if (RESERVED_HA_CORE_EVENTS.has(eventType) || eventType.startsWith('homeassistant_')) {
      throw new Error(
        `"${eventType}" is an event that only Home Assistant itself may send.`,
      );
    }
  }

  /** Says before an address is saved that it leads to the internet without encryption, when its name can be looked up now. */
  async checkAddress(baseUrl: string): Promise<void> {
    const host = await openlyOnInternet(validateHaBaseUrl(baseUrl), 'the address of Home Assistant', this.dnsLookupFn);
    if (host !== undefined) throw new Error(httpsNeeded(host));
  }

  /** What is not given stays as it is. */
  configure(baseUrl: string | undefined, token?: string): void {
    this.assertNotDisposed();
    const validUrl = baseUrl === undefined ? undefined : validateHaBaseUrl(baseUrl);
    const validToken = token === undefined ? undefined : validateHaToken(token);
    // Never accept secret reference URIs (secret://, goodvibes://, op://, env:, file:, etc.)
    // in ha.configure, which takes the token itself.
    if (validToken !== undefined && UNRESOLVED_TOKEN_REF_RE.test(validToken)) {
      throw new Error('Enter the token itself, not where it is kept.');
    }
    const secrets = this.options?.secretStore;
    const db = this.ensureConfigTable();
    const at = Date.now();
    const save = (): void => {
      if (validUrl !== undefined) {
        db?.query(
          `INSERT INTO mod_homeassistant_config (id, base_url, updated_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET base_url = excluded.base_url, updated_at = excluded.updated_at`,
        ).run(validUrl, at);
      }
      secrets?.setAll({
        ...(validToken === undefined ? {} : { HOME_ASSISTANT_TOKEN: validToken }),
        ...(validUrl === undefined ? {} : { [SAVED_ADDRESS]: addressToSave(validUrl, at) }),
      });
    };
    if (db) db.transaction(save)();
    else save();
    this.baseUrl = secrets ? undefined : validUrl ?? this.baseUrl;
    this.token = secrets ? undefined : validToken ?? this.token;
  }

  /** `raw`: what stands under the name `key`. */
  private async resolveExternalRefAsync(raw: string | undefined, key: string): Promise<string | undefined> {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    const unresolvedRe = isAddress(key) ? UNRESOLVED_URL_REF_RE : UNRESOLVED_TOKEN_REF_RE;
    // Never dereference internal vault URIs (secret://, goodvibes://) or env:/file: references.
    if (DISALLOWED_INTERNAL_HA_REF_RE.test(trimmed)) throw this.notRead(key);
    if (ALLOWED_OP_HA_REF_RE.test(trimmed)) {
      const resolver = this.options?.secretResolverAsync ?? this.options?.vaultSecretResolverAsync;
      const resolved = (await resolver?.(trimmed).catch(() => undefined))?.trim();
      if (!resolved || unresolvedRe.test(resolved)) throw this.notRead(key);
      return resolved;
    }
    if (unresolvedRe.test(trimmed)) throw this.notRead(key);
    return trimmed;
  }

  private notRead(key: string): Error {
    return new Error(whyNotRead(key, this.options?.outsideKey?.(key)));
  }

  private async lookupVaultAsync(key: string): Promise<string | undefined> {
    if (this.options?.vaultSecretResolverAsync) {
      const raw = (await this.options.vaultSecretResolverAsync(key))?.trim();
      if (raw) return this.resolveExternalRefAsync(raw, key);
    }
    if (this.options?.secretStore?.getAsync) {
      const raw = (await this.options.secretStore.getAsync(key))?.trim();
      if (raw) return this.resolveExternalRefAsync(raw, key);
    }
    const rawSync = this.options?.secretStore?.get(key)?.trim();
    if (rawSync) return this.resolveExternalRefAsync(rawSync, key);
    if (this.options?.secretStore?.has?.(key)) throw this.notRead(key);
    return undefined;
  }

  private async lookupEnvAsync(key: string): Promise<string | undefined> {
    return this.resolveExternalRefAsync(this.env[key], key);
  }

  private async getConfigAsync(): Promise<{ baseUrl: string; token: string }> {
    const own = this.token === undefined ? undefined : await this.resolveExternalRefAsync(this.token, 'HOME_ASSISTANT_TOKEN');
    const { secretResolverAsync, vaultSecretResolverAsync } = this.options ?? {};
    const { address, token } = await homeAssistantSignIn({
      address: this.baseUrl ?? savedAddress(this.options?.db, this.options?.secretStore?.get(SAVED_ADDRESS)),
      readSaved: async (name) => (own !== undefined && !isAddress(name) ? own : this.lookupVaultAsync(name)),
      readEither: vaultSecretResolverAsync || !secretResolverAsync
        ? undefined
        : async (name) => this.resolveExternalRefAsync(await secretResolverAsync(name), name),
      readEnv: (name) => this.lookupEnvAsync(name),
    });
    if (!address || !token) throw new NotConfiguredError();
    return {
      baseUrl: this.baseUrl ?? validateHaBaseUrl(address),
      token: validateResolvedHaToken(token),
    };
  }

  private async resolveDestination(baseUrl: string, signal: AbortSignal): Promise<ResolvedDestination> {
    if (this.fetchImpl === fetch || this.dnsLookupFn) {
      return resolveSafeServiceDestination(baseUrl, 'the address of Home Assistant', {
        ...(this.dnsLookupFn ? { dnsLookupFn: this.dnsLookupFn } : {}),
        signal,
      });
    }
    return { url: new URL(baseUrl), addresses: [] };
  }

  private async withRequestSignal<T>(fn: (signal: AbortSignal, gen: number) => Promise<T>): Promise<T> {
    this.assertNotDisposed();
    const gen = this.generation;
    const ac = new AbortController();
    this.inFlightControllers.add(ac);
    try {
      return await fn(ac.signal, gen);
    } finally {
      this.inFlightControllers.delete(ac);
    }
  }

  private async haRequest(
    baseUrl: string,
    path: string,
    init: {
      readonly method?: 'GET' | 'POST' | undefined;
      readonly headers: Record<string, string>;
      readonly body?: string | undefined;
      /** Makes the request, for one that may stay without an answer for longer than a minute. */
      readonly send?: ((request: (signal: AbortSignal) => Promise<Response>) => Promise<Response>) | undefined;
    },
    signal: AbortSignal,
    gen: number,
  ): Promise<Response> {
    const send = init.send ?? ((request) => requestUntilSilent('Home Assistant', request, signal));
    this.assertRequestActive(signal, gen);
    const dest = await this.resolveDestination(baseUrl, signal);
    this.assertRequestActive(signal, gen);
    if (dest.url.protocol === 'http:' && !isAtHome(dest)) throw new Error(httpsNeeded(dest.url.hostname));
    const safeBaseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
    const targetUrl = new URL(`${safeBaseUrl}${path}`);
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      const resp = await send((within) => pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
        method: init.method ?? 'GET',
        headers: init.headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: within,
        isOpenEnded: init.send !== undefined,
      }));
      this.assertRequestActive(signal, gen);
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        const location = resp.headers.get('location');
        const to = location ? URL.parse(location, targetUrl.href) : null;
        throw new Error(`The address of Home Assistant leads on to ${to ? firstChars(to.origin + to.pathname, MAX_ADDRESS_CHARS) : 'another one'} (HTTP ${resp.status}). It is not followed, for the access token would go there too. Enter the address it has now.`);
      }
      await assertIsNoPage(resp, dest.url);
      return resp;
    }
    const resp = await send((within) => this.fetchImpl(targetUrl.toString(), {
      ...(init.method ? { method: init.method } : {}),
      redirect: 'error',
      headers: init.headers,
      signal: within,
      ...(init.body !== undefined ? { body: init.body } : {}),
    }));
    this.assertRequestActive(signal, gen);
    await assertIsNoPage(resp, dest.url);
    return resp;
  }

  async listStates(sessionId?: string): Promise<HomeAssistantEntityState[]> {
    this.assertNotDisposed();
    return this.withRequestSignal(async (signal, gen) => {
      const { baseUrl, token } = await this.getConfigAsync();
      this.assertRequestActive(signal, gen);
      try {
        const resp = await this.haRequest(baseUrl, '/api/states', {
          headers: { authorization: `Bearer ${token}` },
        }, signal, gen);
        if (!resp.ok) {
          throw await refusalOf(resp);
        }
        const json = await readAnswer(resp);
        this.assertRequestActive(signal, gen);
        const states = Array.isArray(json) ? json.filter(isHomeAssistantState) : [];
        this.recordStateRead(sessionId, 'states', states);
        return states;
      } catch (err) {
        throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [token]));
      }
    });
  }

  /** The room each entity is in, by entity_id. Reading them takes an administrator's token; the error says why it failed. */
  async listRooms(sessionId?: string): Promise<ReadonlyMap<string, string>> {
    const rooms = roomsIn(await this.fillIn(ROOMS_TEMPLATE));
    this.recordResponseRead(sessionId, 'rooms', rooms);
    return new Map(rooms.flatMap(([room, ids]) => ids.map((id) => [id, room] as const)));
  }

  private fillIn(template: string, variables?: Record<string, unknown>): Promise<string> {
    return this.withRequestSignal(async (signal, gen) => {
      const { baseUrl, token } = await this.getConfigAsync();
      this.assertRequestActive(signal, gen);
      try {
        const resp = await this.haRequest(baseUrl, '/api/template', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ template, ...(variables ? { variables } : {}) }),
        }, signal, gen);
        if (resp.status === 401 || resp.status === 403) {
          await resp.body?.cancel().catch(() => {});
          throw new Error('reading them takes an access token of a Home Assistant administrator');
        }
        if (!resp.ok) {
          throw await refusalOf(resp);
        }
        const answer = await answerIn(resp);
        this.assertRequestActive(signal, gen);
        return answer;
      } catch (err) {
        throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [token]));
      }
    });
  }

  async getState(entityId: string, sessionId?: string): Promise<HomeAssistantEntityState | null> {
    this.assertNotDisposed();
    return this.withRequestSignal(async (signal, gen) => {
      const { baseUrl, token } = await this.getConfigAsync();
      this.assertRequestActive(signal, gen);
      const safeEntityId = assertSafeHaEntityId(entityId);
      try {
        const resp = await this.haRequest(baseUrl, `/api/states/${safeEntityId}`, {
          headers: { authorization: `Bearer ${token}` },
        }, signal, gen);
        if (resp.status === 404) {
          await resp.body?.cancel().catch(() => {});
          return null;
        }
        if (!resp.ok) {
          throw await refusalOf(resp);
        }
        const json = await readAnswer(resp);
        this.assertRequestActive(signal, gen);
        const state = isHomeAssistantState(json) ? json : null;
        if (state) this.recordStateRead(sessionId, safeEntityId, [state]);
        return state;
      } catch (err) {
        throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [token]));
      }
    });
  }

  async listServices(sessionId?: string): Promise<unknown[]> {
    this.assertNotDisposed();
    return this.withRequestSignal(async (signal, gen) => {
      const { baseUrl, token } = await this.getConfigAsync();
      this.assertRequestActive(signal, gen);
      try {
        const resp = await this.haRequest(baseUrl, '/api/services', {
          headers: { authorization: `Bearer ${token}` },
        }, signal, gen);
        if (!resp.ok) {
          throw await refusalOf(resp);
        }
        const json = await readAnswer(resp);
        this.assertRequestActive(signal, gen);
        const services = Array.isArray(json) ? json : [];
        this.recordResponseRead(sessionId, 'services', services);
        return services;
      } catch (err) {
        throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [token]));
      }
    });
  }

  async callService(
    domain: string,
    service: string,
    data: Record<string, unknown> = {},
    options?: ActionWait & {
      readonly returnResponse?: boolean | undefined;
      readonly sessionId?: string | undefined;
      readonly ownerConfirmedPhysicalSecurity?: boolean | undefined;
    },
    sessionId?: string,
  ): Promise<unknown> {
    this.assertNotDisposed();
    const d = assertSafeHaSlug(domain, 'domain');
    const s = assertSafeHaSlug(service, 'service');
    this.assertServicePermitted(d, s, data, options?.ownerConfirmedPhysicalSecurity);
    if (options?.ownerConfirmedPhysicalSecurity !== true) await this.assertHarmlessThere(d, s, data);
    const answer = await this.act(`${d}.${s}`, `/api/services/${d}/${s}${options?.returnResponse ? '?return_response' : ''}`, data, options);
    this.recordResponseRead(sessionId ?? options?.sessionId, `${d}.${s}`, answer);
    return answer;
  }

  async fireEvent(eventType: string, eventData: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    this.assertNotDisposed();
    const safeEventType = assertSafeHaSlug(eventType, 'event type');
    this.assertEventPermitted(safeEventType);
    const answer = await this.act(`The event ${safeEventType}`, `/api/events/${safeEventType}`, eventData);
    this.recordResponseRead(sessionId, `event:${safeEventType}`, answer);
    return answer;
  }

  /**
   * Has Home Assistant do something. It answers only when that is over, for a script with pauses as late as those make
   * it, and goes on with it when nobody listens any more. So the answer is waited for as long as Home Assistant is there,
   * which it is asked once a minute.
   */
  private act(name: string, path: string, data: Record<string, unknown>, { signal: stop, onWaiting }: ActionWait = {}): Promise<unknown> {
    return this.withRequestSignal(async (disposed, gen) => {
      const { baseUrl, token } = await this.getConfigAsync();
      const headers = { authorization: `Bearer ${token}` };
      const over = new AbortController();
      const signal = AbortSignal.any([disposed, over.signal, ...(stop ? [stop] : [])]);
      const since = Date.now();
      const shown = setTimeout(() => onWaiting?.(since), SHOWN_AFTER_MS);
      let look: ReturnType<typeof setTimeout> | undefined;
      let wasThere = false;
      const lookLater = (): void => {
        look = setTimeout(() => {
          this.haRequest(baseUrl, '/api/', { headers }, signal, gen).then(async (resp) => {
            await resp.body?.cancel().catch(() => {});
            if (IN_BETWEEN_STATUS.has(resp.status)) throw new Error(`Home Assistant cannot be reached (HTTP ${resp.status})`);
            wasThere = true;
            lookLater();
          }).catch((err: unknown) => over.abort(err));
        }, SILENCE_MS);
      };
      const openEnd = (why: string, isStarted: boolean): Error => {
        if (stop?.aborted) return new StoppedError(`Stopped waiting. ${name} was started and goes on in Home Assistant.`);
        return new OpenEndError(`${isStarted ? `${name} was started, but its end is not known` : `It is not known whether ${name} was started`}: ${why.replace(/\.$/, '')}.`);
      };
      try {
        const resp = await this.haRequest(baseUrl, path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(data),
          send: async (request) => {
            lookLater();
            try {
              return await request(signal);
            } catch (err) {
              throw wasNeverSent(err) ? err : openEnd(messageOf(err), wasThere || wasConnectionLost(err));
            }
          },
        }, signal, gen);
        if (!resp.ok) {
          if (resp.status === 401) throw await refusalOf(resp);
          const said = readableErrorBody((await readBoundedTextStream(resp, MAX_HA_REASON_BYTES)).text);
          const why = `HTTP ${resp.status}${said ? `: ${said}` : ''}`;
          if (IN_BETWEEN_STATUS.has(resp.status)) throw openEnd(why, wasThere || resp.status === 504 || resp.status === 524);
          throw new Error(`${name} failed in Home Assistant: ${why}`);
        }
        try {
          return await readAnswer(resp, true);
        } catch (err) {
          // Home Assistant never answers an action with one
          if (err instanceof UnreadableAnswerError && err.isPage) throw openEnd(err.what, false);
          throw new OpenEndError(err instanceof UnreadableAnswerError
            ? `${name} is done, but ${err.what}`
            : `${name} is done, but what Home Assistant answered could not be read: ${messageOf(err).replace(/\.$/, '')}.`);
        }
      } catch (err) {
        if (err instanceof StoppedError) throw err;
        const text = redactKnownValues(messageOf(err), [token]);
        throw err instanceof OpenEndError ? new OpenEndError(text) : new Error(text);
      } finally {
        clearTimeout(shown);
        clearTimeout(look);
        over.abort();
      }
    });
  }

  clear(): void {
    this.generation += 1;
    for (const ac of [...this.inFlightControllers]) {
      try { ac.abort(new Error(SWITCHED_OFF)); } catch { /* ignore */ }
    }
    this.inFlightControllers.clear();
    this.baseUrl = undefined;
    this.token = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}

function countsByName(names: Iterable<string>): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name} ${count}`).join(', ');
}

/** One page of the entities that fit the search, with what the agent needs to find the others. */
function describeDevicesForAgent(
  states: readonly HomeAssistantEntityState[],
  { rooms, problem }: { readonly rooms?: ReadonlyMap<string, string> | undefined; readonly problem?: string | undefined },
  ask: { readonly search?: string | undefined; readonly offset?: number | undefined },
): { readonly output: string; readonly detail: string } {
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const terms = foldedSearchTerms(ask.search ?? '');
  const found = terms.length === 0 ? states : states.filter((s) => holdsEveryTerm(
    foldSearchText([s.entity_id, text(s.attributes?.['friendly_name']), rooms?.get(s.entity_id) ?? '', text(s.attributes?.['device_class'])].join('\n')),
    terms,
  ));
  const offset = ask.offset ?? 0;
  const page = found.slice(offset, offset + AGENT_DEVICE_ROWS);
  const lines: string[] = [];
  if (terms.length > 0) lines.push(`${found.length} of ${states.length} entities match the search.`);
  if (states.length > 0 && (terms.length === 0 || found.length === 0)) {
    lines.push(`${states.length} entities by kind: ${countsByName(states.map((s) => s.entity_id.split('.')[0] ?? ''))}.`);
    if (rooms) {
      lines.push(rooms.size > 0
        ? `By room: ${countsByName(states.map((s) => rooms.get(s.entity_id) ?? 'no room'))}.`
        : 'No entity is assigned to a room.');
    }
  }
  if (problem) lines.push(`Rooms could not be read: ${problem.replace(/\.$/, '')}.`);
  if (page.length < found.length) {
    lines.push(page.length === 0
      ? `Offset ${offset} is behind the last of ${found.length}.`
      : `Listed here: ${offset + 1} to ${offset + page.length} of ${found.length}.${offset + page.length < found.length ? ` More with offset ${offset + page.length}, or with a search.` : ''}`);
  }
  for (const s of page) {
    const about = [text(s.attributes?.['friendly_name']), rooms?.get(s.entity_id) ?? ''].filter(Boolean).join(', ');
    lines.push(`- ${s.entity_id}${about ? ` (${about})` : ''}: ${s.state}`);
  }
  return {
    output: states.length === 0 ? '(no entities)' : lines.join('\n'),
    detail: terms.length > 0 ? `${found.length} of ${states.length} entities` : `${states.length} entities`,
  };
}

/** What an action changed, and what it answered when that was asked for. */
function describeAnswerForAgent(name: string, answer: unknown): string {
  const { changed_states: changed = answer, service_response: response } = (Array.isArray(answer) ? {} : answer ?? {}) as { changed_states?: unknown; service_response?: unknown };
  const states = Array.isArray(changed) ? changed.filter(isHomeAssistantState) : [];
  return [
    `${name} is done.${states.length > 0 ? ' It changed:' : ''}`,
    ...states.map((s) => `- ${s.entity_id}: ${s.state}`),
    ...(response !== undefined ? [JSON.stringify(response)] : Array.isArray(changed) ? [] : [JSON.stringify(answer)]),
  ].join('\n');
}

export function createHomeAssistantModule(
  clientOrFactory: HomeAssistantClient | (() => HomeAssistantClient) = () => new HomeAssistantClient(),
  options?: {
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  },
): GoodVibesModule {
  let client: HomeAssistantClient | null = typeof clientOrFactory === 'function' ? null : clientOrFactory;
  let disposed = true;
  let generation = 0;
  const getClient = (expectedGen?: number): HomeAssistantClient => {
    if (disposed || (expectedGen !== undefined && expectedGen !== generation)) {
      throw new Error(SWITCHED_OFF);
    }
    if (!client) client = typeof clientOrFactory === 'function' ? clientOrFactory() : clientOrFactory;
    client.setFallbackSessionVerifier(options?.isKnownSession);
    return client;
  };
  return defineModule({
    manifest: {
      id: 'mod-homeassistant',
      name: 'Home Assistant',
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Inspect smart-home entity states and call Home Assistant services',
      capabilities: ['ha.configure', 'ha.states', 'ha.rooms', 'ha.getState', 'ha.listServices', 'ha.callService', 'ha.fireEvent'],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables(['mod_homeassistant_config']);
      disposed = false;
      generation += 1;
      const gen = generation;
      getClient(gen);
      const activeClient = (): HomeAssistantClient => getClient(gen);
      const YOUR_HOME = 'your Home Assistant';
      const chats = chatsOf({
        ...options,
        isKnownSession: options?.isKnownSession ?? ((id) => !activeClient().hasSessionsTable() || activeClient().isKnownSessionInDb(id)),
      }, YOUR_HOME);
      ctx.registerRpc({
        method: 'ha.configure',
        riskClass: 'admin',
        description: 'Configure Home Assistant base URL and long-lived access token. The one that is left out stays as it is saved',
        inputSchema: z.object({
          baseUrl: z.string().url().max(2048).optional(),
          token: z.string().trim().min(1).max(4096).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          if (p.baseUrl !== undefined) await activeClient().checkAddress(p.baseUrl);
          activeClient().configure(p.baseUrl, p.token);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'ha.states',
        riskClass: 'admin',
        description: 'List Home Assistant entity states, and tell whether its address and token were entered at all',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const sid = chats.ofCall(p?.sessionId);
          try {
            return { states: await activeClient().listStates(sid), isConfigured: true };
          } catch (err) {
            if (err instanceof NotConfiguredError) return { states: [], isConfigured: false };
            throw err;
          }
        },
      });
      ctx.registerRpc({
        method: 'ha.rooms',
        riskClass: 'admin',
        description: 'Tell which room each Home Assistant entity is in, which takes the token of an administrator there',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const sid = chats.ofCall(p?.sessionId);
          return { rooms: Object.fromEntries(await activeClient().listRooms(sid)) };
        },
      });
      ctx.registerRpc({
        method: 'ha.getState',
        riskClass: 'admin',
        description: 'Fetch a single Home Assistant entity state by entity_id',
        inputSchema: z.object({ entityId: z.string().min(1).max(128), sessionId: z.string().trim().min(1).max(256).optional() }),
        handler: async (p) => {
          const sid = chats.ofCall(p.sessionId);
          return { state: await activeClient().getState(p.entityId, sid) };
        },
      });
      ctx.registerRpc({
        method: 'ha.listServices',
        riskClass: 'admin',
        description: 'List available Home Assistant domains and services',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const sid = chats.ofCall(p?.sessionId);
          return { services: await activeClient().listServices(sid) };
        },
      });
      ctx.registerRpc({
        method: 'ha.callService',
        riskClass: 'admin',
        description: 'Invoke a Home Assistant domain service',
        inputSchema: z.object({
          domain: z.string().min(1).max(64),
          service: z.string().min(1).max(64),
          data: z.record(z.string(), z.unknown()).optional(),
          returnResponse: z.boolean().optional(),
          ownerConfirmedPhysicalSecurity: z.boolean().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          return {
            result: await activeClient().callService(
              p.domain,
              p.service,
              p.data ?? {},
              {
                returnResponse: p.returnResponse,
                ownerConfirmedPhysicalSecurity: p.ownerConfirmedPhysicalSecurity,
                signal: call?.signal,
              },
              sid,
            ),
          };
        },
      });
      ctx.registerRpc({
        method: 'ha.fireEvent',
        riskClass: 'admin',
        description: 'Fire a custom Home Assistant event',
        inputSchema: z.object({
          eventType: z.string().min(1).max(128),
          eventData: z.record(z.string(), z.unknown()).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = chats.ofCall(p.sessionId);
          return { result: await activeClient().fireEvent(p.eventType, p.eventData ?? {}, sid) };
        },
      });
      ctx.registerTool?.({
        name: 'ha_list_states',
        isRepeatable: true,
        description: `List Home Assistant entities with name, room and state, ${AGENT_DEVICE_ROWS} at a time. Without a search it also tells how many there are of each kind and in each room.`,
        riskClass: 'network',
        inputSchema: z.object({
          search: z.string().max(256).optional().describe('Words from the name, room, kind or entity_id, such as "kitchen light". Every word has to occur.'),
          offset: z.number().int().nonnegative().optional().describe('How many entities to skip, to read on after the ones already listed.'),
        }),
        activityLabel: () => 'Reading Home Assistant states',
        execute: async (i, toolCtx) => {
          const active = activeClient();
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId?.trim() ?? '')) {
            return { output: ledFromChannel(YOUR_HOME), isError: true };
          }
          const [states, rooms] = await Promise.all([
            active.listStates(toolCtx.sessionId),
            active.listRooms(toolCtx.sessionId).then(
              (byEntity) => ({ rooms: byEntity }),
              (err: unknown) => ({ problem: err instanceof Error ? err.message : String(err) }),
            ),
          ]);
          return describeDevicesForAgent(states, rooms, i as { search?: string; offset?: number });
        },
      });
      ctx.registerTool?.({
        name: 'ha_call_service',
        description: 'Run an action of Home Assistant, such as light.turn_on. Most run as the autonomy level of the user has it. What can open, unlock or switch off something that protects the home only runs once the user approved exactly that on a card: locks, alarms, covers, garage doors, valves, sirens and cameras, also through scenes, scripts, automations and groups.',
        riskClass: 'admin',
        inputSchema: z.object({
          domain: z.string().min(1).max(64),
          service: z.string().min(1).max(64),
          data: z.record(z.string(), z.unknown()).optional(),
          returnResponse: z.boolean().optional(),
        }),
        activityLabel: (i) => actionLine(i as Parameters<typeof actionLine>[0]),
        needsUser: ({ domain, service, data = {} }) => typeof domain === 'string' && typeof service === 'string'
          && typeof data === 'object' && data !== null && activeClient().needsUser(domain, service, { ...data }),
        execute: async (i, toolCtx) => {
          const active = activeClient();
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId?.trim() ?? '')) {
            return { output: ledFromChannel(YOUR_HOME), isError: true };
          }
          const p = i as { domain: string; service: string; data?: Record<string, unknown>; returnResponse?: boolean };
          const name = `${p.domain}.${p.service}`;
          try {
            const answer = await active.callService(p.domain, p.service, p.data ?? {}, {
              returnResponse: p.returnResponse,
              // Only the user can confirm what opens or unlocks something, never the agent or the level.
              ownerConfirmedPhysicalSecurity: toolCtx.confirmedByUser,
              signal: toolCtx.signal,
              onWaiting: (since) => toolCtx.onProgress?.('Waiting until Home Assistant is done', since),
            }, toolCtx.sessionId);
            return { output: describeAnswerForAgent(name, answer), detail: name };
          } catch (err) {
            if (!(err instanceof OpenEndError || err instanceof StoppedError)) throw err;
            return { output: `${err.message} Look at the states with ha_list_states before you do it again.`, detail: name };
          }
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      if (typeof clientOrFactory === 'function') {
        client?.dispose();
        client = null;
      } else {
        client?.clear();
      }
    },
  });
}
