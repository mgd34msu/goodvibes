/**
 * owner-submission.ts, how what the owner typed or said becomes a turn or a
 * shell command.
 *
 * Only text typed into the composer has a grammar: `@model:` switches the
 * model, `!` runs a shell command, `!#` pins a memory and sends, `# ` saves a
 * note without sending. Text sent as given (skill bodies, retries, templates,
 * forms) and speech go straight to a turn, so words that arrived by voice are
 * never run as a shell command.
 *
 * Extracted from main() so the routing is one module taking the shell's parts
 * as ports; interactive.ts keeps the turn itself (sendOwnerTurn) and the model
 * switch.
 */
import type { ContentPart } from '@goodvibes/engine/platform/platform/providers';
import type { NoticeLevel, OrchestratorUserInputOptions } from '@goodvibes/engine/platform/platform/core';
import { firePreInputHook, firePreShellHook, type HookDispatcherFire } from '@goodvibes/engine/platform/platform/hooks';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { captureNativeConversationInput, type ProductInputContext } from '@goodvibes/engine/terminal-shell/native';
import { createShellCommandTracker, readComposerMarker } from '@goodvibes/engine/terminal-shell/submission-router';
import { SHELL_USAGE_HINT, type ShellPassthrough, type ShellRunResult } from '@goodvibes/engine/terminal-shell/shell-passthrough';
import { applyComposerCapture, shouldSendAfterCapture, splitAtModelDirectives, type ComposerCaptureDeps } from '../input/composer-capture.ts';
import { createSpokenTurnInputOptions } from '../audio/spoken-turn-model-routing.ts';

export interface OwnerSubmissionPorts {
  /** Runs `!` commands; its buffered output goes in front of the next turn, which waits for a running one to finish. */
  readonly shellPassthrough: Pick<ShellPassthrough, 'run' | 'consumeContext'>;
  readonly workingDir: string;
  readonly sessionMemoryStore: ComposerCaptureDeps['sessionMemoryStore'];
  /** Every submission starts here (readings cancelled, view back at the bottom, splash retired). */
  readonly begin: () => void;
  /** `@model:<id> prompt`: switch, then hand the rest back to `submitCaptured`, or hold it when the switch did not land. */
  readonly switchModels: (models: readonly string[], rest: string, content: ContentPart[] | undefined, options: ProductInputContext) => void;
  /** Starts the turn. */
  readonly sendTurn: (text: string, content: ContentPart[] | undefined, inputOptions: OrchestratorUserInputOptions | undefined) => void;
  /** Optional mid-turn steer handler when a turn is already running; returns true if steered live. */
  readonly steerTurn?: ((text: string, inputOptions: OrchestratorUserInputOptions | undefined) => boolean) | undefined;
  /** Optional draft restoration when input is refused or blocked by a Pre:input:submit hook. */
  readonly restoreDraft?: ((text: string) => void) | undefined;
  readonly notify: (message: string, level?: NoticeLevel) => void;
  /** A `!` command's output, drawn in the transcript where it ran. */
  readonly showShellOutput: (result: ShellRunResult) => void;
  readonly render: () => void;
  /** Optional hook dispatcher for Pre:input:submit and fail-closed Pre:shell:run hooks. */
  readonly hookDispatcher?: HookDispatcherFire | undefined;
  readonly getSessionId?: (() => string) | undefined;
}

export interface OwnerSubmission {
  /** Text typed into the composer: its grammar applies. */
  readonly submitInput: (text: string, content?: ContentPart[], options?: ProductInputContext) => void;
  /** Composer text after its `@model:` directives were handled. */
  readonly submitCaptured: (text: string, content: ContentPart[] | undefined, options: ProductInputContext) => void;
  /** Text sent as a turn exactly as given. */
  readonly submitTurn: (text: string, content?: ContentPart[], options?: ProductInputContext) => void;
  /** A transcript from the microphone: sent as said. */
  readonly submitSpeech: (text: string) => void;
  /** Resolves once every `!` command started here has finished. */
  readonly shellCommandsSettled: () => Promise<void>;
}

export function createOwnerSubmission(ports: OwnerSubmissionPorts): OwnerSubmission {
  // A message sent while a `!` command runs waits for it, so its output goes with that message.
  const shellCommands = createShellCommandTracker({
    notify: (message) => ports.notify(message, 'info'),
    render: ports.render,
    sendFailed: (error) => {
      ports.notify(`Your message was not sent: ${summarizeError(error)}`, 'error');
      ports.render();
    },
  });

  const runShellCommand = (command: string, includeContext: boolean): void => {
    if (!command) {
      ports.notify(SHELL_USAGE_HINT);
      ports.render();
      return;
    }
    let trackedCommand = command;
    const executeShell = async (): Promise<void> => {
      const sessionId = ports.getSessionId?.() ?? '';
      const gate = await firePreShellHook(ports.hookDispatcher, sessionId, {
        command,
        includeContext,
        workingDir: ports.workingDir,
      });
      if (!gate.allowed) {
        trackedCommand = '';
        ports.notify(`[Shell] Blocked by Pre:shell:run hook: ${gate.reason ?? 'denied'}`, 'warning');
        ports.render();
        return;
      }
      const effectiveCommand = gate.command.trim();
      if (!effectiveCommand) {
        trackedCommand = '';
        ports.notify('[Shell] Skipped: Pre:shell:run hook rewrote command to empty.', 'warning');
        ports.render();
        return;
      }
      trackedCommand = effectiveCommand;
      ports.notify(includeContext ? `[Shell] $ ${effectiveCommand}` : `[Shell (no-context)] $ ${effectiveCommand}`);
      ports.render();
      const result = await ports.shellPassthrough.run(effectiveCommand, ports.workingDir, { includeContext });
      ports.showShellOutput(result);
    };
    const run = executeShell().catch((error: unknown) => {
      ports.notify(`[Shell] Failed to run: ${summarizeError(error)}`, 'error');
    });
    if (includeContext) {
      void shellCommands.track(() => trackedCommand, run).then(() => ports.render());
    } else {
      void run.then(() => ports.render());
    }
  };

  const combineHookText = (rewritten: string, additionalContext?: string): string => {
    if (!additionalContext) return rewritten;
    return rewritten.trim().length > 0
      ? `${rewritten}\n\n[Pre:input:submit hook] ${additionalContext}`
      : `[Pre:input:submit hook] ${additionalContext}`;
  };

  // `!` / `!!` runs a shell command (typed input only, never speech), `!#` pins and sends, `# ` saves a note without sending.
  const submitCaptured = (text: string, content: ContentPart[] | undefined, options: ProductInputContext): void => {
    const marker = readComposerMarker(text);
    if (marker.kind === 'shell' && !options.spokenOutput) {
      runShellCommand(marker.body, marker.includeContext);
      return;
    }
    if (marker.kind === 'note') {
      applyComposerCapture(text, {
        sessionMemoryStore: ports.sessionMemoryStore,
        notify: (message) => ports.notify(message),
      });
      ports.render();
      return;
    }
    if (marker.kind === 'memory-pin' && !marker.body) {
      applyComposerCapture(text, {
        sessionMemoryStore: ports.sessionMemoryStore,
        notify: (message) => ports.notify(message),
      });
      ports.render();
      return;
    }
    const candidateText = marker.kind === 'memory-pin' ? marker.body : text;
    const draft = options.source?.text ?? text;
    if (!shouldSendAfterCapture({ text: candidateText, captured: marker.kind === 'memory-pin' }, Boolean(content))) {
      ports.render();
      return;
    }
    const inputOptions = options.spokenOutput ? createSpokenTurnInputOptions() : undefined;
    const dispatch = (finalText: string, pinBody?: string): void => {
      if (!finalText.trim() && !content) {
        ports.notify('[Input] Skipped: Pre:input:submit hook rewrote input to empty.', 'warning');
        ports.render();
        return;
      }
      if (marker.kind === 'memory-pin') {
        const bodyToPin = (pinBody ?? marker.body).trim() || marker.body;
        applyComposerCapture(`!# ${bodyToPin}`, {
          sessionMemoryStore: ports.sessionMemoryStore,
          notify: (message) => ports.notify(message),
        });
      }
      if (options.delivery === 'steer' && !content) {
        shellCommands.afterShellCommands(() => {
          const steeredText = ports.shellPassthrough.consumeContext(finalText);
          if (ports.steerTurn?.(steeredText, inputOptions)) {
            ports.notify('[Steer] Sent mid-turn guidance (use Alt+Enter to queue as follow-up).', 'info');
            ports.render();
            return;
          }
          // Fall through if steer wasn't accepted; pass steeredText directly so consumed context isn't lost.
          ports.sendTurn(steeredText, content, inputOptions);
        });
        return;
      }
      // The output of `!` commands run since the last message goes with this one.
      shellCommands.afterShellCommands(() => ports.sendTurn(ports.shellPassthrough.consumeContext(finalText), content, inputOptions));
    };
    if (ports.hookDispatcher) {
      void firePreInputHook(ports.hookDispatcher, ports.getSessionId?.() ?? '', {
        text: candidateText,
        surface: 'tui',
        delivery: options.delivery ?? 'turn',
        spokenOutput: options.spokenOutput,
      }).then((outcome) => {
        if (!outcome.allowed) {
          ports.notify(`[Input] Blocked by Pre:input:submit hook: ${outcome.reason ?? 'denied'}`, 'warning');
          ports.restoreDraft?.(draft);
          ports.render();
          return;
        }
        const finalText = combineHookText(outcome.text, outcome.additionalContext);
        dispatch(finalText, outcome.text);
      });
    } else {
      dispatch(candidateText, candidateText);
    }
  };

  const submitInput = (text: string, content?: ContentPart[], options: ProductInputContext = {}): void => {
    ports.begin();
    const directives = splitAtModelDirectives(text);
    if (directives.models.length > 0) {
      ports.switchModels(directives.models, directives.text, content, options);
      return;
    }
    submitCaptured(text, content, options);
  };

  const submitTurn = (text: string, content?: ContentPart[], options: ProductInputContext = {}): void => {
    ports.begin();
    const inputOptions = options.spokenOutput ? createSpokenTurnInputOptions() : undefined;
    const dispatchTurn = (finalText: string): void => {
      if (!finalText.trim() && !content) {
        ports.notify('[Input] Skipped: Pre:input:submit hook rewrote input to empty.', 'warning');
        ports.render();
        return;
      }
      // The output of `!` commands run since the last message goes with this one.
      shellCommands.afterShellCommands(() => ports.sendTurn(ports.shellPassthrough.consumeContext(finalText), content, inputOptions));
    };
    if (ports.hookDispatcher) {
      void firePreInputHook(ports.hookDispatcher, ports.getSessionId?.() ?? '', {
        text,
        surface: 'tui',
        delivery: options.delivery ?? 'turn',
        spokenOutput: options.spokenOutput,
      }).then((outcome) => {
        if (!outcome.allowed) {
          ports.notify(`[Input] Blocked by Pre:input:submit hook: ${outcome.reason ?? 'denied'}`, 'warning');
          ports.render();
          return;
        }
        dispatchTurn(combineHookText(outcome.text, outcome.additionalContext));
      });
    } else {
      dispatchTurn(text);
    }
  };

  return {
    submitInput,
    submitCaptured,
    submitTurn,
    // Speech is sent as said; only typed composer text has a grammar.
    submitSpeech: (text) => submitTurn(text, undefined, { source: captureNativeConversationInput(text) }),
    shellCommandsSettled: shellCommands.settled,
  };
}
