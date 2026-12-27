/**
 * Which program answers a turn. The turn itself, the managed-policy check before a message is accepted
 * and the OpenAI-style address all ask here, so they cannot disagree.
 */
import { CHAT_IS_CLOSED, PROGRAM_NAMES, shownMessage, type DriverId, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { isListedModel, type AgentDriver } from '@goodvibes/driver-core';
import { BUILTIN_PROVIDERS } from '@goodvibes/driver-native';
import { UNNAMED_SESSION } from '@goodvibes/kernel';
import { RESERVED_BUILTIN_PROVIDER_IDS } from '@goodvibes/tools-core';
import type { DaemonContext } from './daemon-context.ts';

const BUILTIN_VIRTUAL_ROUTE_RESERVED_PROVIDERS: ReadonlySet<string> = new Set([
  ...RESERVED_BUILTIN_PROVIDER_IDS,
  ...BUILTIN_PROVIDERS.map((p) => p.id.toLowerCase()),
]);

function isExplicitBuiltinProviderModel(modelId: string): boolean {
  const trimmed = modelId.trim();
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    return BUILTIN_VIRTUAL_ROUTE_RESERVED_PROVIDERS.has(trimmed.slice(0, slashIdx).toLowerCase());
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    return BUILTIN_VIRTUAL_ROUTE_RESERVED_PROVIDERS.has(trimmed.slice(0, colonIdx).toLowerCase());
  }
  return false;
}

/** Why a chat that was paused takes nothing for now. */
export const CHAT_IS_PAUSED = 'This chat is paused. Resume it first.';

/** Why the messages of a chat stay as they are for now, when it isn't idle. */
export const whyNotIdle = ({ status }: Pick<SessionRecord, 'status'>): string =>
  (status === 'closed' ? CHAT_IS_CLOSED : 'A reply is still running in this chat. Stop it first, or wait until it has ended.');

/** Who a card of an external program says is asking. */
export function programAsking(driverId: DriverId): string {
  return driverId === 'acp' ? 'ACP agent' : PROGRAM_NAMES[driverId];
}

export interface TurnDriverChoice {
  readonly driver: AgentDriver;
  /** The model the turn asks for, after the default model and plugin virtual models. */
  readonly model: string | undefined;
}

/**
 * The session's model, or the default model of GoodVibes' own agent when the session has none. An
 * outside program without a model in its session runs its own default.
 */
export function sessionOrDefaultModel(
  sink: DaemonContext['sink'],
  session: { readonly driverId: DriverId; readonly model?: string | undefined },
): string | undefined {
  if (session.model !== undefined || session.driverId !== 'native') return session.model;
  const raw = sink.getSetting<unknown>('model.default', null);
  return typeof raw === 'string' && raw.trim().length > 0 && raw.trim().toLowerCase() !== 'auto'
    ? raw.trim()
    : undefined;
}

const MAX_TITLE_LENGTH = 50;

/** What a program calls the conversation: the session's name, or how it begins while it has none. */
export function conversationTitle(title: string, transcript: () => readonly MessageRecord[]): string | undefined {
  if (title !== UNNAMED_SESSION) return title;
  const asked = transcript().find((message) => message.role === 'user');
  const first = asked && shownMessage(asked).replace(/\s+/g, ' ').trim();
  if (!first) return undefined;
  const characters = [...first];
  return characters.length > MAX_TITLE_LENGTH ? `${characters.slice(0, MAX_TITLE_LENGTH).join('').trimEnd()}...` : first;
}

export async function resolveTurnDriver(
  deps: Pick<DaemonContext, 'sink' | 'drivers' | 'pluginHost'>,
  turn: {
    readonly sessionDriverId: DriverId;
    readonly model?: string | undefined;
    readonly prompt: string;
    readonly sessionId: string;
    readonly cwd: string;
  },
  signal?: AbortSignal,
): Promise<TurnDriverChoice> {
  const providerDrivers = deps.sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
  const defaultDriver = deps.sink.getSetting<DriverId>('drivers.default', 'native');
  let model = sessionOrDefaultModel(deps.sink, { driverId: turn.sessionDriverId, model: turn.model });
  // Route plugin virtual models BEFORE `drivers.resolveForTurn` so virtual models work regardless of default driver
  // and so routed target models resolve to the proper driver & ManagedPolicy checks.
  // Defense-in-depth: explicit built-in `provider/model` requests NEVER route through plugin virtual models.
  if (model && !isExplicitBuiltinProviderModel(model)) {
    const routed = await deps.pluginHost.routeVirtualModel(model, {
      sessionId: turn.sessionId,
      prompt: turn.prompt,
      cwd: turn.cwd,
    }, signal);
    if (routed) model = routed.targetModel;
  }
  const driver = deps.drivers.resolveForTurn({
    sessionDriverId: turn.sessionDriverId,
    model,
    defaultDriver,
    providerDrivers,
  });
  // A provider given to a program shows the program's models behind the provider's name.
  const own = turn.sessionDriverId === 'native' && driver.id !== 'native' ? model?.slice(model.indexOf('/') + 1) : undefined;
  return { driver, model: own && isListedModel(driver.id, own) ? own : model };
}
