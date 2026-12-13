import type { EntryType, JudgmentPort, JudgmentResult, Question, Questions } from '../port/types.ts';
import { askAs, recordAction, recordReadings, type CallOptions } from './asking.ts';
import {
  readItem,
  type Battery,
  type BatteryItems,
  type ReadingFor,
} from './battery.ts';

export type ComposedBatteryParts = Readonly<Record<string, Battery<BatteryItems>>>;

export type ComposedReadings<Parts extends ComposedBatteryParts> = {
  readonly [Alias in keyof Parts]: Parts[Alias] extends Battery<infer Items>
    ? { readonly [K in keyof Items]: ReadingFor<Items[K]> }
    : never;
};

export interface ComposedBatteryRun<Parts extends ComposedBatteryParts> {
  readonly readings: ComposedReadings<Parts>;
  readonly result: Omit<JudgmentResult<Questions>, 'answers'>;
  recordAction(action: string): void;
}

export interface ComposedBattery<Parts extends ComposedBatteryParts> {
  readonly name: string;
  readonly version: number;
  readonly description: string;
  readonly parts: Parts;
  run(port: JudgmentPort, state: EntryType, options?: CallOptions): Promise<ComposedBatteryRun<Parts>>;
}

/**
 * Composes multiple typed `Battery` definitions into ONE single-request System One call.
 *
 * Each part's questions are namespaced (`<alias>__<itemKey>`) on the wire and decoded
 * back through each part's exact calibrated bands into strongly-typed per-part readings,
 * cutting N sequential/parallel HTTP round-trips down to 1 while preserving individual
 * battery calibration and ownership.
 */
export function composeBatteries<const Parts extends ComposedBatteryParts>(config: {
  readonly name: string;
  readonly version: number;
  readonly description?: string | undefined;
  readonly model?: string | undefined;
  readonly parts: Parts;
}): ComposedBattery<Parts> {
  const aliases = Object.keys(config.parts);
  if (aliases.length === 0) {
    throw new Error(`composeBatteries("${config.name}") requires at least one part`);
  }

  const contextSections: string[] = [];
  const withoutContext: string[] = [];
  const questions: Record<string, Question> = {};

  for (const alias of aliases) {
    const battery = config.parts[alias]!;
    if (battery.context) {
      contextSections.push(`[${alias}] ${battery.context}`);
    }
    const exempt = new Set<string>(battery.withoutContext ?? []);
    for (const [itemKey, item] of Object.entries(battery.items)) {
      const wireKey = `${alias}__${itemKey}`;
      if (Object.hasOwn(questions, wireKey)) {
        throw new Error(`composeBatteries("${config.name}") wire key collision on "${wireKey}"`);
      }
      questions[wireKey] = item.question;
      if (exempt.has(itemKey) || !battery.context) {
        withoutContext.push(wireKey);
      }
    }
  }

  const description = config.description ?? `Composed single-request battery: ${aliases.join(', ')}`;
  const sharedContext = contextSections.length > 0 ? contextSections.join('\n\n') : undefined;
  const accuracyFloor = Math.max(...aliases.map((alias) => config.parts[alias]!.accuracyFloor));
  const partModels = new Set<string>();
  for (const alias of aliases) {
    const pm = config.parts[alias]!.model;
    if (pm !== undefined) partModels.add(pm);
  }
  if (config.model === undefined && partModels.size > 1) {
    throw new Error(
      `composeBatteries("${config.name}") cannot combine parts with conflicting pinned models: ${[...partModels].join(', ')}`,
    );
  }
  const effectiveModel = config.model ?? (partModels.size === 1 ? [...partModels][0] : undefined);
  const header = {
    name: config.name,
    version: config.version,
    description,
    accuracyFloor,
    ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
    ...(sharedContext !== undefined ? { context: sharedContext } : {}),
    ...(sharedContext !== undefined && withoutContext.length > 0 ? { withoutContext } : {}),
  };

  return {
    name: config.name,
    version: config.version,
    description,
    parts: config.parts,
    async run(port, state, options = {}) {
      const result = await askAs(port, header, 'composite', state, questions, options);
      const decoded: Record<string, Record<string, unknown>> = {};
      for (const alias of aliases) {
        const battery = config.parts[alias]!;
        const partReadings: Record<string, unknown> = {};
        for (const [itemKey, item] of Object.entries(battery.items)) {
          const wireKey = `${alias}__${itemKey}`;
          const answer = result.answers[wireKey];
          if (!answer) {
            throw new Error(`Composed battery "${config.name}" missing wire answer "${wireKey}"`);
          }
          partReadings[itemKey] = readItem(item, answer);
        }
        decoded[alias] = partReadings;
      }
      recordReadings(port, result, decoded);
      const { answers: _answers, ...meta } = result;
      return {
        readings: decoded as ComposedReadings<Parts>,
        result: meta,
        recordAction: (action: string) => recordAction(port, result.decisionId, action),
      };
    },
  };
}
