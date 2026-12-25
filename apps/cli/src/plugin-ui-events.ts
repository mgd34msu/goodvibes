import { answerProblem, choiceLimitText, type ApprovalAnswer, type ApprovalQuestion, type ApprovalRecord } from '@goodvibes/contracts';
import type { SlashCommandContext } from './commands.ts';
import {
  extractPluginPanelsFromList,
  formatPluginPanelActionResult,
  formatPluginPanelList,
  formatRenderedPluginPanel,
  type RenderedPluginPanelData,
} from './plugin-command.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

export interface ParsedPluginNotifyEvent {
  readonly pluginId: string;
  readonly kind: string;
  readonly key?: string | undefined;
  readonly level: string;
  readonly message: string;
}

export interface ParsedPluginChangedEvent {
  readonly pluginId?: string | undefined;
  readonly action?: string | undefined;
}

export interface ParsedPluginPromptEvent {
  readonly promptId: string;
  readonly pluginId: string;
  readonly kind: 'select' | 'confirm' | 'input';
  readonly prompt: string;
  readonly choices?: readonly string[] | undefined;
  readonly sessionId?: string | undefined;
}

export function parsePluginNotifyEvent(rawEvent: unknown): ParsedPluginNotifyEvent | null {
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return null;
  const rec = rawEvent as Record<string, unknown>;
  if (rec['type'] !== 'plugin.notify') return null;
  const kind = typeof rec['kind'] === 'string' && rec['kind'].trim() ? rec['kind'].trim().toLowerCase() : 'notify';
  const message = typeof rec['message'] === 'string' ? rec['message'] : '';
  const isSlotUpdate = kind === 'status' || kind === 'widget';
  if (!isSlotUpdate && !message.trim()) return null;
  const pluginId = typeof rec['pluginId'] === 'string' && rec['pluginId'].trim()
    ? rec['pluginId'].trim()
    : 'plugin';
  const key = typeof rec['key'] === 'string' && rec['key'].trim() ? rec['key'].trim() : undefined;
  const level = typeof rec['level'] === 'string' && rec['level'].trim() ? rec['level'].trim().toLowerCase() : 'info';
  return {
    pluginId,
    kind,
    ...(key !== undefined ? { key } : {}),
    level,
    message,
  };
}

export function parsePluginChangedEvent(rawEvent: unknown): ParsedPluginChangedEvent | null {
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return null;
  const rec = rawEvent as Record<string, unknown>;
  if (rec['type'] !== 'plugin.changed') return null;
  const pluginId = typeof rec['pluginId'] === 'string' && rec['pluginId'].trim()
    ? rec['pluginId'].trim()
    : undefined;
  const action = typeof rec['action'] === 'string' && rec['action'].trim()
    ? rec['action'].trim().toLowerCase()
    : undefined;
  return {
    ...(pluginId !== undefined ? { pluginId } : {}),
    ...(action !== undefined ? { action } : {}),
  };
}

export function parsePluginPromptEvent(rawEvent: unknown): ParsedPluginPromptEvent | null {
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return null;
  const rec = rawEvent as Record<string, unknown>;
  if (rec['type'] !== 'plugin.prompt') return null;
  const promptId = typeof rec['promptId'] === 'string' && rec['promptId'].trim() ? rec['promptId'].trim() : '';
  const prompt = typeof rec['prompt'] === 'string' ? rec['prompt'] : '';
  const rawKind = rec['kind'];
  if (!promptId || !prompt.trim()) return null;
  if (rawKind !== 'select' && rawKind !== 'confirm' && rawKind !== 'input') return null;
  const pluginId = typeof rec['pluginId'] === 'string' && rec['pluginId'].trim()
    ? rec['pluginId'].trim()
    : 'plugin';
  const choices = rawKind === 'select' && Array.isArray(rec['choices'])
    ? rec['choices'].filter((c): c is string => typeof c === 'string')
    : undefined;
  const sessionId = typeof rec['sessionId'] === 'string' && rec['sessionId'].trim()
    ? rec['sessionId'].trim()
    : undefined;
  return {
    promptId,
    pluginId,
    kind: rawKind,
    prompt,
    ...(choices ? { choices } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

export function formatPluginNotifyLine(ev: ParsedPluginNotifyEvent): string {
  const levelTag = ev.level && ev.level !== 'info' ? ` (${sanitizeDisplayText(ev.level)})` : '';
  return `[plugin:${sanitizeDisplayText(ev.pluginId)}]${levelTag} ${sanitizeDisplayText(ev.message)}`;
}

export function formatPluginPromptLines(ev: ParsedPluginPromptEvent): string {
  const header = `[plugin:${sanitizeDisplayText(ev.pluginId)} ${ev.kind}] ${sanitizeDisplayText(ev.prompt)}`;
  if (ev.kind === 'confirm') {
    return `${header} (y/n, or empty to cancel)`;
  }
  if (ev.kind === 'select') {
    const items = (ev.choices ?? []).map((c, i) => `  ${i + 1}. ${sanitizeDisplayText(c)}`).join('\n');
    return `${header}${items ? `\n${items}` : ''}\n(Enter choice number/text, or empty to cancel)`;
  }
  return `${header}\n(Enter response, or empty to cancel)`;
}

export function parsePluginPromptAnswer(
  ev: ParsedPluginPromptEvent,
  rawLine: string,
): { readonly cancelled: boolean; readonly value?: string | boolean | undefined; readonly invalidReason?: string | undefined } {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed === '/cancel') {
    return { cancelled: true };
  }
  if (ev.kind === 'confirm') {
    if (/^(y|yes|true|1)$/i.test(trimmed)) return { cancelled: false, value: true };
    if (/^(n|no|false|0)$/i.test(trimmed)) return { cancelled: false, value: false };
    return { cancelled: false, invalidReason: 'Expected y/yes or n/no (or empty to cancel).' };
  }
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
    return { cancelled: false, invalidReason: `Choose 1-${choices.length} or a listed option (or empty to cancel).` };
  }
  return { cancelled: false, value: rawLine };
}

/** Said under a question of an external program. */
export const QUESTION_HINT = 'Type a number or an answer, or n to decline.';

/** The same for a secret, where the terminal shows what is typed into the line. */
export const HIDDEN_QUESTION_HINT = 'Press Enter on an empty line to type the answer, hidden, or n to decline.';

/** The answers given so far to a card's questions, which are asked one after the other. */
export type QuestionProgress = Map<string, ApprovalAnswer[]>;

/** One question with its numbered options. */
export function formatQuestionLines(question: ApprovalQuestion, index: number, total: number): string[] {
  const position = total > 1 ? `Question ${index + 1} of ${total}: ` : '';
  return [
    `${position}${sanitizeDisplayText(question.question)}`,
    ...question.options.map((option, i) => {
      const about = option.description && option.description !== option.label ? ` - ${sanitizeDisplayText(option.description)}` : '';
      return `  ${i + 1}. ${sanitizeDisplayText(option.label)}${about}`;
    }),
    ...(question.multiSelect ? ['Several numbers, separated by commas, choose several.'] : []),
    ...(choiceLimitText(question) ? [choiceLimitText(question)!] : []),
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
    const problem = answerProblem(question, answer);
    return problem ? { invalidReason: problem } : { answer };
  };
  if (parts.every((p) => /^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= count)) {
    return fitting({ options: [...new Set(parts.map((p) => Number(p) - 1))] });
  }
  const named = question.options.findIndex((option) => option.label.toLowerCase() === trimmed.toLowerCase());
  if (named >= 0) return fitting({ options: [named] });
  if (question.allowText || count === 0) return fitting({ options: [], text: trimmed });
  return { invalidReason: `Choose 1-${count}, or n to decline.` };
}

/** Whether a line is a text of its own, and neither one of the options nor the n that declines. */
export function isOwnText(question: ApprovalQuestion, line: string): boolean {
  const parsed = parseQuestionAnswer(question, line);
  return 'answer' in parsed && parsed.answer.text !== undefined;
}

/** A typed line that is a slash command rather than an answer; a path such as `/tmp/x` is an answer. */
export function isCommandWhileAsked(line: string): boolean {
  return /^\/[a-z][\w-]*(?:\s|$)/i.test(line.trim()) || /^:(?:q|wq|qa|q!)$/.test(line.trim());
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
  if (!question) {
    progress.delete(card.id);
    return { kind: 'send', approved: false };
  }
  const parsed = isExact && rawLine ? { answer: { options: [], text: rawLine } } : parseQuestionAnswer(question, rawLine);
  if ('invalidReason' in parsed) return { kind: 'invalid', reason: parsed.invalidReason };
  if ('declined' in parsed) {
    progress.delete(card.id);
    return { kind: 'send', approved: false };
  }
  const answers = [...given, parsed.answer];
  if (answers.length < questions.length) {
    progress.set(card.id, answers);
    return { kind: 'next' };
  }
  progress.delete(card.id);
  return { kind: 'send', approved: true, answers };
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
  if (!actionId) {
    const rendered = await ctx.client.call<RenderedPluginPanelData>('plugins.renderPanel', {
      panelId,
      width,
      height,
    });
    ctx.write(formatRenderedPluginPanel(rendered, '/panels'));
    return;
  }
  const extraPayloadRaw = args.slice(2).join(' ').trim();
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
    ...(payload !== undefined ? { payload } : {}),
  });
  ctx.write(formatPluginPanelActionResult(panelId, actionId, invoked));
  try {
    const updated = await ctx.client.call<RenderedPluginPanelData>('plugins.renderPanel', {
      panelId,
      width,
      height,
    });
    ctx.write(formatRenderedPluginPanel(updated, '/panels'));
  } catch {
    // Panel may have been unregistered after invoking the action
  }
}
