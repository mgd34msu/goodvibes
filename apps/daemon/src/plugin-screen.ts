import { randomUUID } from 'node:crypto';
import {
  MAX_PLUGIN_TEXTS,
  NOTHING_SHOWN,
  PLUGIN_ASKS,
  PLUGIN_QUESTION_OVER,
  PLUGIN_SCREEN,
  PLUGIN_SHOWS,
  pluginScreenAfter,
  type PluginQuestion,
  type PluginScreenEvent,
} from '@goodvibes/contracts';
import type { PluginRuntimeUiNotification, PluginRuntimeUiPromptRequest } from '@goodvibes/tools-core';
import type { Note } from './http/change-notifications.ts';
import { isAdminPrincipal, isSessionScopedPrincipal, type AuthPrincipal } from './principal-isolation.ts';

type Answer = string | boolean | undefined;

const answerTo = ({ kind, choices }: PluginQuestion, value: Answer): Answer => {
  if (kind === 'confirm') return typeof value === 'boolean' ? value : undefined;
  if (typeof value !== 'string') return undefined;
  return kind === 'input' || choices?.includes(value) ? value : undefined;
};

/** The questions, lines and widgets of the plugins. An app gets all of it when it connects, and then what changes. */
export class PluginScreenKeeper {
  private shown = NOTHING_SHOWN;
  private readonly answers = new Map<string, (answer: Answer) => void>();

  constructor(private readonly send: (event: PluginScreenEvent) => void) {}

  /** For an app that has just connected. Nothing for one without full rights, which doesn't hear of changes either. */
  noteFor(principal: AuthPrincipal, ts: number): Note | undefined {
    if (!isAdminPrincipal(principal) || isSessionScopedPrincipal(principal)) return undefined;
    return { seq: 0, eventId: `live_${randomUUID().slice(0, 12)}`, ts, event: { type: PLUGIN_SCREEN, ...this.shown } };
  }

  private change(event: PluginScreenEvent): void {
    const next = pluginScreenAfter(this.shown, event);
    if (next === this.shown) return;
    this.shown = next;
    this.send(event);
  }

  /** False when the plugin shows as many as it can already. */
  show(notification: PluginRuntimeUiNotification): boolean {
    const event = { type: PLUGIN_SHOWS, ...notification };
    if (notification.kind === 'notify') {
      this.send(event);
      return true;
    }
    const own = this.shown[notification.kind === 'status' ? 'lines' : 'widgets'].filter(({ pluginId }) => pluginId === notification.pluginId);
    if (own.length >= MAX_PLUGIN_TEXTS && notification.message.trim() && !own.some(({ key }) => key === notification.key)) return false;
    this.change(event);
    return true;
  }

  /** Puts up a question until it is answered, or `over` says that nobody waits for the answer any more. */
  ask(request: PluginRuntimeUiPromptRequest, over: AbortSignal): Promise<Answer> {
    if (over.aborted) return Promise.resolve(undefined);
    const promptId = `pprompt_${randomUUID().slice(0, 12)}`;
    return new Promise((resolve) => {
      const end = (answer: Answer): void => {
        over.removeEventListener('abort', giveUp);
        this.answers.delete(promptId);
        this.change({ type: PLUGIN_QUESTION_OVER, promptId });
        resolve(answer);
      };
      const giveUp = (): void => end(undefined);
      over.addEventListener('abort', giveUp, { once: true });
      this.answers.set(promptId, end);
      this.change({ type: PLUGIN_ASKS, promptId, ...request });
    });
  }

  /** False when the question is over. */
  answer(promptId: string, value: Answer): boolean {
    const end = this.answers.get(promptId);
    const question = this.shown.questions.find((one) => one.promptId === promptId);
    if (!end || !question) return false;
    end(answerTo(question, value));
    return true;
  }

  /** Takes away the lines and widgets of a plugin. */
  clear(pluginId: string): void {
    const own = (of: { readonly pluginId: string }): boolean => of.pluginId === pluginId;
    for (const { key } of this.shown.lines.filter(own)) this.change({ type: PLUGIN_SHOWS, pluginId, kind: 'status', key, message: '' });
    for (const { key } of this.shown.widgets.filter(own)) this.change({ type: PLUGIN_SHOWS, pluginId, kind: 'widget', key, message: '' });
  }
}
