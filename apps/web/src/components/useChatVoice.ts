import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ConnectionState, GoodVibesClient } from '@goodvibes/client-runtime';
import { SPEECH_LANGUAGE_SETTING, speechLanguage } from '@goodvibes/contracts/speech-language';
import { splitForSpeech } from '@goodvibes/contracts/speech-parts';
import { endDesktopSpeech, transcribeDesktopSpeech } from '../lib/desktop-actions.ts';
import { isDesktopShell } from '../lib/desktop-bridge.ts';
import { loadPart } from '../lib/lazy-part.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import type { VoiceStreamClient } from '../lib/voice-stream-client.ts';
import { askForVoices, PIECE_CHARS, speakWithBrowserVoices } from '../lib/voice/browser-voice.ts';
import {
  DEFAULT_WAKE_PHRASES,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  selectSupportedAudioMimeType,
  type WakeRuntimeState,
} from '../lib/voice/wake-settings.ts';

/** One message being read aloud. */
interface Reading {
  readonly isCurrent: () => boolean;
  /** The same notice comes once. */
  readonly say: (notice: string, kind: 'info' | 'error') => void;
}

/** The desktop app ends a recording by itself after this long. */
const DESKTOP_RECORDING_SECS = 60;

const noVoiceNotice = (language: string): string => `No voice for ${language} was found, so text in it is not read aloud`;

export interface UseChatVoiceParams {
  readonly client: GoodVibesClient | null;
  readonly connection: ConnectionState;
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
  readonly toggleVoiceInput: () => void;
  readonly bargeInSpeech: () => Promise<void>;
  readonly speakMessage: (text: string) => Promise<void>;
}

export function useChatVoice(params: UseChatVoiceParams): UseChatVoiceResult {
  const { client, connection, setComposer, onNotify } = params;
  const [recording, setRecording] = useState(false);
  const [voiceCaptureMode, setVoiceCaptureMode] = useState<'idle' | 'daemon' | 'browser' | 'desktop'>('idle');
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

  const recognitionRef = useRef<{
    onresult: unknown;
    onerror: unknown;
    onend: unknown;
    stop(): void;
  } | null>(null);
  const mediaRecorderRef = useRef<{ recorder: MediaRecorder; stream: MediaStream } | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  /** Chrome forgets a text nothing refers to before it is spoken. */
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  /** Counts up with each message to speak and each stop. */
  const speechRef = useRef(0);
  const voiceStreamRef = useRef<VoiceStreamClient | null>(null);
  const recordingPendingRef = useRef(false);
  /** The dictation the desktop app records. */
  const dictationRef = useRef<object | null>(null);
  const unmountedRef = useRef(false);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  /** The box of the session that is open: listening for the wake phrase goes on through a change to another one. */
  const setComposerRef = useRef(setComposer);
  setComposerRef.current = setComposer;
  const voiceClientGenRef = useRef(0);

  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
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
    recordingPendingRef.current = false;
    if (dictationRef.current) {
      dictationRef.current = null;
      void endDesktopSpeech().catch(() => {});
    }
    if (recognitionRef.current) {
      recognitionRef.current.onresult = null;
      recognitionRef.current.onerror = null;
      recognitionRef.current.onend = null;
      try { recognitionRef.current.stop(); } catch { /* ignore */ }
      recognitionRef.current = null;
    }
    if (mediaRecorderRef.current) {
      const { recorder, stream } = mediaRecorderRef.current;
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
      for (const t of stream.getTracks()) t.stop();
      mediaRecorderRef.current = null;
    }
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
    const unsubscribe = client.subscribeEvents((env) => {
      if (env.event.type === 'settings.updated') read();
    });
    return () => {
      isCurrent = false;
      unsubscribe();
    };
  }, [client, connection]);

  useEffect(() => {
    if (!wakeEnabled || !client || connection !== 'connected') {
      setWakeState('off');
      setWakeDetail(undefined);
      return;
    }
    let disposed = false;
    let activeCtrl: { stop(): void } | null = null;
    const phrases = wakePhrase.trim()
      ? [wakePhrase.trim(), ...DEFAULT_WAKE_PHRASES]
      : DEFAULT_WAKE_PHRASES;
    void loadPart(() => import('../lib/voice/wake-runtime.ts')).then(({ WakeWordController }) => {
      if (disposed) return;
      const ctrl = new WakeWordController({
        phrases,
        language,
        onStateChange: (next, detail) => {
          if (disposed) return;
          setWakeState(next);
          setWakeDetail(detail);
        },
        onTranscript: (text) => {
          if (disposed) return;
          setComposerRef.current((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
          onNotify(`Wake voice captured: "${text.slice(0, 60)}"`, 'info');
        },
        transcribeAudio: async (audioBase64, mimeType) => {
          const res = await client.call<{ text?: string }>('voice.transcribe', { audioBase64, mimeType, language });
          return res.text ?? '';
        },
      });
      activeCtrl = ctrl;
      void ctrl.start();
    }).catch(() => {});
    return () => {
      disposed = true;
      activeCtrl?.stop();
    };
  }, [wakeEnabled, wakePhrase, language, client, connection, onNotify]);

  useEffect(() => {
    stopBrowserVoiceResources();
    setRecording(false);
    setVoiceCaptureMode('idle');
    setSpeakingActive(false);
    voiceStreamRef.current?.dispose();
    voiceStreamRef.current = null;
    return () => {
      stopBrowserVoiceResources();
      voiceStreamRef.current?.dispose();
      voiceStreamRef.current = null;
      if (!unmountedRef.current) {
        setRecording(false);
        setVoiceCaptureMode('idle');
        setSpeakingActive(false);
      }
    };
  }, [client]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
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

  const startBrowserVoiceInput = (): void => {
    const reqClient = client;
    const voiceGen = voiceClientGenRef.current;
    const isVoiceCurrent = (): boolean =>
      !unmountedRef.current && activeClientRef.current === reqClient && voiceClientGenRef.current === voiceGen;

    type SpeechRecCtor = new () => {
      lang: string;
      interimResults: boolean;
      onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
      onerror: ((ev: { readonly error?: string }) => void) | null;
      onend: (() => void) | null;
      start(): void;
      stop(): void;
    };
    if (window.isSecureContext === false) {
      onNotify('This browser gives GoodVibes the microphone only when you open it over https', 'error');
      return;
    }

    const recordForTranscription = (): void => {
      if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia || !reqClient) {
        onNotify('Microphone STT unavailable in this browser; configure mod-voice in Settings → Voice', 'info');
        return;
      }
      recordingPendingRef.current = true;
      void navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
        if (!isVoiceCurrent() || !recordingPendingRef.current) {
          for (const t of stream.getTracks()) t.stop();
          return;
        }
        recordingPendingRef.current = false;
        try {
          const mimeType = selectSupportedAudioMimeType();
          const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
          const chunks: Blob[] = [];
          recorder.ondataavailable = (ev) => {
            if (ev.data.size > 0) chunks.push(ev.data);
          };
          recorder.onerror = () => {
            for (const t of stream.getTracks()) t.stop();
            mediaRecorderRef.current = null;
            if (isVoiceCurrent()) {
              setRecording(false);
              setVoiceCaptureMode('idle');
              onNotify('Microphone recording failed', 'error');
            }
          };
          recorder.onstop = () => {
            for (const t of stream.getTracks()) t.stop();
            mediaRecorderRef.current = null;
            if (!isVoiceCurrent()) return;
            setRecording(false);
            setVoiceCaptureMode('idle');
            const effectiveMime = mimeType || recorder.mimeType || 'audio/webm';
            const blob = new Blob(chunks, { type: effectiveMime });
            if (blob.size === 0) return;
            const reader = new FileReader();
            reader.onload = () => {
              if (!isVoiceCurrent()) return;
              const raw = typeof reader.result === 'string' ? reader.result : '';
              const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
              if (!base64) return;
              void reqClient.call<{ text: string }>('voice.transcribe', {
                audioBase64: base64,
                mimeType: blob.type || effectiveMime,
                language: languageRef.current,
              }).then((res) => {
                if (isVoiceCurrent() && res.text?.trim()) {
                  setComposer((prev) => (prev ? `${prev} ${res.text.trim()}` : res.text.trim()));
                  onNotify('Transcribed microphone audio via mod-voice', 'success');
                }
              }).catch((err) => {
                if (isVoiceCurrent()) notifyRpcErr(err);
              });
            };
            reader.readAsDataURL(blob);
          };
          recorder.start();
          mediaRecorderRef.current = { recorder, stream };
          setVoiceCaptureMode('browser');
          setRecording(true);
          onNotify('Recording microphone (click Mic again to transcribe via mod-voice)...', 'info');
        } catch (err) {
          for (const t of stream.getTracks()) t.stop();
          mediaRecorderRef.current = null;
          if (isVoiceCurrent()) {
            setRecording(false);
            setVoiceCaptureMode('idle');
          }
          throw err;
        }
      }).catch((err) => {
        recordingPendingRef.current = false;
        if (isVoiceCurrent()) onNotify(`Microphone access denied: ${errMsg(err)}`, 'error');
      });
    };

    const rawSpeechCtor: unknown = Reflect.get(window, 'SpeechRecognition') ?? Reflect.get(window, 'webkitSpeechRecognition');
    if (typeof rawSpeechCtor !== 'function') {
      recordForTranscription();
      return;
    }
    const rec = new (rawSpeechCtor as SpeechRecCtor)();
    rec.lang = languageRef.current;
    rec.interimResults = false;
    rec.onresult = (ev) => {
      if (!isVoiceCurrent()) return;
      const phrase = ev.results[0]?.[0]?.transcript;
      if (phrase) setComposer((prev) => (prev ? `${prev} ${phrase}` : phrase));
    };
    rec.onerror = (ev) => {
      if (recognitionRef.current !== rec) return;
      recognitionRef.current = null;
      if (!isVoiceCurrent()) return;
      setRecording(false);
      setVoiceCaptureMode('idle');
      if (ev.error === 'not-allowed' || ev.error === 'audio-capture') {
        onNotify('This browser doesn\'t let GoodVibes use the microphone', 'error');
      } else if (ev.error === 'no-speech') {
        onNotify('No speech detected', 'info');
      } else if (ev.error !== 'aborted') {
        // Not every browser that offers speech recognition has a service behind it.
        recordForTranscription();
      }
    };
    rec.onend = () => {
      if (recognitionRef.current !== rec) return;
      recognitionRef.current = null;
      if (isVoiceCurrent()) {
        setRecording(false);
        setVoiceCaptureMode('idle');
      }
    };
    recognitionRef.current = rec;
    setVoiceCaptureMode('browser');
    setRecording(true);
    try {
      rec.start();
    } catch (err) {
      recognitionRef.current = null;
      setRecording(false);
      setVoiceCaptureMode('idle');
      onNotify(errMsg(err), 'error');
    }
  };

  const toggleVoiceInput = (): void => {
    const reqClient = client;
    const voiceGen = voiceClientGenRef.current;
    const isVoiceCurrent = (): boolean =>
      !unmountedRef.current && activeClientRef.current === reqClient && voiceClientGenRef.current === voiceGen;

    if (recording || recordingPendingRef.current) {
      recordingPendingRef.current = false;
      if (voiceCaptureMode === 'desktop') {
        dictationRef.current = null;
        setRecording(false);
        setVoiceCaptureMode('idle');
        void endDesktopSpeech().catch((err) => {
          if (isVoiceCurrent()) notifyRpcErr(err);
        });
        return;
      }
      if (voiceCaptureMode === 'daemon' && voiceStreamRef.current) {
        const activeStream = voiceStreamRef.current;
        setRecording(false);
        setVoiceCaptureMode('idle');
        void activeStream
          .stopCaptureAndTranscribe({ language: languageRef.current })
          .then(({ text, capture }) => {
            if (!isVoiceCurrent()) return;
            if (text) {
              setComposer((prev) => (prev ? `${prev} ${text}` : text));
              onNotify(
                capture?.noiseSuppressed
                  ? 'Transcribed push-to-talk audio (SpeexDSP noise-suppressed)'
                  : 'Transcribed push-to-talk audio via mod-voice',
                'success',
              );
            } else if (capture?.diagnosis?.summary) {
              onNotify(capture.diagnosis.summary, 'error');
            } else if (capture?.isSilent) {
              onNotify('No speech detected during push-to-talk capture', 'info');
            }
          })
          .catch((err) => {
            if (isVoiceCurrent()) notifyRpcErr(err);
          });
        return;
      }
      if (recognitionRef.current) {
        try { recognitionRef.current.stop(); } catch { /* ignore */ }
        recognitionRef.current = null;
      }
      const activeRec = mediaRecorderRef.current;
      if (activeRec) {
        try {
          if (activeRec.recorder.state !== 'inactive') {
            activeRec.recorder.stop();
          } else {
            for (const t of activeRec.stream.getTracks()) t.stop();
            mediaRecorderRef.current = null;
          }
        } catch {
          for (const t of activeRec.stream.getTracks()) t.stop();
          mediaRecorderRef.current = null;
        }
      }
      setRecording(false);
      setVoiceCaptureMode('idle');
      return;
    }

    if (speakingActive) {
      void bargeInSpeech();
    }

    const startFallbackVoiceInput = (): void => {
      // The daemon records with the microphone of its own computer.
      if (reqClient && connection === 'connected' && reqClient.isDaemonHere()) {
        recordingPendingRef.current = true;
        void ensureVoiceStreamClient(reqClient)
          .then((activeStream) => {
            if (!activeStream || !isVoiceCurrent() || !recordingPendingRef.current) {
              return null;
            }
            return activeStream.startCapture({ enableNoiseSuppression: true }).then((res) => ({ activeStream, res }));
          })
          .then((outcome) => {
            if (!outcome) {
              if (recordingPendingRef.current && isVoiceCurrent()) {
                recordingPendingRef.current = false;
                startBrowserVoiceInput();
              }
              return;
            }
            const { activeStream, res } = outcome;
            if (!isVoiceCurrent() || !recordingPendingRef.current || voiceStreamRef.current !== activeStream) {
              if (res.mode === 'daemon') {
                void activeStream.cancelCapture();
              }
              return;
            }
            recordingPendingRef.current = false;
            if (res.mode === 'daemon') {
              setVoiceCaptureMode('daemon');
              setRecording(true);
              onNotify(`Recording via ${res.spec.backend} push-to-talk (click Mic again to transcribe)...`, 'info');
              return;
            }
            startBrowserVoiceInput();
          })
          .catch(() => {
            const wasPending = recordingPendingRef.current;
            recordingPendingRef.current = false;
            if (wasPending && isVoiceCurrent()) {
              startBrowserVoiceInput();
            }
          });
        return;
      }
      startBrowserVoiceInput();
    };

    if (isDesktopShell()) {
      const dictation = {};
      dictationRef.current = dictation;
      setVoiceCaptureMode('desktop');
      setRecording(true);
      void transcribeDesktopSpeech(DESKTOP_RECORDING_SECS, languageRef.current).then((res) => {
        if (!isVoiceCurrent()) return;
        const endedByItself = dictationRef.current === dictation;
        if (endedByItself) {
          dictationRef.current = null;
          setRecording(false);
          setVoiceCaptureMode('idle');
        }
        const phrase = res?.text?.trim();
        if (phrase) {
          setComposer((prev) => (prev ? `${prev} ${phrase}` : phrase));
        } else if (res?.available && !res.reason) {
          onNotify('No speech detected', 'info');
        } else if (endedByItself && !res?.available) {
          startFallbackVoiceInput();
        } else {
          onNotify(res?.reason ?? 'The microphone could not be recorded', 'error');
        }
      });
      return;
    }

    startFallbackVoiceInput();
  };

  /** Plays one piece of sound to its end. False when it was stopped or cannot be played. */
  const playSound = (audio: HTMLAudioElement, sound: { readonly mimeType: string; readonly audioBase64: string }): Promise<boolean> =>
    new Promise((resolve) => {
      activeAudioRef.current = audio;
      audio.onended = () => resolve(true);
      audio.onerror = () => resolve(false);
      audio.src = `data:${sound.mimeType};base64,${sound.audioBase64}`;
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
    const [provRes, voiceRes] = await Promise.all([
      reqClient.call<{ value: unknown }>('settings.get', { key: 'voice.ttsProvider' }).catch(() => ({ value: null })),
      reqClient.call<{ value: unknown }>('settings.get', { key: 'voice.ttsVoice' }).catch(() => ({ value: null })),
    ]);
    if (!isCurrent()) return parts;
    const ttsProvider = typeof provRes.value === 'string' && provRes.value.trim() ? provRes.value.trim() : undefined;
    const ttsVoice = typeof voiceRes.value === 'string' && voiceRes.value.trim() ? voiceRes.value.trim() : undefined;
    const options = { provider: ttsProvider, voice: ttsVoice, language: languageRef.current };
    let next = activeStream.speakText(parts[0]!, options);
    for (let i = 0; i < parts.length; i += 1) {
      const result = await next;
      if (!isCurrent() || result.interrupted) return [];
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
        say('Playing speech via mod-voice TTS', 'info');
        const isPlayed = await playSound(audio, piece);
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
  const speakWithBrowser = async (parts: readonly string[], { isCurrent, say }: Reading, before = ''): Promise<boolean> => {
    if (!('speechSynthesis' in window)) return false;
    return await speakWithBrowserVoices({
      sentences: parts.flatMap((part) => splitForSpeech(part, PIECE_CHARS, 1)),
      before,
      ofPerson: [...new Set([languageRef.current, speechLanguage(navigator.language)])].filter((tag) => tag !== undefined),
      isCurrent,
      onSpeak: (utterance) => {
        utteranceRef.current = utterance;
        say('Speaking message via browser TTS', 'info');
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

  return {
    recording,
    speakingActive,
    wakeEnabled,
    wakePhrase,
    wakeState,
    wakeDetail,
    toggleVoiceInput,
    bargeInSpeech,
    speakMessage,
  };
}
