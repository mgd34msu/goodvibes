import {
  answerLimitText,
  answerProblem,
  beforeQuestions,
  PLUGIN_SHOWS,
  type ApprovalAnswer,
  type ApprovalQuestion,
  type ApprovalRecord,
  type PluginQuestion,
  type PluginScreen,
  type PluginScreenEvent,
} from '@goodvibes/contracts';
import { fitsPattern } from '@goodvibes/sandbox';
import type { SlashCommandContext } from './commands.ts';
import {
  extractPluginPanelsFromList,
  formatPluginPanelActionResult,
  formatPluginPanelList,
  formatRenderedPluginPanel,
  type RenderedPluginPanelData,
} from './plugin-command.ts';
import { plainLines, sanitizeDisplayText } from './tui/ansi-sanitize.ts';
import { typedAfter } from './command-arguments.ts';
import { GOES_TO_CHAT, isYes, isYesNo } from './yes-no.ts';

export function formatPluginNotifyLine({ pluginId, message, level = 'info' }: { readonly pluginId: string; readonly message: string; readonly level?: string | undefined }): string {
  const levelTag = level && level !== 'info' ? ` (${sanitizeDisplayText(level)})` : '';
  return `Plugin ${sanitizeDisplayText(pluginId)}${levelTag}: ${sanitizeDisplayText(message)}`;
}

/** What a plugin says or shows with this event, a message as well as a line or a widget. */
export function pluginLineIn(event: { readonly type: string }): string | undefined {
  const { type, pluginId, message, level } = event as PluginScreenEvent;
  return type === PLUGIN_SHOWS && pluginId !== undefined && message?.trim() ? formatPluginNotifyLine({ pluginId, message, level }) : undefined;
}

/** What plugins show now and didn't show then, a line for each. */
export function newPluginLines(then: PluginScreen, now: PluginScreen): string[] {
  return (['lines', 'widgets'] as const).flatMap((place) => now[place]
    .filter((one) => !then[place].some(({ pluginId, key, text }) => pluginId === one.pluginId && key === one.key && text === one.text))
    .map(({ pluginId, text }) => formatPluginNotifyLine({ pluginId, message: text })));
}

/** Said in the terminals that show a question which has ended without them. */
export const pluginQuestionOver = ({ pluginId }: PluginQuestion): string => `The question of the plugin ${sanitizeDisplayText(pluginId)} is over.`;

export function formatPluginPromptLines(ev: PluginQuestion): string {
  const header = `The plugin ${sanitizeDisplayText(ev.pluginId)} asks: ${sanitizeDisplayText(ev.prompt)}`;
  if (ev.kind === 'confirm') {
    return `${header} (y or n; an empty line cancels)`;
  }
  if (ev.kind === 'select') {
    const items = (ev.choices ?? []).map((c, i) => `  ${i + 1}. ${sanitizeDisplayText(c)}`).join('\n');
    return `${header}${items ? `\n${items}` : ''}\n(Enter a number or the text; an empty line cancels)`;
  }
  return `${header}\n(Enter your answer; an empty line cancels)`;
}

/** An answer as it was typed. Only the line breaks go that a paste brings at its ends. */
function typedAnswer(rawLine: string): string {
  return rawLine.replace(/^[\r\n]+|[\r\n]+$/g, '');
}

/** Whether a line is no answer to the question of a plugin that takes only yes or no. Then it is for the chat. */
export const isBesidePluginPrompt = (ev: PluginQuestion, line: string): boolean => ev.kind === 'confirm' && !isYesNo(line);

/** The question once more, after a line that was for the chat. */
export const pluginPromptAgain = (ev: PluginQuestion): string => `${GOES_TO_CHAT}\n${formatPluginPromptLines(ev)}`;

export function parsePluginPromptAnswer(
  ev: PluginQuestion,
  rawLine: string,
): { readonly cancelled: boolean; readonly value?: string | boolean | undefined; readonly invalidReason?: string | undefined } {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return { cancelled: true };
  }
  if (ev.kind === 'confirm') return { cancelled: false, value: isYes(trimmed) };
  if (ev.kind === 'select') {
    const choices = ev.choices ?? [];
    const asNum = Number.parseInt(trimmed, 10);
    if (String(asNum) === trimmed && asNum >= 1 && asNum <= choices.length) {
      return { cancelled: false, value: choices[asNum - 1] };
    }
    const exact = choices.find((c) => c === trimmed)
      ?? choices.find((c) => c.toLowerCase() === trimmed.toLowerCase());
    if (exact !== undefined) {
      return { cancelled: false, value: exact };
    }
    return { cancelled: false, invalidReason: `Enter a number from 1 to ${choices.length} or one of the texts, or an empty line to cancel.` };
  }
  return { cancelled: false, value: typedAnswer(rawLine) };
}

/** Said under a question of an external program. */
export const QUESTION_HINT = 'Type a number or an answer, or n to decline.';

/** The same for a secret, where the terminal shows what is typed into the line. */
export const HIDDEN_QUESTION_HINT = 'Press Enter on an empty line to type the answer, hidden, or n to decline.';

/** The answers given so far to a card's questions, which are asked one after the other. They stay until all of them have arrived. */
export type QuestionProgress = Map<string, ApprovalAnswer[]>;

/** A text with the lines it was written in. Of several empty ones, one is left, and none at the beginning. */
const asWritten = (text: string): string[] =>
  plainLines(text).filter((line, i, lines) => line.trim() !== '' || (i > 0 && lines[i - 1]!.trim() !== ''));

/** A text in one line, for a card with room for a few lines only. */
export const inOneLine = (text: string): string[] => [sanitizeDisplayText(text)];

/** One question of a card with its numbered options, and before the first one what the program says to all of them. */
export function formatQuestionLines(card: Pick<ApprovalRecord, 'summary' | 'questions'>, index: number, linesOf = asWritten): string[] {
  const { questions = [] } = card;
  const question = questions[index];
  if (!question) return [];
  const before = index === 0 ? beforeQuestions(card) : undefined;
  const position = questions.length > 1 ? `Question ${index + 1} of ${questions.length}: ` : '';
  const [first = '', ...rest] = linesOf(question.question);
  return [
    ...(before ? linesOf(before) : []),
    `${position}${question.header ? `${sanitizeDisplayText(question.header)} - ` : ''}${first}`,
    ...rest,
    ...question.options.map((option, i) => {
      const about = option.description && option.description !== option.label ? ` - ${sanitizeDisplayText(option.description)}` : '';
      return `  ${i + 1}. ${sanitizeDisplayText(option.label)}${about}`;
    }),
    ...(question.multiSelect ? ['Several numbers, separated by commas, choose several.'] : []),
    ...(answerLimitText(question) ? [answerLimitText(question)!] : []),
    ...(question.required === false ? ['An empty line leaves it out.'] : []),
  ];
}

function parseQuestionAnswer(
  question: ApprovalQuestion,
  rawLine: string,
): { readonly declined: true } | { readonly answer: ApprovalAnswer } | { readonly invalidReason: string } {
  const trimmed = rawLine.trim();
  if (trimmed.toLowerCase() === 'n') return { declined: true };
  if (!trimmed) {
    return question.required === false ? { answer: { options: [] } } : { invalidReason: QUESTION_HINT };
  }
  const parts = question.multiSelect ? trimmed.split(',').map((p) => p.trim()) : [trimmed];
  const count = question.options.length;
  const fitting = (answer: ApprovalAnswer) => {
    const problem = answerProblem(question, answer, fitsPattern);
    return problem ? { invalidReason: problem } : { answer };
  };
  if (parts.every((p) => /^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= count)) {
    return fitting({ options: [...new Set(parts.map((p) => Number(p) - 1))] });
  }
  const named = question.options.findIndex((option) => option.label.toLowerCase() === trimmed.toLowerCase());
  if (named >= 0) return fitting({ options: [named] });
  if (question.allowText || count === 0) return fitting({ options: [], text: typedAnswer(rawLine) });
  return { invalidReason: `Choose 1-${count}, or n to decline.` };
}

/** Whether a line is a text of its own, and neither one of the options nor the n that declines. */
export function isOwnText(question: ApprovalQuestion, line: string): boolean {
  const parsed = parseQuestionAnswer(question, line);
  return 'answer' in parsed && parsed.answer.text !== undefined;
}

export type QuestionStep =
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'next' }
  | { readonly kind: 'send'; readonly approved: boolean; readonly answers?: ApprovalAnswer[] | undefined };

/** Take a typed line as the answer to the next question of a card. `isExact` takes every character of it as the answer. */
export function takeQuestionLine(
  card: Pick<ApprovalRecord, 'id' | 'questions'>,
  progress: QuestionProgress,
  rawLine: string,
  isExact = false,
): QuestionStep {
  const questions = card.questions ?? [];
  const given = progress.get(card.id) ?? [];
  const question = questions[given.length];
  if (!question) return { kind: 'send', approved: false };
  const parsed = isExact && rawLine ? { answer: { options: [], text: rawLine } } : parseQuestionAnswer(question, rawLine);
  if ('invalidReason' in parsed) return { kind: 'invalid', reason: parsed.invalidReason };
  if ('declined' in parsed) return { kind: 'send', approved: false };
  const answers = [...given, parsed.answer];
  if (answers.length === questions.length) return { kind: 'send', approved: true, answers };
  progress.set(card.id, answers);
  return { kind: 'next' };
}

/** Shared slash-command handler for `/panels` (opens TUI Panels modal when argumentless). */
export async function runPanelsSlashCommand(args: readonly string[], ctx: SlashCommandContext): Promise<void> {
  const panelId = args[0]?.trim();
  const actionId = args[1]?.trim();
  if (!panelId && ctx.openWorkspaceModal) {
    await ctx.openWorkspaceModal('panels');
    return;
  }
  const rawCols = typeof process.stdout.columns === 'number' && Number.isFinite(process.stdout.columns)
    ? process.stdout.columns
    : 80;
  const rawRows = typeof process.stdout.rows === 'number' && Number.isFinite(process.stdout.rows)
    ? process.stdout.rows
    : 24;
  const width = Math.max(40, Math.min(200, Math.floor(rawCols)));
  const height = Math.max(10, Math.min(80, Math.floor(rawRows)));

  if (!panelId) {
    const res = await ctx.client.call<Record<string, unknown>>('plugins.list', {});
    ctx.write(formatPluginPanelList(extractPluginPanelsFromList(res), '/panels'));
    return;
  }
  const place = { sessionId: ctx.sessionId, workspaceRoot: ctx.cwd };
  if (!actionId) {
    const rendered = await ctx.client.call<RenderedPluginPanelData>('plugins.renderPanel', {
      panelId,
      width,
      height,
      ...place,
    });
    ctx.write(formatRenderedPluginPanel(rendered, '/panels'));
    return;
  }
  const extraPayloadRaw = typedAfter(ctx, args, 2);
  let payload: unknown;
  if (extraPayloadRaw) {
    try {
      payload = JSON.parse(extraPayloadRaw);
    } catch {
      payload = extraPayloadRaw;
    }
  }
  const invoked = await ctx.client.call<Record<string, unknown>>('plugins.invokePanelAction', {
    panelId,
    actionId,
    ...place,
    ...(payload !== undefined ? { payload } : {}),
  });
  ctx.write(formatPluginPanelActionResult(panelId, actionId, invoked));
  try {
    const updated = await ctx.client.call<RenderedPluginPanelData>('plugins.renderPanel', {
      panelId,
      width,
      height,
      ...place,
    });
    ctx.write(formatRenderedPluginPanel(updated, '/panels'));
  } catch {
    // Panel may have been unregistered after invoking the action
  }
}
