import type { OperatorMethodInput } from '@goodvibes/engine/contracts';
import { invokeOperator, requestStream } from './transport';

// Voice. status/providers/voices are read:voice; stt/tts are write:voice.
// ttsStream returns the RAW streamed-audio Response (not JSON), the Web Audio player
// reads its bytes. All resolve through EXTRA_METHOD_ROUTES except ttsStream, which is
// a raw fetch.
export const voiceClient = {
  status: () => invokeOperator('voice.status', {}),
  providers: () => invokeOperator('voice.providers.list', {}),
  voices: (providerId?: string) =>
    invokeOperator('voice.voices.list', providerId ? { providerId } : {}),
  stt: (input: OperatorMethodInput<'voice.stt'>) => invokeOperator('voice.stt', input),
  tts: (input: OperatorMethodInput<'voice.tts'>) => invokeOperator('voice.tts', input),
  ttsStream: (input: OperatorMethodInput<'voice.tts.stream'>, signal?: AbortSignal) =>
    requestStream('/api/voice/tts/stream', input, signal),
  // Managed local-voice provisioning (voice.local.status / voice.local.install).
  // install() is a single request/response call: the contract has no streamed
  // per-component progress, so callers get the final receipt, never intermediate ticks.
  local: {
    status: () => invokeOperator('voice.local.status', {}),
    install: () => invokeOperator('voice.local.install', {}),
  },
  // The one setup operation (voice.setup): the daemon plans from its own
  // facts, does what needs no answer, and returns the plan to print as-is.
  setup: (input: OperatorMethodInput<'voice.setup'>) => invokeOperator('voice.setup', input),
  // Wake-word detection in the browser tab (voice.wake.status /
  // voice.wake.provision / voice.wake.model.get).
  //
  // `model.get` exists because a browser tab CANNOT fetch the pinned release
  // assets directly: they answer without an access-control-allow-origin
  // header, so the browser refuses the response before the bytes arrive. The
  // daemon already holds and verifies the files, so it serves them in 512 kB
  // chunks; a caller loops on `offset` until `complete` and verifies the
  // assembled bytes against the returned (pinned) sha256 before creating an
  // inference session. `provision` is an explicit act, ~3.7 MB, single-flight,
  // never automatic.
  wake: {
    status: () => invokeOperator('voice.wake.status', {}),
    provision: () => invokeOperator('voice.wake.provision', {}),
    // Nested to mirror the verb id exactly (`voice.wake.model.get`, whose tail is
    // a verb, the core-verbs conformance gate rejects a noun there), the same way
    // `voice.local.status` nests under `local`.
    model: {
      get: (input: OperatorMethodInput<'voice.wake.model.get'>) => invokeOperator('voice.wake.model.get', input),
    },
  },
};
