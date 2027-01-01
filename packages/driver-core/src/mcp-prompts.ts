/**
 * A question an MCP server asks the user in the middle of a program's work, shown as an approval card.
 * A form that wants a yes is answered with the choices that mean what the button says. One that wants to
 * know something is asked field by field.
 */
import { readAskedForm, withNulls, type ApprovalAnswer } from '@goodvibes/contracts';
import { formAsQuestions, unshownQuestionNote, type ElicitationForm } from './elicitation-form.ts';
import type { DriverApprovalRequest } from './index.ts';
import { questionRequest } from './questions.ts';

type Fields = Readonly<Record<string, unknown>>;

export interface McpPrompt {
  readonly serverName: string;
  readonly message: string;
  readonly mode?: string | undefined;
  readonly requestedSchema?: unknown;
  readonly meta?: unknown;
  /** Codex says beside the form what may be remembered, and takes the same back. */
  readonly codex: boolean;
}

export type McpPromptChoice = 'once' | 'session' | 'always' | 'no';
type LastingChoice = Extract<McpPromptChoice, 'session' | 'always'>;

export interface McpPromptReply {
  readonly action: 'accept' | 'decline' | 'cancel';
  readonly content?: Record<string, unknown>;
  readonly _meta?: { readonly persist: LastingChoice };
}

interface FormField {
  readonly name: string;
  readonly schema: Fields;
  readonly isRequired: boolean;
}

interface FieldOption {
  readonly value: string;
  /** What the server calls it for the user, which can take back what the value seems to say. */
  readonly label: string;
}

const PLAIN_YES = /^(?:once|accept|approve|allow)(?:[\s_-]*(?:once(?:[\s_-]*only)?|this[\s_-]*time))?$/i;
const CODEX_APP_IN_MESSAGE = /^\s*Allow ChatGPT to use (.+?)\s*\??\s*$/i;

const ALWAYS_WORDS = new Set(['always', 'permanent', 'permanently', 'forever', 'persistent', 'persistently']);
/** Words that say nothing but how long, together with those that name the length. */
const FILLER_WORDS = new Set(['for', 'this', 'the', 'current', 'whole', 'entire', 'rest', 'of', 'during', 'in', 'only']);
const YES_WORDS = new Set([
  'allow', 'allowed', 'accept', 'accepted', 'approve', 'approved', 'yes', 'ok', 'okay', 'grant', 'permit',
  'authorize', 'authorise', 'trust', 'confirm', 'agree', 'enable', 'remember',
]);
const NO_WORDS = new Set([
  'no', 'not', 'never', 'none', 'dont', 'cant', 'cannot', 'wont', 'deny', 'denied', 'decline', 'reject', 'refuse',
  'block', 'disallow', 'forbid', 'prevent', 'disable', 'cancel', 'abort', 'stop', 'skip', 'revoke', 'forget',
]);

function asFields(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Whole words, so that "unblock" does not count as "block"; `alwaysAllow` is two. */
function wordsOf(text: string): string[] {
  return text
    .replace(/['\u2019]/g, '')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/\P{L}+/u)
    .filter(Boolean);
}

/** How long a text says something holds; one that names both means the session. */
function lengthNamed(words: readonly string[]): LastingChoice | undefined {
  if (words.includes('session') || words.includes('sessions')) return 'session';
  return words.some((word) => ALWAYS_WORDS.has(word)) ? 'always' : undefined;
}

function refuses(option: FieldOption): boolean {
  return [...wordsOf(option.value), ...wordsOf(option.label)].some((word) => NO_WORDS.has(word));
}

function saysYes(option: FieldOption, choice: Exclude<McpPromptChoice, 'no'>): boolean {
  if (refuses(option)) return false;
  if (choice === 'once') {
    return PLAIN_YES.test(option.value.trim()) && lengthNamed(wordsOf(option.label)) === undefined;
  }
  const words = wordsOf(option.value);
  if (lengthNamed(words) !== choice) return false;
  return words.some((word) => YES_WORDS.has(word))
    || words.every((word) => FILLER_WORDS.has(word) || lengthNamed([word]) !== undefined);
}

function optionsOf(schema: Fields): FieldOption[] {
  if (Array.isArray(schema['enum'])) {
    const labels: readonly unknown[] = Array.isArray(schema['enumNames']) ? schema['enumNames'] : [];
    return schema['enum'].flatMap((value, i) => (typeof value === 'string' ? [{ value, label: asText(labels[i]) }] : []));
  }
  if (!Array.isArray(schema['oneOf'])) return [];
  return schema['oneOf'].flatMap((entry) => {
    const { const: value, title } = asFields(entry) ?? {};
    return typeof value === 'string' ? [{ value, label: asText(title) }] : [];
  });
}

/** Undefined when there is no form, or none that can be read. */
function readForm(schema: unknown): readonly FormField[] | undefined {
  const form = readAskedForm(schema)?.schema;
  if (!form) return undefined;
  const properties = asFields(form['properties']) ?? {};
  const required: readonly unknown[] = Array.isArray(form['required']) ? form['required'] : [];
  const fields: FormField[] = [];
  for (const [name, value] of Object.entries(properties)) {
    const field = asFields(value);
    if (!field) return undefined;
    fields.push({ name, schema: field, isRequired: required.includes(name) });
  }
  // One that is demanded but not described can never be filled in.
  for (const name of required) {
    if (typeof name === 'string' && !Object.hasOwn(properties, name)) fields.push({ name, schema: {}, isRequired: true });
  }
  return fields;
}

/** A tick box for keeping the answer. */
function isRememberBox({ name, schema }: FormField): boolean {
  if (schema['type'] !== 'boolean') return false;
  return name === 'persist'
    || [name, asText(schema['title']), asText(schema['description'])].some((text) => lengthNamed(wordsOf(text)) !== undefined);
}

function fieldValue(field: FormField, choice: Exclude<McpPromptChoice, 'no'>, codex: boolean): unknown {
  const option = optionsOf(field.schema).find((candidate) => saysYes(candidate, choice));
  if (option) return option.value;
  if (isRememberBox(field)) return choice === 'always';
  // Only Codex shows what a form is filled in with. Elsewhere it would grant what the user never saw.
  return codex ? field.schema['default'] ?? undefined : undefined;
}

/** The questions of a form that a yes doesn't answer. Codex shows by itself what it fills a form in with. */
function questionsOf(prompt: McpPrompt): ElicitationForm | undefined {
  if (prompt.mode === 'url' || !readForm(prompt.requestedSchema)?.length) return undefined;
  const { action, content = {} } = answerOfButton(prompt, 'once');
  // A null only stands for what was left empty.
  const filled = Object.values(content);
  const isAnswered = action === 'accept' && (filled.some((value) => value !== null) || (prompt.codex && filled.length === 0));
  const form = isAnswered ? undefined : formAsQuestions(prompt.requestedSchema, prompt.message.replace(/\s+/g, ' ').trim());
  return typeof form === 'string' ? undefined : form;
}

/** What the server gets back. `answers` are those to the questions of `mcpPromptRequest`, when it has any. */
export function mcpPromptAnswer(prompt: McpPrompt, choice: McpPromptChoice, answers?: readonly ApprovalAnswer[]): McpPromptReply {
  if (choice === 'no') return { action: 'decline' };
  const form = questionsOf(prompt);
  if (!form) return answerOfButton(prompt, choice);
  const content = answers && form.content(answers);
  return content ? { action: 'accept', content: { ...content } } : { action: 'cancel' };
}

function answerOfButton(prompt: McpPrompt, choice: Exclude<McpPromptChoice, 'no'>): McpPromptReply {
  // Opening the link and seeing it through takes more than a button.
  if (prompt.mode === 'url') return { action: 'cancel' };
  const kept: Pick<McpPromptReply, '_meta'> = prompt.codex && choice !== 'once' ? { _meta: { persist: choice } } : {};
  const form = readForm(prompt.requestedSchema);
  if (!form) return prompt.codex ? { action: 'accept', ...kept } : { action: 'cancel' };
  const filled: [string, unknown][] = [];
  for (const field of form) {
    const value = fieldValue(field, choice, prompt.codex);
    if (value !== undefined) filled.push([field.name, value]);
    else if (field.isRequired) return { action: 'cancel' };
  }
  return { action: 'accept', content: withNulls(readAskedForm(prompt.requestedSchema) ?? { mayBeNull: [] }, Object.fromEntries(filled)), ...kept };
}

/** Whether the user can settle it on a card. */
export function canShowMcpPrompt(prompt: McpPrompt): boolean {
  return questionsOf(prompt) !== undefined || answerOfButton(prompt, 'once').action === 'accept';
}

/** What the chat says about one that the user can't settle on a card. */
export function unshownPromptNote(prompt: McpPrompt): string {
  const form = prompt.mode === 'url' ? 'It wants a page opened in the browser for it.' : formAsQuestions(prompt.requestedSchema, prompt.message);
  const why = typeof form === 'string' ? form : 'It came without a form for the answer.';
  return unshownQuestionNote(`The MCP server "${prompt.serverName}"`, prompt.message, why);
}

function isOffered(prompt: McpPrompt, choice: LastingChoice): boolean {
  if (prompt.codex) {
    const meta = asFields(prompt.meta) ?? {};
    const persist = meta['persist'];
    if (Array.isArray(persist) ? persist.includes(choice) : persist === choice) return true;
    if (choice === 'always' && meta['allowPersistentApproval'] === true) return true;
  }
  return (readForm(prompt.requestedSchema) ?? []).some((field) =>
    optionsOf(field.schema).some((option) => saysYes(option, choice))
    || (prompt.codex && choice === 'always' && isRememberBox(field)));
}

function canLast(prompt: McpPrompt, choice: LastingChoice): boolean {
  return isOffered(prompt, choice) && mcpPromptAnswer(prompt, choice).action === 'accept';
}

/** Whether one of the answers holds for the session. */
export function offersSessionAnswer(prompt: McpPrompt): boolean {
  return canLast(prompt, 'session');
}

/** The app a Codex prompt is about, or the server it came through. */
export function mcpPromptAppName(prompt: McpPrompt): string {
  const meta = asFields(prompt.meta) ?? {};
  const target = asFields(meta['target']) ?? {};
  const call = asFields(meta['tool_params']) ?? {};
  const names = [
    meta['app_name'], meta['appName'], meta['app'],
    target['app'], target['name'],
    call['app_name'], call['app'],
    CODEX_APP_IN_MESSAGE.exec(prompt.message)?.[1],
    meta['connector_name'], meta['connectorName'],
  ];
  return names.map(asText).find(Boolean) ?? prompt.serverName;
}

export function mcpPromptRequest(prompt: McpPrompt, callId: string, askedBy: string): DriverApprovalRequest {
  const toolName = `mcp__${prompt.serverName}`;
  const form = questionsOf(prompt);
  if (form) return { ...questionRequest({ callId, toolName, questions: form.questions, askedBy }), summary: form.summary };
  return {
    callId,
    toolName,
    riskClass: 'exec',
    summary: prompt.message.replace(/\s+/g, ' ').trim() || `${prompt.serverName} asks for approval`,
    askedBy,
    scopes: ['once', ...(['session', 'always'] as const).filter((choice) => canLast(prompt, choice))],
  };
}
