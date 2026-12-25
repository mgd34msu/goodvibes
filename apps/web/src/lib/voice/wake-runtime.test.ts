import { afterEach, describe, expect, test } from 'bun:test';
import {
  DEFAULT_WAKE_PHRASES,
  WakeWordController,
  detectWakeBackend,
  matchWakePhrase,
  normalizeWakeText,
  selectSupportedAudioMimeType,
  setWakeSettingsInStorage,
  type LocalWakeDetectorAdapter,
  type SpeechRecognitionLike,
  type WakeRuntimeState,
  type WebLocksLike,
} from './wake-runtime.ts';

const origWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = origWindow;
  }
});

class FakeSpeechRecognition implements SpeechRecognitionLike {
  public static instances: FakeSpeechRecognition[] = [];
  public continuous = false;
  public interimResults = false;
  public lang = '';
  public onresult: SpeechRecognitionLike['onresult'] = null;
  public onerror: SpeechRecognitionLike['onerror'] = null;
  public onend: SpeechRecognitionLike['onend'] = null;
  public started = 0;
  public stopped = 0;

  constructor() {
    FakeSpeechRecognition.instances.push(this);
  }

  start(): void {
    this.started += 1;
  }

  stop(): void {
    this.stopped += 1;
  }
}

describe('wake-word phrase matcher & audio MIME negotiation', () => {
  test('selects Safari/iOS audio/mp4 fallback and returns undefined if none supported', () => {
    expect(selectSupportedAudioMimeType((m) => m === 'audio/mp4')).toBe('audio/mp4');
    expect(selectSupportedAudioMimeType((m) => m === 'audio/webm;codecs=opus')).toBe('audio/webm;codecs=opus');
    expect(selectSupportedAudioMimeType(() => false)).toBeUndefined();
  });

  test('normalizes punctuation, casing, and whitespace', () => {
    expect(normalizeWakeText('  Hey, GoodVibes!!  Run tests. ')).toBe('hey goodvibes run tests');
  });

  test('matches default and custom wake phrases on whole word boundaries only', () => {
    const direct = matchWakePhrase('Hey GoodVibes, check git status', DEFAULT_WAKE_PHRASES);
    expect(direct.matched).toBe(true);
    expect(direct.phrase).toBe('hey goodvibes');
    expect(direct.remainder).toBe('check git status');

    const bare = matchWakePhrase('Okay GoodVibes!');
    expect(bare.matched).toBe(true);
    expect(bare.remainder).toBe('');

    const custom = matchWakePhrase('Yo computer open terminal', ['yo computer']);
    expect(custom.matched).toBe(true);
    expect(custom.remainder).toBe('open terminal');

    // Recognition writes the name as two words, and nobody means it in "good" or "good vibes" alone
    expect(matchWakePhrase('OK, good vibes, check git status', DEFAULT_WAKE_PHRASES).remainder).toBe('check git status');
    expect(matchWakePhrase('hey good vibes are nice', ['hey jarvis']).matched).toBe(false);
    for (const said of ['they gave me good vibes', 'hey good, vibes are nice', 'hey good vibrations']) {
      expect(matchWakePhrase(said, DEFAULT_WAKE_PHRASES).matched).toBe(false);
    }
    expect(matchWakePhrase('click hit here', ['hi there']).matched).toBe(false);

    // Whole-word boundary check: embedded substring must NOT false-trigger
    expect(matchWakePhrase('superheygoodvibesness', ['hey goodvibes']).matched).toBe(false);
    expect(matchWakePhrase('unhey goodvibes', ['hey goodvibes']).matched).toBe(false);
    expect(matchWakePhrase('hey goodvibesful', ['hey goodvibes']).matched).toBe(false);
    // Bare 'goodvibes' is no longer in DEFAULT_WAKE_PHRASES to prevent conversational false triggers
    expect(matchWakePhrase('I like goodvibes a lot', DEFAULT_WAKE_PHRASES).matched).toBe(false);
  });

  test('detectWakeBackend prefers local-wasm over browser SpeechRecognition', () => {
    const adapter: LocalWakeDetectorAdapter = {
      async start() {},
      stop() {},
    };
    expect(detectWakeBackend(adapter)).toBe('local-wasm');
    expect(detectWakeBackend(null)).toBe('none');
  });
});

describe('WakeWordController lifecycle, Web Locks, fatal error preservation, and backoff cap', () => {
  test('reports unsupported on insecure context or missing backend', async () => {
    const states: Array<{ readonly state: WakeRuntimeState; readonly detail?: string | undefined }> = [];
    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: false,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (state, detail) => states.push({ state, detail }),
      onTranscript: () => {},
    });
    await ctrl.start();
    expect(states[states.length - 1]?.state).toBe('unsupported');
  });

  test('reports blocked-other-tab when Web Lock is already held by another tab', async () => {
    const states: WakeRuntimeState[] = [];
    const contendedLocks: WebLocksLike = {
      async request(_name, _opts, cb) {
        await cb(null);
      },
    };
    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: contendedLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (state) => states.push(state),
      onTranscript: () => {},
    });
    await ctrl.start();
    expect(states).toEqual(['blocked-other-tab']);
  });

  test('preserves error state on fatal not-allowed / audio-capture and releases Web Lock', async () => {
    FakeSpeechRecognition.instances = [];
    const states: Array<{ readonly state: WakeRuntimeState; readonly detail?: string | undefined }> = [];
    let lockReleased = false;
    let lockDone: Promise<void> = Promise.resolve();
    const fakeLocks: WebLocksLike = {
      request(_name, _opts, cb) {
        lockDone = cb({ name: 'goodvibes-wake-word-owner' }).then(() => {
          lockReleased = true;
        });
        return lockDone;
      },
    };

    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: fakeLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (state, detail) => states.push({ state, detail }),
      onTranscript: () => {},
    });

    await ctrl.start();
    // Allow startDetector() continuation to register lockRelease
    await Promise.resolve();
    expect(states.map((s) => s.state)).toEqual(['armed']);
    expect(lockReleased).toBe(false);

    const rec = FakeSpeechRecognition.instances[0]!;
    rec.onerror?.({ error: 'not-allowed' });
    await lockDone;

    // Error state must NOT be overwritten by 'off'
    expect(states.map((s) => s.state)).toEqual(['armed', 'error']);
    expect(states[1]?.detail).toContain('Microphone permission denied');
    expect(lockReleased).toBe(true);
  });

  test('releases Web Lock cleanly when getUserMedia throws during captureVoiceCommand', async () => {
    FakeSpeechRecognition.instances = [];
    const states: WakeRuntimeState[] = [];
    let lockReleased = false;
    let lockDone: Promise<void> = Promise.resolve();
    const fakeLocks: WebLocksLike = {
      request(_name, _opts, cb) {
        lockDone = cb({ name: 'goodvibes-wake-word-owner' }).then(() => {
          lockReleased = true;
        });
        return lockDone;
      },
    };

    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: fakeLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      transcribeAudio: async () => 'hello',
      getUserMedia: async () => {
        throw new Error('Hardware mic disconnected');
      },
      onStateChange: (state) => states.push(state),
      onTranscript: () => {},
    });

    await ctrl.start();
    await Promise.resolve();
    const rec = FakeSpeechRecognition.instances[0]!;
    // Trigger wake phrase with empty remainder -> enters captureVoiceCommand -> getUserMedia throws
    rec.onresult?.({
      resultIndex: 0,
      results: {
        length: 1,
        0: {
          isFinal: true,
          0: { transcript: 'hey goodvibes' },
        },
      },
    });
    await lockDone;

    expect(states).toContain('capturing');
    expect(states[states.length - 1]).toBe('error');
    expect(lockReleased).toBe(true);
  });

  test('stops restart loop after maxConsecutiveRestarts is exceeded', async () => {
    FakeSpeechRecognition.instances = [];
    const states: Array<{ readonly state: WakeRuntimeState; readonly detail?: string | undefined }> = [];
    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: null,
      speechRecognitionCtor: FakeSpeechRecognition,
      maxConsecutiveRestarts: 0,
      onStateChange: (state, detail) => states.push({ state, detail }),
      onTranscript: () => {},
    });

    await ctrl.start();
    const rec = FakeSpeechRecognition.instances[0]!;
    rec.onend?.();

    expect(states.map((s) => s.state)).toEqual(['armed', 'error']);
    expect(states[1]?.detail).toContain('repeated restarts');
  });

  test('supports local on-device detector adapter without cloud SpeechRecognition', async () => {
    const states: WakeRuntimeState[] = [];
    const transcripts: string[] = [];
    const holder: { trigger: ((rem?: string) => void) | null } = { trigger: null };
    let stopped = false;

    const localDetector: LocalWakeDetectorAdapter = {
      async start(onDetected) {
        holder.trigger = onDetected;
      },
      stop() {
        stopped = true;
      },
    };

    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: null,
      speechRecognitionCtor: null,
      localDetector,
      onStateChange: (state) => states.push(state),
      onTranscript: (t) => transcripts.push(t),
    });

    await ctrl.start();
    expect(states).toEqual(['armed']);
    holder.trigger?.('deploy staging');
    expect(transcripts).toEqual(['deploy staging']);

    ctrl.stop();
    expect(stopped).toBe(true);
    expect(states[states.length - 1]).toBe('off');
  });

  test('handles navigator.locks.request() rejection cleanly and transitions to error state', async () => {
    const states: Array<{ readonly state: WakeRuntimeState; readonly detail?: string | undefined }> = [];
    const rejectingLocks: WebLocksLike = {
      request() {
        return Promise.reject(new Error('SecurityError: Web Locks disabled in sandbox'));
      },
    };
    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: rejectingLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (state, detail) => states.push({ state, detail }),
      onTranscript: () => {},
    });

    await ctrl.start();
    // Flush microtask queue so the chained .catch() runs
    await Promise.resolve();
    await Promise.resolve();
    expect(states).toEqual([{ state: 'error', detail: 'SecurityError: Web Locks disabled in sandbox' }]);
  });

  test('re-instantiating WakeWordController after stop() awaits outgoing Web Lock release instead of self-colliding into blocked-other-tab', async () => {
    FakeSpeechRecognition.instances = [];
    let held = false;
    const realisticLocks: WebLocksLike = {
      async request(_name, opts, cb) {
        if (held && opts.ifAvailable) {
          await cb(null);
          return;
        }
        held = true;
        try {
          await cb({ name: 'goodvibes-wake-word-owner' });
        } finally {
          held = false;
        }
      },
    };

    const states1: WakeRuntimeState[] = [];
    const states2: WakeRuntimeState[] = [];
    const ctrl1 = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: realisticLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (s) => states1.push(s),
      onTranscript: () => {},
    });
    const ctrl2 = new WakeWordController({
      phrases: ['hey vibe'],
      isSecureContext: true,
      locks: realisticLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (s) => states2.push(s),
      onTranscript: () => {},
    });

    void ctrl1.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(states1).toEqual(['armed']);

    // Simulate React effect cleanup -> immediate re-instantiation on phrase change / reconnect
    ctrl1.stop();
    await ctrl2.start();
    await Promise.resolve();

    expect(states2).toEqual(['armed']);
    expect(states2).not.toContain('blocked-other-tab');

    // A third concurrent instance while ctrl2 is NOT stopped must still report blocked-other-tab
    const states3: WakeRuntimeState[] = [];
    const ctrl3 = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: realisticLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (s) => states3.push(s),
      onTranscript: () => {},
    });
    await ctrl3.start();
    expect(states3).toEqual(['blocked-other-tab']);

    ctrl2.stop();
  });

  test('setWakeSettingsInStorage still dispatches gv-wake-settings-changed even when localStorage throws', () => {
    const dispatched: Array<{ readonly type: string; readonly detail: unknown }> = [];
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem() {
          throw new Error('SecurityError: blocked');
        },
        setItem() {
          throw new Error('SecurityError: blocked');
        },
      },
      dispatchEvent(ev: Event) {
        dispatched.push({ type: ev.type, detail: (ev as CustomEvent<unknown>).detail });
        return true;
      },
    };

    setWakeSettingsInStorage(true, 'yo vibes');
    expect(dispatched).toEqual([{ type: 'gv-wake-settings-changed', detail: { enabled: true, phrase: 'yo vibes' } }]);
  });

  test('quiet-room no-speech cycles do not exhaust maxConsecutiveRestarts and transient errors are not double-counted', async () => {
    FakeSpeechRecognition.instances = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const scheduled: Array<() => void> = [];
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void) => {
      scheduled.push(fn);
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;
    (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() => {}) as typeof clearTimeout;

    try {
      const states: Array<{ readonly state: WakeRuntimeState; readonly detail?: string | undefined }> = [];
      const ctrl = new WakeWordController({
        phrases: DEFAULT_WAKE_PHRASES,
        isSecureContext: true,
        locks: null,
        speechRecognitionCtor: FakeSpeechRecognition,
        maxConsecutiveRestarts: 2,
        onStateChange: (state, detail) => states.push({ state, detail }),
        onTranscript: () => {},
      });

      await ctrl.start();
      expect(states.map((s) => s.state)).toEqual(['armed']);

      // Simulate 5 quiet-room no-speech + onend cycles (> maxConsecutiveRestarts of 2)
      for (let i = 0; i < 5; i += 1) {
        const current = FakeSpeechRecognition.instances[FakeSpeechRecognition.instances.length - 1]!;
        current.onerror?.({ error: 'no-speech' });
        current.onend?.();
        const nextCb = scheduled.shift();
        expect(nextCb).toBeDefined();
        nextCb?.();
      }
      expect(states.some((s) => s.state === 'error')).toBe(false);

      // Now simulate transient 'network' error + onend twice (should NOT double-count to 4 and fail early)
      for (let i = 0; i < 2; i += 1) {
        const current = FakeSpeechRecognition.instances[FakeSpeechRecognition.instances.length - 1]!;
        current.onerror?.({ error: 'network' });
        current.onend?.();
        expect(states.some((s) => s.state === 'error')).toBe(false);
        scheduled.shift()?.();
      }

      // Third consecutive transient failure exceeds maxConsecutiveRestarts (2) -> fatal error
      const third = FakeSpeechRecognition.instances[FakeSpeechRecognition.instances.length - 1]!;
      third.onerror?.({ error: 'network' });
      third.onend?.();
      expect(states[states.length - 1]?.state).toBe('error');

      ctrl.stop();
    } finally {
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;
    }
  });

  test('captureVoiceCommand calls AudioContext.resume() and does not cut off at 1.35s while AudioContext is suspended', async () => {
    FakeSpeechRecognition.instances = [];
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origAudioContext = (globalThis as { AudioContext?: unknown }).AudioContext;
    const origMediaRecorder = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;

    const vadHolder: { cb: (() => void) | null } = { cb: null };
    let resumeCalls = 0;
    let recorderStopped = false;
    let fakeCtxState: AudioContextState = 'suspended';

    (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = ((fn: () => void) => {
      vadHolder.cb = fn;
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
    (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = (() => {
      vadHolder.cb = null;
    }) as typeof clearInterval;

    (globalThis as { AudioContext?: unknown }).AudioContext = class SuspendedAudioContext {
      get state(): AudioContextState {
        return fakeCtxState;
      }
      resume(): Promise<void> {
        resumeCalls += 1;
        return Promise.resolve();
      }
      createMediaStreamSource() {
        return { connect: () => {} };
      }
      createAnalyser() {
        return {
          fftSize: 512,
          getByteTimeDomainData(buf: Uint8Array) {
            // Flatline 128 samples (rms = 0) while suspended
            buf.fill(128);
          },
        };
      }
      close(): Promise<void> {
        return Promise.resolve();
      }
    };

    (globalThis as { MediaRecorder?: unknown }).MediaRecorder = class FakeMediaRecorder {
      public state: RecordingState = 'inactive';
      public mimeType = 'audio/webm';
      public ondataavailable: ((e: { data: Blob }) => void) | null = null;
      public onerror: (() => void) | null = null;
      public onstop: (() => void) | null = null;
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        this.state = 'inactive';
        recorderStopped = true;
      }
    };

    try {
      const ctrl = new WakeWordController({
        phrases: DEFAULT_WAKE_PHRASES,
        isSecureContext: true,
        locks: null,
        speechRecognitionCtor: FakeSpeechRecognition,
        transcribeAudio: async () => 'hello',
        getUserMedia: async () => ({ getTracks: () => [{ stop: () => {} }] }) as unknown as MediaStream,
        onStateChange: () => {},
        onTranscript: () => {},
      });

      await ctrl.start();
      const rec = FakeSpeechRecognition.instances[0]!;
      rec.onresult?.({
        resultIndex: 0,
        results: { length: 1, 0: { isFinal: true, 0: { transcript: 'hey goodvibes' } } },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(resumeCalls).toBeGreaterThanOrEqual(1);
      expect(vadHolder.cb).not.toBeNull();

      // Advance 20 ticks (3000ms > 1350ms): suspended AudioContext MUST NOT trigger premature silence cutoff!
      for (let i = 0; i < 20; i += 1) {
        vadHolder.cb?.();
      }
      expect(recorderStopped).toBe(false);

      // Once AudioContext transitions to 'running', 9 ticks (1350ms) of genuine silence stops cleanly
      fakeCtxState = 'running';
      for (let i = 0; i < 9; i += 1) {
        vadHolder.cb?.();
      }
      expect(recorderStopped).toBe(true);

      ctrl.stop();
    } finally {
      (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = origSetInterval;
      (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = origClearInterval;
      if (origAudioContext === undefined) delete (globalThis as { AudioContext?: unknown }).AudioContext;
      else (globalThis as { AudioContext?: unknown }).AudioContext = origAudioContext;
      if (origMediaRecorder === undefined) delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
      else (globalThis as { MediaRecorder?: unknown }).MediaRecorder = origMediaRecorder;
    }
  });
});
