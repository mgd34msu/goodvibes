/**
 * Dictations. One lasts until it is stopped, and what was said gets into its message even when something else has ended
 * it. Loaded with the first one.
 */
import { NOT_REACHED, speechServiceName, type GoodVibesClient, type SpeechService } from '@goodvibes/client-runtime';
import { diagnoseRecorderFailure, NO_MICROPHONE, NO_RECORDER } from '@goodvibes/contracts/recorder-failure';
import { RECORDINGS_CHANGED, WRITING_STOPPED, type KeptRecording } from '@goodvibes/contracts/recordings';
import type { WritingNow } from '@goodvibes/contracts/voice-settings';
import { discardDesktopDictation, endDesktopSpeech, transcribeDesktopSpeech } from '../desktop-actions.ts';
import { isDesktopShell } from '../desktop-bridge.ts';
import { errMsg } from '../rpc-helpers.ts';
import { isStepUpCancelledError } from '../step-up-rpc.ts';
import { VoiceStreamClient } from '../voice-stream-client.ts';
import { ONE_CHANNEL, microphoneProblem } from './microphone-problem.ts';
import { hasRecognition, onAndroid, recognize } from './recognition.ts';
import { SentRecording, callUntilAnswered, canRecord, fetchSoundReader, recordInto, untilConnected } from './recording.ts';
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
  /** The service was asked who writes down. */
  hasAsked: boolean;
  /** In the desktop app: a service writes it down, and the program of this computer only when nothing can be recorded for it. */
  isForService: boolean;
}

function refuse(task: BegunDictation, why: string | undefined): void {
  if (task.refused === undefined || task.refused === NO_RECORDER || task.refused === NO_MICROPHONE) task.refused = why ?? task.refused;
}

const WRITTEN_DOWN = 'What you said is in your message now';
const NOTHING_HEARD = 'No speech was heard';

const isStopped = ({ stop }: DictationTask): boolean => stop.aborted;

const canPageRecord = (): boolean => canRecord() && window.isSecureContext !== false && typeof navigator.mediaDevices?.getUserMedia === 'function';

function sayWhy({ onNotice }: DictationTask, why: string | undefined): void {
  if (why !== undefined) onNotice(`The dictation has ended: ${why.replace(/\.$/, '')}. What was said until then is not lost.`, 'error');
}

function sayError({ onNotice }: DictationTask, err: unknown): void {
  const text = errMsg(err);
  // Whoever closes a question or stops the writing down knows it
  if (!isStepUpCancelledError(err) && text !== WRITING_STOPPED) onNotice(text, 'error');
}

const sayInstead = ({ onNotice }: DictationTask, chosen: string, by: string): void =>
  onNotice(`${chosen} can't write this down right now, so ${by} does. The settings say why, under Voice.`, 'info');

/** Some microphones need a while until the first sound comes. The function it gives back is called with that sound. */
function sayWhatItWaitsFor(task: DictationTask): () => void {
  const waiting = setTimeout(() => { if (!isStopped(task)) task.onNotice('Waiting for the microphone of this computer', 'info'); }, 1_000);
  return () => clearTimeout(waiting);
}

/** The desktop app records, and writes down with a program of its computer. */
const byProgram: Way = async (task) => {
  const waitNoLonger = sayWhatItWaitsFor(task);
  let hasSound = false;
  const onSound = (): void => {
    waitNoLonger();
    if (isStopped(task)) return;
    hasSound = true;
    task.onStart();
    task.onRecording();
    const nameOfChosen = writerOf(task.client)?.nameOfChosen;
    if (nameOfChosen === undefined) return;
    if (task.isForService) task.onNotice(`The microphone could not be recorded for ${nameOfChosen}, so this computer writes this down.`, 'info');
    else sayInstead(task, nameOfChosen, 'this computer');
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

/** In the desktop app. A service that was chosen for writing down goes first there too, as long as one can do it. */
const withDesktop: Way = async (task) => {
  if (!isDesktopShell()) return false;
  await withAnswerOfService(task);
  if (isStopped(task)) return true;
  const writer = writerOf(task.client);
  task.isForService = writer?.chosen !== undefined && writer.by !== undefined && task.client?.getState().connection === 'connected' && canPageRecord();
  return !task.isForService && byProgram(task);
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

/** What the service has said last of who writes down. It also counts for a dictation that begins while it isn't reached. */
const writers = new WeakMap<GoodVibesClient, WritingNow & { readonly nameOfChosen: string | undefined }>();

const writerOf = (client: GoodVibesClient | null) => (client ? writers.get(client) : undefined);

async function askWhoWrites(client: GoodVibesClient | null): Promise<void> {
  if (client?.getState().connection !== 'connected') return;
  try {
    const { providers, writing } = await client.call<{ readonly providers: readonly SpeechService[]; readonly writing: WritingNow }>('voice.providers', {});
    writers.set(client, { ...writing, nameOfChosen: writing.chosen && speechServiceName(writing.chosen, providers) });
    if (writing.readsOnlyWav) fetchSoundReader();
    // It may answer again by the next dictation. This one doesn't wait for it
    if (writing.chosen !== writing.by && writing.chosen !== undefined) void client.call('voice.servers', { look: true }, { isShown: true }).catch(() => {});
  } catch {
    if (client.getState().connection === 'connected') writers.delete(client);
  }
}

/** Nothing is recorded yet. The ways after this one need to know it. */
const withAnswerOfService: Way = async (task) => {
  if (!task.hasAsked) await askWhoWrites(task.client);
  task.hasAsked = true;
  return false;
};

/**
 * The browser recognises speech itself. Each phrase comes as soon as it is complete. A service that was chosen for it
 * goes first, and so does any on Android, where the recognition misses some of what is said.
 */
const withRecognition: Way = async (task) => {
  const writer = writerOf(task.client);
  if (!hasRecognition() || (writer?.by !== undefined && (writer.chosen !== undefined || onAndroid()) && canRecord())) return false;
  task.stop.addEventListener('abort', task.onEnd, { once: true });
  const end = await recognize({
    language: task.language,
    stop: task.stop,
    onSound: () => {
      task.onStart();
      task.onRecording();
      if (writer?.nameOfChosen !== undefined && writer.by === undefined) sayInstead(task, writer.nameOfChosen, 'this browser');
    },
    onPhrase: task.onText,
  });
  task.stop.removeEventListener('abort', task.onEnd);
  if (end.is === 'absent') return false;
  if (end.is === 'broken') task.onNotice(errMsg(end.why), 'error');
  if (end.is === 'needed') sayWhy(task, 'The browser needs its speech recognition for something else');
  task.onEnd();
  return true;
};

/** For a command after the wake phrase: whether the recognition of this browser would miss how it begins, and a service can write it down. */
export async function isBetterRecorded(client: GoodVibesClient): Promise<boolean> {
  if (!onAndroid()) return false;
  await askWhoWrites(client);
  return writerOf(client)?.by !== undefined;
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
    const isPlain = writerOf(client)?.readsOnlyWav === true;
    const why = await recordInto(sent, { stream, stop: stopper.signal, onBegun: task.onStart, untilQuiet, isPlain });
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
  if (!canPageRecord() || !client) {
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
    if (task.isForService && await byProgram(task)) return true;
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
    hasAsked: false,
    isForService: false,
  };
  for (const way of [withDesktop, withService, withoutMicrophone, withAnswerOfService, withRecognition, withRecorder]) {
    if (await way(task)) break;
    if (isStopped(task)) break;
  }
  task.onEnd();
}
