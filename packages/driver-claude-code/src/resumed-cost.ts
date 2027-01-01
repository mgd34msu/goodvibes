/**
 * What a conversation had cost when it was reopened. Claude Code is asked for it, and its answer can take
 * longer than its first reply.
 */
import { asPlainRecord } from './approval-guard.ts';

type Frame = Readonly<Record<string, unknown>>;

/** What a reply has cost. */
export interface ReplyCost {
  usd: number | undefined;
  /** It is not known yet; `whenKnown` is called once nothing more is to come. */
  isAwaited: boolean;
  whenKnown?: (() => void) | undefined;
}

export function replyCost(usd?: number): ReplyCost {
  return { usd, isAwaited: false };
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/** All tokens of a conversation, helpers and other models included. */
function tokensOfModels(models: unknown): number | undefined {
  const used = asPlainRecord(models);
  if (!used) return undefined;
  return Object.values(used).reduce<number>((sum, model) => {
    const { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } = asPlainRecord(model) ?? {};
    return [inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens].reduce<number>((all, some) => all + (count(some) ?? 0), sum);
  }, 0);
}

function tokensOfReply(result: Frame): number {
  const usage = asPlainRecord(result['usage']);
  return ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .reduce((sum, name) => sum + (count(usage?.[name]) ?? 0), 0);
}

export class ReopenedTotal {
  /** `null` when Claude Code does not say it. */
  private said: Frame | null | undefined;
  private first: { readonly cost: ReplyCost; readonly result: Frame; readonly total: number; readonly before: number | undefined } | undefined;
  private readonly answer = Promise.withResolvers<void>();
  /** Resolved once Claude Code has answered, or cannot any more. */
  readonly isAnswered = this.answer.promise;

  /** The first result, which adds to the total asked for. `before` is the total of the last reply seen. */
  costOf(result: Frame, total: number, before: number | undefined): ReplyCost {
    const cost: ReplyCost = { usd: undefined, isAwaited: true };
    this.first = { cost, result, total, before };
    this.settle();
    return cost;
  }

  answered(said: Frame | null): void {
    this.said = said;
    this.settle();
    this.answer.resolve();
  }

  private settle(): void {
    const { said, first } = this;
    if (said === undefined || !first?.cost.isAwaited) return;
    const { cost, result, total } = first;
    const before = this.saidBefore(said, result, total) ?? first.before;
    const usd = before === undefined || total < before ? undefined : total - before;
    // The total of the last reply was not the one it went on from.
    cost.usd = usd === 0 && tokensOfReply(result) > 0 ? undefined : usd;
    cost.isAwaited = false;
    cost.whenKnown?.();
  }

  /**
   * The total in the answer, unless some of this reply is in it already: what the conversation has used
   * since then is at least what this reply has.
   */
  private saidBefore(said: Frame | null, result: Frame, total: number): number | undefined {
    const before = count(said?.['total_cost_usd']);
    const used = tokensOfModels(result['modelUsage']);
    const usedBefore = tokensOfModels(said?.['model_usage']);
    if (before === undefined || before > total || used === undefined || usedBefore === undefined) return undefined;
    return used - usedBefore >= tokensOfReply(result) ? before : undefined;
  }
}
