/** The microphone of a call: open all the time, with GoodVibes' own voice taken out as far as the browser can do that. */
import { isDesktopShell } from '../../desktop-bridge.ts';
import { microphoneProblem } from '../microphone-problem.ts';
import { soundReaderUrl } from '../recording.ts';

const WANTED: MediaStreamConstraints = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } };

export interface MicrophoneUse {
  /** 16-bit numbers, 16,000 in a second, `FRAME` of them at once. */
  readonly onFrame: (frame: Int16Array<ArrayBuffer>) => void;
  /** Something else has the microphone, such as a call on the phone, or it is free again. */
  readonly onTaken: (isTaken: boolean) => void;
  /** It is gone, and there is no other one. */
  readonly onGone: (why: string) => void;
}

/** Why this browser can't give one, before it is asked. */
export function noMicrophone(): string | undefined {
  if (window.isSecureContext === false) return 'This browser gives GoodVibes the microphone only when you open it over https';
  if (!('mediaDevices' in navigator) || typeof AudioWorkletNode === 'undefined') return `This ${isDesktopShell() ? 'computer' : 'browser'} gives GoodVibes no microphone`;
  return undefined;
}

export class Microphone {
  private stream: MediaStream | undefined;
  private source: MediaStreamAudioSourceNode | undefined;
  private isOn = true;
  private isClosed = false;
  private isLooking = false;

  private constructor(private readonly context: AudioContext, private readonly reader: AudioWorkletNode, private readonly use: MicrophoneUse) {
    reader.port.onmessage = ({ data }: MessageEvent<Int16Array<ArrayBuffer>>) => { if (!this.isClosed) use.onFrame(data); };
    reader.onprocessorerror = () => { if (!this.isClosed) use.onGone('The browser could not go on recording'); };
    navigator.mediaDevices.addEventListener('devicechange', this.lookAgain);
  }

  /** Throws the reason when there is none. */
  static async open(context: AudioContext, use: MicrophoneUse): Promise<Microphone> {
    const [stream] = await Promise.all([
      navigator.mediaDevices.getUserMedia(WANTED).catch((err: unknown) => { throw new Error(microphoneProblem(err)); }),
      soundReaderUrl().then((url) => context.audioWorklet.addModule(url)),
    ]);
    const reader = new AudioWorkletNode(context, 'sound-reader', { channelCount: 1, channelCountMode: 'explicit' });
    // Some browsers only run what leads to the speakers. It gives them silence
    reader.connect(context.destination);
    const microphone = new Microphone(context, reader, use);
    microphone.take(stream);
    return microphone;
  }

  private take(stream: MediaStream): void {
    const before = this.stream;
    this.source?.disconnect();
    this.stream = stream;
    this.source = this.context.createMediaStreamSource(stream);
    this.source.connect(this.reader);
    for (const track of before?.getTracks() ?? []) track.stop();
    const [track] = stream.getAudioTracks();
    if (!track) return;
    track.enabled = this.isOn;
    const isIt = (): boolean => !this.isClosed && this.stream === stream;
    track.addEventListener('mute', () => { if (isIt()) this.use.onTaken(true); });
    track.addEventListener('unmute', () => { if (isIt()) this.use.onTaken(false); });
    track.addEventListener('ended', () => { if (isIt()) void this.look(true); });
    if (track.muted) this.use.onTaken(true);
  }

  /** A headset was plugged in or pulled out. */
  private readonly lookAgain = (): void => { void this.look(false); };

  /** Takes the microphone that is the usual one now. */
  private async look(isGone: boolean): Promise<void> {
    if (this.isLooking || this.isClosed) return;
    this.isLooking = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia(WANTED);
      const nameOf = (one: MediaStream | undefined): string => {
        const { deviceId, groupId } = one?.getAudioTracks()[0]?.getSettings() ?? {};
        return `${deviceId} ${groupId}`;
      };
      if (this.isClosed || (!isGone && nameOf(stream) === nameOf(this.stream))) for (const track of stream.getTracks()) track.stop();
      else {
        this.take(stream);
        this.use.onTaken(false);
      }
    } catch (err) {
      if (isGone && !this.isClosed) this.use.onGone(microphoneProblem(err));
    } finally {
      this.isLooking = false;
    }
  }

  set(isOn: boolean): void {
    this.isOn = isOn;
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = isOn;
  }

  /** After the page was in the background, where some browsers end it. */
  check(): void {
    const [track] = this.stream?.getAudioTracks() ?? [];
    if (track?.readyState === 'ended') void this.look(true);
  }

  close(): void {
    this.isClosed = true;
    navigator.mediaDevices.removeEventListener('devicechange', this.lookAgain);
    this.source?.disconnect();
    this.reader.disconnect();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
  }
}
