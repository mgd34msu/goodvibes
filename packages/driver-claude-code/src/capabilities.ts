/** What Claude Code says about the signed-in account: its models, its commands and the limits of its plan. */
import { homedir } from 'node:os';
import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { CONTEXT_OPTION, LARGE_CONTEXT, SPEED_OPTION, unrefTimer, type ModelOption } from '@goodvibes/contracts';
import {
  createStderrRingBuffer,
  drainStream,
  resolveHarnessBinary,
  resolveSafeProbeCwd,
  sanitizeDriverErrorText,
  spawnExternalProgram,
  thinkingOption,
  type DriverCommand,
  type DriverModelInfo,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import { stopChildGracefully, type spawnContainedProcess } from '@goodvibes/sandbox';
import { asPlainRecord, plainRecords } from './approval-guard.ts';
import { claudeSubprocess, loadClaudeSdk, openClaudeQuery, type ClaudeQuery, type ClaudeSpawnFn } from './claude-query.ts';
import { buildClaudeCodeEnv, claudeSettingsVariables, hasManagedMcpConfig, type ClaudeEnv } from './claude-settings.ts';
import { answeredWithin } from './launch.ts';

export interface ClaudeAccountInfo {
  readonly email?: string | undefined;
  readonly subscriptionType?: string | undefined;
  readonly tokenSource?: string | undefined;
  readonly apiKeySource?: string | undefined;
  readonly apiProvider?: string | undefined;
}

export interface ClaudeCapabilitiesSnapshot {
  readonly signedIn: boolean;
  readonly account: ClaudeAccountInfo;
  readonly models: readonly DriverModelInfo[];
  /** What can be set while no model is picked. */
  readonly options: readonly ModelOption[] | undefined;
  readonly commands: readonly DriverCommand[];
  /** Missing when Claude Code did not say it in time. */
  readonly usage?: DriverUsageLimits | undefined;
  /** The model whose weekly limit a reply reports without its name. */
  readonly overageModel?: string | undefined;
}

type Fields = Readonly<Record<string, unknown>>;

/** Whether the model thinks at all. */
export const THINKS_OPTION = 'thinks';
export const ULTRACODE_OPTION = 'ultracode';
export const LARGE_WINDOW = '1m';

/** From the least to the most thinking. */
export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const ANSWER_TIMEOUT_MS = 25_000;
const DETAILS_TIMEOUT_MS = 4_000;
const GATEWAY_MODELS_MS = 3_000;
const STOP_GRACE_MS = 2_000;
const SESSION_MINUTES = 5 * 60;
const WEEK_MINUTES = 7 * 24 * 60;
const MODEL_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// --- Limits ------------------------------------------------------------------------------------------

/** A time as Claude Code gives it: as text, in seconds or in milliseconds. */
export function normalizeClaudeResetsAt(raw: unknown): string | undefined {
  const stated = typeof raw === 'number' && raw < 1e12 ? raw * 1_000 : raw;
  if (typeof stated !== 'string' && (typeof stated !== 'number' || stated <= 0)) return undefined;
  const at = new Date(stated);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

function limitWindow(label: string, usedPct: number | undefined, resetsAt: unknown, durationMinutes?: number): DriverUsageWindow[] {
  if (usedPct === undefined) return [];
  const reset = normalizeClaudeResetsAt(resetsAt);
  return [{
    label,
    usedPct: Math.min(100, Math.max(0, Math.round(usedPct))),
    ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    ...(reset !== undefined ? { resetsAt: reset } : {}),
  }];
}

const modelLabel = (model: string): string => `model:${model}`;
const EXTRA_LABEL = 'extra-usage';

function planWindow(label: string, limit: unknown, durationMinutes: number): DriverUsageWindow[] {
  const fields = asPlainRecord(limit);
  return limitWindow(label, finite(fields?.['utilization']), fields?.['resets_at'], durationMinutes);
}

/** An amount in whole units of its currency. */
function amount(value: unknown): { readonly value: number; readonly currency: unknown } | undefined {
  const fields = asPlainRecord(value);
  const minor = finite(fields?.['amount_minor']);
  return minor === undefined ? undefined : { value: minor / 10 ** (finite(fields?.['exponent']) ?? 2), currency: fields?.['currency'] };
}

/** How much of the budget beyond the plan is spent, in percent. */
function extraSpentPct(limits: Fields): number | undefined {
  const spend = asPlainRecord(limits['spend']);
  const used = amount(spend?.['used']);
  const budget = amount(spend?.['limit']);
  if (spend?.['enabled'] === true && used && budget && budget.value > 0 && used.currency === budget.currency) {
    return (used.value / budget.value) * 100;
  }
  const extra = asPlainRecord(limits['extra_usage']);
  if (extra?.['is_enabled'] !== true) return undefined;
  const credits = finite(extra['used_credits']);
  const monthly = finite(extra['monthly_limit']);
  return finite(extra['utilization']) ?? (credits !== undefined && monthly ? (credits / monthly) * 100 : undefined);
}

function planWindows(raw: unknown): readonly DriverUsageWindow[] {
  const answer = asPlainRecord(raw);
  const limits = asPlainRecord(answer?.['rate_limits']) ?? answer ?? {};
  const perModel = plainRecords(limits['model_scoped'])
    .flatMap((limit) => planWindow(modelLabel(text(limit['display_name']) ?? 'other'), limit, WEEK_MINUTES));
  const windows = [
    ...planWindow('session', limits['five_hour'], SESSION_MINUTES),
    ...planWindow('weekly', limits['seven_day'], WEEK_MINUTES),
    ...perModel,
    // How an earlier Claude Code names the limits of these two.
    ...planWindow(modelLabel('Opus'), limits['seven_day_opus'], WEEK_MINUTES),
    ...planWindow(modelLabel('Sonnet'), limits['seven_day_sonnet'], WEEK_MINUTES),
    ...limitWindow(EXTRA_LABEL, extraSpentPct(limits), undefined),
  ];
  return windows.filter((window, i) => windows.findIndex(({ label }) => label === window.label) === i);
}

export function claudeUsageLimits(
  windows: readonly DriverUsageWindow[],
  { partial, account }: { readonly partial?: boolean | undefined; readonly account?: ClaudeAccountInfo | undefined } = {},
): DriverUsageLimits {
  return {
    driverId: 'claude-code',
    available: windows.length > 0,
    ...(partial ? { partial } : {}),
    ...(account?.subscriptionType ? { tier: account.subscriptionType } : {}),
    ...(account?.email ? { accountEmail: account.email } : {}),
    summary: windows.map(({ label, usedPct }) => `${label}: ${usedPct}%`).join(', ') || 'This account has no plan limits.',
    windows,
  };
}

/** The answer to the question for limits, in GoodVibes' form. */
export function normalizeClaudeUsageLimits(raw: unknown, account?: ClaudeAccountInfo): DriverUsageLimits {
  return claudeUsageLimits(planWindows(raw), { account });
}

/** A limit as a reply reports it; undefined when it does not say how much is used, or of what. */
export function claudeStreamedLimit(info: Fields, overageModel: string | undefined): DriverUsageWindow | undefined {
  const { rateLimitType: type, utilization, status, resetsAt } = info;
  const used = finite(utilization) ?? (status === 'rejected' ? 1 : undefined);
  const usedPct = used === undefined ? undefined : used * 100;
  const weekly = (label: string): DriverUsageWindow[] => limitWindow(label, usedPct, resetsAt, WEEK_MINUTES);
  switch (type) {
    case 'five_hour': return limitWindow('session', usedPct, resetsAt, SESSION_MINUTES)[0];
    case 'seven_day': return weekly('weekly')[0];
    case 'seven_day_opus': return weekly(modelLabel('Opus'))[0];
    case 'seven_day_sonnet': return weekly(modelLabel('Sonnet'))[0];
    case 'seven_day_overage_included': return overageModel === undefined ? undefined : weekly(modelLabel(overageModel))[0];
    case 'overage': return limitWindow(EXTRA_LABEL, usedPct, info['overageResetsAt'] ?? resetsAt)[0];
    default: return undefined;
  }
}

/** Which limit it is, for a sentence: "Claude's weekly limit is reached". */
export function claudeLimitName(type: unknown): string {
  switch (type) {
    case 'five_hour': return 'session';
    case 'seven_day': return 'weekly';
    case 'seven_day_opus': return 'weekly Opus';
    case 'seven_day_sonnet': return 'weekly Sonnet';
    case 'seven_day_overage_included': return 'weekly model';
    case 'overage': return 'extra usage';
    default: return 'usage';
  }
}

// --- Models ------------------------------------------------------------------------------------------

/** A model's name without its date and without what is added for a larger context. */
function plainModelName(name: string): string {
  return name.toLowerCase().replace(/\[[^\]]*\]$/u, '').replace(/-\d{8}$/u, '');
}

const modelNameOf = (model: Fields): string => plainModelName(text(model['resolvedModel']) ?? text(model['value']) ?? '');

/** The id under which the account's own list has a model; the name as it is when the list lacks it. */
export function listedClaudeModel(raw: unknown, name: string): string {
  const models = plainRecords(raw);
  const pointer = models.find((model) => model['value'] === 'default' && name === 'default');
  const wanted = text(pointer?.['resolvedModel']) ?? name;
  const others = models.filter((model) => model['value'] !== 'default');
  const found = others.find((model) => model['value'] === wanted)
    ?? others.find((model) => model['resolvedModel'] === wanted)
    ?? others.find((model) => modelNameOf(model) === plainModelName(wanted));
  return text(found?.['value']) ?? name;
}

/** The models a key of `modelSettings` is about: a whole family, or the one it names most exactly. */
function modelsMeant(key: string, names: readonly string[]): readonly string[] {
  const wanted = plainModelName(key);
  if (MODEL_FAMILIES.includes(wanted)) return names.filter((name) => name.includes(wanted));
  const [named] = names.filter((name) => name && wanted.includes(name)).sort((a, b) => b.length - a.length);
  return named === undefined ? [] : [named];
}

/** A thinking level as settings have it for a model. What they say of the model itself counts first. */
function levelSet(settings: Fields, setting: 'maxEffortLevel' | 'effortLevel', name: string, names: readonly string[]): unknown {
  const own = Object.entries(asPlainRecord(settings['modelSettings']) ?? {}).flatMap(([key, values]) => {
    const level = text(asPlainRecord(values)?.[setting]);
    return level !== undefined && modelsMeant(key, names).includes(name) ? [{ key, level }] : [];
  });
  const exact = own.find(({ key }) => !MODEL_FAMILIES.includes(plainModelName(key)));
  return (exact ?? own[0])?.level ?? settings[setting];
}

/** The highest of a model's levels that every settings file allows; undefined when nothing is held back. */
function effortCap(levels: readonly string[], caps: readonly unknown[]): string | undefined {
  const ranks = caps.map((cap) => EFFORT_LEVELS.findIndex((level) => level === cap)).filter((rank) => rank >= 0);
  if (ranks.length === 0) return undefined;
  const allowed = EFFORT_LEVELS.slice(0, Math.min(...ranks) + 1);
  const taken = levels.filter((level) => allowed.some((known) => known === level));
  return taken.length < levels.length ? taken.at(-1) : undefined;
}

/** The settings of Claude Code: what they come to, and each file on its own. */
interface ClaudeSettingsRead {
  readonly effective: Fields;
  readonly files: readonly Fields[];
}

function claudeModels(raw: unknown, settings: ClaudeSettingsRead): Pick<ClaudeCapabilitiesSnapshot, 'models' | 'options'> {
  // `default` stands for one of the others.
  const listed = plainRecords(raw).filter((model) => text(model['value']) !== undefined && model['value'] !== 'default');
  const names = listed.map(modelNameOf);
  // A window of a million tokens comes as a model of its own, which only differs in the end of its id.
  const withBothWindows = new Set(listed.map(({ value }) => String(value)).filter((id) =>
    !LARGE_CONTEXT.test(id)
    && listed.some(({ value }) => value !== id && String(value).replace(LARGE_CONTEXT, '') === id)
    && !LARGE_CONTEXT.test(text(listed.find(({ value }) => value === id)?.['resolvedModel']) ?? '')));
  const models = listed.flatMap((model, i): DriverModelInfo[] => {
    const id = String(model['value']);
    if (LARGE_CONTEXT.test(id) && withBothWindows.has(id.replace(LARGE_CONTEXT, ''))) return [];
    const name = names[i] ?? '';
    const given: readonly unknown[] = Array.isArray(model['supportedEffortLevels']) ? model['supportedEffortLevels'] : [];
    const levels = model['supportsEffort'] === false ? [] : given.filter((level) => typeof level === 'string');
    const options: ModelOption[] = [
      ...thinkingOption(levels, {
        default: text(levelSet(settings.effective, 'effortLevel', name, names)),
        cap: effortCap(levels, settings.files.map((file) => levelSet(file, 'maxEffortLevel', name, names))),
      }),
      ...(withBothWindows.has(id) ? [CONTEXT_WINDOWS] : []),
      ...claudeSwitches(model, levels, settings.effective),
    ];
    const answersAs = text(model['resolvedModel']);
    return [{
      id,
      displayName: text(model['displayName']) ?? id,
      ...(answersAs !== undefined && answersAs !== id ? { answersAs } : {}),
      options,
    }];
  });
  const pointer = text(plainRecords(raw).find(({ value }) => value === 'default')?.['resolvedModel']);
  const standard = pointer === undefined ? undefined : listedClaudeModel(raw, pointer).replace(LARGE_CONTEXT, '');
  return {
    models,
    // The window is part of a model's id, so it can only be chosen with a model.
    options: models.find(({ id }) => id.replace(LARGE_CONTEXT, '') === standard)?.options?.filter(({ id }) => id !== CONTEXT_OPTION),
  };
}

const CONTEXT_WINDOWS: ModelOption = {
  id: CONTEXT_OPTION,
  name: 'Context window',
  description: 'How much of the conversation the model can have in view.',
  kind: 'choice',
  choices: [{ id: '200k', name: '200K' }, { id: LARGE_WINDOW, name: '1M' }],
  default: '200k',
};

/** What can be on or off for a model. Fast mode never runs by itself here: Claude Code has to be told of it. */
function claudeSwitches(model: Fields, levels: readonly string[], settings: Fields): readonly ModelOption[] {
  // A model with levels thinks as they say, unless it decides about it itself.
  const canGoWithout = levels.length === 0 || model['supportsAdaptiveThinking'] === true;
  return [
    ...(canGoWithout
      ? [{
          id: THINKS_OPTION,
          name: 'Think first',
          description: 'The model may think before it answers.',
          kind: 'switch',
          default: settings['alwaysThinkingEnabled'] !== false,
        } as const]
      : []),
    ...(model['supportsFastMode'] === true
      ? [{ id: SPEED_OPTION, name: 'Fast mode', description: 'Faster replies, which cost more.', kind: 'switch', default: false } as const]
      : []),
    ...(levels.includes('xhigh')
      ? [{
          id: ULTRACODE_OPTION,
          name: 'Ultracode',
          description: 'Many helpers work at once, and the model thinks at Extra high.',
          kind: 'switch',
          default: settings['ultracode'] === true,
          thinksAt: 'xhigh',
        } as const]
      : []),
  ];
}

// --- Commands ----------------------------------------------------------------------------------------

export function claudeCommands(raw: unknown): DriverCommand[] {
  const commands = new Map<string, DriverCommand>();
  for (const entry of plainRecords(raw)) {
    const name = text(entry['name'])?.replace(/^\/+/u, '');
    if (!name || commands.has(name)) continue;
    const description = text(entry['description']);
    const hint: unknown = entry['argumentHint'];
    const argumentHint = text(Array.isArray(hint) ? hint.join(' ') : hint);
    commands.set(name, {
      name,
      ...(description !== undefined ? { description } : {}),
      ...(argumentHint !== undefined ? { argumentHint } : {}),
    });
  }
  return [...commands.values()];
}

// --- The question ------------------------------------------------------------------------------------

function accountInfo(raw: unknown): ClaudeAccountInfo {
  const account = asPlainRecord(raw);
  const field = (name: keyof ClaudeAccountInfo): ClaudeAccountInfo => {
    const value = text(account?.[name]);
    return value === undefined ? {} : { [name]: value };
  };
  return { ...field('email'), ...field('subscriptionType'), ...field('tokenSource'), ...field('apiKeySource'), ...field('apiProvider') };
}

/** Claude Code says "no token" also where it needs none, such as with another provider or an own address. */
function isSignedIn(account: ClaudeAccountInfo, env: ClaudeEnv): boolean {
  const { email, subscriptionType, tokenSource, apiKeySource, apiProvider } = account;
  return tokenSource !== 'none'
    || (apiKeySource !== undefined && apiKeySource !== 'none')
    || (apiProvider !== undefined && apiProvider !== 'firstParty')
    || email !== undefined
    || subscriptionType !== undefined
    || Boolean(env['ANTHROPIC_BASE_URL']?.trim());
}

/** How long Claude Code fetches the models of the user's own gateway after its answer; it keeps them for its next start. */
function gatewayFetchMs(env: ClaudeEnv): number {
  const isOn = /^(?:1|true|yes|on)$/iu.test(env['CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY']?.trim() ?? '');
  if (!isOn || !env['ANTHROPIC_BASE_URL']?.trim()) return 0;
  const own = Number(env['CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS']);
  return own > 0 ? own : GATEWAY_MODELS_MS;
}

async function answerWithin<T>(ms: number, answer: Promise<T>): Promise<T | undefined> {
  let value: T | undefined;
  await answeredWithin(ms, answer.then((given) => { value = given; }));
  return value;
}

const NO_SETTINGS: ClaudeSettingsRead = { effective: {}, files: [] };

/** The settings Claude Code has read. The SDK does not declare this question, and an older version refuses it. */
async function readSettings(claude: ClaudeQuery): Promise<ClaudeSettingsRead> {
  const ask: unknown = Reflect.get(claude.query, 'getSettings');
  if (typeof ask !== 'function') return NO_SETTINGS;
  const answer = asPlainRecord(await Promise.resolve<unknown>(Reflect.apply(ask, claude.query, [])));
  return {
    effective: asPlainRecord(answer?.['effective']) ?? {},
    files: plainRecords(answer?.['sources']).map(({ settings }) => asPlainRecord(settings) ?? {}),
  };
}

/** Starts Claude Code for a few questions and ends it again; it is not sent a message. Rejects without an answer. */
export async function probeClaudeCapabilities(options: {
  readonly binaryPath?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly env?: ClaudeEnv | undefined;
  readonly stateDir?: string | undefined;
  readonly spawnImpl?: ClaudeSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
} = {}): Promise<ClaudeCapabilitiesSnapshot> {
  const { claudeConfigDir, requireOsContainment, stateDir, spawnContainedImpl } = options;
  // With this one Claude Code takes itself for the terminal of an editor and looks for that editor.
  const { FORCE_CODE_TERMINAL: _, ...own } = buildClaudeCodeEnv(options.env ?? process.env, claudeConfigDir);
  const env: Record<string, string> = {
    ...own,
    MISE_OFFLINE: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
    CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: '1',
  };
  const settingsEnv = { ...env, ...claudeSettingsVariables(env) };
  const claude = openClaudeQuery(await loadClaudeSdk(), {
    bin: options.binaryPath ?? resolveHarnessBinary('claude', { env: options.env }) ?? 'claude',
    cwd: resolveSafeProbeCwd(env['HOME'] ?? homedir()),
    env,
    spawn: options.spawnImpl ?? ((cmd, opts) => claudeSubprocess(spawnExternalProgram([...cmd], {
      ...opts, driverId: 'claude-code', requireOsContainment, claudeConfigDir, stateDir, spawnContainedImpl,
    }))),
    options: {
      persistSession: false,
      settingSources: ['user', 'project', 'local'],
      settings: { disableAllHooks: true },
      tools: [],
      mcpServers: {},
      strictMcpConfig: !hasManagedMcpConfig(env),
    },
  });
  const reading = new AbortController();
  const stderr = createStderrRingBuffer();
  const complaints = drainStream(claude.child.stderr, stderr, reading.signal);
  let keepsRunningMs = 0;
  try {
    let failure: unknown;
    const answer = await answerWithin(ANSWER_TIMEOUT_MS, claude.query.initializationResult().catch((err: unknown) => { failure = err; }));
    if (!answer) {
      await answeredWithin(500, complaints);
      const reason = stderr.tail() || (failure === undefined ? '' : sanitizeDriverErrorText(failure));
      throw new Error(`${failure === undefined
        ? `Claude Code did not answer within ${ANSWER_TIMEOUT_MS / 1_000} seconds.`
        : 'Claude Code ended without an answer.'}${reason ? ` ${reason}` : ''}`);
    }
    keepsRunningMs = gatewayFetchMs(settingsEnv);
    const account = accountInfo(answer.account);
    const signedIn = isSignedIn(account, settingsEnv);
    const [limits, settings = NO_SETTINGS] = signedIn
      ? await Promise.all([
        answerWithin(DETAILS_TIMEOUT_MS, claude.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true })),
        answerWithin(DETAILS_TIMEOUT_MS, readSettings(claude)),
      ])
      : [undefined, undefined];
    const scoped = plainRecords(asPlainRecord(limits?.rate_limits)?.['model_scoped']);
    const overageModel = scoped.length === 1 ? text(scoped[0]?.['display_name']) : undefined;
    return {
      signedIn,
      account,
      ...claudeModels(answer.models, settings),
      commands: claudeCommands(answer.commands),
      ...(limits ? { usage: normalizeClaudeUsageLimits(limits, account) } : {}),
      ...(overageModel !== undefined ? { overageModel } : {}),
    };
  } finally {
    const end = (): void => {
      reading.abort();
      claude.close();
      void stopChildGracefully(claude.child, { graceMs: STOP_GRACE_MS }).catch(() => {});
    };
    if (keepsRunningMs > 0) unrefTimer(setTimeout(end, keepsRunningMs));
    else end();
  }
}
