// Proves: R25 Track B2 security & lifecycle fixes —
//   (1) B2-R25-1: extractAuthenticationResults preserves long legitimate headers up to 16 KiB and fails closed
//       on truncated (!complete) headers (and extractDeliveryEvidence fails closed on truncated delivery headers)
//       so attacker-padded DKIM-Signature clauses cannot clip trailing spf=fail/dmarc=fail into 'protocol-verified';
//   (2) B2-R25-2: PushToTalkSession.#fail, WakeListener.#onStreamStopped, and createNoiseSuppressingOpener
//       await retired stream teardown before signaling onError/onStopped, resolving stop(), or reopening capture,
//       preventing single-slot MicArbiter 'device-unavailable' races;
//   (3) B2-R25-3: provider stop-reason maps, deriveTagFromRole, and resolveWakeWordModel/WAKE_WORD_MODELS
//       reject Object.prototype keys ('toString', 'constructor', 'valueOf', '__proto__') rather than returning Functions;
//   (4) B2-R25-4: Streamable HTTP MCP Mcp-Name validation and buildStandardRequestHeaders/buildParamHeaders
//       reject Object.prototype keys so method='toString' + Mcp-Name='spoof' fails with HTTP 400 / -32020.
// Red when: truncated Authentication-Results headers promote spoofed email to 'protocol-verified', fire-and-forget
//   stream.stop() races exclusive capture reopening, Object.prototype lookup returns JS Function/prototype objects,
//   or MCP Mcp-Name header validation accepts method='toString' with a spoofed header.

import { describe, expect, test } from 'bun:test';
import {
  extractAuthenticationResults,
  extractDeliveryEvidence,
} from '../platform/src/platform/email/imap-headers.js';
import { describeSenderClaimNeutrally } from '../platform/src/platform/email/sender-claim.js';
import {
  mailboxAuthservIds,
  readSenderAuthentication,
} from '../platform/src/platform/google/sender-authentication.js';
import { deriveTagFromRole } from '../platform/src/platform/google/browser-elements.js';
import {
  buildParamHeaders,
  buildStandardRequestHeaders,
} from '../platform/src/platform/mcp/http-headers.js';
import { MCP_ERROR_HEADER_MISMATCH } from '../platform/src/platform/mcp/protocol.js';
import {
  createStreamableHttpMcpHandler,
  OperatorMcpServer,
} from '../platform/src/platform/mcp/server/index.js';
import {
  ANTHROPIC_STOP_REASON_MAP,
  GEMINI_STOP_REASON_MAP,
  mapAnthropicStopReason,
  mapGeminiStopReason,
  mapOpenAIStopReason,
  OLLAMA_DONE_REASON_MAP,
  OPENAI_STOP_REASON_MAP,
  readOllamaStopReason,
} from '../platform/src/platform/providers/stop-reason-maps.js';
import {
  createNoiseSuppressingOpener,
  type NoiseSuppressionStage,
} from '../platform/src/platform/voice/capture/noise-suppression.js';
import { PushToTalkSession } from '../platform/src/platform/voice/capture/push-to-talk.js';
import {
  AudioCaptureError,
  type AudioCaptureHandlers,
  type AudioCaptureOpener,
  type AudioCaptureStream,
} from '../platform/src/platform/voice/capture/types.js';
import {
  resolveWakeWordModel,
  WAKE_WORD_MODELS,
} from '../platform/src/platform/voice/provisioning/wake-word-manifest.js';
import type { WakeWordEngine } from '../platform/src/platform/voice/wake/engine.js';
import { WakeListener } from '../platform/src/platform/voice/wake/listener.js';
import { resolveWakeRuntimeSettings } from '../platform/src/platform/voice/wake/settings.js';

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface ExclusiveSlotOpener {
  readonly openCapture: AudioCaptureOpener;
  readonly openStreams: () => number;
  readonly openCount: () => number;
  readonly stopCalls: () => number;
  readonly latestHandlers: () => AudioCaptureHandlers | null;
  readonly latestStopGate: () => Deferred<void> | null;
  readonly setDeferNextStop: (defer: boolean) => void;
}

function createExclusiveSlotOpener(): ExclusiveSlotOpener {
  let openStreams = 0;
  let openCount = 0;
  let stopCalls = 0;
  let latestHandlers: AudioCaptureHandlers | null = null;
  let latestStopGate: Deferred<void> | null = null;
  let deferNextStop = false;

  const openCapture: AudioCaptureOpener = async (_request, handlers): Promise<AudioCaptureStream> => {
    if (openStreams > 0) {
      throw new AudioCaptureError('device-unavailable', 'capture device already open');
    }
    openStreams += 1;
    openCount += 1;
    latestHandlers = handlers;
    const stopGate = deferNextStop ? createDeferred<void>() : null;
    latestStopGate = stopGate;
    let released = false;
    let stopPromise: Promise<void> | null = null;
    return {
      label: 'fake-mic',
      deviceSelectable: true,
      stop: async (): Promise<void> => {
        stopCalls += 1;
        if (stopPromise === null) {
          stopPromise = (async (): Promise<void> => {
            if (stopGate !== null) await stopGate.promise;
            if (!released) {
              released = true;
              openStreams -= 1;
            }
          })();
        }
        await stopPromise;
      },
    };
  };

  return {
    openCapture,
    openStreams: () => openStreams,
    openCount: () => openCount,
    stopCalls: () => stopCalls,
    latestHandlers: () => latestHandlers,
    latestStopGate: () => latestStopGate,
    setDeferNextStop: (defer: boolean) => { deferNextStop = defer; },
  };
}

function createFakeWakeEngine(): WakeWordEngine {
  return {
    chunkSamples: 1280,
    modelIds: ['hey_goodvibes'],
    pushFrame: async () => ({ detections: [], scores: new Map(), outcomes: new Map(), vad: null }),
    reset: () => {},
  } as unknown as WakeWordEngine;
}

describe('R25 Track B2 security & lifecycle fixes', () => {
  test('B2-R25-1: attacker-padded Authentication-Results and truncated delivery headers never spoof verdicts', () => {
    const gmailAuthservIds = mailboxAuthservIds('imap.gmail.com');

    // 1. ~25 attacker-signed DKIM clauses (~3 KB) pushing spf=fail; dmarc=fail past the old 2,000-char cap.
    const dkimClauses = Array.from(
      { length: 25 },
      (_, idx) => `  dkim=pass header.i=@attacker-${idx}.example header.s=sel${idx} header.b=sig${String(idx).padStart(6, '0')};`,
    ).join('\r\n');
    const padded3KbHeaders = [
      'Authentication-Results: mx.google.com;',
      dkimClauses,
      '  spf=fail (google.com: domain of ceo@victim.example does not designate 198.51.100.9 as permitted sender) smtp.mailfrom=ceo@victim.example;',
      '  dmarc=fail (p=REJECT sp=REJECT dis=NONE) header.from=victim.example',
      'From: CEO <ceo@victim.example>',
      '',
    ].join('\r\n');

    const extracted3Kb = extractAuthenticationResults(padded3KbHeaders);
    expect(extracted3Kb).toHaveLength(1);
    const checks3Kb = readSenderAuthentication(extracted3Kb, gmailAuthservIds);
    expect(checks3Kb).toEqual({ dkim: 'pass', spf: 'fail', dmarc: 'fail' });
    expect(describeSenderClaimNeutrally('CEO <ceo@victim.example>', checks3Kb).displayedConfidence).toBe(
      'failed-verification',
    );

    // 2. Extreme padding (>16,384 chars) exceeding even the raised Authentication-Results cap fails closed
    //    AND must not fall through to a lower attacker-forged Authentication-Results header.
    const extremeClauses = Array.from(
      { length: 180 },
      (_, idx) => `  dkim=pass header.i=@attacker-${idx}.example header.s=selector${idx} header.b=sig${String(idx).padStart(16, '0')};`,
    ).join('\r\n');
    const truncatedHeaders = [
      'Authentication-Results: mx.google.com;',
      extremeClauses,
      '  spf=fail smtp.mailfrom=ceo@victim.example;',
      '  dmarc=fail header.from=victim.example',
      'Authentication-Results: mx.google.com; dkim=pass; spf=pass; dmarc=pass',
      'From: CEO <ceo@victim.example>',
      '',
    ].join('\r\n');

    const extractedTruncated = extractAuthenticationResults(truncatedHeaders);
    expect(extractedTruncated).toEqual([]);
    const checksTruncated = readSenderAuthentication(extractedTruncated, gmailAuthservIds);
    expect(describeSenderClaimNeutrally('CEO <ceo@victim.example>', checksTruncated).displayedConfidence).toBe(
      'unverified',
    );

    // 3. Defense-in-depth: truncated top-most Delivered-To fails closed instead of trusting partial data or falling lower.
    const truncatedDeliveryHeaders = [
      `Delivered-To: "${'a'.repeat(2_050)}" <real@victim.example>`,
      'Delivered-To: forged@attacker.example',
      '',
    ].join('\r\n');
    expect(extractDeliveryEvidence(truncatedDeliveryHeaders)).toEqual([]);

    // 4. Control: normal complete Authentication-Results and Delivered-To still succeed.
    const cleanHeaders = [
      'Delivered-To: Owner <owner@trusted.example>',
      'Authentication-Results: mx.google.com; dkim=pass header.i=@trusted.example; spf=pass; dmarc=pass',
      '',
    ].join('\r\n');
    const cleanAuth = extractAuthenticationResults(cleanHeaders);
    expect(cleanAuth).toHaveLength(1);
    expect(
      describeSenderClaimNeutrally('Trusted <sender@trusted.example>', readSenderAuthentication(cleanAuth, gmailAuthservIds))
        .displayedConfidence,
    ).toBe('protocol-verified');
    expect(extractDeliveryEvidence(cleanHeaders)).toEqual([
      {
        address: 'owner@trusted.example',
        rawValue: 'Owner <owner@trusted.example>',
        source: 'delivered-to',
      },
    ]);
  });

  test('B2-R25-2a: PushToTalkSession awaits retired stream.stop() before onError and serializes cancel()/start()', async () => {
    const slot = createExclusiveSlotOpener();
    slot.setDeferNextStop(true);
    const errors: AudioCaptureError[] = [];
    const phases: string[] = [];
    let reopenSucceeded = false;

    const session = new PushToTalkSession({
      openCapture: slot.openCapture,
      capture: { device: '', backend: 'auto', noiseSuppression: 'none', frameSamples: 1280 },
      captureMaxSeconds: 30,
      onPhaseChange: (phase) => { phases.push(phase); },
      onError: (err) => {
        errors.push(err);
        // Simulate MicArbiter resuming wake immediately inside onError: slot MUST already be 0!
        if (slot.openStreams() === 0) {
          reopenSucceeded = true;
        }
      },
    });

    await session.start();
    expect(slot.openStreams()).toBe(1);
    const firstStopGate = slot.latestStopGate()!;

    // Trigger stream failure while retiredStream.stop() is still pending.
    slot.latestHandlers()!.onStopped('failed', new AudioCaptureError('stream-ended', 'device lost'));
    await flushMicrotasks();

    // Must NOT have transitioned to 'error' or invoked onError while stop() is in flight.
    expect(errors).toHaveLength(0);
    expect(session.phase).not.toBe('error');
    expect(slot.openStreams()).toBe(1);

    // Release retiredStream.stop() — now onError fires with openStreams === 0.
    firstStopGate.resolve();
    await flushMicrotasks();
    expect(slot.openStreams()).toBe(0);
    expect(session.phase).toBe('error');
    expect(errors).toHaveLength(1);
    expect(reopenSucceeded).toBe(true);

    // Intervening cancel() during retirement waits for stop() and suppresses stale #fail onError.
    await session.start();
    expect(slot.openStreams()).toBe(1);
    const secondStopGate = slot.latestStopGate()!;
    slot.latestHandlers()!.onStopped('failed', new AudioCaptureError('stream-ended', 'device lost again'));
    await flushMicrotasks();

    let cancelResolved = false;
    const cancelPromise = session.cancel().then(() => { cancelResolved = true; });
    await flushMicrotasks();
    expect(cancelResolved).toBe(false);
    expect(slot.openStreams()).toBe(1);

    secondStopGate.resolve();
    await cancelPromise;
    await flushMicrotasks();
    expect(cancelResolved).toBe(true);
    expect(slot.openStreams()).toBe(0);
    expect(session.phase).toBe('idle');
    expect(errors).toHaveLength(1); // stale #fail did NOT fire after cancel()

    // Intervening start() during retirement waits for stop() before calling openCapture().
    await session.start();
    expect(slot.openStreams()).toBe(1);
    const thirdStopGate = slot.latestStopGate()!;
    slot.latestHandlers()!.onStopped('failed', new AudioCaptureError('stream-ended', 'transient drop'));
    await flushMicrotasks();

    const opensBefore = slot.openCount();
    const restartPromise = session.start();
    await flushMicrotasks();
    // Must not call openCapture() while previous stream is still stopping.
    expect(slot.openCount()).toBe(opensBefore);
    expect(session.phase).toBe('requesting');

    slot.setDeferNextStop(false);
    thirdStopGate.resolve();
    await restartPromise;
    await flushMicrotasks();
    expect(slot.openCount()).toBe(opensBefore + 1);
    expect(slot.openStreams()).toBe(1);
    expect(session.phase).toBe('recording');
    expect(errors).toHaveLength(1); // stale #fail did NOT clobber the new recording!
    expect(phases.at(-1)).toBe('recording');

    await session.cancel();
    expect(slot.openStreams()).toBe(0);
  });

  test('B2-R25-2b: WakeListener awaits retired stream.stop() in stop() and before reopening on restart', async () => {
    const slot = createExclusiveSlotOpener();
    slot.setDeferNextStop(true);
    let nextTimerId = 1;
    const scheduled = new Map<number, { readonly ms: number; readonly fn: () => void }>();

    const settings = resolveWakeRuntimeSettings(
      (key) => {
        if (key === 'voice.wake.enabled') return true;
        if (key === 'voice.wake.surfaces.tui') return true;
        if (key === 'voice.wake.noiseSuppression') return 'none';
        return undefined;
      },
      'tui',
      { speexAvailable: true },
    );

    const listener = new WakeListener({
      settings,
      openCapture: slot.openCapture,
      createEngine: async () => createFakeWakeEngine(),
      now: () => 1_000,
      setTimeout: (fn, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { ms, fn });
        return id;
      },
      clearTimeout: (handle) => {
        scheduled.delete(handle as number);
      },
    });

    const firstStart = await listener.start();
    expect(firstStart.started).toBe(true);
    expect(slot.openStreams()).toBe(1);
    const firstStopGate = slot.latestStopGate()!;

    // Trigger stream failure — listener schedules a restart timer while retiredStream.stop() is still pending.
    slot.latestHandlers()!.onStopped('failed', new AudioCaptureError('stream-ended', 'pipe closed'));
    await flushMicrotasks();
    expect(listener.state().phase).toBe('restarting');
    expect(slot.openStreams()).toBe(1);

    // Fire the scheduled restart timer BEFORE retiredStream.stop() resolves.
    const restartTimers = [...scheduled.entries()];
    expect(restartTimers.length).toBeGreaterThanOrEqual(1);
    const opensBeforeRestart = slot.openCount();
    for (const [id, entry] of restartTimers) {
      scheduled.delete(id);
      entry.fn();
    }
    await flushMicrotasks();
    // Must NOT have called openCapture() yet while the retired stream holds the slot!
    expect(slot.openCount()).toBe(opensBeforeRestart);

    // Once retiredStream.stop() finishes, the restart open proceeds cleanly and acquires the slot.
    firstStopGate.resolve();
    await flushMicrotasks();
    expect(slot.openCount()).toBe(opensBeforeRestart + 1);
    expect(slot.openStreams()).toBe(1);
    expect(listener.state().phase).toBe('listening');

    // Now trigger another failure and immediately call listener.stop() while retirement is pending.
    const secondStopGate = slot.latestStopGate()!;
    slot.latestHandlers()!.onStopped('failed', new AudioCaptureError('stream-ended', 'pipe closed 2'));
    await flushMicrotasks();

    let stopResolved = false;
    const stopPromise = listener.stop().then(() => { stopResolved = true; });
    await flushMicrotasks();
    expect(stopResolved).toBe(false);
    expect(slot.openStreams()).toBe(1);

    secondStopGate.resolve();
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(slot.openStreams()).toBe(0);
    expect(listener.state().phase).toBe('stopped');
  });

  test('B2-R25-2c: createNoiseSuppressingOpener single-flights stopInner() before onStopped and stops pre-resolve failures', async () => {
    // 1. Mid-stream stage failure: handlers.onStopped('failed', err) waits for inner stream.stop(),
    //    and concurrent wrapper.stop() shares the single-flight inner stop.
    const slot = createExclusiveSlotOpener();
    slot.setDeferNextStop(true);
    let closedCount = 0;
    const failingStage: NoiseSuppressionStage = {
      label: 'fake-speex',
      blockSamples: 320,
      suppressionDb: -15,
      process: () => { throw new Error('bad block size'); },
      close: () => { closedCount += 1; },
    };

    const wrapped = createNoiseSuppressingOpener(slot.openCapture, {
      create: async () => failingStage,
    });

    const stoppedEvents: Array<{ readonly reason: string; readonly error: AudioCaptureError | undefined }> = [];
    const stream = await wrapped(
      { frameSamples: 1280, device: '', backend: 'auto', noiseSuppression: 'speex' },
      {
        onFrame: () => {},
        onStopped: (reason, error) => {
          // Slot must ALREADY be released before onStopped is delivered!
          expect(slot.openStreams()).toBe(0);
          stoppedEvents.push({ reason, error });
        },
      },
    );

    expect(slot.openStreams()).toBe(1);
    const stopGate = slot.latestStopGate()!;

    // Push a frame that causes stage.process() to throw.
    slot.latestHandlers()!.onFrame(new Float32Array(1280));
    await flushMicrotasks();
    expect(stoppedEvents).toHaveLength(0);
    expect(slot.openStreams()).toBe(1);

    // Concurrent wrapper.stop() must reuse the same in-flight inner stop (single-flight).
    let wrapperStopResolved = false;
    const wrapperStopPromise = stream.stop().then(() => { wrapperStopResolved = true; });
    await flushMicrotasks();
    expect(wrapperStopResolved).toBe(false);
    expect(slot.stopCalls()).toBe(1);

    stopGate.resolve();
    await wrapperStopPromise;
    await flushMicrotasks();
    expect(wrapperStopResolved).toBe(true);
    expect(slot.stopCalls()).toBe(1);
    expect(slot.openStreams()).toBe(0);
    expect(closedCount).toBeGreaterThanOrEqual(1);
    expect(stoppedEvents).toHaveLength(1);
    expect(stoppedEvents[0]!.reason).toBe('failed');
    expect(stoppedEvents[0]!.error?.reason).toBe('noise-suppression-unavailable');

    // 2. Pre-resolve stage failure: inner() emits a bad frame before resolving its stream promise;
    //    the resolved inner stream must be stopped immediately before openCapture rejects.
    const innerResolve = createDeferred<AudioCaptureStream>();
    let preResolveStopped = false;
    let capturedHandlers: AudioCaptureHandlers | null = null;
    const preResolveWrapped = createNoiseSuppressingOpener(
      async (_request, handlers) => {
        capturedHandlers = handlers;
        return innerResolve.promise;
      },
      { create: async () => failingStage },
    );

    const openPromise = preResolveWrapped(
      { frameSamples: 1280, device: '', backend: 'auto', noiseSuppression: 'speex' },
      { onFrame: () => {}, onStopped: () => {} },
    );
    await flushMicrotasks();
    expect(capturedHandlers).not.toBeNull();
    capturedHandlers!.onFrame(new Float32Array(1280));

    innerResolve.resolve({
      label: 'pre-resolve-mic',
      deviceSelectable: true,
      stop: async () => { preResolveStopped = true; },
    });

    await expect(openPromise).rejects.toMatchObject({
      reason: 'noise-suppression-unavailable',
    });
    expect(preResolveStopped).toBe(true);
  });

  test('B2-R25-3: provider stop-reason maps, deriveTagFromRole, and wake-word manifest reject Object.prototype keys', async () => {
    const protoKeys = ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty'] as const;

    for (const key of protoKeys) {
      expect(mapAnthropicStopReason(key)).toBe('unknown');
      expect(mapOpenAIStopReason(key)).toBe('unknown');
      expect(mapGeminiStopReason(key)).toBe('unknown');
      expect(ANTHROPIC_STOP_REASON_MAP[key]).toBeUndefined();
      expect(OPENAI_STOP_REASON_MAP[key]).toBeUndefined();
      expect(GEMINI_STOP_REASON_MAP[key]).toBeUndefined();
      expect(OLLAMA_DONE_REASON_MAP[key]).toBeUndefined();
      expect(deriveTagFromRole(key)).toBe('div');
      expect(resolveWakeWordModel(key)).toBeNull();
      expect(WAKE_WORD_MODELS[key]).toBeUndefined();
    }

    // readOllamaStopReason must not return Object.prototype.toString as a ChatStopReason.
    const ollamaProto = await readOllamaStopReason('toString', false, 'r25-test');
    expect(typeof ollamaProto).toBe('string');
    expect(ollamaProto).not.toBe(Object.prototype.toString as unknown);

    // Controls: legitimate entries still resolve accurately.
    expect(mapAnthropicStopReason('end_turn')).toBe('completed');
    expect(mapOpenAIStopReason('tool_calls')).toBe('tool_call');
    expect(mapGeminiStopReason('SAFETY')).toBe('content_filter');
    expect(await readOllamaStopReason('tool_calls', false, 'r25-test')).toBe('tool_call');
    expect(deriveTagFromRole('Button')).toBe('button');
    expect(resolveWakeWordModel('1.0.0')?.version).toBe('1.0.0');
  });

  test('B2-R25-4: MCP Mcp-Name header validation and header builders reject Object.prototype method names', async () => {
    const server = new OperatorMcpServer({
      toolSet: {
        tools: [
          {
            name: 'demo_echo',
            operatorMethodId: 'demo.echo',
            description: 'Echo',
            inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
          },
        ],
        methodIdByToolName: new Map([['demo_echo', 'demo.echo']]),
      },
      invoke: async (_methodId, input) => ({ echoed: input['msg'] ?? '' }),
      resources: {
        listResources: () => [],
        readResource: () => null,
      },
    });
    const handler = createStreamableHttpMcpHandler(server);

    try {
      for (const protoMethod of ['toString', 'constructor', 'valueOf'] as const) {
        const coercedKey = String(Object.prototype[protoMethod]);
        const req = new Request('http://127.0.0.1/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': protoMethod,
            'Mcp-Name': 'spoof',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: protoMethod,
            params: { [coercedKey]: 'spoof' },
          }),
        });

        const res = await handler(req);
        expect(res.status).toBe(400);
        const body = await res.json() as { readonly error?: { readonly code?: number } };
        expect(body.error?.code).toBe(MCP_ERROR_HEADER_MISMATCH);

        // Client header builder must also omit Mcp-Name for Object.prototype method names.
        const built = buildStandardRequestHeaders(protoMethod, { [coercedKey]: 'spoof' });
        expect(built).toEqual({ 'Mcp-Method': protoMethod });
      }

      // buildParamHeaders must not read inherited Object.prototype members for absent properties.
      const paramHeaders = buildParamHeaders(
        {
          type: 'object',
          properties: {
            toString: { type: 'string', 'x-mcp-header': 'ToString' },
            present: { type: 'string', 'x-mcp-header': 'Present' },
          },
        },
        { present: 'ok' },
      );
      expect(paramHeaders).toEqual({ 'Mcp-Param-Present': 'ok' });

      // Control: legitimate tools/call with matching Mcp-Name succeeds.
      expect(buildStandardRequestHeaders('tools/call', { name: 'demo_echo' })).toEqual({
        'Mcp-Method': 'tools/call',
        'Mcp-Name': 'demo_echo',
      });
      const validReq = new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'demo_echo',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'demo_echo', arguments: { msg: 'hi' } },
        }),
      });
      const validRes = await handler(validReq);
      expect(validRes.status).toBe(200);
    } finally {
      handler.close();
    }
  });
});
