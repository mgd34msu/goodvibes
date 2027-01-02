/** What GoodVibes measures, sent to a program of the person's own or saved as a file, and use that it did not see, as both apps offer it. */
import type { SessionRecord } from '@goodvibes/contracts';
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { DriverId } from '@goodvibes/contracts/programs';
import type { ProgramRpcCall } from './program-models.ts';

export const MEASURING_MODULE = 'mod-observe';

export interface SendingStatus {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  readonly queuedItems: number;
  readonly exportedTotal: number;
  readonly failedTotal: number;
  readonly droppedTotal: number;
  readonly lastExportAt?: number | undefined;
  readonly lastError?: string | undefined;
  /** The kind that the program takes when it doesn't take the other one. */
  readonly takesOnly?: 'metrics' | 'traces' | undefined;
  readonly hasKey?: boolean | undefined;
}

/** What is typed; as it is stored while that is missing. */
export interface TypedSending {
  readonly address?: string | undefined;
  readonly name?: string | undefined;
  /** Null removes the stored one. */
  readonly key?: string | null | undefined;
}

export const MEASUREMENT_WORDS = {
  isOff: 'Measuring is switched off.',
  switch: 'Send the measurements to a program of yours',
  about: 'How long replies and tools took and how many tokens they used, for a program that takes OpenTelemetry (OTLP over HTTP).',
  example: 'http://127.0.0.1:4318',
  aboutKey: 'Only if the program asks for one. It is sent as the Authorization header.',
  name: 'Name it is sent under',
  isOn: 'They are sent from now on.',
  isNotSent: 'Nothing is sent any more.',
} as const;

/** The spans of time a file can be about, in hours. */
export const MEASURED_TIMES = [[24, 'the last day'], [168, 'the last 7 days'], [720, 'the last 30 days']] as const;

const newKeyIn = ({ key }: TypedSending): string | null | undefined => (key === null ? null : key?.trim() || undefined);

/** What is typed and stored, put together. */
export function sendingAsTyped(status: SendingStatus, typed: TypedSending): {
  readonly endpoint: string;
  readonly newKey: string | null | undefined;
  readonly isChanged: boolean;
} {
  const { address, name } = typed;
  const newKey = newKeyIn(typed);
  return {
    endpoint: (address ?? status.endpoint).trim(),
    newKey,
    isChanged: address !== undefined || name !== undefined || newKey !== undefined,
  };
}

/** Stores what is typed and, when `isOn` is given, whether they are sent. The rest stays as it is, also when it was changed elsewhere meanwhile. */
export async function saveSending(call: ProgramRpcCall, typed: TypedSending, isOn?: boolean): Promise<SendingStatus> {
  const endpoint = typed.address?.trim();
  const serviceName = typed.name?.trim();
  const newKey = newKeyIn(typed);
  // Without an address nothing is sent, also when that was switched on elsewhere meanwhile
  const enabled = isOn ?? (endpoint === '' ? false : undefined);
  const saved = await call('observe.otlp.configure', {
    ...(enabled === undefined ? {} : { enabled }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(serviceName ? { serviceName } : {}),
    ...(newKey === undefined ? {} : { authorization: newKey }),
  }) as { readonly status: SendingStatus };
  return saved.status;
}

/** What of the waiting ones could not be sent. */
function notSentLine(exported: number, failed: number, { enabled, queuedItems, lastError }: SendingStatus): string | undefined {
  // It was switched off in another window since.
  if (!enabled) return MEASUREMENT_WORDS.isNotSent;
  // Without an error, what waits after others were sent was measured meanwhile.
  const waiting = lastError !== undefined || exported === 0 ? queuedItems : 0;
  return [
    ...(failed > 0 ? [`${failed} could not be sent.`] : []),
    ...(waiting === 1 ? ['1 could not be sent yet. It is tried again by itself.'] : []),
    ...(waiting > 1 ? [`${waiting} could not be sent yet. They are tried again by themselves.`] : []),
  ].join(' ') || undefined;
}

/** Sends what waits. `problem` is there when something could not be sent; why stands in the status. */
export async function sendNow(call: ProgramRpcCall): Promise<{ readonly status: SendingStatus; readonly said: string; readonly problem?: string | undefined }> {
  const { exported, failed, status } = await call('observe.otlp.flush', {}) as { readonly exported: number; readonly failed: number; readonly status: SendingStatus };
  return {
    status,
    said: exported > 0 ? `Sent ${exported}.` : 'Nothing was waiting.',
    problem: notSentLine(exported, failed, status),
  };
}

export function sentLine({ queuedItems, exportedTotal, failedTotal, droppedTotal, lastExportAt, takesOnly }: SendingStatus): string {
  const counts = `${[
    `${exportedTotal} sent since the start`,
    `${queuedItems} waiting`,
    ...(failedTotal > 0 ? [`${failedTotal} failed`] : []),
    ...(droppedTotal > 0 ? [`${droppedTotal} left out because too many were waiting`] : []),
    ...(lastExportAt ? [`the last one at ${new Date(lastExportAt).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' })}`] : []),
  ].join(', ')}.`;
  if (takesOnly === undefined) return counts;
  return `The program takes only ${takesOnly}, so no ${takesOnly === 'metrics' ? 'traces' : 'metrics'} are kept for it. ${counts}`;
}

export const lastTryLine = (error: string): string => `The last try failed: ${error}`;
export const measurementsFileName = (hours: number): string => `goodvibes-use-${hours}h.json`;

export const USE_BY_HAND_WORDS = {
  title: 'Add use that GoodVibes did not see',
  sent: 'Tokens sent',
  received: 'Tokens received',
  add: 'Add it',
} as const;

/** Use of a model that GoodVibes did not see, as it is typed. */
export interface TypedUse {
  /** Those of the chat while they are missing. */
  readonly program?: DriverId | undefined;
  readonly model?: string | undefined;
  readonly sent: string;
  readonly received: string;
}

export const NO_USE: TypedUse = { sent: '', received: '' };

type ChatOfUse = Pick<SessionRecord, 'id' | 'title' | 'driverId' | 'model'>;

export const isTokenCount = (typed: string): boolean => /^\d+$/.test(typed.trim());

/** What is typed, with what the chat says where nothing is. */
export function typedUseOf(typed: TypedUse, chat: ChatOfUse | undefined): { readonly program: DriverId; readonly model: string; readonly isComplete: boolean } {
  const model = (typed.model ?? chat?.model ?? '').trim();
  return {
    program: typed.program ?? chat?.driverId ?? 'native',
    model,
    isComplete: chat !== undefined && model !== '' && isTokenCount(typed.sent) && isTokenCount(typed.received),
  };
}

/** Adds it to the history, and says so. */
export async function addUse(call: ProgramRpcCall, typed: TypedUse, chat: ChatOfUse): Promise<string> {
  const { program, model } = typedUseOf(typed, chat);
  await call('observe.recordUsage', { sessionId: chat.id, driverId: program, model, inputTokens: Number(typed.sent), outputTokens: Number(typed.received) });
  return `Added to the use of "${chat.title}".`;
}
