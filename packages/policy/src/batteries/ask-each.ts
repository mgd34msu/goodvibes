import {
  askAs,
  noul,
  readYesNo,
  recordReadings,
  resolveYesNoBandForPort,
  toJson,
  type Battery,
  type BatteryItems,
  type CallOptions,
  type EntryType,
  type JudgmentPort,
  type JudgmentResult,
  type NoulQuestion,
  type NoulResponse,
  type Questions,
  type YesNoItem,
  type YesNoReading,
} from '@goodvibes/judgment';

/**
 * Batched multi-subject battery helper lifted from `main@0793f5bee:platform/security/batteries/ask-each.ts`.
 * Asks a subset of yes/no items from one battery over multiple subjects in chunked requests
 * (respecting `perRequest` and `charBudget`), preserving single-subject calibration-exact framing
 * when only one subject is present and recording all readings in the decision log.
 */

export interface AskEachOptions extends CallOptions {
  /** Most subjects in one request (default 32). */
  readonly perRequest?: number | undefined;
  /** Most characters of subject JSON in one request (default 60_000). */
  readonly charBudget?: number | undefined;
  /** Property name carrying the subject inside each question (default `subject`). */
  readonly subjectKey?: string | undefined;
  /** Optional model/result check run before reading; throwing aborts the batch. */
  readonly answeredBy?: ((result: JudgmentResult<Questions>) => void) | undefined;
}

export interface AskEachResult<Item extends string> {
  readonly readings: readonly Readonly<Record<Item, YesNoReading>>[];
  readonly decisionIds: readonly (string | undefined)[];
}

export const eachKey = (item: string, index: number): string => `${item}_${String(index)}`;

export async function askEach<Items extends BatteryItems, const Item extends keyof Items & string>(
  port: JudgmentPort,
  battery: Battery<Items>,
  items: readonly Item[],
  state: EntryType,
  subjects: readonly EntryType[],
  options: AskEachOptions = {},
): Promise<AskEachResult<Item>> {
  if (subjects.length === 0) {
    return { readings: [], decisionIds: [] };
  }
  const specs = items.map((item) => {
    const spec = battery.items[item];
    if (spec === undefined || spec.kind !== 'yes-no') {
      throw new RangeError(`askEach requires yes/no items; "${item}" is not a yes/no item on ${battery.name}`);
    }
    return [item, spec as YesNoItem] as const;
  });

  const {
    perRequest: perRequestOption,
    charBudget: charBudgetOption,
    subjectKey: subjectKeyOption,
    answeredBy,
    ...call
  } = options;
  const perRequest = Math.max(1, perRequestOption ?? 32);
  const charBudget = Math.max(1, charBudgetOption ?? 60_000);
  const subjectKey = subjectKeyOption ?? 'subject';

  const groups: number[][] = [];
  let group: number[] = [];
  let size = 0;
  subjects.forEach((subject, index) => {
    const length = JSON.stringify(subject).length;
    if (group.length > 0 && (group.length >= perRequest || size + length > charBudget)) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(index);
    size += length;
  });
  if (group.length > 0) groups.push(group);

  const readings = new Array<Readonly<Record<Item, YesNoReading>>>(subjects.length);
  const decisionIds: (string | undefined)[] = [];

  for (const indexes of groups) {
    const single = indexes.length === 1;
    const keyOf = (item: string, index: number): string => (single ? item : eachKey(item, index));
    const isPlainObj = (v: unknown): v is Record<string, unknown> =>
      v !== null && typeof v === 'object' && !Array.isArray(v);
    const hasSharedState = isPlainObj(state)
      ? Object.keys(state).length > 0
      : Array.isArray(state)
        ? state.length > 0
        : typeof state === 'string'
          ? state.length > 0
          : state !== null && state !== undefined;

    let subjectsKey = `${subjectKey}s`;
    if (!single && isPlainObj(state) && Object.hasOwn(state, subjectsKey)) {
      subjectsKey = `${subjectKey}_batch`;
      let suffix = 1;
      while (Object.hasOwn(state, subjectsKey)) {
        subjectsKey = `${subjectKey}_batch_${String(suffix)}`;
        suffix += 1;
      }
    }

    // Keep all untrusted subject payloads strictly inside `state` (never inside `question.instructions`)
    // so chat-model instruction hierarchy preserves untrusted content in `role: 'user'` and decision
    // question logs remain static, deduplicatable, and free of raw external text.
    const questions: Record<string, NoulQuestion> = {};
    for (let pos = 0; pos < indexes.length; pos += 1) {
      const index = indexes[pos]!;
      for (const [item, spec] of specs) {
        questions[keyOf(item, index)] = single
          ? spec.question
          : noul(
              toJson({
                question: spec.question.instructions ?? null,
                [subjectKey]: `${subjectsKey}[${String(pos)}]`,
              }) as EntryType,
              spec.question.criteria ?? undefined,
            );
      }
    }
    const subject = subjects[indexes[0]!]!;
    const batchSubjects = indexes.map((index) => subjects[index]!);
    const askedState: EntryType = !single
      ? isPlainObj(state)
        ? (toJson({ ...state, [subjectsKey]: batchSubjects }) as EntryType)
        : (toJson({ ...(hasSharedState ? { state } : {}), [subjectsKey]: batchSubjects }) as EntryType)
      : !hasSharedState && subjectKey === 'subject'
        ? subject
        : isPlainObj(state)
          ? (toJson({ ...state, [subjectKey]: subject }) as EntryType)
          : (toJson({ ...(hasSharedState ? { state } : {}), [subjectKey]: subject }) as EntryType);
    const askedHeader = !single && battery.withoutContext && battery.withoutContext.length > 0
      ? {
          ...battery,
          withoutContext: indexes.flatMap((index) =>
            battery.withoutContext!
              .filter((item) => items.includes(item as Item))
              .map((item) => keyOf(item, index)),
          ),
        }
      : battery;
    const result = await askAs(port, askedHeader, 'battery', askedState, questions, call);
    answeredBy?.(result as JudgmentResult<Questions>);

    const read: Record<string, YesNoReading> = {};
    for (const index of indexes) {
      for (const [item, spec] of specs) {
        const key = keyOf(item, index);
        const band = resolveYesNoBandForPort(port, battery.name, item, spec.band);
        read[key] = readYesNo(result.answers[key] as NoulResponse, band);
      }
    }
    recordReadings(port, result, read);
    for (const index of indexes) {
      readings[index] = Object.freeze(
        Object.fromEntries(specs.map(([item]) => [item, read[keyOf(item, index)]!])),
      ) as Readonly<Record<Item, YesNoReading>>;
    }
    decisionIds.push(result.decisionId);
  }

  return { readings, decisionIds };
}
