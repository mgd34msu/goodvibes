/**
 * MicButton, dictate a message: capture the mic, transcribe it through the daemon's
 * voice.stt route (the SAME provider every surface uses, not the browser's built-in
 * speech engine), and drop the transcript into the composer for REVIEW BEFORE SENDING.
 *
 * This is the headline voice affordance on mobile, so every unavailable case is an honest
 * pointer rather than a dead button; tapping the crossed mic toggles the reason open and
 * closed instead of parking a bubble over the composer for conditions that never clear:
 *   - plain-HTTP LAN (insecure context) -> "open over HTTPS to dictate" pointer.
 *   - browser can't capture audio        -> honest unsupported note.
 *   - no STT provider configured         -> bring-your-own-key refusal, and, where the
 *     browser has its own speech recognition, the choice to dictate with it (which sends
 *     the audio to the browser's maker, and says so before the first word). Agreed once,
 *     the mic dictates with it in one tap; Settings, Voice shows and reverses the choice.
 *   - permission blocked                 -> "allow it and try again".
 */
import { useEffect, useRef, useState } from 'react';
import { Loader, Mic, MicOff, Square } from 'lucide-react';
import { useVoiceInput } from '../../lib/voice/useVoice';
import { STT_UNAVAILABLE_MESSAGE } from '../../lib/voice/voice-config';
import { capabilityReason, useOriginPosture } from '../../hooks/useOriginPosture';
import { browserSpeechAvailable, dictateWithBrowser, type BrowserDictation } from '../../lib/voice/browser-speech';
import { useWebUiPreferences } from '../../lib/ui-preferences';

interface MicButtonProps {
  /** Receives the transcript. The composer fills its draft with it, never auto-sends. */
  readonly onTranscript: (text: string) => void;
  /** Disable while a send is in flight (matches the other composer tools). */
  readonly disabled?: boolean;
}

// The honest fallback while pairing.posture.get hasn't answered yet (or errored), still
// true, just less specific than the daemon's own wording about ITS deployment.
const SECURE_CONTEXT_FALLBACK_NOTE =
  'Microphone needs a secure (HTTPS) connection. Open this page over HTTPS (for example via Tailscale) to dictate.';

export function MicButton({ onTranscript, disabled }: MicButtonProps) {
  const { support, availability, phase, error, start, stopAndTranscribe } = useVoiceInput(onTranscript);
  // pairing.posture.get is the daemon's own labeled-degradation reason for this exact
  // origin ("needs https, available via tailscale"), never a client-fabricated guess.
  // The fallback above covers the brief window before it answers.
  const { posture } = useOriginPosture();
  const SECURE_CONTEXT_NOTE = capabilityReason(posture, 'microphone') ?? SECURE_CONTEXT_FALLBACK_NOTE;
  // Whether the reason bubble for a PERMANENTLY unavailable mic is open. Those
  // conditions never clear on their own, so an always-on bubble would sit over
  // the composer for the whole session; the crossed mic toggles it instead.
  const [reasonOpen, setReasonOpen] = useState(false);
  const toggleReason = () => setReasonOpen((open) => !open);
  // With no speech-to-text provider on the daemon, the browser's own speech service is offered
  // beside the reason, as a choice that says where the audio goes (lib/voice/browser-speech.ts).
  const [browserListening, setBrowserListening] = useState<BrowserDictation | null>(null);
  const [browserFailure, setBrowserFailure] = useState<string>();
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const browserDictationRef = useRef<BrowserDictation | null>(null);
  useEffect(() => () => {
    browserDictationRef.current?.abort();
    browserDictationRef.current = null;
  }, []);
  const offerBrowser = support === 'ok' && !availability.sttAvailable && browserSpeechAvailable();
  // Whether the person agreed to it before (remembered in this browser; Settings, Voice turns it off).
  const [preferences, setPreference] = useWebUiPreferences();
  const agreeAndListen = () => {
    setPreference('browserDictation', true);
    listenWithBrowser();
  };
  const listenWithBrowser = () => {
    browserDictationRef.current?.abort();
    browserDictationRef.current = null;
    setReasonOpen(false);
    setBrowserFailure(undefined);
    const dictation = dictateWithBrowser(
      (text) => onTranscriptRef.current(text),
      (failure) => {
        browserDictationRef.current = null;
        setBrowserListening(null);
        if (failure) { setBrowserFailure(failure); setReasonOpen(true); }
      },
    );
    browserDictationRef.current = dictation ?? null;
    setBrowserListening(dictation ?? null);
  };

  // Resolve a single (icon, label, note, onClick, disabled) tuple for the current state.
  let icon = <Mic size={16} aria-hidden />;
  let label = 'Dictate a message';
  let note = '';
  // Transient feedback (recording, transcribing, errors) shows its bubble
  // unconditionally; it narrates an action in progress and clears itself.
  let transient = false;
  let onClick: (() => void) | undefined;
  let controlDisabled = Boolean(disabled);
  let recording = false;

  if (support === 'insecure-context') {
    icon = <MicOff size={16} aria-hidden />;
    label = 'Dictation unavailable: needs HTTPS';
    note = SECURE_CONTEXT_NOTE;
    onClick = toggleReason;
  } else if (support === 'unsupported') {
    icon = <MicOff size={16} aria-hidden />;
    label = 'Dictation unavailable: not supported in this browser';
    note = 'This browser cannot capture the microphone.';
    onClick = toggleReason;
  } else if (!availability.sttAvailable && browserListening !== null) {
    icon = <Square size={16} aria-hidden />;
    label = 'Stop listening';
    note = 'Listening through this browser\'s speech service: tap to stop.';
    transient = true;
    onClick = () => browserListening.stop();
    recording = true;
  } else if (!availability.sttAvailable && offerBrowser && preferences.browserDictation && !browserFailure) {
    // Agreed once: the mic dictates with the browser's speech service in one tap.
    label = 'Dictate a message (this browser\'s speech service)';
    onClick = listenWithBrowser;
  } else if (!availability.sttAvailable) {
    icon = <MicOff size={16} aria-hidden />;
    label = 'Dictation unavailable: no speech-to-text provider';
    note = browserFailure ?? STT_UNAVAILABLE_MESSAGE;
    onClick = toggleReason;
  } else if (phase === 'recording') {
    icon = <Square size={16} aria-hidden />;
    label = 'Stop and transcribe';
    note = 'Recording: tap to stop and transcribe.';
    transient = true;
    onClick = () => void stopAndTranscribe();
    recording = true;
  } else if (phase === 'requesting') {
    icon = <Loader size={16} aria-hidden className="voice-spin" />;
    label = 'Requesting microphone…';
    note = 'Requesting the microphone…';
    transient = true;
    controlDisabled = true;
  } else if (phase === 'transcribing') {
    icon = <Loader size={16} aria-hidden className="voice-spin" />;
    label = 'Transcribing…';
    note = 'Transcribing your message…';
    transient = true;
    controlDisabled = true;
  } else if (phase === 'error') {
    label = 'Dictation failed: tap to try again';
    note = error?.reason === 'permission-denied'
      ? 'Microphone access was blocked. Allow it in your browser settings, then tap the mic to try again.'
      : `${error?.message ?? 'Dictation failed.'} Tap the mic to try again.`;
    transient = true;
    onClick = () => void start();
  } else {
    onClick = () => void start();
  }

  const noteVisible = Boolean(note) && (transient || reasonOpen);
  return (
    <span className="voice-mic">
      {noteVisible && (
        <span className="voice-mic-note" role="status" aria-live="polite">
          {note}
          {offerBrowser && browserListening === null && (
            <>
              {' '}
              <button type="button" className="voice-mic-note__action" onClick={agreeAndListen}>
                Dictate with this browser&apos;s speech service
              </button>
              It sends what you say to the browser&apos;s maker to be written out.
            </>
          )}
        </span>
      )}
      <button
        type="button"
        className={`composer-tool voice-mic-btn${recording ? ' is-recording' : ''}`}
        title={note || label}
        aria-label={label}
        aria-pressed={recording}
        aria-expanded={onClick === toggleReason ? reasonOpen : undefined}
        disabled={controlDisabled}
        onClick={onClick}
      >
        {icon}
      </button>
    </span>
  );
}
