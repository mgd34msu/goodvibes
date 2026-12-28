/**
 * The machines this browser knows, each of them once. Two ways can lead to the same one: over a relay, and by the address
 * the page came from. And that address need not be one of GoodVibes at all: the page can lie elsewhere.
 */
import { useSyncExternalStore } from 'react';
import type { EnvironmentPoolRecord } from '@goodvibes/client-runtime';
import { compareNames, isCalledAfter, ownNameBeside, ownNames } from '@goodvibes/contracts';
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
  /** The person can name it here: no other list has a name for it. */
  readonly isNamedHere: boolean;
}

const SERVICES_KEY = 'gv_services';

/** What a service tells of itself. One before 4.5.0 tells nothing. */
interface Answer extends Pick<EnvironmentPoolRecord, 'serviceId' | 'computerName'> {
  /** What its computer is called here when another one had that name already: with a number, which stays. */
  readonly numbered?: string | undefined;
  /** What the person calls it here. */
  readonly given?: string | undefined;
}

/** By connection, which service has answered over it. */
let answered: Record<string, Answer> | undefined;

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
function answerIn(said: unknown): Answer {
  const { serviceId, computerName, numbered, given } = Object(said) as Readonly<Record<keyof Answer, unknown>>;
  return { serviceId: textOf(serviceId), computerName: textOf(computerName), numbered: textOf(numbered), given: textOf(given) };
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

/** Counts up when a computer was named here, or something about one was noted in another window of this browser. */
let changes = 0;
const listeners = new Set<() => void>();
function tellChanged(): void {
  changes += 1;
  for (const listener of listeners) listener();
}

function hearChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const changesNow = (): number => changes;
/** Holds another number whenever the machines may have other names. */
export const useNameChanges = (): number => useSyncExternalStore(hearChanges, changesNow, changesNow);

if (typeof window !== 'undefined') {
  window.addEventListener('storage', ({ key }) => {
    if (key !== SERVICES_KEY) return;
    answered = undefined;
    tellChanged();
  });
}

/** What a computer is called is noted for every connection that leads to it. */
function keepAnswer(environmentId: string, now: Answer): void {
  // Another tab may have noted something since
  const all = Object.entries({ ...answered, ...readAnswered(), [environmentId]: now });
  answered = Object.fromEntries(all.map(([id, one]) => [id, now.serviceId !== undefined && one.serviceId === now.serviceId ? now : one]));
  safeSetLocalStorage(SERVICES_KEY, JSON.stringify(answered));
}

/** False when it has said the same before. */
function noteAnswer(environmentId: string, { serviceId, computerName }: Answer): boolean {
  const known = answerOf(environmentId);
  const service = serviceId ?? known?.serviceId;
  // Another connection can have led to the same one before
  const before = known?.serviceId === service ? known : Object.values(answered ?? {}).find((one) => one.serviceId === service);
  const name = computerName ?? before?.computerName;
  if (known && known === before && name === known.computerName) return false;
  keepAnswer(environmentId, { serviceId: service, computerName: name, numbered: before?.numbered, given: before?.given ?? known?.given });
  return true;
}

export function noteAnswers(records: readonly EnvironmentPoolRecord[]): void {
  for (const record of records) if (record.connected && noteAnswer(record.environmentId, record)) numberName(record.environmentId, records);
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

/** Made with the text of a pairing. That can hold a former name, and doesn't say which computer it is: only its answer does. */
const isOfText = (environmentId: string): boolean => environmentId.startsWith('relay:');

/** The machines of a group are named there, and the hosts of the desktop app in its settings. No computer may be where the page is from. */
const hasNameElsewhere = ({ environmentId, label }: EnvironmentPoolRecord): boolean =>
  label === THIS_COMPUTER || !(environmentId === PAGE_ADDRESS ? hasAnswered(environmentId) : isOfText(environmentId) || environmentId.startsWith('direct:'));

/** The name the person has given it here. */
const givenHere = (all: readonly EnvironmentPoolRecord[]): string | undefined =>
  (all.some(hasNameElsewhere) ? undefined : all.map(({ environmentId }) => answerOf(environmentId)?.given).find((name) => name !== undefined));

/** By machine, the connections that lead to it. One that has never answered counts as a machine of its own. */
type Ways = ReadonlyMap<string, readonly EnvironmentPoolRecord[]>;

function waysIn(records: readonly EnvironmentPoolRecord[]): Ways {
  const ways = new Map<string, EnvironmentPoolRecord[]>();
  for (const record of records) {
    const machineId = record.serviceId ?? serviceAt(record.environmentId) ?? record.environmentId;
    ways.set(machineId, [...ways.get(machineId) ?? [], record]);
  }
  return ways;
}

/** What the computer of a machine says that it is called. Asked for over a relay, which has no name for it. */
const saidBy = (all: readonly EnvironmentPoolRecord[]): Answer | undefined =>
  (all.some(isRelay) ? all.map((one): Answer => answerOf(one.environmentId) ?? one).find(({ computerName }) => computerName) : undefined);

/** Whether the number it has here counts: not while its computer is called something else. */
const hasNumber = ({ computerName, numbered }: Answer): boolean =>
  computerName !== undefined && numbered !== undefined && isCalledAfter(computerName, numbered);

/**
 * The name a machine was given, else what it calls itself.
 * @param said what the computers call themselves. Where one of them calls itself what this one has by its number, that one keeps the name.
 */
function nameOf(all: readonly EnvironmentPoolRecord[], said: ReadonlySet<string | undefined>): string {
  const given = (some: readonly EnvironmentPoolRecord[]): readonly string[] =>
    some.flatMap(({ label }) => (label && label !== ANOTHER_COMPUTER && label !== FORMER_NAME ? [label] : []));
  const own = saidBy(all);
  return givenHere(all)
    ?? given(all).find((label) => label === THIS_COMPUTER)
    ?? given(all.filter((one) => isRelay(one) && !isOfText(one.environmentId)))[0]
    ?? (own && hasNumber(own) && !said.has(own.numbered) ? own.numbered : own?.computerName)
    ?? given(all)[0]
    ?? ANOTHER_COMPUTER;
}

const isKnown = (all: readonly EnvironmentPoolRecord[]): boolean =>
  all.some(({ environmentId }) => !isOfText(environmentId) || serviceAt(environmentId) !== undefined);

/**
 * The name of each machine among the others.
 * @param newest takes no name from those that were there before
 */
function namesIn(ways: Ways, newest?: string): ReadonlyMap<string, string> {
  const said = new Set([...ways.values()].map((all) => saidBy(all)?.computerName));
  /**
   * Always the same order, so that the numbers of equal names stay where they are. A name that a person has given stays as it
   * is, and one that hasn't answered yet comes last.
   */
  const rank = (machineId: string, all: readonly EnvironmentPoolRecord[]): number =>
    (givenHere(all) !== undefined ? 0 : machineId === newest ? 2 : isKnown(all) ? 1 : 3);
  const sorted = [...ways].sort(([one, itsWays], [other, otherWays]) => rank(one, itsWays) - rank(other, otherWays) || (one < other ? -1 : 1));
  const names = ownNames(sorted.map(([, all]) => nameOf(all, said)));
  return new Map(sorted.map(([machineId], index) => [machineId, names[index]!]));
}

/**
 * Gives a computer its number when another one is called the same. Not before it has answered: it can be one that is listed
 * already, and is reached over another relay now.
 */
function numberName(environmentId: string, records: readonly EnvironmentPoolRecord[]): void {
  const now = answerOf(environmentId);
  if (!now?.computerName || hasNumber(now) || now.given !== undefined) return;
  const machineId = now.serviceId ?? environmentId;
  const ways = waysIn(records);
  if (!ways.get(machineId)?.some((one) => isOfText(one.environmentId))) return;
  const name = namesIn(ways, machineId).get(machineId);
  if (name !== now.computerName) keepAnswer(environmentId, { ...now, numbered: name });
}

/**
 * This computer comes first, the others by name.
 * @param isPageOfService the page came from the service itself, as in the desktop app
 */
export function machinesOf(records: readonly EnvironmentPoolRecord[], activeEnvId: string, isPageOfService: boolean): readonly Machine[] {
  const ways = waysIn(records.filter(({ environmentId, connected }) => isPageOfService || environmentId !== PAGE_ADDRESS
    || environmentId === activeEnvId || records.length === 1 || connected || hasAnswered(environmentId)));
  const names = namesIn(ways);
  return [...ways].map(([machineId, all]) => {
    const shown = all.find(({ environmentId }) => environmentId === activeEnvId) ?? all.find(({ connected }) => connected)
      // From anywhere
      ?? all.find(isRelay) ?? all[0]!;
    return {
      ...shown,
      label: names.get(machineId)!,
      machineId,
      connections: all.map(({ environmentId }) => environmentId),
      isNamedHere: !all.some(hasNameElsewhere),
    };
  }).sort((one, other) => Number(other.label === THIS_COMPUTER) - Number(one.label === THIS_COMPUTER) || compareNames(one.label, other.label));
}

/**
 * Gives a machine another name in this browser or app. Without one it is called after its computer again.
 * @param others what the other machines are called
 * @returns the name it was given, with a number when another one is called that
 */
export function nameMachine({ environmentId }: Machine, typed: string, others: readonly string[]): string | undefined {
  const name = typed.trim();
  const given = name ? ownNameBeside(name, others) : undefined;
  keepAnswer(environmentId, { ...answerOf(environmentId), given });
  tellChanged();
  return given;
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
