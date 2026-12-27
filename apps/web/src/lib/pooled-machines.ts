/**
 * The machines this browser knows, each of them once. Two ways can lead to the same one: over a relay, and by the address
 * the page came from. And that address need not be one of GoodVibes at all: the page can lie elsewhere.
 */
import type { EnvironmentPoolRecord } from '@goodvibes/client-runtime';
import { isCalledAfter, ownNames } from '@goodvibes/contracts';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

export const THIS_COMPUTER = 'This computer';
export const ANOTHER_COMPUTER = 'Another computer';
/** The connection to the address the page came from. */
export const PAGE_ADDRESS = 'default';

export interface Machine extends EnvironmentPoolRecord {
  /** Stays the same whichever way to it is up. */
  readonly machineId: string;
  /** What else it was or is called: its connections. */
  readonly connections: readonly string[];
}

const SERVICES_KEY = 'gv_services';

/** What a service tells of itself. One before 4.5.0 tells nothing. */
type Answer = Pick<EnvironmentPoolRecord, 'serviceId' | 'computerName'>;

/** By connection, which service has answered over it. */
let answered: Record<string, Answer> | undefined;

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
function answerIn(said: unknown): Answer {
  const { serviceId, computerName } = Object(said) as Readonly<Record<keyof Answer, unknown>>;
  return { serviceId: textOf(serviceId), computerName: textOf(computerName) };
}

function readAnswered(): Record<string, Answer> {
  try {
    const kept = Object(JSON.parse(safeGetLocalStorage(SERVICES_KEY) ?? '{}')) as object;
    return Object.fromEntries(Object.entries(kept).map(([environmentId, said]) => [environmentId, answerIn(said)]));
  } catch {
    // Something else wrote there
    return {};
  }
}

const answerOf = (environmentId: string): Answer | undefined => (answered ??= readAnswered())[environmentId];

function noteAnswer(environmentId: string, { serviceId, computerName }: Answer): void {
  const known = answerOf(environmentId);
  const now = { serviceId: serviceId ?? known?.serviceId, computerName: computerName ?? known?.computerName };
  if (known && now.serviceId === known.serviceId && now.computerName === known.computerName) return;
  answered = { ...answered, [environmentId]: now };
  safeSetLocalStorage(SERVICES_KEY, JSON.stringify(answered));
}

export function noteAnswers(records: readonly EnvironmentPoolRecord[]): void {
  for (const record of records) if (record.connected) noteAnswer(record.environmentId, record);
}

export const hasAnswered = (environmentId: string): boolean => answerOf(environmentId) !== undefined;

/** Which service a connection leads to, once it was there. */
export const serviceAt = (environmentId: string): string | undefined => answerOf(environmentId)?.serviceId;

/** Of one connection, whose computer has removed this device, or of all of them for a sign-out. */
export function forgetAnswers(environmentId?: string): void {
  answered = environmentId === undefined ? {} : Object.fromEntries(Object.entries(readAnswered()).filter(([id]) => id !== environmentId));
  if (Object.keys(answered).length > 0) safeSetLocalStorage(SERVICES_KEY, JSON.stringify(answered));
  else safeRemoveLocalStorage(SERVICES_KEY);
}

const isRelay = ({ routes }: EnvironmentPoolRecord): boolean => routes[0]?.kind === 'relay';
/** Up to 4.4.0 every computer that is reached over a relay was called that. */
const FORMER_NAME = 'Relay Daemon';

/** What the text of a pairing called the computer. It may be called otherwise by now. */
const isNamedByText = ({ environmentId }: EnvironmentPoolRecord): boolean => environmentId.startsWith('relay:');

/**
 * The name a machine was given, else what it calls itself. That one is asked for because a relay has no name for it. The
 * number stays that it got here beside another one with the name.
 */
function nameOf(all: readonly EnvironmentPoolRecord[]): string | undefined {
  const given = ({ label }: EnvironmentPoolRecord): readonly string[] => (label && label !== ANOTHER_COMPUTER && label !== FORMER_NAME ? [label] : []);
  const relays = all.filter(isRelay);
  const told = relays.length > 0 ? all.flatMap(({ environmentId, computerName = answerOf(environmentId)?.computerName }) => computerName ?? []) : [];
  return [
    ...all.flatMap(given).filter((label) => label === THIS_COMPUTER),
    ...relays.filter((one) => !isNamedByText(one) || told.some((name) => isCalledAfter(name, one.label ?? ''))).flatMap(given),
    ...told,
    ...all.flatMap(given),
  ][0];
}

/** @param isPageOfService the page came from the service itself, as in the desktop app */
export function machinesOf(records: readonly EnvironmentPoolRecord[], activeEnvId: string, isPageOfService: boolean): readonly Machine[] {
  const ways = new Map<string, EnvironmentPoolRecord[]>();
  for (const record of records) {
    const { environmentId } = record;
    const isListed = isPageOfService || environmentId !== PAGE_ADDRESS || environmentId === activeEnvId
      || records.length === 1 || record.connected || hasAnswered(environmentId);
    if (!isListed) continue;
    const machineId = record.serviceId ?? serviceAt(environmentId) ?? environmentId;
    ways.set(machineId, [...ways.get(machineId) ?? [], record]);
  }
  // In this order, so that the numbers of equal names stay where they are
  const ids = [...ways.keys()].sort();
  const names = ownNames(ids.map((machineId) => nameOf(ways.get(machineId)!) ?? ANOTHER_COMPUTER));
  return [...ways].map(([machineId, all]) => {
    const shown = all.find(({ environmentId }) => environmentId === activeEnvId) ?? all.find(({ connected }) => connected)
      // From anywhere
      ?? all.find(isRelay) ?? all[0]!;
    return { ...shown, label: names[ids.indexOf(machineId)]!, machineId, connections: all.map(({ environmentId }) => environmentId) };
  });
}

/** Keeps the list as it was when nothing that is shown of it has changed: every piece of an answer brings a new one. */
export function keptRecords(before: readonly EnvironmentPoolRecord[], now: readonly EnvironmentPoolRecord[]): readonly EnvironmentPoolRecord[] {
  const isSame = before.length === now.length && now.every((record, index) => {
    const { routes, ...rest } = record;
    const old = before[index]!;
    return Object.entries(rest).every(([name, value]) => old[name as keyof typeof rest] === value)
      && Object.keys(old).length === Object.keys(record).length
      && routes.length === old.routes.length && routes.every((route, at) => route === old.routes[at]);
  });
  return isSame ? before : now;
}

/**
 * Asks the address of the page whether it is one of GoodVibes, and which. For a page that opened another connection, so
 * that this address was never connected.
 */
export async function askPageAddress(): Promise<void> {
  if (hasAnswered(PAGE_ADDRESS)) return;
  try {
    const res = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
    });
    const answer: unknown = await res.json();
    if (typeof answer !== 'object' || answer === null || !('ok' in answer) || typeof answer.ok !== 'boolean') return;
    noteAnswer(PAGE_ADDRESS, answerIn('result' in answer ? answer.result : undefined));
  } catch {
    // Nobody is there, or something else is.
  }
}
