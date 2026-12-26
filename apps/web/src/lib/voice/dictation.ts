/**
 * Dictations. One lasts until it is stopped, and what was said gets into its message even when something else has ended
 * it. Loaded with the first one.
 */
import { NOT_REACHED, type GoodVibesClient } from '@goodvibes/client-runtime';
import { diagnoseRecorderFailure, NO_MICROPHONE, NO_RECORDER } from '@goodvibes/contracts/recorder-failure';
import { RECORDINGS_CHANGED, WRITING_STOPPED, type KeptRecording } from '@goodvibes/contracts/recordings';
import { discardDesktopDictation, endDesktopSpeech, transcribeDesktopSpeech } from '../desktop-actions.ts';
import { isDesktopShell } from '../desktop-bridge.ts';
import { errMsg } from '../rpc-helpers.ts';
import { isStepUpCancelledError } from '../step-up-rpc.ts';
import { VoiceStreamClient } from '../voice-stream-client.ts';
import { ONE_CHANNEL, microphoneProblem, onAndroid } from './microphone-problem.ts';
import { SentRecording, callUntilAnswered, canRecord, recordInto, untilConnected } from './recording.ts';
import type { SpokenCommand } from './wake-runtime.ts';

export interface DictationTask {
  readonly client: GoodVibesClient | null;
  /** What the person speaks, such as "de-DE". */
  readonly language: string;
  /** The person has stopped it, or its page is left. */
  readonly stop: AbortSignal;
  /** The microphone is open. */
  readonly onStart: () => void;
  /** It is closed. */
  readonly onEnd: () => void;
  /** What was understood. It comes at the end, or phrase by phrase. */
  readonly onText: (text: string) => void;
  readonly onNotice: (notice: string, tone: 'info' | 'success' | 'error') => void;
  /** The service keeps a recording of this name, and this page looks after it. */
  readonly onKept: (recordingId: string) => void;
  /** Its text did not get here. From now on the recording is one of those that wait for somebody. */
  readonly onLeft: (recordingId: string) => void;
}

/** False when nothing could be recorded this way, so that the next one takes over. */
type Way = (task: BegunDictation) => Promise<boolean>;

interface BegunDictation extends DictationTask {
  /** Called whenever the microphone is on for sure. */
  readonly onRecording: () => void;
  /** Why the ways before this one had no sound of the microphone. Told only when no other way has any. */
  refused: string | undefined;
  /** The service on this computer isn't reached, so nobody has tried its microphone. */
  isServiceAway: boolean;
}

function refuse(task: BegunDictation, why: string | undefined): void {
  if (task.refused === undefined || task.refused === NO_RECORDER || task.refused === NO_MICROPHONE) task.refused = why ?? task.refused;
}

const WRITTEN_DOWN = 'What you said is in your message now';
const NOTHING_HEARD = 'No speech was heard';

const isStopped = ({ stop }: DictationTask): boolean => stop.aborted;

function sayWhy({ onNotice }: DictationTask, why: string | undefined): void {
  if (why !== undefined) onNotice(`The dictation has ended: ${why.replace(/\.$/, '')}. What was said until then is not lost.`, 'error');
}

function sayError({ onNotice }: DictationTask, err: unknown): void {
  const text = errMsg(err);
  // Whoever closes a question or stops the writing down knows it
  if (!isStepUpCancelledError(err) && text !== WRITING_STOPPED) onNotice(text, 'error');
}

/** Some microphones need a while until the first sound comes. The function it gives back is called with that sound. */
function sayWhatItWaitsFor(task: DictationTask): () => void {
  const waiting = setTimeout(() => { if (!isStopped(task)) task.onNotice('Waiting for the microphone of this computer', 'info'); }, 1_000);
  return () => clearTimeout(waiting);
}

/** The desktop app records, and writes down itself. */
const withDesktop: Way = async (task) => {
  if (!isDesktopShell()) return false;
  const waitNoLonger = sayWhatItWaitsFor(task);
  let hasSound = false;
  const onSound = (): void => {
    waitNoLonger();
    if (isStopped(task)) return;
    hasSound = true;
    task.onStart();
    task.onRecording();
  };
  const end = (): void => { void endDesktopSpeech().catch((err: unknown) => task.onNotice(errMsg(err), 'error')); };
  window.addEventListener('goodvibes:dictation-has-sound', onSound, { once: true });
  task.stop.addEventListener('abort', end, { once: true });
  const result = await transcribeDesktopSpeech(task.language);
  waitNoLonger();
  window.removeEventListener('goodvibes:dictation-has-sound', onSound);
  task.stop.removeEventListener('abort', end);
  if (!result?.available && !isStopped(task)) {
    // Without a program to record or write down with, nothing has tried the microphone
    if (result?.reason !== undefined && result.backend !== 'none') {
      const complaint = / has ended by itself:([^]*)$/.exec(result.reason)?.[1];
      refuse(task, complaint === undefined ? result.reason : diagnoseRecorderFailure(complaint).summary);
    }
    return false;
  }
  task.onEnd();
  if (!hasSound && isStopped(task) && !result?.text && !result?.kept) return true;
  if (!isStopped(task)) sayWhy(task, result?.endedBecause);
  if (result?.text) {
    task.onText(result.text);
    task.onNotice(WRITTEN_DOWN, 'success');
    if (result.kept) await discardDesktopDictation(result.kept).catch(() => {});
  } else if (result?.available && !result.reason) {
    task.onNotice(NOTHING_HEARD, 'info');
  } else {
    sayError(task, new Error(result?.reason ?? 'The microphone could not be recorded'));
  }
  return true;
};

/** Waits until the person stops it, or it has ended without that: the service tells that, and is asked now and then. Being asked, it knows that this page is still there. */
function untilCaptureEnds(client: GoodVibesClient, captureId: string, stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const ask = (): void => {
      void client.call<{ readonly active?: boolean }>('voice.capture.status', { captureId }).then(({ active }) => { if (active === false) end(); }, () => {});
    };
    const leave = (): void => { void client.call('voice.recordings.stop', { recordingId: captureId }).catch(() => {}); };
    const timer = setInterval(ask, 10_000);
    const dropEvents = client.subscribeEvents(({ event }) => {
      const { type, recordings } = event as { readonly type: string; readonly recordings?: readonly KeptRecording[] };
      if (type === RECORDINGS_CHANGED && !recordings?.some(({ id, state }) => id === captureId && state === 'recording')) end();
    });
    let { connection } = client.getState();
    const dropState = client.subscribeState((state) => {
      if (state.connection === 'connected' && connection !== 'connected') ask();
      connection = state.connection;
    });
    function end(): void {
      clearInterval(timer);
      dropEvents();
      dropState();
      stop.removeEventListener('abort', end);
      window.removeEventListener('pagehide', leave);
      resolve();
    }
    window.addEventListener('pagehide', leave);
    if (stop.aborted) end();
    else stop.addEventListener('abort', end);
  });
}

/** The service records with the microphone of its own computer, when this browser runs on it. */
const withService: Way = async (task) => {
  const { client, language, stop } = task;
  if (!client?.isDaemonHere()) return false;
  task.isServiceAway = client.getState().connection !== 'connected';
  if (task.isServiceAway) return false;
  const voice = new VoiceStreamClient(client);
  const waitNoLonger = sayWhatItWaitsFor(task);
  const begunAt = Date.now();
  const left = new AbortController();
  const leave = (): void => left.abort();
  window.addEventListener('pagehide', leave);
  stop.addEventListener('abort', leave);
  const started = await voice.startCapture({ enableNoiseSuppression: true, language }, left.signal);
  waitNoLonger();
  window.removeEventListener('pagehide', leave);
  stop.removeEventListener('abort', leave);
  if (isStopped(task)) {
    if (started.mode === 'daemon') {
      void voice.cancelCapture();
    } else {
      // The first sound may have come just when it was stopped
      void client.call<{ readonly activeSessionId?: string | null; readonly startedAt?: number | null }>('voice.capture.status', {}).then(async ({ activeSessionId, startedAt }) => {
        if (activeSessionId && startedAt && startedAt >= begunAt) await client.call('voice.capture.cancel', { captureId: activeSessionId });
      }).catch(() => {});
    }
    return true;
  }
  if (started.mode === 'fallback') {
    if (started.isTried) refuse(task, started.reason);
    return false;
  }
  task.onKept(started.captureId);
  task.onStart();
  task.onRecording();
  await untilCaptureEnds(client, started.captureId, stop);
  task.onEnd();
  try {
    const { text, capture } = await voice.stopCaptureAndTranscribe({
      language,
      onStopped: ({ endedBecause, diagnosis }) => { if (!isStopped(task) && !diagnosis) sayWhy(task, endedBecause); },
    });
    // A service up to 4.4.0 answers before it has any sound
    if (capture?.sampleCount === 0 && !capture.recordingId && !isStopped(task)) {
      refuse(task, capture.diagnosis?.summary);
      return false;
    }
    if (text) {
      task.onText(text);
      task.onNotice(WRITTEN_DOWN, 'success');
    } else if (capture?.diagnosis?.summary) {
      task.onNotice(capture.diagnosis.summary, 'error');
    } else {
      task.onNotice(NOTHING_HEARD, 'info');
    }
    if (capture?.recordingId) void callUntilAnswered(client, 'voice.recordings.discard', { recordingId: capture.recordingId }).catch(() => {});
  } catch (err) {
    task.onLeft(started.captureId);
    sayError(task, err);
  }
  return true;
};

interface RecognitionEvent {
  readonly results: ArrayLike<ArrayLike<{ readonly transcript: string }> & { readonly isFinal: boolean }>;
}

type RecognitionConstructor = new () => {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onaudiostart: (() => void) | null;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { readonly error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

/** Browsers end a recognition after some minutes. This one is ended before, right after a phrase. */
const FRESH_MS = 4 * 60_000;
/** One that ends so often without having heard anything for a second has no service behind it. */
const EMPTY_STARTS = 5;

/** The browser recognises speech itself. Each phrase comes as soon as it is complete. */
const withRecognition: Way = async (task) => {
  const found: unknown = Reflect.get(window, 'SpeechRecognition') ?? Reflect.get(window, 'webkitSpeechRecognition');
  if (typeof found !== 'function') return false;
  const isAndroid = onAndroid();
  if (await isBetterRecorded(task.client)) return isStopped(task);
  if (isStopped(task)) return true;
  return await new Promise<boolean>((resolve) => {
    let emptyStarts = 0;
    let hasSound = false;
    let isOver = false;
    let recognition: InstanceType<RecognitionConstructor> | undefined;
    /** Heard, and not a complete phrase yet. */
    let unfinished = '';

    const say = (text: string): void => { if (text.trim()) task.onText(text.trim()); };
    const finish = (isDone: boolean): void => {
      if (isOver) return;
      isOver = true;
      say(unfinished);
      if (recognition) Object.assign(recognition, { onaudiostart: null, onresult: null, onerror: null, onend: null });
      if (isDone) task.onEnd();
      resolve(isDone);
    };
    const stop = (): void => {
      task.onEnd();
      // What was said last still comes
      try { recognition?.stop(); } catch { finish(true); }
    };
    const begin = (): void => {
      const one = new (found as RecognitionConstructor)();
      const begunAt = Date.now();
      let taken = 0;
      let hasEnded = false;
      one.lang = task.language;
      one.continuous = !isAndroid;
      one.interimResults = !isAndroid;
      // `start` comes before the microphone is open
      const onSound = one.onaudiostart = () => {
        if (hasSound || isStopped(task)) return;
        hasSound = true;
        task.onStart();
        task.onRecording();
      };
      one.onresult = ({ results }) => {
        onSound();
        emptyStarts = 0;
        unfinished = '';
        for (let i = taken; i < results.length; i += 1) {
          const result = results[i];
          const text = result?.[0]?.transcript ?? '';
          if (result?.isFinal && i === taken) {
            taken += 1;
            say(text);
          } else {
            unfinished += text;
          }
        }
        if (!hasEnded && taken === results.length && Date.now() - begunAt > FRESH_MS) {
          hasEnded = true;
          one.stop();
        }
      };
      one.onerror = ({ error }) => {
        if (error === 'no-speech' || (isStopped(task) && error === 'aborted')) return;
        if (error === 'aborted') {
          sayWhy(task, 'The browser needs its speech recognition for something else');
          finish(true);
        } else {
          // Not every browser that offers speech recognition has a service behind it. When it is the microphone that is
          // missing, the recorder says so.
          finish(isStopped(task));
        }
      };
      one.onend = () => {
        if (recognition !== one) return;
        if (isStopped(task)) {
          finish(true);
          return;
        }
        say(unfinished);
        unfinished = '';
        if (Date.now() - begunAt < 1_000) emptyStarts += 1;
        if (emptyStarts >= EMPTY_STARTS) finish(false);
        else again();
      };
      recognition = one;
      one.start();
    };
    const again = (): void => {
      try {
        begin();
      } catch (err) {
        task.onNotice(errMsg(err), 'error');
        finish(true);
      }
    };
    task.stop.addEventListener('abort', stop, { once: true });
    again();
  });
};

/** Whether the recognition of this browser would miss some of what is said, and a speech service can write it down. */
export async function isBetterRecorded(client: GoodVibesClient | null): Promise<boolean> {
  if (!onAndroid()) return false;
  try {
    const answer = await client?.call<{ readonly providers: readonly { readonly supportsStt: boolean; readonly available: boolean }[] }>('voice.providers', {});
    return answer?.providers.some(({ supportsStt, available }) => supportsStt && available) ?? false;
  } catch {
    return false;
  }
}

/** A command after the wake phrase that the recognition of the browser hears itself. */
export function heardCommand({ done, stop, onStart, onEnd, onText, onNotice }: Omit<DictationTask, 'client'> & { readonly done: () => void }): SpokenCommand {
  onStart();
  return {
    stop,
    onText,
    onEnd: (isHeard) => {
      onEnd();
      done();
      onNotice(isHeard ? WRITTEN_DOWN : NOTHING_HEARD, isHeard ? 'success' : 'info');
    },
  };
}

/** This browser records, and the service writes it down. Also for a command after the wake phrase, which ends with a silence. */
export async function dictateFrom(stream: MediaStream, client: GoodVibesClient, task: DictationTask, untilQuiet = false): Promise<void> {
  let problem: string | undefined;
  const stopper = new AbortController();
  const stop = (): void => stopper.abort();
  const sent = new SentRecording(client, task.language, (err) => {
    problem = errMsg(err);
    stop();
  });
  task.onKept(sent.id);
  try {
    if (isStopped(task)) stop();
    else task.stop.addEventListener('abort', stop, { once: true });
    const why = await recordInto(sent, { stream, stop: stopper.signal, onBegun: task.onStart, untilQuiet });
    task.onEnd();
    const reason = problem ?? why;
    if (!isStopped(task)) sayWhy(task, reason);
    const text = await sent.text(isStopped(task) || (untilQuiet && reason === undefined));
    if (text) {
      task.onText(text);
      task.onNotice(WRITTEN_DOWN, 'success');
    } else if (reason === undefined) {
      task.onNotice(NOTHING_HEARD, 'info');
    }
    sent.drop();
  } catch (err) {
    task.onEnd();
    task.onLeft(sent.id);
    sayError(task, err);
  }
}

const withRecorder: Way = async (task) => {
  const { client } = task;
  if (!canRecord() || !navigator.mediaDevices?.getUserMedia || !client) {
    task.onEnd();
    task.onNotice(task.refused ?? 'This browser can\'t record what you say', 'error');
    return true;
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(ONE_CHANNEL);
  } catch (err) {
    // The service may find one, or knows why it doesn't
    if (task.isServiceAway && err instanceof Error && err.name === 'NotFoundError') {
      task.onNotice(`${NOT_REACHED}. The dictation begins as soon as it can.`, 'info');
      await untilConnected(client, task.stop);
      if (isStopped(task)) {
        task.onNotice('The dictation was not begun', 'info');
        return true;
      }
      if (await withService(task)) return true;
    }
    task.onEnd();
    task.onNotice(microphoneProblem(err, task.refused), 'error');
    return true;
  }
  if (isStopped(task)) {
    for (const track of stream.getTracks()) track.stop();
    return true;
  }
  await dictateFrom(stream, client, {
    ...task,
    onStart: () => {
      task.onStart();
      task.onRecording();
    },
  });
  return true;
};

/** Without https a browser has no microphone for this page. */
const withoutMicrophone: Way = async (task) => {
  if (window.isSecureContext !== false) return false;
  task.onEnd();
  const overHttps = 'This browser gives GoodVibes the microphone only when you open it over https';
  task.onNotice(task.refused === undefined || task.refused === NO_RECORDER ? overHttps : task.refused, 'error');
  return true;
};

export async function dictate(asked: DictationTask): Promise<void> {
  let isTold = false;
  const task: BegunDictation = {
    ...asked,
    onRecording: () => {
      if (!isTold) asked.onNotice('Recording. Click the microphone again when you are done.', 'info');
      isTold = true;
    },
    refused: undefined,
    isServiceAway: false,
  };
  for (const way of [withDesktop, withService, withoutMicrophone, withRecognition, withRecorder]) {
    if (await way(task)) break;
    if (isStopped(task)) break;
  }
  task.onEnd();
}
