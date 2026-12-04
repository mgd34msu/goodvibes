/**
 * owner-submission.ts, how what the owner typed or said becomes a turn or a
 * shell command.
 *
 * The composer's own grammar applies only to what was typed into it: `@model:`
 * at either end switches the model, `!#` pins a memory, `# ` saves a note
 * without sending, `!` runs a shell command. Text sent as given (forms, the
 * commands that submit a prompt) and speech go straight to a turn, so words
 * that arrived by voice are never run as a shell command.
 *
 * Extracted from main() so the routing is one module taking the shell's parts
 * as ports; the turn itself is owner-turn-sender.ts (sendTurn), and
 * interactive.ts keeps the model switch and the refusal of what a turn cannot carry.
 */
import type { ContentPart } from '@goodvibes/engine/platform/platform/providers';
import type { NoticeLevel, OrchestratorUserInputOptions } from '@goodvibes/engine/platform/platform/core';
import { combinePreInputHookText, firePreInputHook, firePreShellHook, type HookDispatcherFire } from '@goodvibes/engine/platform/platform/hooks';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { captureNativeConversationInput, type NativeConversationInput, type ProductInputContext } from '@goodvibes/engine/terminal-shell/native';
import { applyComposerCapture, createShellCommandTracker, readComposerMarker, shouldSendAfterCapture, type ComposerCaptureDeps } from '@goodvibes/engine/terminal-shell/submission-router';
import { SHELL_USAGE_HINT, type ShellPassthrough, type ShellRunResult } from '../input/shell-passthrough.ts';

/** How a message is sent: given back to the composer when refused, with the held `!` output in front. */
export interface OwnerTurnHow {
  readonly notSent?: ((text: string) => void) | undefined;
  readonly attachShellOutput?: boolean | undefined;
  readonly preInputChecked?: boolean | undefined;
  readonly onAccepted?: (() => void) | undefined;
}

export interface OwnerSubmissionPorts {
  /** Runs `!` commands; their output is held for the next message, which waits for a running one to finish. */
  readonly shellPassthrough: Pick<ShellPassthrough, 'run'> & Partial<Pick<ShellPassthrough, 'consumeContext'>>;
  readonly workingDir: string;
  readonly sessionMemoryStore: ComposerCaptureDeps['sessionMemoryStore'];
  /** Every submission starts here (a setup takeover let go, the view back at the bottom). */
  readonly prepare: () => void;
  /** Applies `@model:` directives and returns the text that remains. */
  readonly applyModelSwitches: (text: string) => string;
  /** True when the message carries what a turn cannot (an image): it was refused and the draft given back. */
  readonly refuseUnsendable: (draft: string, source: NativeConversationInput | undefined, content: readonly ContentPart[] | undefined) => boolean;
  /** Starts the turn (or routes it to the connected host). */
  readonly sendTurn: (text: string, options: ProductInputContext, turnOptions: OrchestratorUserInputOptions | undefined, how: OwnerTurnHow) => Promise<boolean>;
  /** Optional mid-turn steer handler for an active hosted turn on the connected daemon; returns true if steered. */
  readonly steerHostedTurn?: ((text: string, onFailed?: () => void, onAccepted?: () => void) => boolean) | undefined;
  /** Optional mid-turn steer handler when a turn is already running locally; returns true if steered live. */
  readonly steerTurn?: ((text: string, turnOptions: OrchestratorUserInputOptions | undefined, onFailed?: () => void) => boolean) | undefined;
  /** Optional predicate reporting whether a local turn is currently in flight and eligible for local steering. */
  readonly canSteerLocal?: (() => boolean) | undefined;
  /**
   * Runs a turn that carries an image in this process, with the image (the conversation's image control): the
   * connected host and the native intake take text only.
   */
  readonly sendImageTurn: (text: string, content: ContentPart[], preInputChecked?: boolean) => void;
  /**
   * The message's images uploaded to the host the conversation's turns run on (its artifact store), so the turn there
   * is given them as a chat message's are; undefined when turns run here (no host, routing off) or an upload failed.
   */
  readonly attachImages?: ((content: readonly ContentPart[]) => Promise<NativeConversationInput['attachments'] | undefined>) | undefined;
  /** A refused, unsent prompt goes back into an empty composer. */
  readonly restoreDraft: (text: string) => void;
  /** How many `!` commands are running, after each start and finish. */
  readonly onShellCommandsRunning: (running: number) => void;
  readonly notify: (message: string, level?: NoticeLevel) => void;
  /** A `!` command's output, drawn in the transcript where it ran. */
  readonly showShellOutput: (result: ShellRunResult) => void;
  readonly render: () => void;
  /** Optional hook dispatcher for Pre:input:submit and fail-closed Pre:shell:run hooks. */
  readonly hookDispatcher?: HookDispatcherFire | undefined;
  readonly getSessionId?: (() => string) | undefined;
  /** True when turns/steers are routed to the connected daemon (which already runs Pre:input:submit). */
  readonly isHostedRoutingActive?: (() => boolean) | undefined;
}

export interface OwnerSubmission {
  /** Text typed into the composer: its grammar applies. */
  readonly submitComposerText: (text: string, content?: ContentPart[], options?: ProductInputContext) => void;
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
      const gate = await firePreShellHook(ports.hookDispatcher, ports.getSessionId?.() ?? '', {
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
      void shellCommands.track(() => trackedCommand, run).then(() => {
        ports.onShellCommandsRunning(shellCommands.running());
        ports.render();
      });
      ports.onShellCommandsRunning(shellCommands.running());
    } else {
      void run.then(() => ports.render());
    }
  };

  const submitComposerText = (text: string, content?: ContentPart[], options: ProductInputContext = {}): void => {
    ports.prepare();
    const draft = options.source?.text ?? text;
    const processedText = ports.applyModelSwitches(text);
    // The one reading of the composer's markers, the same one that labels the composer.
    const marker = readComposerMarker(processedText);
    // `!` / `!!` runs a shell command for typed input only, never for speech.
    if (marker.kind === 'shell' && !options.spokenOutput) {
      runShellCommand(marker.body, marker.includeContext);
      return;
    }
    if (ports.refuseUnsendable(draft, options.source, content)) return;
    if (marker.kind === 'note') {
      applyComposerCapture(processedText, {
        sessionMemoryStore: ports.sessionMemoryStore,
        notify: (message) => ports.notify(message),
      });
      ports.render();
      return;
    }
    if (marker.kind === 'memory-pin' && !marker.body) {
      applyComposerCapture(processedText, {
        sessionMemoryStore: ports.sessionMemoryStore,
        notify: (message) => ports.notify(message),
      });
      ports.render();
      return;
    }
    const candidateText = marker.kind === 'memory-pin' ? marker.body : processedText;
    if (!shouldSendAfterCapture({ text: candidateText, captured: marker.kind === 'memory-pin' }, false)) {
      ports.render();
      return;
    }
    // Model directives and the memory markers are the composer's own grammar; what remains is what the user sent.
    // A refused message goes back to the composer as typed, not with its references expanded
    // into file text; a `!#` pin already saved is not repeated on the resend.
    const expandedReferences = options.source?.unsupportedSources.some((part) => part.kind === 'file' || part.kind === 'context') === true;
    const resendableAfterPin = (unsent: string): string => !expandedReferences ? unsent
      : marker.kind === 'memory-pin' ? draft.replace(/^\s*!#\s*/, '') : draft;
    const dispatchTurn = (finalText: string, pinBody: string | undefined, preInputChecked: boolean): void => {
      if (!finalText.trim() && !content) {
        ports.notify('[Input] Skipped: Pre:input:submit hook rewrote input to empty.', 'warning');
        ports.render();
        return;
      }
      const applyPin = (overrideBody?: string): void => {
        if (marker.kind !== 'memory-pin') return;
        const bodyToPin = (overrideBody ?? pinBody ?? marker.body).trim() || marker.body;
        applyComposerCapture(`!# ${bodyToPin}`, {
          sessionMemoryStore: ports.sessionMemoryStore,
          notify: (message) => ports.notify(message),
        });
      };
      // When local Pre:input:submit already approved (local mode), pin now. When hosted routing
      // defers Pre:input:submit to the daemon, defer pinning until the turn is accepted without
      // error so a daemon or fallback hook denial never leaks a pin and restores the original draft.
      if (preInputChecked) {
        applyPin();
      }
      const restoreOnRefusal = (unsent: string): void => {
        ports.restoreDraft(marker.kind === 'memory-pin' && !preInputChecked ? draft : resendableAfterPin(unsent));
      };
      const turnInputOptions = finalText !== candidateText && options.source
        ? { ...options, source: { ...options.source, text: finalText } }
        : options;
      const deferredPin = !preInputChecked && marker.kind === 'memory-pin'
        ? (overrideBody?: string) => () => {
            applyPin(overrideBody);
            ports.render();
          }
        : undefined;
      if (options.delivery === 'steer' && !content) {
        shellCommands.afterShellCommands(async () => {
          const hostedNow = ports.isHostedRoutingActive?.() === true;
          if (hostedNow && ports.steerHostedTurn) {
            const steeredText = ports.shellPassthrough.consumeContext
              ? ports.shellPassthrough.consumeContext(finalText)
              : finalText;
            if (ports.steerHostedTurn(steeredText, () => restoreOnRefusal(finalText), deferredPin?.())) {
              ports.notify('[Steer] Sent mid-turn guidance (use Alt+Enter to queue as follow-up).', 'info');
              ports.render();
              return;
            }
            const onAccepted = deferredPin?.();
            await ports.sendTurn(steeredText, turnInputOptions, undefined, {
              notSent: restoreOnRefusal,
              attachShellOutput: !ports.shellPassthrough.consumeContext,
              preInputChecked,
              ...(onAccepted ? { onAccepted } : {}),
            });
            return;
          }
          // Falling back to local steer: if Pre:input:submit was deferred for hosted routing,
          // run the local hook before steering locally so no steer can bypass Pre:input:submit.
          let steerText = finalText;
          let steerPinBody = pinBody;
          let steerChecked = preInputChecked;
          const canTryLocalSteer = Boolean(ports.steerTurn) && (ports.canSteerLocal ? ports.canSteerLocal() : true);
          if (canTryLocalSteer) {
            if (!steerChecked && ports.hookDispatcher) {
              const outcome = await firePreInputHook(ports.hookDispatcher, ports.getSessionId?.() ?? '', {
                text: finalText,
                surface: 'agent',
                delivery: 'steer',
                spokenOutput: options.spokenOutput,
              });
              if (!outcome.allowed) {
                ports.notify(`[Input] Blocked by Pre:input:submit hook: ${outcome.reason ?? 'denied'}`, 'warning');
                ports.restoreDraft(draft);
                ports.render();
                return;
              }
              const combined = combinePreInputHookText(outcome.text, outcome.additionalContext);
              if (!combined.trim()) {
                ports.notify('[Input] Skipped: Pre:input:submit hook rewrote input to empty.', 'warning');
                ports.render();
                return;
              }
              steerText = combined;
              steerPinBody = outcome.text;
              steerChecked = true;
            }
            const steeredText = ports.shellPassthrough.consumeContext
              ? ports.shellPassthrough.consumeContext(steerText)
              : steerText;
            if (ports.steerTurn?.(steeredText, undefined, () => restoreOnRefusal(steerText))) {
              if (!preInputChecked) applyPin(steerPinBody);
              ports.notify('[Steer] Sent mid-turn guidance (use Alt+Enter to queue as follow-up).', 'info');
              ports.render();
              return;
            }
            if (steerChecked && !preInputChecked) {
              applyPin(steerPinBody);
              ports.render();
            }
            const nextTurnInputOptions = steerText !== candidateText && options.source
              ? { ...options, source: { ...options.source, text: steerText } }
              : turnInputOptions;
            const onAccepted = !steerChecked ? deferredPin?.(steerPinBody) : undefined;
            await ports.sendTurn(steeredText, nextTurnInputOptions, undefined, {
              notSent: restoreOnRefusal,
              attachShellOutput: !ports.shellPassthrough.consumeContext,
              preInputChecked: steerChecked,
              ...(onAccepted ? { onAccepted } : {}),
            });
            return;
          }
          const onAccepted = deferredPin?.();
          await ports.sendTurn(finalText, turnInputOptions, undefined, {
            notSent: restoreOnRefusal,
            attachShellOutput: true,
            preInputChecked,
            ...(onAccepted ? { onAccepted } : {}),
          });
        });
        return;
      }
      // The held `!` output goes with this message, once every running command has finished.
      const onAccepted = deferredPin?.();
      shellCommands.afterShellCommands(() => ports.sendTurn(finalText, turnInputOptions, undefined, {
        notSent: restoreOnRefusal,
        attachShellOutput: true,
        preInputChecked,
        ...(onAccepted ? { onAccepted } : {}),
      }));
    };
    const routeHosted = ports.isHostedRoutingActive?.() === true;
    if (ports.hookDispatcher && !routeHosted) {
      void firePreInputHook(ports.hookDispatcher, ports.getSessionId?.() ?? '', {
        text: candidateText,
        surface: 'agent',
        delivery: options.delivery ?? 'turn',
        spokenOutput: options.spokenOutput,
      }).then((outcome) => {
        if (!outcome.allowed) {
          ports.notify(`[Input] Blocked by Pre:input:submit hook: ${outcome.reason ?? 'denied'}`, 'warning');
          // Pin has not been saved yet, so restore the exact original draft (including `!# ` if typed).
          ports.restoreDraft(draft);
          ports.render();
          return;
        }
        const finalText = combinePreInputHookText(outcome.text, outcome.additionalContext);
        dispatchTurn(finalText, outcome.text, true);
      });
    } else {
      dispatchTurn(candidateText, candidateText, !routeHosted);
    }
  };

  const submitTurn = (text: string, content?: ContentPart[], options: ProductInputContext = {}): void => {
    ports.prepare();
    const dispatchDirectTurn = (finalText: string, preInputChecked: boolean): void => {
      if (!finalText.trim() && !content) {
        ports.notify('[Input] Skipped: Pre:input:submit hook rewrote input to empty.', 'warning');
        ports.render();
        return;
      }
      // An image sent by the conversation's image control goes with its message: to the host the conversation's turns
      // run on (uploaded first, then sent as the message's attachments), else in a turn of this process.
      if (content?.some((part) => part.type === 'image') && !options.source) {
        shellCommands.afterShellCommands(async () => {
          const attachments = finalText.trim() ? await ports.attachImages?.(content).catch(() => undefined) : undefined;
          if (attachments && attachments.length > 0) {
            await ports.sendTurn(finalText, { source: { ...captureNativeConversationInput(finalText), attachments } }, undefined, { notSent: () => {}, attachShellOutput: true, preInputChecked });
            return;
          }
          ports.sendImageTurn(finalText, content, preInputChecked);
        });
        return;
      }
      const nextOptions = finalText !== text && options.source
        ? { ...options, source: { ...options.source, text: finalText } }
        : options;
      if (ports.refuseUnsendable(finalText, nextOptions.source, content)) return;
      shellCommands.afterShellCommands(() => ports.sendTurn(finalText, nextOptions, undefined, { notSent: () => {}, attachShellOutput: true, preInputChecked }));
    };
    const routeHosted = ports.isHostedRoutingActive?.() === true;
    if (ports.hookDispatcher && !routeHosted) {
      void firePreInputHook(ports.hookDispatcher, ports.getSessionId?.() ?? '', {
        text,
        surface: 'agent',
        delivery: options.delivery ?? 'turn',
        spokenOutput: options.spokenOutput,
      }).then((outcome) => {
        if (!outcome.allowed) {
          ports.notify(`[Input] Blocked by Pre:input:submit hook: ${outcome.reason ?? 'denied'}`, 'warning');
          ports.render();
          return;
        }
        dispatchDirectTurn(combinePreInputHookText(outcome.text, outcome.additionalContext), true);
      });
    } else {
      dispatchDirectTurn(text, !routeHosted);
    }
  };

  return {
    submitComposerText,
    submitTurn,
    // Speech is sent as said; only typed composer text has a grammar.
    submitSpeech: (text) => submitTurn(text, undefined, { source: captureNativeConversationInput(text) }),
    shellCommandsSettled: shellCommands.settled,
  };
}
