import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { WRITING_STOPPED } from '@goodvibes/contracts/recordings';
import { discardDesktopDictation, stopWritingDesktopDictation, writeDownDesktopDictation } from '../lib/desktop-actions.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { Attention } from '../lib/voice/recording.ts';
import type { KeptDictation } from './useChatVoice.ts';

/** Most are written down before anybody could read that. */
const SHOWN_AFTER_MS = 1_000;

function lengthOf(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${hours > 0 ? `${hours}:${two(minutes)}` : minutes}:${two(seconds % 60)}`;
}

function nameOf({ startedAt, durationMs }: KeptDictation): string {
  const at = new Date(startedAt);
  const time = at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString([], { timeStyle: 'short' })
    : at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return `the dictation from ${time} (${lengthOf(durationMs)})`;
}

function textOf(one: KeptDictation): string {
  if (one.state === 'writing') return `Writing down ${nameOf(one)}${one.isInDesktop ? '' : `: ${Math.floor(one.written * 100)}%`}`;
  return one.problem === undefined
    ? `Not in a message yet: ${nameOf(one)}`
    : `GoodVibes still has ${nameOf(one)}. It is not written down: ${one.problem}`;
}

interface Props {
  readonly client: GoodVibesClient | null;
  readonly language: string;
  /** Puts it into the message box that is open. */
  readonly onText: (text: string) => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onDesktopChange: () => void;
}

function KeptDictationRow({ one, client, language, onText, onNotify, onDesktopChange }: Props & { readonly one: KeptDictation }) {
  const { id, isInDesktop, state } = one;
  const [isAwaited, setAwaited] = useState(false);
  const [isBusy, setBusy] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setAwaited(true), SHOWN_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);

  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      const text = errMsg(err);
      if (text !== WRITING_STOPPED && !isStepUpCancelledError(err)) onNotify(text, 'error');
    } finally {
      setBusy(false);
      if (isInDesktop) onDesktopChange();
    }
  };
  const discard = async (): Promise<void> => {
    if (isInDesktop) await discardDesktopDictation(id);
    else await client?.call('voice.recordings.discard', { recordingId: id });
  };
  const use = async (): Promise<void> => {
    let text = '';
    if (isInDesktop) {
      text = await writeDownDesktopDictation(id, language);
    } else if (client) {
      const attention = new Attention(client, true);
      text = await attention.writeDown({ recordingId: id, language }).finally(attention.end);
    }
    if (text.trim()) onText(text.trim());
    else onNotify('No speech was heard', 'info');
    await discard();
  };
  const stop = async (): Promise<void> => {
    try {
      if (isInDesktop) await stopWritingDesktopDictation(id);
      else await client?.call('voice.recordings.stop', { recordingId: id });
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  const isWriting = state === 'writing' || isBusy;
  if (isWriting && !isAwaited) return null;
  const text = textOf(isBusy ? { ...one, state: 'writing' } : one);
  return (
    <div className="gv-background-work" role="status">
      <span title={text}>{text}</span>
      <span className="gv-row">
        {isWriting ? (
          <button type="button" className="gv-btn" onClick={() => void stop()}>Stop</button>
        ) : (
          <>
            <button type="button" className="gv-btn" onClick={() => void run(use)}>
              {one.problem === undefined ? 'Put it into the message' : 'Try again'}
            </button>
            <button type="button" className="gv-btn" onClick={() => void run(discard)}>Discard</button>
          </>
        )}
      </span>
    </div>
  );
}

/** The dictations that are being written down, could not be, or whose text nobody has taken. */
export function SavedDictations({ dictations, ...props }: Props & { readonly dictations: readonly KeptDictation[] }) {
  return dictations.map((one) => <KeptDictationRow key={one.id} one={one} {...props} />);
}
