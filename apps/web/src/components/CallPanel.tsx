/** The call with the agent of a chat: above the message box of that chat, and as a line on every other page. */
import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, PhoneOff, VolumeX } from 'lucide-react';
import { SPEECH_WORDS, VOICE_MODULE, readSpeechServices, type SpeechService } from '@goodvibes/client-runtime';
import { callOf } from '../lib/sequential-passkey.ts';
import { useChangesOf } from '../lib/use-changes.ts';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import type { CallNow } from '../lib/voice/call-state.ts';
import { SpeechServices } from './SpeechServices.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import '../styles/call.css';

interface GoesOn {
  /** In a word or two. */
  readonly word: string;
  readonly more?: string;
}

/** What goes on in it. The chat knows what the agent does. */
function useGoesOn(call: CallNow, store: ClientStore): GoesOn {
  const status = useClientStore(store, ({ sessions }) => sessions.find(({ id }) => id === call.sessionId)?.status);
  const isAtWork = status === 'running' || status === 'waiting_approval';
  const { settle } = call;
  const wasAtWork = useRef(isAtWork);
  useEffect(() => {
    // It has answered with something that isn't read aloud
    if (wasAtWork.current && !isAtWork) settle();
    wasAtWork.current = isAtWork;
  }, [isAtWork, settle]);
  switch (call.phase) {
    case 'starting': return { word: 'Starting the call…' };
    case 'away': return { word: 'No connection', more: 'GoodVibes can\'t be reached. The call goes on by itself.' };
    case 'taken': return { word: 'On hold', more: 'Something else has the microphone. The call goes on after that.' };
    case 'over': return { word: 'The call is over' };
    case 'speaking': return { word: 'Speaking' };
    case 'hearing': return { word: 'Hears you' };
    default:
      if (status === 'waiting_approval') return { word: 'Waits for you', more: 'Something in the chat needs your answer.' };
      if (call.phase === 'thinking') return { word: 'Thinking' };
      if (isAtWork) return call.isMuted ? { word: 'Working', more: 'You are muted.' } : { word: 'Working', more: 'You can go on talking.' };
      return { word: call.isMuted ? 'You are muted' : 'Listening' };
  }
}

function useLength(begunAt: number | undefined): string {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - (begunAt ?? now)) / 1000));
  const two = (value: number): string => String(value).padStart(2, '0');
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds % 60)}` : `${minutes}:${two(seconds % 60)}`;
}

/** Moves with the voice of the user, so that they see that they are heard. */
function Level({ call }: { readonly call: CallNow }) {
  const dot = useRef<HTMLSpanElement>(null);
  const { level, phase } = call;
  useEffect(() => {
    let frame = 0;
    let shown = 0;
    const draw = (): void => {
      shown = Math.max(level(), shown * 0.85);
      dot.current?.style.setProperty('--level', shown.toFixed(2));
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [level]);
  return <span ref={dot} className="gv-call-level" data-phase={call.isMuted && phase !== 'speaking' ? 'muted' : phase} aria-hidden="true" />;
}

function Buttons({ call }: { readonly call: CallNow }) {
  const { isMuted, phase } = call;
  return (
    <span className="gv-row gv-call-buttons">
      {phase === 'speaking' && (
        <button type="button" className="gv-icon-btn" title="Stop Speaking" aria-label="Stop Speaking" onClick={call.hush}><VolumeX size={16} /></button>
      )}
      <button
        type="button"
        className={`gv-icon-btn ${isMuted ? 'active' : ''}`}
        title={isMuted ? 'Unmute' : 'Mute'}
        aria-label={isMuted ? 'Unmute' : 'Mute'}
        aria-pressed={isMuted}
        onClick={() => call.mute(!isMuted)}
      >
        {isMuted ? <MicOff size={16} /> : <Mic size={16} />}
      </button>
      <button type="button" className="gv-btn gv-btn-danger" onClick={call.end}><PhoneOff size={14} /> End</button>
    </span>
  );
}

/** What isn't set up yet, and the way to do that right here. Until then the browser does what it can. */
function Missing({ call, onNotify }: { readonly call: CallNow; readonly onNotify: Notify }) {
  const { client, lacks, phase, renew, again } = call;
  const [services, setServices] = useState<readonly SpeechService[]>();
  const [isOpen, setOpen] = useState(phase === 'over');
  const rpc = callOf(client);
  const read = (): void => { void readSpeechServices(rpc).then(setServices, (err: unknown) => onNotify(errMsg(err), 'error')); };
  useEffect(() => { if (isOpen) read(); }, [isOpen, client]);
  // A server of the user's own says what it can do only after it was added
  useOnChange([useChangesOf('speech')], () => {
    if (isOpen) read();
    if (phase !== 'over') renew();
  });
  const what = [lacks.writing ? 'writes down what you say' : '', lacks.reading ? 'reads the answers aloud' : ''].filter(Boolean).join(' and ');
  return (
    <div className="gv-dest-stack" style={{ gap: 8 }}>
      <div className="gv-row-between">
        <span className="gv-muted">{phase === 'over' ? 'Set up one that writes down speech, and call again.' : `The browser ${what}. A speech service does that better.`}</span>
        {phase !== 'over' && <button type="button" className="gv-btn" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>{isOpen ? 'Close' : 'Set Up'}</button>}
      </div>
      {isOpen && services && (
        <SpeechServices
          where="call"
          client={client}
          call={rpc}
          // One of the user's own says here why it can't be used
          services={services.filter(({ supportsStt, supportsTts, server }) => server !== undefined || (lacks.writing && supportsStt) || (lacks.reading && supportsTts))}
          onNotify={onNotify}
          onSaved={() => {
            read();
            if (phase === 'over') again();
            else renew();
          }}
        />
      )}
    </div>
  );
}

interface CallShown {
  readonly call: CallNow;
  readonly store: ClientStore;
}

export function CallPanel({ call, store, onNotify }: CallShown & { readonly onNotify: Notify }) {
  const { client, phase, heard, says, notes, lacks, unsent, why, isOff } = call;
  const { word, more } = useGoesOn(call, store);
  const length = useLength(call.begunAt);
  const isOver = phase === 'over';
  if (isOver && isOff) {
    return (
      <section className="gv-call" aria-label="Call">
        <ModuleOffNotice client={client} call={callOf(client)} moduleId={VOICE_MODULE} onOn={call.again} onError={(err) => onNotify(errMsg(err), 'error')}>
          {SPEECH_WORDS.isOff}
        </ModuleOffNotice>
      </section>
    );
  }
  return (
    <section className="gv-call" aria-label="Call">
      <div className="gv-row-between">
        <span className="gv-row" style={{ minWidth: 0 }}>
          {!isOver && <Level call={call} />}
          <strong role="status">{word}</strong>
          {!isOver && call.begunAt !== undefined && <span className="gv-muted gv-call-length">{length}</span>}
        </span>
        {isOver ? (
          <span className="gv-row gv-call-buttons">
            <button type="button" className="gv-btn" onClick={call.close}>Close</button>
            <button type="button" className="gv-btn gv-btn-accent" onClick={call.again}>Call Again</button>
          </span>
        ) : <Buttons call={call} />}
      </div>
      {why && <div className="gv-text-danger">{why}</div>}
      {more && <div className="gv-muted">{more}</div>}
      {(says || heard) && <p className={`gv-call-words ${says ? '' : 'of-user'}`}>{says || heard}</p>}
      {unsent && (
        <div className="gv-row-between">
          <span className="gv-text-danger">“{unsent.text}” could not be sent: {unsent.why}</span>
          <button type="button" className="gv-btn" onClick={call.sendAgain}>Send Again</button>
        </div>
      )}
      {notes.map((note) => <div key={note} className="gv-muted">{note}</div>)}
      {(lacks.writing || (lacks.reading && !isOver)) && <Missing call={call} onNotify={onNotify} />}
    </section>
  );
}

/** While another chat or page is open. */
export function CallBar({ call, store, onOpen }: CallShown & { readonly onOpen: () => void }) {
  const title = useClientStore(store, ({ sessions }) => sessions.find(({ id }) => id === call.sessionId)?.title);
  const { word } = useGoesOn(call, store);
  const { phase, why, isOff } = call;
  return (
    <section className="gv-call gv-call-bar" aria-label="Call">
      <div className="gv-row-between">
        <button type="button" className="gv-call-open" onClick={onOpen} title="Open the chat">
          {phase !== 'over' && <Level call={call} />}
          <span className="gv-truncate"><strong>{title ?? 'Call'}</strong> {phase === 'over' ? why ?? (isOff ? SPEECH_WORDS.isOff : word) : word}</span>
        </button>
        {phase === 'over' ? <button type="button" className="gv-btn" onClick={call.close}>Close</button> : <Buttons call={call} />}
      </div>
    </section>
  );
}
