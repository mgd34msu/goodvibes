import { JudgmentError } from '../port/errors.ts';
import { resolveYesNoBandForPort, type EntryType, type JudgmentPort, type JudgmentResult, type Question, type Questions } from '../port/types.ts';
import { prefixInstructions } from '../port/shared-context.ts';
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

  // Determine whether all governed items across all parts share one identical context.
  // When parts have distinct evaluator contexts, keep each context strictly scoped to its
  // own governed items (via prefixInstructions) rather than merging them into one shared
  // context that would bleed Part B's rules into Part A's questions.
  const distinctContexts = new Set<string>();
  for (const alias of aliases) {
    const battery = config.parts[alias]!;
    if (!battery.context) continue;
    const exempt = new Set<string>(battery.withoutContext ?? []);
    if (Object.keys(battery.items).some((itemKey) => !exempt.has(itemKey))) {
      distinctContexts.add(battery.context);
    }
  }
  const sharedContext = distinctContexts.size === 1 ? [...distinctContexts][0] : undefined;

  const withoutContext: string[] = [];
  const questions: Record<string, Question> = {};

  for (const alias of aliases) {
    const battery = config.parts[alias]!;
    const exempt = new Set<string>(battery.withoutContext ?? []);
    for (const [itemKey, item] of Object.entries(battery.items)) {
      const wireKey = `${alias}__${itemKey}`;
      if (Object.hasOwn(questions, wireKey)) {
        throw new Error(`composeBatteries("${config.name}") wire key collision on "${wireKey}"`);
      }
      const isGoverned = Boolean(battery.context) && !exempt.has(itemKey);
      if (!isGoverned) {
        questions[wireKey] = item.question;
        if (sharedContext !== undefined) {
          withoutContext.push(wireKey);
        }
      } else {
        questions[wireKey] = sharedContext === undefined
          ? prefixInstructions(item.question, battery.context!)
          : item.question;
      }
    }
  }

  const description = config.description ?? `Composed single-request battery: ${aliases.join(', ')}`;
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
      const rawAnswers = result.answers && typeof result.answers === 'object'
        ? (result.answers as Readonly<Record<string, unknown>>)
        : undefined;
      const decoded: Record<string, Record<string, unknown>> = {};
      for (const alias of aliases) {
        const battery = config.parts[alias]!;
        const partReadings: Record<string, unknown> = {};
        for (const [itemKey, item] of Object.entries(battery.items)) {
          const wireKey = `${alias}__${itemKey}`;
          const answer = rawAnswers && Object.hasOwn(rawAnswers, wireKey) ? rawAnswers[wireKey] : undefined;
          if (!answer || typeof answer !== 'object') {
            throw new JudgmentError(
              'invalid-response',
              `Composed battery "${config.name}" missing wire answer "${wireKey}"`,
              { reason: 'malformed-response' },
            );
          }
          const bandOverride = item.kind === 'yes-no'
            ? resolveYesNoBandForPort(port, battery.name, itemKey, item.band)
            : undefined;
          partReadings[itemKey] = readItem(item, answer as Parameters<typeof readItem>[1], bandOverride);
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
