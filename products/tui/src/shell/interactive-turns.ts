/**
 * Turn submission, `@model:` switch-then-submit, native intake dispatch,
 * cancellation, stream metrics, failed-turn retry, and companion owner-input
 * wiring for the TUI interactive shell.
 */
import type { ContentPart } from '@goodvibes/engine/platform/platform/providers';
import type { OrchestratorUserInputOptions } from '@goodvibes/engine/platform/platform/core';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { isNativeConversationTurnReady, nativeConversationTurnInputOptions } from '@goodvibes/engine/terminal-shell/native-ingress';
import type { ProductInputContext } from '@goodvibes/engine/terminal-shell/native';
import { bindOwnerInput, type OwnerInputAnswered } from '@goodvibes/engine/terminal-shell/companion-input';
import { runPickedCommand } from '@goodvibes/engine/terminal-shell/command-registry';
import type { ShellPassthrough } from '@goodvibes/engine/terminal-shell/shell-passthrough';
import { evaluatePreInputSubmitHook } from '@goodvibes/engine/terminal-shell/interactive-wiring';
import { createSpokenTurnInputOptions } from '../audio/spoken-turn-model-routing.ts';
import type { CommandReadings } from '../input/commands/command-readings.ts';
import type { CommandRunSlot } from '../input/commands/test-runtime.ts';
import type { InputHandler } from '../input/handler.ts';
import { runNativeTurnDispatch } from '../core/native-turn-dispatch.ts';
import { wireStreamEventMetrics, type WireStreamEventMetricsResult } from '../core/stream-event-wiring.ts';
import type { StreamMetrics } from '../core/stream-metrics.ts';
import { createCancelGeneration, runOwnedTurnRetry } from '../core/turn-cancellation.ts';
import type { UserTurnOwner } from '../core/user-turn.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import type { NativeConversationIntakeState } from '../runtime/native-conversation-intake.ts';
import { describeFailedNativeDispatch, dispatchNativeConversationTurn } from '../runtime/native-conversation-ingress.ts';
import { refreshMemoryRecallSnapshot } from '../runtime/orchestrator-core-services.ts';
import type { wireSessionAmbience } from '../runtime/session-ambience-wiring.ts';
import { createOwnerSubmission } from './owner-submission.ts';
import {
  RETRY_CHORD_LABEL,
  wireRetryOfferOnError,
  wireShellActionOffers,
  type ShellActionOffers,
} from './retry-affordance.ts';
import type { TranscriptScroll } from './transcript-scroll.ts';

/** What a retry of a turn that already ran tools sends: the turn continues from the results instead of repeating them. */
const CONTINUE_AFTER_TOOLS =
  'The previous attempt stopped with an error after running tools. Their results are above; continue from them without repeating what they already did.';

/** Whether the turn that started at `from` (its message count before the prompt) ran any tool. */
function turnRanTools(
  conversation: {
    getMessageCount(): number;
    getMessageAt(index: number): Readonly<{ role: string; toolCalls?: readonly unknown[] | undefined }> | undefined;
  },
  from: number,
): boolean {
  for (let index = from; index < conversation.getMessageCount(); index++) {
    const message = conversation.getMessageAt(index);
    if (message?.role === 'tool' || (message?.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0)) return true;
  }
  return false;
}

export interface TuiTurnAndSubmissionHandle {
  readonly submitInput: ReturnType<typeof createOwnerSubmission>['submitInput'];
  readonly submitTurn: ReturnType<typeof createOwnerSubmission>['submitTurn'];
  readonly submitSpeech: ReturnType<typeof createOwnerSubmission>['submitSpeech'];
  readonly cancelGeneration: () => boolean;
  readonly getSubmissionStatus: () => string | null;
  readonly wireStreamAndRetry: (deps: {
    readonly streamMetrics: StreamMetrics;
    readonly userTurn: UserTurnOwner;
    readonly isActive: () => boolean;
    readonly isApprovalPending: () => boolean;
    readonly unsubs: Array<() => void | Promise<void>>;
  }) => void;
}

export function wireTuiTurnAndSubmission(deps: {
  readonly ctx: BootstrapContext;
  readonly workingDir: string;
  readonly shellPassthrough: ShellPassthrough;
  readonly transcript: TranscriptScroll;
  readonly commandReadings: CommandReadings;
  readonly testRuns: CommandRunSlot;
  readonly evalRuns: CommandRunSlot;
  readonly spokenTurns: ReturnType<typeof wireSessionAmbience>['spokenTurns'];
  readonly actionOffers: ShellActionOffers;
  readonly getInput: () => InputHandler;
  readonly render: () => void;
}): TuiTurnAndSubmissionHandle {
  const {
    ctx,
    workingDir,
    shellPassthrough,
    transcript,
    commandReadings,
    testRuns,
    evalRuns,
    spokenTurns,
    actionOffers,
    getInput,
    render,
  } = deps;
  const { conversation, orchestrator, runtime, commandContext, uiServices, commandRegistry, hookDispatcher, systemMessageRouter } = ctx;
  const { providerRegistry } = ctx.services;

  let inputEpoch = 0;
  let submissionStatus: string | null = null;
  let streamResult: WireStreamEventMetricsResult | null = null;

  const dispatchNativeTurn = async (
    state: NativeConversationIntakeState,
    spokenOutput = false,
  ): Promise<void> => {
    if (!isNativeConversationTurnReady(state)) return;
    const inputOptions = nativeConversationTurnInputOptions(state, spokenOutput ? createSpokenTurnInputOptions() : undefined);
    streamResult?.startNewTurn();
    // A native turn is owner input too: a newer prompt owns the footer status.
    const epoch = ++inputEpoch;
    await runNativeTurnDispatch({
      prepare: () => refreshMemoryRecallSnapshot(ctx.services),
      begin: () => {
        if (epoch === inputEpoch) submissionStatus = null;
        render();
      },
      start: () => dispatchNativeConversationTurn(state, orchestrator, inputOptions),
      failed: async (error) => {
        // A turn that provably never started gives its claim back so /work intake-retry can run it.
        const status = await describeFailedNativeDispatch(
          state,
          error,
          `Your message could not be started: ${summarizeError(error)}. Check it in Work, under Unanswered, before trying again.`,
        );
        systemMessageRouter.high(status);
        if (epoch === inputEpoch) submissionStatus = status;
        render();
      },
    });
  };
  commandContext.dispatchNativeIntakeTurn = (state) => dispatchNativeTurn(state);

  const beginSubmission = (): void => {
    commandReadings.cancelAll();
    // Acting here after another surface took the session over is what moves the conversation back for rewinds.
    if (ctx.services.conversationRewindHost.resumeIfTakenOver()) {
      systemMessageRouter.high('[Rewind] Another surface had taken over this session; this one is offering its conversation for rewinds again.');
    }
    transcript.toBottom(); // Re-lock on any user input
    conversation.dismissSplash(); // owner rule: any submission retires the splash for the run
  };

  /**
   * The owner-input path: typed, spoken, companion and plan input all start their
   * turn here, with the same retry context, failure status and memory refresh.
   * Chat accepts the owner's message directly. Native admission belongs to
   * explicit work submission, never to deciding whether a model may see it.
   */
  function sendOwnerTurn(
    text: string,
    content?: ContentPart[],
    inputOptions?: OrchestratorUserInputOptions,
    answered?: OwnerInputAnswered,
  ): void {
    // A fresh prompt supersedes provider recovery for the previous submission.
    streamResult?.startNewTurn();
    actionOffers.retry = null;
    const epoch = ++inputEpoch;
    submissionStatus = null;
    // Optional memory refresh must not delay displaying or sending the prompt.
    void refreshMemoryRecallSnapshot(ctx.services);
    // The turn starts once the local daemon is found or started (at once after the first): nothing is asked.
    void (ctx.daemonReady ?? Promise.resolve())
      .then(() => orchestrator.handleUserInput(text, content, inputOptions))
      .catch((error) => {
        // A turn that ran answers from its own events; one that failed to start is answered here.
        answered?.({ answer: `This message could not be answered: ${summarizeError(error)}`, status: 'failed' });
        if (epoch === inputEpoch) submissionStatus = `Prompt failed: ${summarizeError(error)}`;
      })
      .finally(render);
    render();
  }

  /**
   * `@model:<id> prompt`: switch through `/model use <id>` (the one switch path), then
   * send the rest. A switch that did not land (an unknown id, or a provider key
   * still being entered) holds the prompt in the composer instead of sending it
   * to a model the owner did not ask for.
   */
  const switchThenSubmit = async (
    models: readonly string[],
    rest: string,
    content: ContentPart[] | undefined,
    options: ProductInputContext,
  ): Promise<void> => {
    const input = getInput();
    for (const model of models) {
      const before = runtime.model;
      try {
        await commandRegistry.execute('model', ['use', model], commandContext);
      } catch (error) {
        systemMessageRouter.high(`[Model] Could not switch to ${model}: ${summarizeError(error)}`, 'error');
      }
      const current = (() => {
        try {
          return providerRegistry.getCurrentModel();
        } catch {
          return null;
        }
      })();
      const landed =
        runtime.model !== before
        || (current !== null && runtime.model === current.registryKey && (model === current.registryKey || model === current.id));
      if (!landed) {
        if (rest !== '' && input.prompt === '') {
          input.prompt = rest;
          input.cursorPos = rest.length;
        }
        systemMessageRouter.high(
          rest === ''
            ? `[Model] Still on ${runtime.model}.`
            : `[Model] Still on ${runtime.model}; your prompt was not sent and is back in the composer. Finish the switch (or pick another model), then press Enter.`,
        );
        render();
        return;
      }
    }
    if (rest === '' && !content) {
      render();
      return;
    }
    submission.submitCaptured(rest, content, options);
  };

  // Typed composer text has a grammar (`@model:`, `!`, `!#`, `# `); text sent as given and speech do not.
  const submission = createOwnerSubmission({
    shellPassthrough,
    workingDir,
    sessionMemoryStore: ctx.services.sessionMemoryStore,
    begin: beginSubmission,
    switchModels: (models, rest, content, options) => {
      void switchThenSubmit(models, rest, content, options);
    },
    sendTurn: (text, content, inputOptions) => sendOwnerTurn(text, content, inputOptions),
    steerTurn: (text, inputOptions) => orchestrator.steerRunningTurn(text, inputOptions),
    restoreDraft: (text) => commandContext.restoreDraft?.(text),
    notify: (message, level) => systemMessageRouter.high(message, level),
    showShellOutput: (result) => conversation.addShellOutput(result.display, result.failed),
    render: () => render(),
    hookDispatcher,
    getSessionId: () => runtime.sessionId,
  });

  const cancelTurn = commandReadings.withCancellation(createCancelGeneration(orchestrator, spokenTurns));
  const cancelGeneration = (): boolean => {
    shellPassthrough.cancelRunning();
    const stoppedTest = testRuns.cancel();
    const stoppedEval = evalRuns.cancel();
    return cancelTurn() || stoppedTest || stoppedEval;
  };

  /**
   * Send the failed turn's own prompt again (Alt+R). The orchestrator keeps
   * that turn's input and the message count before it. When no later turn has
   * run, the conversation is rolled back to before the failed prompt; when one
   * has (a prompt queued behind it), nothing is rolled back and the prompt is
   * sent as a new turn, so the later turn is neither erased nor sent twice.
   * A provider failure inside a turn is not retried here: the engine's turn
   * loop already moved it along the fallback order (providers/failover.ts).
   */
  const resubmitLastTurn = (): boolean => {
    const failed = orchestrator.failedTurnInput();
    if (!failed) return false; // nothing failed to send again; the caller narrates instead
    const { text, content: rContent, options: rOpts } = failed;
    if (rOpts?.nativeConversationTurnPermit && !orchestrator.canRetryNativeConversationTurn(rOpts.nativeConversationTurnPermit)) {
      systemMessageRouter.high(
        'Native turn recovery is required before another model attempt. Its transcript and original source were retained.',
        'warning',
      );
      render();
      return false;
    }
    // A turn that already ran tools is not replayed from its prompt: its tool
    // results stay, so their effects are not repeated, and the turn continues
    // from them (the rule the in-turn failover applies before any tool ran).
    const ranTools = !failed.superseded && turnRanTools(conversation, failed.rollbackCount);
    const sessionId = runtime.sessionId;
    // The failed turn stays held (its transcript and this retry) until the
    // replacement is submitted: a memory refresh that fails, a session switch or
    // a newer turn while it prepares leaves it as it was, to try again.
    void runOwnedTurnRetry({
      prepare: () => refreshMemoryRecallSnapshot(ctx.services),
      isCurrent: () => runtime.sessionId === sessionId && orchestrator.failedTurnInput()?.turnId === failed.turnId,
      submit: () => {
        orchestrator.clearFailedTurnInput(failed.turnId);
        if (ranTools) {
          conversation.removeMessagesAfter(failed.rollbackCount, { preserveCompletedTools: true });
          systemMessageRouter.high(
            '[Retry] The failed turn had already run tools, so it continues from their results instead of starting over.',
            'info',
          );
          return orchestrator.handleUserInput(CONTINUE_AFTER_TOOLS, undefined, rOpts);
        }
        if (!failed.superseded) conversation.removeMessagesAfter(failed.rollbackCount);
        return orchestrator.handleUserInput(text, rContent, rOpts);
      },
    }).then(
      (submitted) => {
        if (!submitted) {
          systemMessageRouter.high(
            `[Retry] Not sent: the session or the failed turn changed while it was being prepared. ${RETRY_CHORD_LABEL} sends it again.`,
            'warning',
          );
          render();
        }
      },
      (e: unknown) => {
        logger.debug('retryTurn', { error: summarizeError(e) });
        // Before submission nothing was taken away; the retry is still offered.
        if (orchestrator.failedTurnInput()?.turnId === failed.turnId) {
          systemMessageRouter.high(
            `[Retry] Not sent: ${summarizeError(e)}. The failed turn is kept; ${RETRY_CHORD_LABEL} tries again.`,
            'warning',
          );
          render();
        }
      },
    );
    return true;
  };

  const wireStreamAndRetry: TuiTurnAndSubmissionHandle['wireStreamAndRetry'] = ({
    streamMetrics,
    userTurn,
    isActive,
    isApprovalPending,
    unsubs,
  }) => {
    const wired = wireStreamEventMetrics({
      events: uiServices.events,
      orchestrator,
      providerRegistry,
      systemMessageRouter,
      render,
      metrics: streamMetrics,
      getSessionId: () => runtime.sessionId,
      isActive,
      userTurn,
      providerOptimizer: ctx.services.providerOptimizer,
      // The engine's failover moves get their billing line (providers/failover.ts decides the move).
      observeTurnFailover: (listener) => orchestrator.onTurnFailover(listener),
      isApprovalPending,
    });
    streamResult = wired;
    unsubs.push(...wired.unsubs);
    // Offer the retry when a user-visible error surfaces and the turn can be sent again.
    wireRetryOfferOnError(wired.onErrorSurfaced, actionOffers, () => orchestrator.failedTurnInput() !== null, render, () => {
      const failed = orchestrator.failedTurnInput();
      return failed !== null && !failed.superseded && turnRanTools(conversation, failed.rollbackCount);
    });
    // The retry and the fix session are actions of the key table (failure-retry, open-fix-session):
    // each acts while its offer stands; plain letters always go to the composer or the open view.
    const shellActions = wireShellActionOffers(actionOffers, {
      retry: () => {
        if (!resubmitLastTurn()) {
          systemMessageRouter.high(
            '[Retry] Nothing to send again: the failed prompt was already sent again, or a prompt sent after it has completed.',
          );
        }
      },
      openSession: (sessionId) => {
        void runPickedCommand(commandContext.executeCommand, 'session', ['resume', sessionId], (message) => commandContext.print(message)).finally(
          render,
        );
      },
      render,
    });
    commandContext.retryFailedTurn = shellActions.retry;
    commandContext.openFixSession = shellActions.openFixSession;
    // Companion messages and an activated plan take the composer's turn path as sent
    // (no composer grammar), carrying their origin. Bound once that path's state exists.
    unsubs.push(
      bindOwnerInput(orchestrator, (text, inputOptions, answered) => {
        transcript.toBottom();
        conversation.dismissSplash();
        void evaluatePreInputSubmitHook({
          hookDispatcher,
          sessionId: runtime.sessionId,
          text,
          surface: 'tui',
          delivery: 'turn',
          notify: (message, level) => systemMessageRouter.high(message, level),
          notifyOnEmpty: false,
          render,
        }).then((outcome) => {
          if (!outcome.allowed) {
            answered?.({
              answer: outcome.emptyRewrite
                ? 'Input skipped: Pre:input:submit hook rewrote input to empty.'
                : `Input blocked by Pre:input:submit hook: ${outcome.reason}`,
              status: 'failed',
            });
            return;
          }
          sendOwnerTurn(outcome.text, undefined, inputOptions, answered);
        });
      }),
    );
  };

  return {
    submitInput: submission.submitInput,
    submitTurn: submission.submitTurn,
    submitSpeech: submission.submitSpeech,
    cancelGeneration,
    getSubmissionStatus: () => submissionStatus,
    wireStreamAndRetry,
  };
}
