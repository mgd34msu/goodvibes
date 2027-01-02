/** Asks a decision model something as it is typed in the settings, and says in a sentence what came of it. */
import {
  DECISION_FORMAT_NAMES,
  DECISION_FORMATS,
  isAtServerOf,
  readableErrorBody,
  type ConnectionTest,
  type DecisionFormat,
  type DecisionTargetInput,
} from '@goodvibes/contracts';
import {
  APIConnectionError,
  APIError,
  decisionEndpoint,
  HOSTED_BASE_URL,
  JUDGMENT_FAILURE_REASONS,
  JudgmentError,
  sendsElsewhere,
  testDecisionTarget,
  type TargetAnswer,
} from '@goodvibes/judgment';
import { redactKnownValues } from '@goodvibes/redaction';
import { NoAnswerError } from '@goodvibes/sandbox';
import { checkAddress, type DecisionModel } from './decision-model.ts';

interface Question {
  readonly target: DecisionTargetInput;
  readonly decisionModel: DecisionModel;
  /** The key for its address, where none is typed. */
  readonly storedKey: (address: string) => Promise<string | undefined>;
  readonly timeoutMs: number;
}

export async function checkDecisionModel({ target, decisionModel, storedKey, timeoutMs }: Question): Promise<ConnectionTest> {
  const { address, model } = decisionModel.toAsk(target);
  await checkAddress(address);
  const { host } = new URL(address);
  const key = target.key === null
    ? undefined
    : target.key?.trim() || await storedKey(address) || (target.keyFrom ? await storedKey(target.keyFrom) : undefined);
  if (!key && isAtServerOf(address, HOSTED_BASE_URL)) return { works: false, message: `${host} needs a key.` };
  const ask = (format: DecisionFormat): Promise<TargetAnswer> => {
    const { adapter } = decisionModel.toAsk({ ...target, format });
    return testDecisionTarget({ endpoint: decisionEndpoint(address, key ?? '', adapter), model }, timeoutMs);
  };

  /** Whether it answers as it should in another format. */
  const otherFormat = async (): Promise<ConnectionTest | undefined> => {
    for (const format of DECISION_FORMATS) {
      if (format === target.format) continue;
      const works = await ask(format).then((answer) => answer.isAskedModel, () => false);
      if (works) return { works: false, message: `${host} answers in the format "${DECISION_FORMAT_NAMES[format]}". Choose that one.` };
    }
    return undefined;
  };

  const started = performance.now();
  try {
    const answer = await ask(target.format);
    if (answer.isAskedModel) return { works: true, message: `It works. It answered in ${secondsSince(started)}.` };
    return await otherFormat()
      ?? { works: false, message: `${host} answers as "${answer.model}". Type that as the model, or its answers are not used.` };
  } catch (error) {
    if (!isOtherFormat(error)) return { works: false, message: whyNot(error, { host, key, timeoutMs }) };
    const other = await otherFormat();
    if (other !== undefined) return other;
    if (error instanceof APIError) return { works: false, message: whyNot(error, { host, key, timeoutMs }) };
    const isLayaStrict = target.format === 'laya' && error instanceof JudgmentError && error.reason === 'target-configuration';
    return {
      works: false,
      message: target.format === 'openai'
        ? `${host} answers, but does not say how sure "${model}" is of a word. Choose another model or another server.`
        : isLayaStrict
          ? `${host} leaves out how sure it is. Turn LAYA_JEV_STRICT off on that server.`
          : `${host} answers, but not as a decision model does. Choose another format.`,
    };
  }
}

/** It answered, but knows no such question or answered something else. */
function isOtherFormat(error: unknown): boolean {
  if (error instanceof APIError) return [400, 404, 405, 422, 501].includes(error.status);
  return error instanceof JudgmentError && error.kind === 'invalid-response';
}

function whyNot(error: unknown, { host, key, timeoutMs }: { readonly host: string; readonly key: string | undefined; readonly timeoutMs: number }): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') return `${host} did not answer within ${Math.round(timeoutMs / 1000)} seconds.`;
  if (error instanceof APIError) {
    if (error.status === 401 || error.status === 403) return key ? `${host} refused the key.` : `${host} asks for a key.`;
    const said = readableErrorBody(typeof error.body === 'string' ? error.body : JSON.stringify(error.body) ?? '');
    return `${host} answered with HTTP ${error.status}${said ? `: ${redactKnownValues(said, [key])}` : '.'}`;
  }
  if (error instanceof APIConnectionError) {
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) if (cause instanceof NoAnswerError) return cause.message;
    return `${host} can't be reached.`;
  }
  if (error instanceof JudgmentError) {
    const elsewhere = sendsElsewhere(error.status);
    if (elsewhere) return `${host} ${elsewhere}. Enter the one it has now.`;
    if (error.reason !== undefined) return JUDGMENT_FAILURE_REASONS[error.reason];
  }
  return error instanceof Error ? error.message : String(error);
}

function secondsSince(started: number): string {
  const seconds = (performance.now() - started) / 1000;
  return seconds < 1 ? 'less than a second' : `${seconds.toFixed(1)} seconds`;
}
