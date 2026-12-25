/**
 * Which program answers a turn. The turn itself, the managed-policy check before a message is accepted
 * and the OpenAI-style address all ask here, so they cannot disagree.
 */
import { accountSettingKey, FIRST_ACCOUNT, PROGRAM_NAMES, type DriverId, type MessageRecord } from '@goodvibes/contracts';
import { isListedModel, type AgentDriver, type ProgramAccount } from '@goodvibes/driver-core';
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
export function conversationTitle(title: string, transcript: readonly MessageRecord[]): string | undefined {
  if (title !== UNNAMED_SESSION) return title;
  const first = transcript.find((message) => message.role === 'user')?.content.replace(/\s+/g, ' ').trim();
  if (!first) return undefined;
  const characters = [...first];
  return characters.length > MAX_TITLE_LENGTH ? `${characters.slice(0, MAX_TITLE_LENGTH).join('').trimEnd()}...` : first;
}

/** The account of a program that new conversations use; nothing for its first one. */
export function programProfileId(sink: DaemonContext['sink'], driverId: DriverId, acpAgentId?: string): string | undefined {
  const picked = sink.getSetting<unknown>(accountSettingKey(driverId, acpAgentId), undefined);
  const id = typeof picked === 'string' ? picked.trim() : accountNamedInSettings(sink, driverId);
  return id && id !== FIRST_ACCOUNT ? id : undefined;
}

/** The account a client asks about: the one it names, or else the one new conversations use. */
export function askedAccount(
  sink: DaemonContext['sink'],
  { driverId, acpAgentId, profileId }: { readonly driverId: DriverId } & ProgramAccount,
): ProgramAccount {
  if (profileId === undefined) return { acpAgentId, profileId: programProfileId(sink, driverId, acpAgentId) };
  return { acpAgentId, profileId: profileId === FIRST_ACCOUNT ? undefined : profileId };
}

/** The setting that gave Claude Code and Antigravity another account before there was a list of them. */
export function accountNamedInSettings(sink: DaemonContext['sink'], driverId: DriverId): string | undefined {
  if (driverId !== 'claude-code' && driverId !== 'antigravity') return undefined;
  const own = sink.getSetting<unknown>(`drivers.${driverId}.profileId`, undefined);
  const all = sink.getSetting<unknown>('drivers.profiles', undefined);
  const chosen = typeof own === 'string'
    ? own
    : all && typeof all === 'object' && !Array.isArray(all)
      ? (all as Record<string, unknown>)[driverId]
      : undefined;
  return typeof chosen === 'string' ? chosen.trim() || undefined : undefined;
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
    });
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
