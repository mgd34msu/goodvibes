import { firstChars } from './text-truncation.ts';

/** A question of a plugin. It is there until it is answered or the plugin doesn't wait for it any more. */
export interface PluginQuestion {
  readonly promptId: string;
  readonly pluginId: string;
  readonly kind: 'select' | 'confirm' | 'input';
  readonly prompt: string;
  readonly choices?: readonly string[] | undefined;
  /** The chat whose tool, hook or command asks. */
  readonly sessionId?: string | undefined;
}

/** A line or a widget of a plugin. Each `key` has one text, the last that was set. */
export interface PluginText {
  readonly pluginId: string;
  readonly key: string;
  readonly text: string;
}

/** What plugins show besides their panels. */
export interface PluginScreen {
  readonly questions: readonly PluginQuestion[];
  readonly lines: readonly PluginText[];
  readonly widgets: readonly PluginText[];
}

/** Brings all of it, to an app that has just connected. */
export const PLUGIN_SCREEN = 'plugin.screen';
/** A question was put up. */
export const PLUGIN_ASKS = 'plugin.prompt';
/** A question is over, whether it was answered or not. */
export const PLUGIN_QUESTION_OVER = 'plugin.prompt_over';
/** A line or a widget changed; one without a text is gone. With the kind `notify` it is a message to be shown once. */
export const PLUGIN_SHOWS = 'plugin.notify';

/** What the answer to a question that is over says. */
export const PLUGIN_QUESTION_IS_OVER = 'This question is over.';

export const NOTHING_SHOWN: PluginScreen = { questions: [], lines: [], widgets: [] };

const withText = (texts: readonly PluginText[], { pluginId, key, text }: PluginText): readonly PluginText[] => {
  const at = texts.findIndex((one) => one.pluginId === pluginId && one.key === key);
  if (!text.trim()) return at < 0 ? texts : texts.filter((_, index) => index !== at);
  if (at < 0) return [...texts, { pluginId, key, text }];
  return texts[at]!.text === text ? texts : texts.map((one, index) => (index === at ? { pluginId, key, text } : one));
};

/** One of the events above, as it is sent. */
export interface PluginScreenEvent extends Partial<PluginScreen>, Partial<Omit<PluginQuestion, 'kind'>> {
  readonly type: string;
  readonly kind?: PluginQuestion['kind'] | 'notify' | 'status' | 'widget' | undefined;
  readonly key?: string | undefined;
  readonly message?: string | undefined;
  readonly level?: string | undefined;
}

export interface PluginMessage {
  readonly pluginId: string;
  readonly message: string;
  readonly level: string;
}

/** The message that is shown once, when this event brings one. */
export function pluginMessageIn(event: { readonly type: string }): PluginMessage | undefined {
  const { type, kind, pluginId, message, level = 'info' } = event as PluginScreenEvent;
  return type === PLUGIN_SHOWS && kind === 'notify' && pluginId !== undefined && message?.trim() ? { pluginId, message, level } : undefined;
}

/** What the plugins show after an event. It stays the same object when the event is about something else or changes nothing. */
export function pluginScreenAfter(screen: PluginScreen, event: { readonly type: string }): PluginScreen {
  const { type, questions = [], lines = [], widgets = [], promptId, pluginId, kind, key, message = '', prompt, choices, sessionId } = event as PluginScreenEvent;
  switch (type) {
    case PLUGIN_SCREEN:
      return { questions, lines, widgets };
    case PLUGIN_ASKS: {
      if (promptId === undefined || pluginId === undefined || prompt === undefined) return screen;
      if (kind !== 'select' && kind !== 'confirm' && kind !== 'input') return screen;
      if (screen.questions.some((one) => one.promptId === promptId)) return screen;
      return { ...screen, questions: [...screen.questions, { promptId, pluginId, kind, prompt, choices, sessionId }] };
    }
    case PLUGIN_QUESTION_OVER: {
      const left = screen.questions.filter((one) => one.promptId !== promptId);
      return left.length === screen.questions.length ? screen : { ...screen, questions: left };
    }
    case PLUGIN_SHOWS: {
      if (pluginId === undefined || key === undefined || (kind !== 'status' && kind !== 'widget')) return screen;
      const place = kind === 'status' ? 'lines' : 'widgets';
      const texts = withText(screen[place], { pluginId, key, text: message });
      return texts === screen[place] ? screen : { ...screen, [place]: texts };
    }
    default:
      return screen;
  }
}

/** So many lines, and as many widgets, one plugin shows at most. */
export const MAX_PLUGIN_TEXTS = 64;
const MAX_PLUGIN_TEXT_CHARS = 100_000;
/** Of a question with its choices. */
export const MAX_PLUGIN_QUESTION_CHARS = 1_000_000;

/** A line or a widget as the apps get it: whole, or its beginning with how much more there was. */
export function shownPluginText(text: string): string {
  const left = text.length - MAX_PLUGIN_TEXT_CHARS;
  return left > 0 ? `${firstChars(text, MAX_PLUGIN_TEXT_CHARS)}\n[${left} characters more, which are left out here.]` : text;
}
