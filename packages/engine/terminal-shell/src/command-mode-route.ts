import { loadSkillByTrigger } from '@goodvibes/engine/platform/platform/tools';
import { TemplateManager, parseTemplateArgs } from '@goodvibes/engine/platform/platform/templates';
import type { InputToken } from '@goodvibes/engine/platform/platform/core';
import { formatRefusal, readRefusal } from '@goodvibes/engine/errors';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils/native-error-summary';
import { activeTokens } from './renderer/theme.js';
import { commandHistoryLine, type CommandSecretArgs } from './command-registry.js';
export interface CommandRouteContext {
  readonly workspace: {
    readonly shellPaths?:
      | {
          readonly workingDirectory: string;
          readonly homeDirectory: string;
        }
      | undefined;
  };
  readonly executeCommand?: ((name: string, args: string[]) => Promise<boolean>) | undefined;
  readonly submitInput?: ((input: string) => unknown) | undefined;
  /** Sends text as a turn exactly as given (a skill's body is not composer input). */
  readonly submitTurn?: ((input: string) => unknown) | undefined;
}
export interface CommandRouteState<Context extends CommandRouteContext> {
  commandMode: boolean;
  prompt: string;
  cursorPos: number;
  autocomplete: {
    readonly isActive: boolean;
    reset(): void;
    moveUp(): void;
    moveDown(): void;
    update(query: string): void;
    /** The line with the highlighted completion past a described command's name in place, or undefined. */
    completeArgument?(prompt: string): string | undefined;
    getSelected():
      | {
          readonly name: string;
        }
      | null
      | undefined;
  } | null;
  /** Executed command lines are recalled with Up and Ctrl+R like sent messages. */
  inputHistory?: { add(text: string): void } | null | undefined;
  commandRegistry: {
    get(name: string): { readonly secretArgs?: CommandSecretArgs | undefined } | undefined;
    executeFromOwner(name: string, args: string[], context: Context, rawInput?: string | undefined): Promise<boolean>;
  } | null;
  commandContext?: Context | undefined;
  conversationManager: {
    dismissSplash(): void;
    log(
      message: string,
      style: {
        readonly fg: string;
      },
    ): unknown;
  } | null;
  readonly requestRender: () => void;
  readonly handleEscape: () => void;
}
const COMMAND_LINE_CURSOR_KEYS: readonly string[] = ['left', 'right', 'home', 'end'];

/**
 * What a person reads when a line that begins with `/` names no command (typed in command mode, or pasted whole): the line
 * is never sent to a model. `/secrets` is told where secrets are set now.
 */
export function unknownCommandMessage(name: string): string {
  if (name.toLowerCase() === 'secrets') {
    return 'There is no /secrets command: nothing was stored and nothing was sent. Secrets are set in the menu (the leader key, Ctrl+G unless you changed it, then m), in Permissions and safety, under Secrets, "store one".';
  }
  return `Unknown command: /${name}. Type /help for the commands; everything else is in the menu (the leader key, Ctrl+G unless you changed it, then m).`;
}

/**
 * What a person reads when a slash command fails: a refusal reads as its reason
 * and next step, any other error as the command's failure, never as a crash.
 */
export function commandFailureMessage(name: string, error: unknown): string {
  const refused = readRefusal(error);
  return refused ? formatRefusal(refused) : `Command /${name} failed: ${summarizeError(error)}`;
}

export async function resolveSlashSkillOrTemplate(
  name: string,
  args: readonly string[],
  ctx: Pick<CommandRouteContext, 'workspace' | 'submitTurn'> | undefined,
  surfaceRoot = '',
): Promise<{ readonly matched: boolean; readonly sent: boolean; readonly kind?: 'skill' | 'template' | undefined }> {
  const shellPaths = ctx?.workspace?.shellPaths;
  if (!shellPaths) return { matched: false, sent: false };
  const explicitSkillName = name.startsWith('skill:') ? name.slice('skill:'.length).trim() : null;
  const skillTrigger = explicitSkillName ? `/${explicitSkillName}` : `/${name}`;
  const skillContent = await loadSkillByTrigger(skillTrigger, {
    workingDirectory: shellPaths.workingDirectory,
    homeDirectory: shellPaths.homeDirectory,
    surfaceRoot,
  });
  const submitTurn = ctx?.submitTurn;
  if (skillContent) {
    if (!submitTurn) return { matched: true, sent: false, kind: 'skill' };
    const suffix = args.length > 0 ? `\n\n${args.join(' ')}` : '';
    submitTurn(`${skillContent}${suffix}`);
    return { matched: true, sent: true, kind: 'skill' };
  }
  if (!explicitSkillName) {
    const templates = new TemplateManager({
      projectRoot: shellPaths.workingDirectory,
      homeDirectory: shellPaths.homeDirectory,
    });
    const templateBody = templates.load(name);
    if (templateBody !== null) {
      if (!submitTurn) return { matched: true, sent: false, kind: 'template' };
      submitTurn(templates.expand(templateBody, parseTemplateArgs([...args])));
      return { matched: true, sent: true, kind: 'template' };
    }
  }
  return { matched: false, sent: false };
}

export function createCommandModeTokenHandler<Context extends CommandRouteContext, State extends CommandRouteState<Context>>(presentation: {
  readonly prepare: (
    context: Context,
    state: State,
    raw: string,
  ) =>
    | {
        readonly name: string;
        readonly args: string[];
        readonly context: Context;
      }
    | undefined;
  /** The product's surface folder, so `/<skill>` finds skills in `.goodvibes/<surface>/skills` too. */
  readonly surfaceRoot: string;
}) {
  function handleCommandModeToken(state: State, token: InputToken): boolean {
    if (!state.commandMode) return false;
    const closeCommandMode = (): void => {
      state.commandMode = false;
      state.autocomplete?.reset();
      state.prompt = '';
      state.cursorPos = 0;
    };
    if (token.type !== 'key') return false;
    if (token.logicalName === 'escape') {
      state.handleEscape();
      return true;
    }
    if (token.logicalName === 'up') {
      state.autocomplete?.moveUp();
      return true;
    }
    if (token.logicalName === 'down') {
      state.autocomplete?.moveDown();
      return true;
    }
    if (token.logicalName === 'tab') {
      const completed = state.autocomplete?.completeArgument?.(state.prompt);
      if (completed !== undefined) {
        state.prompt = completed;
        state.cursorPos = completed.length;
        state.autocomplete?.update(completed.slice(1));
        return true;
      }
      const selected = state.autocomplete?.getSelected();
      if (selected) {
        state.prompt = `/${selected.name} `;
        state.cursorPos = state.prompt.length;
        state.autocomplete?.reset();
      }
      return true;
    }
    if (token.logicalName === 'backspace') {
      if (state.cursorPos > 0) {
        state.prompt = state.prompt.slice(0, state.cursorPos - 1) + state.prompt.slice(state.cursorPos);
        state.cursorPos--;
      }
      if (state.prompt === '') {
        closeCommandMode();
        state.autocomplete?.reset();
      } else {
        state.autocomplete?.update(state.prompt.startsWith('/') ? state.prompt.slice(1) : '');
      }
      return true;
    }
    if (token.logicalName === 'enter') {
      const selectedCmd = state.autocomplete?.isActive ? state.autocomplete.getSelected() : undefined;
      const hasArgs = /\s/.test(state.prompt.trim());
      const originalCommand = selectedCmd && !hasArgs ? `/${selectedCmd.name}` : state.prompt;
      const raw = originalCommand.trim();
      if (raw.startsWith('/') && state.commandRegistry && state.commandContext) {
        closeCommandMode();
        const prepared = presentation.prepare(state.commandContext, state, raw);
        if (!prepared) return true;
        const { name, args, context: ctx } = prepared;
        const registered = state.commandRegistry.get(name);
        state.inputHistory?.add(commandHistoryLine(raw, name, args, registered?.secretArgs));
        const commandPromise = registered
          ? state.commandRegistry.executeFromOwner(name, args, ctx, originalCommand)
          : (ctx.executeCommand?.(name, args) ?? Promise.resolve(false));
        commandPromise
          .then(async (handled) => {
            if (handled) {
              state.requestRender();
            } else {
              const fallback = await resolveSlashSkillOrTemplate(name, args, state.commandContext, presentation.surfaceRoot);
              if (fallback.matched && fallback.sent) {
                return;
              }
              if (fallback.matched && !fallback.sent) {
                const label = fallback.kind === 'template' ? 'template' : 'skill';
                state.conversationManager?.log(`The ${label} /${name} was found, but this surface cannot send it as a message.`, { fg: activeTokens().error });
                state.requestRender();
              } else {
                state.conversationManager?.log(unknownCommandMessage(name), { fg: activeTokens().error });
                state.requestRender();
              }
            }
          })
          .catch((error: unknown) => {
            state.conversationManager?.log(commandFailureMessage(name, error), { fg: activeTokens().error });
            state.requestRender();
          });
      } else {
        closeCommandMode();
      }
      return true;
    }
    // Cursor keys fall through to the composer's key route, so a command line is edited like any other text.
    return !COMMAND_LINE_CURSOR_KEYS.includes(token.logicalName);
  }
  return handleCommandModeToken;
}
