/**
 * Hosted/local turn routing, native intake dispatch, Pre:input:submit hook
 * evaluation, image attachment upload, `@model:` switches, cancellation, and
 * companion owner-input wiring for the Agent interactive shell.
 */
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { NoticeLevel, OrchestratorUserInputOptions } from '@goodvibes/engine/platform/platform/core';
import type { ContentPart } from '@goodvibes/engine/platform/platform/providers';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { formatRefusal, refusal } from '@goodvibes/engine/errors';
import { bindOwnerInput } from '@goodvibes/engine/terminal-shell/companion-input';
import { evaluatePreInputSubmitHook } from '@goodvibes/engine/terminal-shell/interactive-wiring';
import type { NativeConversationInput } from '@goodvibes/engine/terminal-shell/native';
import { isNativeConversationTurnReady, nativeConversationTurnInputOptions } from '@goodvibes/engine/terminal-shell/native-ingress';
import { createSpokenTurnInputOptions } from '../audio/spoken-turn-model-routing.ts';
import type { wireSpokenTurnRuntime } from '../audio/spoken-turn-wiring.ts';
import { applyAtModelSwitches } from '../input/at-model-switch.ts';
import type { InputHandler } from '../input/handler.ts';
import { ShellContextHold, type ShellPassthrough } from '../input/shell-passthrough.ts';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import type { NativeConversationIntakeState } from '../runtime/native-conversation-intake.ts';
import { describeFailedNativeDispatch, dispatchNativeConversationTurn } from '../runtime/native-conversation-ingress.ts';
import { createOwnerSubmission } from './owner-submission.ts';
import { createOwnerTurnSender } from './owner-turn-sender.ts';
import { cancelConversationGeneration, installRemoteConversationRouting } from './remote-conversation-wiring.ts';
import type { TranscriptScroll } from './transcript-scroll.ts';

export interface AgentTurnAndSubmissionHandle {
  readonly remoteConversation: ReturnType<typeof installRemoteConversationRouting>;
  readonly submitComposerText: ReturnType<typeof createOwnerSubmission>['submitComposerText'];
  readonly submitTurn: ReturnType<typeof createOwnerSubmission>['submitTurn'];
  readonly submitSpeech: ReturnType<typeof createOwnerSubmission>['submitSpeech'];
  readonly cancelGeneration: () => void;
  readonly getShellCommandsRunning: () => number;
}

export function wireAgentTurnAndSubmission(deps: {
  readonly ctx: BootstrapContext;
  readonly configManager: ConfigManager;
  readonly workingDir: string;
  readonly disableHostedRouting: boolean;
  readonly shellPassthrough: ShellPassthrough;
  readonly transcript: TranscriptScroll;
  readonly spokenTurns: ReturnType<typeof wireSpokenTurnRuntime>;
  readonly getInput: () => InputHandler;
  readonly render: () => void;
  readonly unsubs: Array<() => void>;
}): AgentTurnAndSubmissionHandle {
  const {
    ctx,
    configManager,
    workingDir,
    disableHostedRouting,
    shellPassthrough,
    transcript,
    spokenTurns,
    getInput,
    render,
    unsubs,
  } = deps;
  const { conversation, orchestrator, runtime, commandContext, hookDispatcher, systemMessageRouter } = ctx;
  const { providerRegistry } = ctx.services;

  let shellCommandsRunning = 0;

  // A refused, unsent prompt goes back into an empty composer; text typed since is never overwritten.
  const restoreDraft = (text: string): void => {
    const input = getInput();
    if (input.prompt.length > 0 || text.length === 0) return;
    input.prompt = text;
    input.cursorPos = text.length;
    render();
  };

  // Shell output taken for a message that has not been admitted yet.
  const shellContextHold = new ShellContextHold(shellPassthrough);

  // Why a message was not sent, or what it needs: in the conversation at once (and the activity feed).
  const showInputNotice = (message: string, level?: NoticeLevel): void => {
    conversation.addInputNotice(message, level);
    systemMessageRouter.activity(message);
  };

  const remoteConversation = installRemoteConversationRouting(ctx, {
    render,
    notify: (message) => showInputNotice(message),
    record: (message) => systemMessageRouter.activity(message),
    disableHostedRouting,
  });
  unsubs.push(() => remoteConversation.dispose());
  // A cleared or replaced conversation must not keep steering into the hosted session of the one it left.
  commandContext.abandonHostedSession = () => remoteConversation.resetHostedSession();
  // Explicit recovery (/work intake-*) reports its results to the hosted owner.
  if (commandContext.nativeConversationIntake) {
    commandContext.nativeConversationIntake = remoteConversation.observeIntake(commandContext.nativeConversationIntake);
  }

  const dispatchNativeTurn = async (
    state: NativeConversationIntakeState,
    spokenOutput = false,
    turnOptions?: OrchestratorUserInputOptions,
  ): Promise<void> => {
    if (state.hostedTurn && commandContext.nativeConversationIntake) {
      await remoteConversation.observeNative(state, commandContext.nativeConversationIntake);
      return;
    }
    if (!isNativeConversationTurnReady(state)) return;
    const inputOptions = nativeConversationTurnInputOptions(
      state,
      spokenOutput ? { ...turnOptions, ...createSpokenTurnInputOptions() } : turnOptions,
    );
    try {
      await dispatchNativeConversationTurn(state, orchestrator, inputOptions);
    } catch (error) {
      // A turn that provably never started gives its claim back so /work intake-retry can run it.
      systemMessageRouter.userAction(
        await describeFailedNativeDispatch(
          state,
          error,
          'Native turn dispatch requires recovery. Its durable claim was preserved; no legacy fallback was started.',
        ),
        'error',
      );
      render();
    }
  };
  commandContext.dispatchNativeIntakeTurn = (state) => dispatchNativeTurn(state);

  const ownerTurns = createOwnerTurnSender({
    remoteConversation,
    intake: () => commandContext.nativeConversationIntake,
    shellContextHold,
    restoreDraft,
    // When hosted routing fell back to local after deferring Pre:input:submit, run the local hook once here.
    runTurn: async (text, spokenOutput, turnOptions, preInputChecked, onPreInputApproved) => {
      let effectiveText = text;
      if (preInputChecked !== true) {
        const checked = await evaluatePreInputSubmitHook({
          hookDispatcher,
          sessionId: runtime.sessionId,
          text,
          surface: 'agent',
          delivery: 'turn',
          spokenOutput,
          notify: (message, level) => systemMessageRouter.high(message, level),
          render,
        });
        if (!checked.allowed) return false;
        effectiveText = checked.text;
      }
      onPreInputApproved?.();
      await ctx.daemonReady;
      await orchestrator.handleUserInput(
        effectiveText,
        undefined,
        spokenOutput ? { ...turnOptions, ...createSpokenTurnInputOptions() } : turnOptions,
      );
      return true;
    },
    dispatchNativeTurn: (state, spokenOutput, turnOptions) => dispatchNativeTurn(state, spokenOutput, turnOptions),
    isBusy: () => orchestrator.isBusy,
    announcements: {
      record: (id) => ctx.services.featureAnnouncementStore.record(id),
      forget: (selects) => {
        ctx.services.featureAnnouncementStore.forgetMatching(selects);
      },
    },
    messages: {
      high: (message, level) => systemMessageRouter.high(message, level),
      userAction: (message) => systemMessageRouter.userAction(message),
      activity: (message) => systemMessageRouter.activity(message),
      aboutInput: (message, level) => showInputNotice(message, level),
    },
    render,
  });
  unsubs.push(() => ownerTurns.dispose());

  const prepareSubmission = (): void => {
    if (ctx.services.conversationRewindHost.resumeIfTakenOver()) {
      systemMessageRouter.high('[Rewind] Another surface had taken over this session; this one is offering its conversation for rewinds again.');
    }
    transcript.toBottom();
  };

  // Only an image cannot go with a text-only turn: say so before anything is pinned or sent, and give the draft back.
  const refuseUnsendable = (
    draft: string,
    source: NativeConversationInput | undefined,
    content: readonly ContentPart[] | undefined,
  ): boolean => {
    const images = (source?.unsupportedSources ?? []).filter((part) => part.kind === 'image');
    if (content?.some((part) => part.type !== 'text') && images.length === 0) images.push({ kind: 'image', label: 'attached image' });
    if (images.length === 0) return false;
    systemMessageRouter.high(
      formatRefusal(
        refusal({
          code: 'TURN_SOURCE_UNSUPPORTED',
          state: 'not sent; your text is back in the composer',
          reason: `Not sent: a conversation turn carries text only, and this message has ${images.map((part) => part.label).join(', ')}`,
          next: ['Your text is back in the composer; to send it, remove the image and describe it in words, then press Enter'],
        }),
      ),
      'warning',
    );
    restoreDraft(draft);
    render();
    return true;
  };

  // Typed composer text has a grammar (`@model:`, `!`, `!#`, `# `); text sent as given and speech do not.
  const submission = createOwnerSubmission({
    shellPassthrough,
    workingDir,
    sessionMemoryStore: ctx.services.sessionMemoryStore,
    prepare: prepareSubmission,
    applyModelSwitches: (text) =>
      applyAtModelSwitches(text, {
        providerRegistry,
        configManager,
        onModelChanged: (model) => {
          runtime.model = model.id;
          runtime.provider = model.provider;
          conversation.recordModelChange(model.provider, model.id, runtime.reasoningEffort || undefined);
        },
        notify: (message) => systemMessageRouter.high(message),
      }),
    refuseUnsendable,
    sendTurn: (text, options, turnOptions, how) => ownerTurns.sendTurn(text, options, turnOptions, how),
    steerHostedTurn: (text, onFailed, onAccepted) => remoteConversation.steerHostedTurn(text, onFailed, onAccepted),
    steerTurn: (text, turnOptions) => orchestrator.steerRunningTurn(text, turnOptions),
    canSteerLocal: () => orchestrator.isTurnInFlight,
    sendImageTurn: (text, content, preInputChecked) => {
      void (async () => {
        let effectiveText = text;
        if (preInputChecked !== true) {
          const checked = await evaluatePreInputSubmitHook({
            hookDispatcher,
            sessionId: runtime.sessionId,
            text,
            surface: 'agent',
            delivery: 'turn',
            notify: (message, level) => systemMessageRouter.high(message, level),
            notifyOnEmpty: false,
          });
          if (!checked.allowed && !checked.emptyRewrite) return;
          effectiveText = checked.allowed ? checked.text : '';
        }
        await ctx.daemonReady;
        await orchestrator.handleUserInput(effectiveText, content, undefined);
      })()
        .catch((error: unknown) => {
          systemMessageRouter.high(`Your message and its image were not sent: ${summarizeError(error)}`, 'error');
        })
        .finally(render);
      render();
    },
    attachImages: async (content) => {
      if (disableHostedRouting || configManager.get('hostedSessions.routeConversationTurns') === false) return undefined;
      const verbs = ctx.services.daemonVerbs;
      if (!verbs.probe().available) return undefined;
      const attachments: { artifactId: string; label: string }[] = [];
      for (const part of content) {
        if (part.type !== 'image') continue;
        const label = `image ${attachments.length + 1}`;
        const made = await verbs.invoke<{ readonly artifact?: { readonly id?: string } }>(
          'artifacts.create',
          {
            kind: 'image',
            mimeType: part.mediaType,
            filename: `${label.replace(' ', '-')}.${part.mediaType.split('/')[1] ?? 'png'}`,
            dataBase64: part.data,
          },
          { explicitUserRequest: true },
        );
        const artifactId = made.artifact?.id;
        if (!artifactId) return undefined;
        attachments.push({ artifactId, label });
      }
      return attachments.length > 0 ? attachments : undefined;
    },
    restoreDraft,
    onShellCommandsRunning: (running) => {
      shellCommandsRunning = running;
    },
    notify: (message, level) => systemMessageRouter.high(message, level),
    showShellOutput: (result) => conversation.addShellOutput(result.display, result.failed),
    render,
    hookDispatcher,
    getSessionId: () => runtime.sessionId,
    isHostedRoutingActive: () => remoteConversation.isHostedRoutingActive() && !orchestrator.isTurnInFlight,
  });

  const cancelGeneration = () => {
    spokenTurns.stop('Spoken output stopped.');
    cancelConversationGeneration(orchestrator, remoteConversation);
    shellPassthrough.cancelRunning();
  };

  // Companion messages and an activated plan take the composer's path as sent; one refused is held.
  unsubs.push(
    bindOwnerInput(orchestrator, (text, turnOptions, answered) => {
      if (remoteConversation.isHostedRoutingActive() && !orchestrator.isTurnInFlight) {
        ownerTurns.receiveOwnerInput(text, turnOptions, answered, false);
        return;
      }
      void evaluatePreInputSubmitHook({
        hookDispatcher,
        sessionId: runtime.sessionId,
        text,
        surface: 'agent',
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
        ownerTurns.receiveOwnerInput(outcome.text, turnOptions, answered, true);
      });
    }),
  );

  return {
    remoteConversation,
    submitComposerText: submission.submitComposerText,
    submitTurn: submission.submitTurn,
    submitSpeech: submission.submitSpeech,
    cancelGeneration,
    getShellCommandsRunning: () => shellCommandsRunning,
  };
}
