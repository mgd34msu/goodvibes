/**
 * The dictations on disk. A recording comes in parts, each of them short enough for every speech service. They are
 * written down one after the other, those that are complete already while the person still speaks. A recording goes when
 * its text was taken or it is thrown away, so nothing is lost when a service fails, a page closes or GoodVibes ends.
 */
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, statSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LONGEST_PART_MS,
  PART_MAY_END_MS,
  WRITING_STOPPED,
  joinSpoken,
  unrefTimer,
  type KeptRecording,
  type RecordingPiece,
} from '@goodvibes/contracts';
import { PCM, wavHeader } from '@goodvibes/contracts/wav';
import { removeTreeSync, writeFileAtomic } from '@goodvibes/sandbox';
import { z } from 'zod';
import { audioFilenameForMimeType } from '../providers/cloud-providers.ts';
import { CAPTURE_SAMPLE_RATE } from './noise-suppression.ts';

/** Quieter than this is no speech. */
export const SILENCE_RMS = 120;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/**
 * Whoever began a recording shows with each piece or question that it is still there. After so long without a sign its
 * page is closed. Browsers let a page in the background do something only once a minute.
 */
const GONE_AFTER_MS = 3 * 60_000;

const storedRecording = z.object({
  id: z.string().regex(ID_RE),
  startedAt: z.number(),
  isOver: z.boolean(),
  /** The devices that have recorded it or asked for its text. */
  of: z.array(z.string()).optional(),
  language: z.string().optional(),
  problem: z.string().optional(),
  parts: z.array(z.object({
    mimeType: z.string(),
    durationMs: z.number(),
    isSilent: z.boolean().optional(),
    text: z.string().optional(),
  })),
});

type Part = z.infer<typeof storedRecording>['parts'][number];

interface Recording extends z.infer<typeof storedRecording> {
  /** What writes it down right now. */
  writing?: Promise<void> | undefined;
  stopper: AbortController;
  gone?: ReturnType<typeof setTimeout> | undefined;
  /** Its page has said that it is going away. What still comes was on its way then. */
  isLeft?: boolean | undefined;
}

export interface SpeechPart {
  readonly audioBase64: string;
  readonly mimeType: string;
  readonly language: string | undefined;
  readonly signal: AbortSignal;
}

/** How loud a sound is, for each tenth of a second. */
export class Loudness {
  readonly tenths: number[] = [];
  samples = 0;
  private readonly samplesOfTenth: number;
  private sum = 0;
  private sumOfAll = 0;

  constructor(sampleRate: number) {
    this.samplesOfTenth = Math.floor(sampleRate / 10);
  }

  add(samples: Float32Array): void {
    for (const sample of samples) {
      this.sum += sample * sample;
      this.samples += 1;
      if (this.samples % this.samplesOfTenth === 0) {
        this.tenths.push(this.sum / this.samplesOfTenth);
        this.sumOfAll += this.sum;
        this.sum = 0;
      }
    }
  }

  get rms(): number {
    return this.samples === 0 ? 0 : Math.sqrt((this.sumOfAll + this.sum) / this.samples);
  }

  /** The loudest second of it. A few words in a long silence are speech. */
  get loudest(): number {
    if (this.tenths.length < 10) return this.rms;
    let best = 0;
    let second = 0;
    this.tenths.forEach((tenth, i) => {
      second += tenth - (this.tenths[i - 10] ?? 0);
      if (i >= 9) best = Math.max(best, second / 10);
    });
    return Math.sqrt(best);
  }

  /** Where it is quietest between two tenths of a second. */
  quietest(from: number, to: number): number {
    let at = from;
    let least = Infinity;
    for (let i = from; i < to; i += 1) {
      const level = (this.tenths[i - 1] ?? 0) + (this.tenths[i] ?? 0) + (this.tenths[i + 1] ?? 0);
      if (level < least) [least, at] = [level, i];
    }
    return at;
  }
}

/** Writes sound into a recording. */
export interface SoundWriter {
  readonly write: (samples: Float32Array) => void;
  readonly end: () => void;
}

export class Recordings {
  private readonly all = new Map<string, Recording>();
  private folder: string | undefined;
  private isRead = false;

  constructor(
    private readonly dir: string | undefined,
    private readonly writeDown: (part: SpeechPart) => Promise<string>,
    private readonly onChange: () => void = () => {},
    /** The device whose call is being worked on. */
    private readonly device: () => string = () => 'owner',
    /** Whether that device has only its own recordings here, not those of the others. */
    private readonly hasOnlyItsOwn: () => boolean = () => false,
  ) {}

  private root(): string {
    this.folder ??= this.dir ?? mkdtempSync(join(tmpdir(), 'goodvibes-recordings-'));
    return this.folder;
  }

  private path(id: string, name = ''): string {
    return join(this.root(), id, name);
  }

  private partPath(id: string, index: number, { mimeType }: Pick<Part, 'mimeType'>): string {
    return this.path(id, `${index + 1}.${mimeType === PCM ? 'pcm' : audioFilenameForMimeType(mimeType).replace(/^.*\./, '')}`);
  }

  /** Takes up what an earlier run of GoodVibes has left. */
  private read(): void {
    if (this.isRead) return;
    this.isRead = true;
    if (!this.dir) return;
    for (const id of existsSync(this.dir) ? readdirSync(this.dir) : []) {
      try {
        const stored = storedRecording.parse(JSON.parse(readFileSync(this.path(id, 'recording.json'), 'utf8')));
        const parts = stored.parts.filter((part, i) => existsSync(this.partPath(id, i, part)));
        parts.forEach((part, i) => {
          if (part.mimeType === PCM) part.durationMs = msOf(statSync(this.partPath(id, i, part)).size);
        });
        if (parts.length > 0) this.all.set(id, { ...stored, parts, isOver: true, stopper: new AbortController() });
      } catch {
        // Not a recording, or one of a run that ended in its first moment
      }
    }
  }

  private find(id: string): Recording {
    this.read();
    const recording = this.all.get(id);
    if (!recording || !this.isForCaller(id)) throw new Error('This recording is not here any more');
    return recording;
  }

  has(id: string): boolean {
    this.read();
    return this.all.has(id);
  }

  /** Whether a recording is one of this device, or there is none of that name. */
  isFree(id: string, device: string): boolean {
    return !this.has(id) || this.all.get(id)?.of?.includes(device) === true;
  }

  /** Whether the calling device may do something with a recording of that name. */
  isForCaller(id: string): boolean {
    return !this.hasOnlyItsOwn() || this.isFree(id, this.device());
  }

  /** What the calling device has here. */
  list(): KeptRecording[] {
    return this.listOf(this.hasOnlyItsOwn() ? this.device() : undefined);
  }

  /** The recordings of one device, or all of them. */
  listOf(device: string | undefined): KeptRecording[] {
    this.read();
    const wanted = [...this.all.values()].filter(({ of }) => device === undefined || of?.includes(device));
    return wanted.map(({ id, startedAt, isOver, parts, problem, writing }) => {
      const durationMs = parts.reduce((sum, part) => sum + part.durationMs, 0);
      const left = parts.reduce((sum, part) => sum + (part.text === undefined ? part.durationMs : 0), 0);
      return {
        id,
        startedAt,
        durationMs: Math.round(durationMs),
        state: !isOver ? 'recording' : writing ? 'writing' : 'kept',
        written: durationMs === 0 ? 0 : 1 - left / durationMs,
        problem,
      };
    });
  }

  private tell(): void {
    this.onChange();
  }

  private store({ writing: _writing, stopper: _stopper, gone: _gone, isLeft: _isLeft, ...recording }: Recording): void {
    onDisk(() => writeFileAtomic(this.path(recording.id, 'recording.json'), JSON.stringify(recording)));
  }

  /** What is known of it stays in memory when the drive is full. */
  private storeIfPossible(recording: Recording): void {
    try {
      this.store(recording);
    } catch {
      // The sound itself is there
    }
  }

  begin(id: string, language: string | undefined): void {
    if (!ID_RE.test(id)) throw new Error('This is not the name of a recording');
    if (this.has(id)) throw new Error('There is a recording of this name already');
    this.all.set(id, { id, startedAt: Date.now(), isOver: false, of: [this.device()], language, parts: [], stopper: new AbortController() });
    this.tell();
  }

  /** Its page is still there. When it doesn't say so for long, `onGone` is called. */
  stillThere(id: string, onGone: () => void): void {
    const recording = this.all.get(id);
    if (!recording || recording.isOver) return;
    clearTimeout(recording.gone);
    recording.gone = setTimeout(onGone, GONE_AFTER_MS);
    unrefTimer(recording.gone);
  }

  private beginPart(recording: Recording, mimeType: string): Part {
    const part: Part = { mimeType, durationMs: 0 };
    onDisk(() => { mkdirSync(this.path(recording.id), { recursive: true, mode: 0o700 }); });
    recording.parts.push(part);
    this.store(recording);
    return part;
  }

  /** The parts before the one that is being recorded are complete. */
  private writeComplete(recording: Recording): void {
    if (recording.parts.length > 1 && !recording.problem) void this.write(recording);
  }

  /** For sound that comes sample by sample. It is cut into parts at quiet places. */
  soundInto(id: string): SoundWriter {
    const recording = this.find(id);
    let part: Part | undefined;
    let file = 0;
    let bytes = 0;
    let loudness = new Loudness(CAPTURE_SAMPLE_RATE);

    const append = (pcm: Uint8Array): void => {
      writeAll(file, pcm);
      bytes += pcm.length;
      part!.durationMs = msOf(bytes);
    };
    const next = (): void => {
      const begun = this.beginPart(recording, PCM);
      file = onDisk(() => openSync(this.partPath(id, recording.parts.length - 1, begun), 'a+', 0o600));
      part = begun;
      bytes = 0;
      loudness = new Loudness(CAPTURE_SAMPLE_RATE);
    };
    /** Ends the part at its quietest place. What comes after that begins the next one. */
    const cut = (): void => {
      const tenth = loudness.quietest(PART_MAY_END_MS / 100, LONGEST_PART_MS / 100);
      const at = tenth * (CAPTURE_SAMPLE_RATE / 10) * 2;
      const rest = Buffer.alloc(bytes - at);
      for (let done = 0; done < rest.length;) {
        const got = readSync(file, rest, done, rest.length - done, at + done);
        if (got === 0) throw new Error('The recording could not be read again');
        done += got;
      }
      const [ended, itsFile, itsLoudness] = [part!, file, loudness];
      // When there is no room for another part, this one stays as it is
      next();
      ftruncateSync(itsFile, at);
      closeSync(itsFile);
      ended.durationMs = msOf(at);
      itsLoudness.tenths.length = tenth;
      ended.isSilent = itsLoudness.loudest < SILENCE_RMS;
      this.writeComplete(recording);
      write(samplesOf(rest));
    };
    const write = (samples: Float32Array): void => {
      if (!part) next();
      append(pcmOf(samples));
      loudness.add(samples);
      if (loudness.tenths.length >= LONGEST_PART_MS / 100) cut();
    };
    return {
      write,
      end: () => {
        if (!part) return;
        closeSync(file);
        part.isSilent = loudness.loudest < SILENCE_RMS;
        part = undefined;
      },
    };
  }

  /**
   * Takes a piece of a recording that is made elsewhere. One that is here already, or comes too early, changes nothing:
   * the answer says where to go on. A page that was cut off for long, also by a restart of GoodVibes, goes on with its
   * recording where it was.
   */
  add({ recordingId: id, part: index, offset, mimeType, dataBase64, durationMs, language }: RecordingPiece): { readonly received: number } {
    if (!this.has(id)) {
      if (index > 0 || offset > 0) throw new Error('The beginning of this recording is not here');
      this.begin(id, language);
    }
    const recording = this.find(id);
    if (index > recording.parts.length) throw new Error('A part of this recording is missing');
    const known = recording.parts[index];
    const size = known ? sizeOf(this.partPath(id, index, known)) : 0;
    if (size !== offset || index < recording.parts.length - 1) return { received: size };
    if (recording.isOver && !recording.isLeft) {
      recording.isOver = false;
      this.tell();
    }
    this.stillThere(id, () => this.end(id));
    const part = known ?? this.beginPart(recording, mimeType);
    if (!known) this.writeComplete(recording);
    const bytes = Buffer.from(dataBase64, 'base64');
    const file = onDisk(() => openSync(this.partPath(id, index, part), 'a', 0o600));
    try {
      writeAll(file, bytes);
    } finally {
      closeSync(file);
    }
    part.durationMs = durationMs;
    part.text = undefined;
    if (recording.isOver && !recording.problem) {
      void this.write(recording);
      this.tell();
    }
    return { received: size + bytes.length };
  }

  /** Nobody spoke, or none of it came onto the drive, because that was full just then or GoodVibes ended in this moment. */
  private isNothing(id: string, index: number, part: Part): boolean {
    return part.isSilent === true || sizeOf(this.partPath(id, index, part)) === 0;
  }

  /** Nothing more is recorded. The rest is written down, so that the text is there when somebody asks for it. */
  end(id: string): void {
    const recording = this.all.get(id);
    if (!recording || recording.isOver) return;
    clearTimeout(recording.gone);
    recording.isOver = true;
    if (recording.parts.every((part, i) => this.isNothing(id, i, part))) {
      this.discard(id);
      return;
    }
    this.storeIfPossible(recording);
    if (!recording.problem) void this.write(recording);
    this.tell();
  }

  private write(recording: Recording): Promise<void> {
    recording.writing ??= this.writeParts(recording).catch((err: unknown) => {
      recording.problem = recording.stopper.signal.aborted ? WRITING_STOPPED : err instanceof Error ? err.message : String(err);
    }).finally(() => {
      recording.writing = undefined;
      if (!this.all.has(recording.id)) return;
      this.storeIfPossible(recording);
      this.tell();
    });
    return recording.writing;
  }

  private async writeParts(recording: Recording): Promise<void> {
    for (;;) {
      const { parts, isOver, stopper, language } = recording;
      const index = parts.findIndex((part, i) => part.text === undefined && (isOver || i < parts.length - 1));
      const part = parts[index];
      if (!part) return;
      stopper.signal.throwIfAborted();
      if (this.isNothing(recording.id, index, part)) {
        part.text = '';
        continue;
      }
      const { durationMs } = part;
      const sound = await readFile(this.partPath(recording.id, index, part));
      const text = await this.writeDown({
        audioBase64: (part.mimeType === PCM ? Buffer.concat([wavHeader(sound.length, CAPTURE_SAMPLE_RATE), sound]) : sound).toString('base64'),
        mimeType: part.mimeType === PCM ? 'audio/wav' : part.mimeType,
        language,
        signal: stopper.signal,
      });
      // It has grown in between: its page was cut off and has gone on
      if (part.durationMs !== durationMs) continue;
      part.text = text;
      this.storeIfPossible(recording);
      this.tell();
    }
  }

  /** All that was said. What an earlier try has written down is not asked for again. */
  async textOf(id: string, language?: string): Promise<string> {
    const recording = this.find(id);
    recording.of = [...new Set([...recording.of ?? [], this.device()])];
    if (!recording.isOver) this.end(id);
    if (!this.has(id)) return '';
    // One that was stopped a moment ago may still be ending. Another try has a signal of its own.
    if (recording.stopper.signal.aborted) await recording.writing;
    this.find(id);
    if (recording.problem !== undefined || recording.stopper.signal.aborted) {
      recording.problem = undefined;
      recording.stopper = new AbortController();
      recording.language = language ?? recording.language;
    }
    const work = this.write(recording);
    this.tell();
    await work;
    if (recording.problem !== undefined) throw new Error(recording.problem);
    // One that ended just before the end of the recording has not seen its last part
    return recording.parts.some((part) => part.text === undefined) ? this.textOf(id, language) : joinSpoken(recording.parts.map((part) => part.text ?? ''));
  }

  /** Ends the recording, or when it is over the writing down. What was recorded stays. */
  stop(id: string): boolean {
    const recording = this.find(id);
    if (!recording.isOver) {
      recording.isLeft = true;
      this.end(id);
      return true;
    }
    if (!recording.writing) return false;
    recording.stopper.abort(new Error(WRITING_STOPPED));
    return true;
  }

  discard(id: string): boolean {
    this.read();
    const recording = this.all.get(id);
    if (!recording) return false;
    this.all.delete(id);
    clearTimeout(recording.gone);
    recording.stopper.abort(new Error('The recording was thrown away'));
    if (existsSync(this.path(id))) removeTreeSync(this.path(id));
    this.tell();
    return true;
  }

  /** The whole sound of one that the service has recorded itself. */
  wav(id: string): Buffer {
    const sound = Buffer.concat(this.find(id).parts.map((part, i) => readFileSync(this.partPath(id, i, part))));
    return Buffer.concat([wavHeader(sound.length, CAPTURE_SAMPLE_RATE), sound]);
  }

  /** GoodVibes ends. What was recorded stays on disk for its next run. */
  close(): void {
    for (const recording of this.all.values()) {
      clearTimeout(recording.gone);
      recording.stopper.abort(new Error('GoodVibes has ended'));
    }
    this.all.clear();
    this.isRead = false;
  }
}

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** How long so many bytes of sound are. */
const msOf = (bytes: number): number => bytes / 2 / (CAPTURE_SAMPLE_RATE / 1000);

function onDisk<T>(work: () => T): T {
  try {
    return work();
  } catch (err) {
    throw (err as NodeJS.ErrnoException | undefined)?.code === 'ENOSPC' ? new Error('The drive with GoodVibes\' data is full') : err;
  }
}

/** At the end of a file opened for that. */
const writeAll = (file: number, bytes: Uint8Array): void => onDisk(() => {
  for (let done = 0; done < bytes.length;) done += writeSync(file, bytes, done);
});

function pcmOf(samples: Float32Array): Uint8Array {
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => pcm.writeInt16LE(Math.max(-32_768, Math.min(32_767, Math.round(sample))), i * 2));
  return pcm;
}

export function samplesOf(pcm: Buffer): Float32Array {
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i += 1) samples[i] = pcm.readInt16LE(i * 2);
  return samples;
}
