import { afterEach, describe, expect, test } from 'bun:test';
import { Quiet } from './recording.ts';
import {
  DEFAULT_WAKE_PHRASES,
  WakeWordController,
  matchWakePhrase,
  normalizeWakeText,
  selectSupportedAudioMimeType,
  setWakeSettingsInStorage,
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
  test('takes WebM or Ogg from the recorder of the browser, and never MP4, which some speech services can\'t read', () => {
    expect(selectSupportedAudioMimeType((m) => m === 'audio/mp4')).toBeUndefined();
    expect(selectSupportedAudioMimeType((m) => m === 'audio/mp4' || m === 'audio/ogg')).toBe('audio/ogg');
    expect(selectSupportedAudioMimeType((m) => m === 'audio/webm;codecs=opus')).toBe('audio/webm;codecs=opus');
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
});

describe('WakeWordController lifecycle, Web Locks, fatal error preservation, and backoff cap', () => {
  test('reports unsupported on insecure context or missing backend', async () => {
    const states: Array<{ readonly state: WakeRuntimeState; readonly detail?: string | undefined }> = [];
    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: false,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (state, detail) => states.push({ state, detail }),
      onCommand: () => undefined,
    });
    await ctrl.start();
    expect(states[states.length - 1]?.state).toBe('unsupported');
  });

  test('waits while another tab listens, and listens as soon as that one no longer does', async () => {
    const states: WakeRuntimeState[] = [];
    const otherTab = Promise.withResolvers<void>();
    const armed = Promise.withResolvers<void>();
    const contendedLocks: WebLocksLike = {
      async request(name, opts, cb) {
        if ('ifAvailable' in opts) return cb(null);
        await otherTab.promise;
        return cb({ name });
      },
    };
    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: contendedLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (state) => {
        states.push(state);
        if (state === 'armed') armed.resolve();
      },
      onCommand: () => undefined,
    });
    await ctrl.start();
    expect(states).toEqual(['blocked-other-tab']);
    otherTab.resolve();
    await armed.promise;
    expect(states).toEqual(['blocked-other-tab', 'armed']);
    ctrl.stop();
  });

  /** What is heard, phrase by phrase, by a recognition that goes on. */
  const listening = async (options: Partial<ConstructorParameters<typeof WakeWordController>[0]> = {}): Promise<{
    readonly hear: (transcript: string, isFinal?: boolean) => void;
    readonly texts: readonly string[];
    readonly ends: readonly boolean[];
    readonly stop: AbortController;
    readonly ctrl: WakeWordController;
  }> => {
    FakeSpeechRecognition.instances = [];
    const texts: string[] = [];
    const ends: boolean[] = [];
    const stop = new AbortController();
    const ctrl = new WakeWordController({
      phrases: DEFAULT_WAKE_PHRASES,
      isSecureContext: true,
      locks: null,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: () => {},
      onCommand: () => ({ stop: stop.signal, onText: (text) => texts.push(text), onEnd: (isHeard) => ends.push(isHeard) }),
      ...options,
    });
    await ctrl.start();
    const hear = (transcript: string, isFinal = true): void => {
      FakeSpeechRecognition.instances.at(-1)!.onresult?.({ resultIndex: 0, results: { length: 1, 0: { isFinal, 0: { transcript } } } });
    };
    return { hear, texts, ends, stop, ctrl };
  };

  test('takes all sentences after the phrase, also when the recognition ends between them', async () => {
    const { hear, texts, ends, stop, ctrl } = await listening();
    hear('nobody means GoodVibes with this');
    hear('Hey GoodVibes');
    hear('call the bank');
    FakeSpeechRecognition.instances.at(-1)!.onend?.();
    hear(' and then');
    hear('hey goodvibes, write to Peter');
    hear('and to', false);
    stop.abort();
    hear('and to Paul');
    expect(texts).toEqual(['call the bank', 'and then', 'write to Peter', 'and to']);
    expect(ends).toEqual([true]);
    ctrl.stop();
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
      onCommand: () => undefined,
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
    expect(states[1]?.detail).toContain('microphone');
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
      takeCommand: async () => {},
      getUserMedia: async () => {
        throw new Error('Hardware mic disconnected');
      },
      onStateChange: (state) => states.push(state),
      onCommand: () => undefined,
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
      onCommand: () => undefined,
    });

    await ctrl.start();
    // Flush microtask queue so the chained .catch() runs
    await Promise.resolve();
    await Promise.resolve();
    expect(states).toEqual([{ state: 'error', detail: 'The speech recognition of this browser can\'t be started: SecurityError: Web Locks disabled in sandbox' }]);
  });

  test('re-instantiating WakeWordController after stop() awaits outgoing Web Lock release instead of self-colliding into blocked-other-tab', async () => {
    FakeSpeechRecognition.instances = [];
    let held = false;
    const realisticLocks: WebLocksLike = {
      async request(_name, opts, cb) {
        if (held) {
          await ('ifAvailable' in opts ? cb(null) : new Promise<void>(() => {}));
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
      onCommand: () => undefined,
    });
    const ctrl2 = new WakeWordController({
      phrases: ['hey vibe'],
      isSecureContext: true,
      locks: realisticLocks,
      speechRecognitionCtor: FakeSpeechRecognition,
      onStateChange: (s) => states2.push(s),
      onCommand: () => undefined,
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
      onCommand: () => undefined,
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

  test('goes on listening in a quiet room, and goes on trying while the recognition does not work', async () => {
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
        onStateChange: (state, detail) => states.push({ state, detail }),
        onCommand: () => undefined,
      });

      await ctrl.start();
      expect(states.map((s) => s.state)).toEqual(['armed']);

      for (let i = 0; i < 5; i += 1) {
        const current = FakeSpeechRecognition.instances[FakeSpeechRecognition.instances.length - 1]!;
        current.onerror?.({ error: 'no-speech' });
        current.onend?.();
        const nextCb = scheduled.shift();
        expect(nextCb).toBeDefined();
        nextCb?.();
      }
      expect(states.some((s) => s.state === 'error')).toBe(false);

      // However long the internet is away, it goes on trying and says what is in the way
      for (let i = 0; i < 20; i += 1) {
        FakeSpeechRecognition.instances.at(-1)!.onerror?.({ error: 'network' });
        FakeSpeechRecognition.instances.at(-1)!.onend?.();
        scheduled.pop()?.();
      }
      expect(states.some((s) => s.state === 'error')).toBe(false);
      expect(states.at(-1)).toEqual({ state: 'waiting', detail: expect.stringContaining('can\'t reach its service') });
      FakeSpeechRecognition.instances.at(-1)!.onerror?.({ error: 'no-speech' });
      FakeSpeechRecognition.instances.at(-1)!.onend?.();
      expect(states.at(-1)?.state).toBe('armed');

      ctrl.stop();
    } finally {
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = origSetTimeout;
      (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = origClearTimeout;
    }
  });

  test('a spoken command ends with a silence, and never while somebody speaks or the browser hears nothing', () => {
    /** How many pieces of 250 ms are taken before it is over, of as many as there are. */
    const pieces = (levels: readonly (number | undefined)[]): number => {
      const quiet = new Quiet();
      const end = levels.findIndex((level) => quiet.isOver(level, 250));
      return end < 0 ? levels.length : end + 1;
    };
    const minutes = Array.from({ length: 1_200 });
    // Five minutes with a pause of a second after each two
    expect(pieces(minutes.map((_, i) => (i % 12 < 8 ? 0.1 + 0.05 * (i % 3) : 0.002)))).toBe(1_200);
    expect(pieces(minutes.map(() => undefined))).toBe(1_200);
    expect(pieces([...Array.from({ length: 20 }, (_, i) => 0.1 + 0.05 * (i % 3)), ...minutes.map(() => 0.002)])).toBe(26);
    // Beside a loud fan
    expect(pieces([...Array.from({ length: 20 }, (_, i) => 0.2 + 0.1 * (i % 3)), ...minutes.map(() => 0.03)])).toBe(26);
    // Whoever thinks before the first word is waited for, and nobody speaks when only a fan is heard
    const command = [...Array.from({ length: 12 }, (_, i) => 0.1 + 0.05 * (i % 3)), ...minutes.map(() => 0.002)];
    expect(pieces([...Array.from({ length: 24 }, () => 0.002), ...command])).toBe(42);
    expect(pieces(minutes.map((_, i) => 0.1 + 0.01 * (i % 2)))).toBe(40);
    expect(pieces(minutes.map(() => 0.002))).toBe(40);
  });
});
