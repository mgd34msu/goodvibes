import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ConnectionState, GoodVibesClient } from '@goodvibes/client-runtime';
import { isDesktopShell, transcribeDesktopSpeech } from '../lib/desktop-bridge.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import type { VoiceStreamClient } from '../lib/voice-stream-client.ts';
import {
  DEFAULT_WAKE_PHRASES,
  getStoredWakePhrase,
  isWakeEnabledInStorage,
  selectSupportedAudioMimeType,
  type WakeRuntimeState,
} from '../lib/voice/wake-settings.ts';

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

  const recognitionRef = useRef<{
    onresult: unknown;
    onerror: unknown;
    onend: unknown;
    stop(): void;
  } | null>(null);
  const mediaRecorderRef = useRef<{ recorder: MediaRecorder; stream: MediaStream } | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const voiceStreamRef = useRef<VoiceStreamClient | null>(null);
  const recordingPendingRef = useRef(false);
  const unmountedRef = useRef(false);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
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
    const { VoiceStreamClient: VoiceStreamCtor } = await import('../lib/voice-stream-client.ts');
    if (unmountedRef.current || activeClientRef.current !== reqClient) return null;
    if (!voiceStreamRef.current) {
      voiceStreamRef.current = new VoiceStreamCtor(reqClient, {
        onStopLocalPlayback: stopLocalAudioPlayback,
      });
    }
    return voiceStreamRef.current;
  };

  useEffect(() => {
    const onWakeChanged = (): void => {
      setWakeEnabled(isWakeEnabledInStorage());
      setWakePhrase(getStoredWakePhrase());
    };
    window.addEventListener('gv-wake-settings-changed', onWakeChanged);
    return () => window.removeEventListener('gv-wake-settings-changed', onWakeChanged);
  }, []);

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
    void import('../lib/voice/wake-runtime.ts').then(({ WakeWordController }) => {
      if (disposed) return;
      const ctrl = new WakeWordController({
        phrases,
        onStateChange: (next, detail) => {
          if (disposed) return;
          setWakeState(next);
          setWakeDetail(detail);
        },
        onTranscript: (text) => {
          if (disposed) return;
          setComposer((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
          onNotify(`Wake voice captured: "${text.slice(0, 60)}"`, 'info');
        },
        transcribeAudio: async (audioBase64, mimeType) => {
          const res = await client.call<{ text?: string }>('voice.transcribe', { audioBase64, mimeType });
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
  }, [wakeEnabled, wakePhrase, client, connection, onNotify, setComposer]);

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
      onerror: (() => void) | null;
      onend: (() => void) | null;
      start(): void;
      stop(): void;
    };
    const rawSpeechCtor: unknown = Reflect.get(window, 'SpeechRecognition') ?? Reflect.get(window, 'webkitSpeechRecognition');
    const Ctor = typeof rawSpeechCtor === 'function' ? (rawSpeechCtor as SpeechRecCtor) : undefined;
    if (!Ctor) {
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
      return;
    }
    const rec = new Ctor();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.onresult = (ev) => {
      if (!isVoiceCurrent()) return;
      const phrase = ev.results[0]?.[0]?.transcript;
      if (phrase) setComposer((prev) => (prev ? `${prev} ${phrase}` : phrase));
    };
    rec.onerror = () => {
      if (recognitionRef.current === rec) recognitionRef.current = null;
      if (isVoiceCurrent()) {
        setRecording(false);
        setVoiceCaptureMode('idle');
      }
    };
    rec.onend = () => {
      if (recognitionRef.current === rec) recognitionRef.current = null;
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
        voiceClientGenRef.current += 1;
        setRecording(false);
        setVoiceCaptureMode('idle');
        return;
      }
      if (voiceCaptureMode === 'daemon' && voiceStreamRef.current) {
        const activeStream = voiceStreamRef.current;
        setRecording(false);
        setVoiceCaptureMode('idle');
        void activeStream
          .stopCaptureAndTranscribe()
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
      if (reqClient && connection === 'connected') {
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
      recordingPendingRef.current = true;
      setVoiceCaptureMode('desktop');
      setRecording(true);
      void transcribeDesktopSpeech(15)
        .then((res) => {
          if (!isVoiceCurrent()) return;
          recordingPendingRef.current = false;
          setRecording(false);
          setVoiceCaptureMode('idle');
          if (res?.available) {
            if (res.text?.trim()) {
              const phrase = res.text.trim();
              setComposer((prev) => (prev ? `${prev} ${phrase}` : phrase));
              onNotify(`Transcribed dictation via ${res.backend}`, 'success');
            } else {
              onNotify('No speech detected during desktop dictation', 'info');
            }
            return;
          }
          startFallbackVoiceInput();
        })
        .catch(() => {
          if (!isVoiceCurrent()) return;
          recordingPendingRef.current = false;
          setRecording(false);
          setVoiceCaptureMode('idle');
          startFallbackVoiceInput();
        });
      return;
    }

    startFallbackVoiceInput();
  };

  const speakMessage = async (text: string): Promise<void> => {
    const reqClient = client;
    const voiceGen = voiceClientGenRef.current;
    const isVoiceCurrent = (): boolean =>
      !unmountedRef.current && activeClientRef.current === reqClient && voiceClientGenRef.current === voiceGen;

    if (reqClient) {
      const activeStream = await ensureVoiceStreamClient(reqClient).catch(() => null);
      if (activeStream && isVoiceCurrent()) {
        try {
          const [provRes, voiceRes] = await Promise.all([
            reqClient.call<{ value: unknown }>('settings.get', { key: 'voice.ttsProvider' }).catch(() => ({ value: null })),
            reqClient.call<{ value: unknown }>('settings.get', { key: 'voice.ttsVoice' }).catch(() => ({ value: null })),
          ]);
          if (!isVoiceCurrent() || voiceStreamRef.current !== activeStream) return;
          const ttsProvider = typeof provRes.value === 'string' && provRes.value.trim() ? provRes.value.trim() : undefined;
          const ttsVoice = typeof voiceRes.value === 'string' && voiceRes.value.trim() ? voiceRes.value.trim() : undefined;
          setSpeakingActive(true);
          const result = await activeStream.speakText(text, {
            ...(ttsProvider ? { provider: ttsProvider } : {}),
            ...(ttsVoice ? { voice: ttsVoice } : {}),
          });
          if (!isVoiceCurrent() || voiceStreamRef.current !== activeStream || result.interrupted) {
            if (isVoiceCurrent()) setSpeakingActive(false);
            return;
          }
          if (result.chunks.length > 0) {
            const playGen = activeStream.getSpokenGeneration();
            onNotify(
              result.mode === 'streaming'
                ? `Playing streaming speech (${result.chunks.length} chunk${result.chunks.length === 1 ? '' : 's'})`
                : 'Playing speech via mod-voice TTS',
              'info',
            );
            for (const chunk of result.chunks) {
              if (!isVoiceCurrent() || voiceStreamRef.current !== activeStream || activeStream.getSpokenGeneration() !== playGen) break;
              stopLocalAudioPlayback();
              const audio = new Audio(`data:${chunk.mimeType};base64,${chunk.audioBase64}`);
              activeAudioRef.current = audio;
              await new Promise<void>((resolve) => {
                audio.onended = () => {
                  if (activeAudioRef.current === audio) activeAudioRef.current = null;
                  resolve();
                };
                audio.onerror = () => {
                  if (activeAudioRef.current === audio) activeAudioRef.current = null;
                  resolve();
                };
                void audio.play().catch(() => {
                  if (activeAudioRef.current === audio) activeAudioRef.current = null;
                  resolve();
                });
              });
            }
            if (isVoiceCurrent() && voiceStreamRef.current === activeStream && activeStream.getSpokenGeneration() === playGen) {
              setSpeakingActive(false);
            }
            return;
          }
          setSpeakingActive(false);
        } catch {
          if (isVoiceCurrent()) setSpeakingActive(false);
        }
      }
    }
    if (!isVoiceCurrent()) return;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text.slice(0, 1000));
      utter.onend = () => { if (isVoiceCurrent()) setSpeakingActive(false); };
      utter.onerror = () => { if (isVoiceCurrent()) setSpeakingActive(false); };
      setSpeakingActive(true);
      window.speechSynthesis.speak(utter);
      onNotify('Speaking message via browser TTS', 'info');
    }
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
