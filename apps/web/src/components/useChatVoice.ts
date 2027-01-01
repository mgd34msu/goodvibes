import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { NOT_REACHED, type ConnectionState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { RECORDINGS_CHANGED, joinSpoken, type KeptRecording } from '@goodvibes/contracts/recordings';
import { SPEECH_LANGUAGE_SETTING, speechLanguage } from '@goodvibes/contracts/speech-language';
import { splitForSpeech } from '@goodvibes/contracts/speech-segments';
import { keptDesktopDictations } from '../lib/desktop-actions.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { loadAhead, loadPart, whenIdle } from '../lib/lazy-part.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import type { VoiceStreamClient } from '../lib/voice-stream-client.ts';
import type { DictationTask } from '../lib/voice/dictation.ts';
import { askForVoices, PIECE_CHARS, speakWithBrowserVoices } from '../lib/voice/browser-voice.ts';
import { useCallNow } from '../lib/voice/call-state.ts';
import { endAbandonedRecordings, holdRecording } from '../lib/voice/recording-pages.ts';
import {
  DEFAULT_WAKE_PHRASES,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  type WakeRuntimeState,
} from '../lib/voice/wake-settings.ts';

/** One message being read aloud. */
interface Reading {
  readonly isCurrent: () => boolean;
  /** The same notice comes once. */
  readonly say: (notice: string, kind: 'info' | 'error') => void;
  /** As it was chosen, once the service has said it. */
  speed: number;
}

/** What dictates. Once it is there, a dictation can also begin while the service is away. */
let dictation: Promise<typeof import('../lib/voice/dictation.ts')> | undefined;

const importDictation = (): NonNullable<typeof dictation> => import('../lib/voice/dictation.ts');

function loadDictation(): NonNullable<typeof dictation> {
  dictation ??= loadPart(importDictation).catch((err: unknown) => {
    dictation = undefined;
    throw err;
  });
  return dictation;
}

const noVoiceNotice = (language: string): string => `No voice for ${language} was found, so text in it is not read aloud`;

/** Behind what stands in the message box already. */
const withSpoken = (before: string, spoken: string): string =>
  before === '' || /\s$/.test(before) ? before + spoken : joinSpoken([before, spoken]);

/** A dictation that was not written down, or whose text nobody has taken. */
export interface KeptDictation extends KeptRecording {
  /** The desktop app keeps it, not the service. */
  readonly isInDesktop?: boolean | undefined;
}

export interface UseChatVoiceParams {
  readonly client: GoodVibesClient | null;
  readonly connection: ConnectionState;
  /** The chat that is open. It may have a voice of its own. */
  readonly chatId?: string | undefined;
  readonly setComposer: Dispatch<SetStateAction<string>>;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export interface UseChatVoiceResult {
  readonly recording: boolean;
  readonly speakingActive: boolean;
  readonly wakeEnabled: boolean;
  readonly wakePhrase: string;
  readonly wakeState: WakeRuntimeState;
  readonly wakeDetail: string | undefined;
  readonly language: string;
  readonly keptDictations: readonly KeptDictation[];
  readonly readDesktopDictations: () => void;
  readonly addSpoken: (text: string) => void;
  readonly toggleVoiceInput: () => void;
  readonly bargeInSpeech: () => Promise<void>;
  readonly speakMessage: (text: string) => Promise<void>;
}

export function useChatVoice(params: UseChatVoiceParams): UseChatVoiceResult {
  const { client, connection, chatId, setComposer, onNotify } = params;
  /** What the microphone is open for: a dictation, also one that waits for its first sound, or a command after the wake phrase. */
  const [recording, setRecording] = useState<'waiting' | 'dictation' | 'command' | undefined>(undefined);
  const [recordings, setRecordings] = useState<readonly KeptRecording[]>([]);
  const [desktopRecordings, setDesktopRecordings] = useState<readonly KeptRecording[]>([]);
  const [speakingActive, setSpeakingActive] = useState(false);
  const [wakeEnabled, setWakeEnabled] = useState<boolean>(isWakeEnabledInStorage);
  const [wakePhrase, setWakePhrase] = useState<string>(getStoredWakePhrase);
  const [wakeState, setWakeState] = useState<WakeRuntimeState>('off');
  const [wakeDetail, setWakeDetail] = useState<string | undefined>(undefined);
  /** The language chosen in the voice settings, else the browser's. */
  const [chosenLanguage, setChosenLanguage] = useState<unknown>(undefined);
  const language = speechLanguage(chosenLanguage) ?? speechLanguage(navigator.language) ?? 'en-US';
  const languageRef = useRef(language);
  languageRef.current = language;

  /** Ends what is being recorded. What was said still gets into the box it was meant for. */
  const recordingRef = useRef<AbortController | null>(null);
  /** The recordings this page looks after itself. */
  const [ownRecordings, setOwnRecordings] = useState<readonly string[]>([]);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  /** Chrome forgets a text nothing refers to before it is spoken. */
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  /** Counts up with each message to speak and each stop. */
  const speechRef = useRef(0);
  const voiceStreamRef = useRef<VoiceStreamClient | null>(null);
  const unmountedRef = useRef(false);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  /** The box of the session that is open: listening for the wake phrase goes on through a change to another one. */
  const setComposerRef = useRef(setComposer);
  setComposerRef.current = setComposer;
  const voiceClientGenRef = useRef(0);
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const readDesktopDictations = (): void => {
    if (isDesktopShell()) void keptDesktopDictations().then(setDesktopRecordings);
  };

  /** Something is recorded from now on, for the box that is open now. `done` is to be called once its text is there or it was left. */
  const beginRecording = (kind: 'dictation' | 'command'): Omit<DictationTask, 'client'> & { readonly done: () => void } => {
    const stopper = new AbortController();
    recordingRef.current = stopper;
    if (kind === 'dictation') setRecording('waiting');
    const setText = setComposerRef.current;
    let done = (): void => {};
    const untilDone = new Promise<void>((resolve) => { done = resolve; });
    const onEnd = (): void => {
      if (recordingRef.current !== stopper) return;
      recordingRef.current = null;
      setRecording(undefined);
    };
    stopper.signal.addEventListener('abort', onEnd, { once: true });
    return {
      done,
      language: languageRef.current,
      stop: stopper.signal,
      onStart: () => { if (recordingRef.current === stopper) setRecording(kind); },
      onEnd,
      onText: (text) => setText((before) => withSpoken(before, text)),
      onNotice: (notice, tone) => onNotifyRef.current(notice, tone),
      onKept: (id) => {
        setOwnRecordings((before) => [...before, id]);
        holdRecording(id, untilDone);
      },
      onLeft: (id) => setOwnRecordings((before) => before.filter((own) => own !== id)),
    };
  };

  /** @param why what the person has done instead */
  const leaveRecording = (why: string): void => {
    if (!recordingRef.current) return;
    recordingRef.current.abort();
    onNotifyRef.current(`The dictation has ended: ${why}. What was said goes into the message it was meant for.`, 'info');
  };

  const stopLocalAudioPlayback = (): void => {
    if (activeAudioRef.current) {
      try {
        activeAudioRef.current.pause();
        activeAudioRef.current.src = '';
      } catch { /* ignore */ }
      activeAudioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
  };

  const stopBrowserVoiceResources = (): void => {
    voiceClientGenRef.current += 1;
    stopLocalAudioPlayback();
  };

  const ensureVoiceStreamClient = async (reqClient: GoodVibesClient | null): Promise<VoiceStreamClient | null> => {
    if (!reqClient) return null;
    if (voiceStreamRef.current && activeClientRef.current === reqClient) {
      return voiceStreamRef.current;
    }
    const { VoiceStreamClient: VoiceStreamCtor } = await loadPart(() => import('../lib/voice-stream-client.ts'));
    if (unmountedRef.current || activeClientRef.current !== reqClient) return null;
    if (!voiceStreamRef.current) {
      voiceStreamRef.current = new VoiceStreamCtor(reqClient, {
        onStopLocalPlayback: stopLocalAudioPlayback,
      });
    }
    return voiceStreamRef.current;
  };

  useEffect(askForVoices, []);
  // Loaded ahead, so that a press on the microphone never waits for it
  useEffect(() => whenIdle(() => {
    void loadAhead(async () => {
      const part = importDictation();
      await part;
      dictation = part;
    });
  }), []);

  useEffect(() => {
    const onWakeChanged = (): void => {
      setWakeEnabled(isWakeEnabledInStorage());
      setWakePhrase(getStoredWakePhrase());
    };
    window.addEventListener('gv-wake-settings-changed', onWakeChanged);
    return () => window.removeEventListener('gv-wake-settings-changed', onWakeChanged);
  }, []);

  useEffect(() => {
    if (!client || connection !== 'connected') return;
    let isCurrent = true;
    const read = (): void => {
      void client.call<{ value: unknown }>('settings.get', { key: SPEECH_LANGUAGE_SETTING }).then(({ value }) => {
        if (isCurrent) setChosenLanguage(value);
      }).catch(() => {});
    };
    read();
    let isTold = false;
    // Nothing to show when voice is off, or the service doesn't keep any yet
    void client.call<{ readonly recordings: readonly KeptRecording[] }>('voice.recordings.list', {}).then((answer) => {
      if (isCurrent && !isTold) setRecordings(answer.recordings);
      endAbandonedRecordings(client);
    }).catch(() => {});
    const unsubscribe = client.subscribeEvents((env) => {
      if (env.event.type === 'settings.updated') read();
      const { type, recordings: changed } = env.event as { readonly type: string; readonly recordings?: readonly KeptRecording[] };
      if (type !== RECORDINGS_CHANGED || !changed) return;
      isTold = true;
      setRecordings(changed);
      endAbandonedRecordings(client);
    });
    return () => {
      isCurrent = false;
      unsubscribe();
    };
  }, [client, connection]);

  useEffect(readDesktopDictations, [recording]);
  const hasDesktopDictations = desktopRecordings.length > 0;
  useEffect(() => {
    if (!hasDesktopDictations) return;
    // Another window may be at work with them
    const timer = setInterval(readDesktopDictations, 2_000);
    return () => clearInterval(timer);
  }, [hasDesktopDictations]);

  const isDictating = recording === 'waiting' || recording === 'dictation';
  const call = useCallNow();
  const isOnCall = call !== undefined && call.phase !== 'over';
  const pauseCall = call?.pause;
  const isCallPaused = isDictating || speakingActive;
  useEffect(() => { if (isOnCall) pauseCall?.(isCallPaused); }, [isOnCall, pauseCall, isCallPaused]);
  useEffect(() => {
    // The dictation has the microphone, or the call
    if (!wakeEnabled || !client || connection !== 'connected' || isDictating || isOnCall) {
      setWakeState('off');
      setWakeDetail(undefined);
      return;
    }
    let disposed = false;
    let activeCtrl: { stop(): void } | null = null;
    const phrases = wakePhrase.trim()
      ? [wakePhrase.trim(), ...DEFAULT_WAKE_PHRASES]
      : DEFAULT_WAKE_PHRASES;
    // A command follows its phrase at once, so what takes it is there before the phrase is
    void Promise.all([loadPart(() => import('../lib/voice/wake-runtime.ts')), loadDictation()]).then(async ([{ WakeWordController }, { dictateFrom, heardCommand, isBetterRecorded }]) => {
      const isRecorded = await isBetterRecorded(client);
      if (disposed) return;
      const ctrl = new WakeWordController({
        phrases,
        language,
        onStateChange: (next, detail) => {
          if (disposed) return;
          setWakeState(next);
          setWakeDetail(detail);
        },
        onCommand: () => (disposed || recordingRef.current ? undefined : heardCommand(beginRecording('command'))),
        takeCommand: !isRecorded ? undefined : async (stream, onRecorded) => {
          if (disposed || recordingRef.current) {
            for (const track of stream.getTracks()) track.stop();
            return;
          }
          const { done, ...task } = beginRecording('command');
          const onEnd = (): void => {
            task.onEnd();
            onRecorded();
          };
          await dictateFrom(stream, client, { ...task, client, onEnd }, true).finally(done);
        },
        stopCommand: () => leaveRecording('the page no longer listens for the wake phrase'),
      });
      activeCtrl = ctrl;
      void ctrl.start();
    }).catch(() => {});
    return () => {
      disposed = true;
      activeCtrl?.stop();
    };
  }, [wakeEnabled, wakePhrase, language, client, connection, isDictating, isOnCall]);

  useEffect(() => {
    stopBrowserVoiceResources();
    setSpeakingActive(false);
    voiceStreamRef.current?.dispose();
    voiceStreamRef.current = null;
    return () => {
      leaveRecording('GoodVibes on another computer was opened');
      setRecordings([]);
      stopBrowserVoiceResources();
      voiceStreamRef.current?.dispose();
      voiceStreamRef.current = null;
      setSpeakingActive(false);
    };
  }, [client]);

  // Before the one above when the page is left
  useLayoutEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      leaveRecording('its page was left');
      stopBrowserVoiceResources();
      voiceStreamRef.current?.dispose();
    };
  }, []);

  const bargeInSpeech = async (): Promise<void> => {
    speechRef.current += 1;
    stopLocalAudioPlayback();
    setSpeakingActive(false);
    if (voiceStreamRef.current) {
      await voiceStreamRef.current.bargeInSpoken();
    }
  };

  const toggleVoiceInput = (): void => {
    if (recordingRef.current) {
      recordingRef.current.abort();
      return;
    }
    if (speakingActive) void bargeInSpeech();
    const { done, ...task } = beginRecording('dictation');
    let isLoaded = false;
    let hasSaid = false;
    // Nothing is recorded until then, and whoever speaks already has to know that
    const sayWaits = (ms: number): void => {
      const isConnected = client?.getState().connection === 'connected';
      if (isLoaded || hasSaid || task.stop.aborted || (isConnected && ms === 0)) return;
      hasSaid = true;
      task.onNotice(isConnected
        ? 'The dictation is still loading and begins as soon as it can.'
        : `${NOT_REACHED}. The dictation begins as soon as it can.`, 'info');
    };
    const waiting = [0, 1_000].map((ms) => setTimeout(sayWaits, ms, ms));
    task.stop.addEventListener('abort', () => { if (hasSaid && !isLoaded) task.onNotice('The dictation was not begun', 'info'); }, { once: true });
    void loadDictation().then(async ({ dictate }) => {
      isLoaded = true;
      if (!task.stop.aborted) await dictate({ ...task, client });
      readDesktopDictations();
    }).catch((err: unknown) => {
      task.onEnd();
      task.onNotice(errMsg(err), 'error');
    }).finally(() => {
      for (const timer of waiting) clearTimeout(timer);
      done();
    });
  };

  /** Plays one piece of sound to its end. False when it was stopped or cannot be played. */
  const playSound = (audio: HTMLAudioElement, sound: { readonly mimeType: string; readonly audioBase64: string }, speed: number): Promise<boolean> =>
    new Promise((resolve) => {
      activeAudioRef.current = audio;
      audio.onended = () => resolve(true);
      audio.onerror = () => resolve(false);
      audio.src = `data:${sound.mimeType};base64,${sound.audioBase64}`;
      audio.playbackRate = speed;
      void audio.play().catch(() => resolve(false));
    });

  /** Speaks one part after the other with the daemon's speech service. Gives back what is still to be spoken. */
  const speakWithDaemon = async (
    reqClient: GoodVibesClient,
    audio: HTMLAudioElement,
    parts: readonly string[],
    reading: Reading,
  ): Promise<readonly string[]> => {
    const { isCurrent, say } = reading;
    const activeStream = await ensureVoiceStreamClient(reqClient).catch(() => null);
    if (!activeStream || !isCurrent()) return parts;
    // With the voice that was chosen for this chat, or for all of them
    const options = { chatId, language: languageRef.current };
    let next = activeStream.speakText(parts[0]!, options);
    for (let i = 0; i < parts.length; i += 1) {
      const result = await next;
      if (!isCurrent() || result.interrupted) return [];
      reading.speed = result.speed ?? 1;
      const pieces = [...result.chunks, ...(result.withoutVoice ?? [])].sort((a, b) => a.index - b.index);
      if (pieces.length === 0) {
        if (result.failure) say(result.failure, 'error');
        return parts.slice(i);
      }
      const following = parts[i + 1];
      if (following) next = activeStream.speakText(following, { ...options, follows: activeStream.getSpokenGeneration() });
      for (const [at, piece] of pieces.entries()) {
        if (!('audioBase64' in piece)) {
          const before = pieces.slice(0, at).map((c) => c.text).join(' ');
          if (!(await speakWithBrowser([piece.text], reading, before))) say(noVoiceNotice(piece.language), 'error');
          if (!isCurrent()) return [];
          continue;
        }
        const { instead } = result;
        if (instead) say(`${instead.by} reads the message aloud, because ${instead.of} can't right now: ${instead.why}`, 'info');
        else say('Reading the message aloud', 'info');
        const isPlayed = await playSound(audio, piece, reading.speed);
        if (!isCurrent()) return [];
        if (!isPlayed) {
          void activeStream.bargeInSpoken();
          return [...pieces.slice(at).map((c) => c.text), ...parts.slice(i + 1)];
        }
      }
    }
    return [];
  };

  /** Speaks with the browser's own voices, what comes after `before`. False when it cannot. */
  const speakWithBrowser = async (parts: readonly string[], { isCurrent, say, speed }: Reading, before = ''): Promise<boolean> => {
    if (!('speechSynthesis' in window)) return false;
    return await speakWithBrowserVoices({
      sentences: parts.flatMap((part) => splitForSpeech(part, PIECE_CHARS, 1)),
      before,
      ofPerson: [...new Set([languageRef.current, speechLanguage(navigator.language)])].filter((tag) => tag !== undefined),
      isCurrent,
      onSpeak: (utterance) => {
        utteranceRef.current = utterance;
        utterance.rate = speed;
        say('Reading the message aloud with a voice of this browser', 'info');
      },
      onNoVoice: (language) => say(noVoiceNotice(language), 'error'),
    });
  };

  const speakMessage = async (text: string): Promise<void> => {
    const reqClient = client;
    const voiceGen = voiceClientGenRef.current;
    const speech = ++speechRef.current;
    const isCurrent = (): boolean =>
      !unmountedRef.current
      && activeClientRef.current === reqClient
      && voiceClientGenRef.current === voiceGen
      && speechRef.current === speech;
    stopLocalAudioPlayback();
    const parts = splitForSpeech(text);
    if (parts.length === 0) return;
    // Safari plays later sounds only through an element that was loaded during the click.
    const audio = new Audio();
    audio.load();
    setSpeakingActive(true);
    const said = new Set<string>();
    const reading: Reading = {
      isCurrent,
      speed: 1,
      say: (notice, kind) => {
        if (!isCurrent() || said.has(notice)) return;
        said.add(notice);
        onNotify(notice, kind);
      },
    };
    const unspoken = reqClient ? await speakWithDaemon(reqClient, audio, parts, reading) : parts;
    if (!isCurrent()) return;
    if (unspoken.length > 0 && !(await speakWithBrowser(unspoken, reading))) {
      reading.say('This browser can\'t read the message aloud to its end', 'error');
    }
    if (isCurrent()) setSpeakingActive(false);
  };

  const keptDictations = [...recordings, ...desktopRecordings.map((one) => ({ ...one, isInDesktop: true }))].filter(
    ({ id, state, problem }) => state === 'writing' || (state === 'kept' && (problem !== undefined || !ownRecordings.includes(id))),
  );

  return {
    recording: recording === 'dictation' || recording === 'command',
    speakingActive,
    wakeEnabled,
    wakePhrase,
    wakeState,
    wakeDetail,
    language,
    keptDictations,
    readDesktopDictations,
    addSpoken: (text) => setComposer((before) => withSpoken(before, text)),
    toggleVoiceInput,
    bargeInSpeech,
    speakMessage,
  };
}
