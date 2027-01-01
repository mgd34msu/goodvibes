/**
 * Settings that hold several things which are changed one by one, such as the features that are on. In the group each of
 * these things has a path of its own. So a change on one machine takes nothing back that was changed beside it on another.
 */
import { createHash } from 'node:crypto';

export type SettingInParts = 'modules.enabled' | 'drivers.providers' | 'routing.tierModels' | 'permissions.neverRun';

interface Parts {
  /** The path of each thing, with its name. */
  readonly path: RegExp;
  /** The path and value of each thing in the setting as it is on a machine. */
  readonly of: (value: unknown) => readonly (readonly [string, unknown])[];
}

export interface SharedNeverRunRule {
  readonly pattern: string;
  readonly label?: string;
}

export const membersOf = (value: unknown): Record<string, unknown> =>
  (value !== null && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {});

const itemsOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The rule as the group has it; undefined when it isn't one. */
export function neverRunRuleOf(value: unknown): SharedNeverRunRule | undefined {
  const { pattern, label } = membersOf(value);
  if (typeof pattern !== 'string' || !pattern.trim()) return undefined;
  return { pattern: pattern.trim(), ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}) };
}

export const featurePath = (moduleId: string): string => `modules.${moduleId}.enabled`;

export const neverRunPath = (pattern: string): string =>
  `permissions.neverRun.${createHash('sha256').update(pattern.trim()).digest('hex').slice(0, 32)}`;

const PARTS: Readonly<Record<SettingInParts, Parts>> = {
  'modules.enabled': {
    path: /^modules\.(.+)\.enabled$/,
    of: (value) => itemsOf(value).filter((id) => typeof id === 'string').map((id) => [featurePath(id), true]),
  },
  'drivers.providers': {
    path: /^drivers\.providers\.(.+)$/,
    of: (value) => Object.entries(membersOf(value)).map(([provider, program]) => [`drivers.providers.${provider}`, program]),
  },
  'routing.tierModels': {
    path: /^routing\.tierModels\.(.+)$/,
    of: (value) => Object.entries(membersOf(value)).map(([tier, model]) => [`routing.tierModels.${tier}`, model]),
  },
  'permissions.neverRun': {
    path: /^permissions\.neverRun\.(.+)$/,
    of: (value) => itemsOf(value).map(neverRunRuleOf).filter((rule) => rule !== undefined).map((rule) => [neverRunPath(rule.pattern), rule]),
  },
};

/** The names these settings had when the group still kept each of them as one value. */
export const FORMER_WHOLES: ReadonlyMap<string, SettingInParts> = new Map<string, SettingInParts>([
  ['modules.enabled', 'modules.enabled'],
  ['drivers.providers', 'drivers.providers'],
  ['routing.tierModels', 'routing.tierModels'],
  ['automation.neverRunPatterns', 'permissions.neverRun'],
  ['permissions.neverRun', 'permissions.neverRun'],
]);

export const isSettingInParts = (setting: string): setting is SettingInParts => Object.hasOwn(PARTS, setting);

export const partsOf = (setting: SettingInParts, value: unknown): ReadonlyMap<string, unknown> => new Map(PARTS[setting].of(value));

/** The setting a path of the group belongs to, and which of its things it is; undefined for a setting with one value. */
export function partAt(path: string): { readonly setting: SettingInParts; readonly name: string } | undefined {
  for (const [setting, { path: form }] of Object.entries(PARTS)) {
    const name = form.exec(path)?.[1];
    if (name !== undefined && isSettingInParts(setting)) return { setting, name };
  }
  return undefined;
}
