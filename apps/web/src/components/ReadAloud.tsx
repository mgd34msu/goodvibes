/** Which services can speak and understand speech, and hearing one of them read a text. */
import { useEffect, useRef, useState } from 'react';
import { SPEECH_WORDS, speechServiceName, VOICE_MODULE, type SpeechService } from '@goodvibes/client-runtime';
import { useChangesOf } from '../lib/use-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { AS_TYPED, Field } from './FormField.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SpeechServices } from './SpeechServices.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

export function ReadAloud({ client, call, isConnected, onNotify }: ScreenPart) {
  const [services, setServices] = useState<readonly SpeechService[]>([]);
  const [text, setText] = useState('');
  const [service, setService] = usePlaceState('typed.readAloud.service', '');
  const [voice, setVoice] = useState('');
  const [isBusy, setBusy] = useState(false);
  const playing = useRef<HTMLAudioElement>(undefined);
  const { readings, read } = useReadings(client);
  const load = (why: WhyRead): void => void read<{ readonly providers: readonly SpeechService[] }>('voices', 'voice.providers', {}, ({ providers }) => setServices(providers), why);
  useReadingByItself(client, isConnected, useChangesOf('speech'), load);

  const stop = (): void => {
    playing.current?.pause();
    playing.current = undefined;
  };
  useEffect(() => stop, [client]);
  const { run, tellError } = useClientCalls(client, onNotify, () => {
    setServices([]);
    setService('');
    setBusy(false);
  });
  const speakers = services.filter(({ supportsTts }) => supportsTts);
  const chosen = speakers.some(({ id }) => id === service) ? service : '';
  const speak = async (): Promise<void> => {
    setBusy(true);
    await run(() => call('voice.synthesize', {
      text: text.trim(),
      language: navigator.language,
      ...(chosen ? { provider: chosen } : {}),
      ...(voice.trim() ? { voice: voice.trim() } : {}),
    }), async (answer) => {
      const { mimeType, audioBase64, speed = 1 } = answer as { readonly mimeType: string; readonly audioBase64: string; readonly speed?: number };
      stop();
      playing.current = new Audio(`data:${mimeType};base64,${audioBase64}`);
      playing.current.playbackRate = speed;
      await playing.current.play();
    });
    setBusy(false);
  };

  if (readings['voices']?.isOff) {
    return <ModuleOffNotice client={client} call={call} moduleId={VOICE_MODULE} onOn={() => load({ isByPerson: true })} onError={tellError}>{SPEECH_WORDS.isOff}</ModuleOffNotice>;
  }
  return (
    <div className="gv-dest-grid">
      <div className="gv-card">
        <strong>{SPEECH_WORDS.title}</strong>
        <LoadStatusLine reading={readings['voices']} what="The voices" onLoad={() => load({ isByPerson: true })} />
        <SpeechServices where="places" client={client} call={call} services={services} onNotify={onNotify} onSaved={() => load({ isByPerson: true })} />
      </div>
      <form
        className="gv-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim() && !isBusy) void speak();
        }}
      >
        <strong>Read a Text Aloud</strong>
        <Field label="Speech service">
          <select className="gv-select" value={chosen} onChange={(event) => setService(event.target.value)}>
            <option value="">{SPEECH_WORDS.anyReader}</option>
            {speakers.map(({ id }) => <option key={id} value={id}>{speechServiceName(id, services)}</option>)}
          </select>
        </Field>
        <Field label="Name of the voice, if you want a certain one">
          <input {...AS_TYPED} className="gv-input" value={voice} onChange={(event) => setVoice(event.target.value)} />
        </Field>
        <Field label="Text">
          <input className="gv-input" value={text} onChange={(event) => setText(event.target.value)} />
        </Field>
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isBusy || !isConnected || !text.trim()}>{isBusy ? 'One moment…' : 'Read Aloud'}</button>
      </form>
    </div>
  );
}
