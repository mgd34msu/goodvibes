/** Which voice reads aloud and speaks in calls: the one of all other chats, or one of a speech service that is set up, and how fast. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Play, Square } from 'lucide-react';
import { SPEECH_WORDS, speechServiceName, VOICE_MODULE, type SpeechService } from '@goodvibes/client-runtime';
import {
  chosenVoiceName,
  findVoices,
  languagesOfVoices,
  speedName,
  unlistedVoice,
  VOICE_CHOICE_WORDS as WORDS,
  VOICE_SPEEDS,
  voiceAbout,
  voiceSample,
  type ChosenVoice,
} from '@goodvibes/client-runtime/speech-voices';
import type { SpeechVoice, SpeechVoices } from '@goodvibes/contracts';
import { speechLanguage } from '@goodvibes/contracts/speech-language';
import { languageOfTag } from '@goodvibes/contracts/text-language';
import { useChangesOf } from '../lib/use-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { AS_TYPED } from './FormField.tsx';
import { VirtualList } from './VirtualList.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SpeechServices } from './SpeechServices.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

interface VoiceRow extends SpeechVoice {
  readonly id: string;
  readonly service: string;
}

export function VoiceChooser({ client, call, isConnected, onNotify, value, unset, onChoose }: ScreenPart & {
  /** Null is the voice of all other chats, or what `unset` says. */
  readonly value: ChosenVoice | null;
  /** For a place that shows the chosen voice and its speed itself. */
  readonly unset?: { readonly name: string; readonly about: string } | undefined;
  readonly onChoose: (voice: ChosenVoice | null) => void;
}) {
  const [services, setServices] = useState<readonly SpeechService[]>();
  const [lists, setLists] = useState<Readonly<Record<string, SpeechVoices>>>({});
  const [chosenLanguage, setLanguage] = usePlaceState<string | undefined>('voices.language', undefined);
  const [typed, setTyped] = usePlaceState('voices.search', '');
  const [heard, setHeard] = useState<{ readonly id: string; readonly isPlaying: boolean }>();
  const playing = useRef<{ readonly turn: number; readonly audio?: HTMLAudioElement }>({ turn: 0 });
  const { readings, read } = useReadings(client);
  const { run, tellError } = useClientCalls(client, onNotify, () => {
    setServices(undefined);
    setLists({});
  });

  const load = (why: WhyRead): void => {
    void read<{ readonly providers: readonly SpeechService[] }>('services', 'voice.providers', {}, ({ providers }) => {
      const ready = providers.filter(({ supportsTts, available }) => supportsTts && available);
      setServices(providers);
      for (const { id } of ready) {
        void read<SpeechVoices>(id, 'voice.voices', { provider: id }, (list) => setLists((before) => ({ ...before, [id]: list })), why);
      }
    }, why);
  };
  useReadingByItself(client, isConnected, useChangesOf('speech'), load);

  const stop = (): number => {
    const { turn, audio } = playing.current;
    audio?.pause();
    playing.current = { turn: turn + 1 };
    setHeard(undefined);
    return turn + 1;
  };
  useEffect(() => () => {
    playing.current.audio?.pause();
    playing.current = { turn: playing.current.turn + 1 };
  }, [client]);

  const ready = (services ?? []).filter(({ supportsTts, available }) => supportsTts && available).map(({ id }) => id);
  const all = useMemo(() => ready.flatMap((id) => lists[id]?.voices ?? []), [services, lists]);
  const languages = useMemo(() => languagesOfVoices(all), [all]);
  const own = languageOfTag(speechLanguage(navigator.language) ?? 'en-US');
  const language = chosenLanguage ?? (languages.some((one) => one.language === own) ? own : '');
  const found = useMemo(() => ready.map((service) => ({
    service,
    rows: findVoices(lists[service]?.voices ?? [], language, typed, navigator.language)
      .map((voice): VoiceRow => ({ ...voice, service, id: `${service} ${voice.voice}` })),
  })), [services, lists, language, typed]);

  const nameOf = (id: string): string => speechServiceName(id, services);
  const speed = value?.speed ?? 1;
  const choose = (service: string, voice: string): void => onChoose({ service, voice, ...(speed === 1 ? {} : { speed }) });
  const hear = async (service: string, voice: SpeechVoice): Promise<void> => {
    const id = `${service} ${voice.voice}`;
    const isSame = heard?.id === id;
    const turn = stop();
    if (isSame) return;
    // Safari plays only what began to load during the press
    const audio = new Audio();
    audio.load();
    playing.current = { turn, audio };
    setHeard({ id, isPlaying: false });
    const isCurrent = (): boolean => playing.current.turn === turn;
    const hasPlayed = await run(() => call('voice.synthesize', voiceSample(service, voice, language, navigator.language)), async (answer) => {
      if (!isCurrent()) return;
      const { mimeType, audioBase64 } = answer as { readonly mimeType: string; readonly audioBase64: string };
      audio.src = `data:${mimeType};base64,${audioBase64}`;
      audio.playbackRate = speed;
      audio.onended = () => { if (isCurrent()) stop(); };
      setHeard({ id, isPlaying: true });
      await audio.play();
    });
    if (!hasPlayed && isCurrent()) stop();
  };

  if (readings['services']?.isOff) {
    return <ModuleOffNotice client={client} call={call} moduleId={VOICE_MODULE} onOn={() => load({ isByPerson: true })} onError={tellError}>{SPEECH_WORDS.isOff}</ModuleOffNotice>;
  }

  const hearButton = (service: string, voice: SpeechVoice) => {
    const isHeard = heard?.id === `${service} ${voice.voice}`;
    return (
      <button
        type="button"
        className="gv-icon-btn"
        disabled={!isConnected}
        aria-label={isHeard ? `Stop ${voice.name}` : `Hear ${voice.name}`}
        title={isHeard ? 'Stop' : WORDS.hear}
        onClick={() => void hear(service, voice)}
      >
        {isHeard ? <Square size={14} className={heard.isPlaying ? undefined : 'gv-muted'} /> : <Play size={14} />}
      </button>
    );
  };
  const row = (service: string, voice: SpeechVoice) => {
    const isChosen = value?.service === service && value.voice === voice.voice;
    return (
      <div key={voice.voice} className="gv-row">
        <button type="button" className="gv-nav-item" style={{ flex: 1, minWidth: 0 }} aria-pressed={isChosen} onClick={() => choose(service, voice.voice)}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{voice.name} <span className="gv-muted">{voiceAbout(voice, language)}</span></span>
          {isChosen && <Check size={14} style={{ flexShrink: 0 }} />}
        </button>
        {hearButton(service, voice)}
      </div>
    );
  };
  const wanted = typed.trim();
  const hasRows = found.some(({ rows }) => rows.length > 0);
  const isLoading = ready.some((id) => !lists[id] && !readings[id]?.problem);

  return (
    <div className="gv-dest-stack">
      <button type="button" className="gv-nav-item" style={{ whiteSpace: 'normal' }} aria-pressed={value === null} onClick={() => onChoose(null)}>
        <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{unset?.name ?? WORDS.asOthers} <span className="gv-muted">{unset?.about ?? WORDS.asOthersAbout}</span></span>
        {value === null && <Check size={14} style={{ flexShrink: 0 }} />}
      </button>
      {value && !unset && (
        <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
          <strong style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{chosenVoiceName(value, lists[value.service]?.voices, services)}</strong>
          <span className="gv-row">
            <select
              className="gv-select"
              aria-label={WORDS.speed}
              value={speed}
              onChange={({ target }) => {
                const next = Number(target.value);
                const { speed: _before, ...voice } = value;
                onChoose(next === 1 ? voice : { ...voice, speed: next });
              }}
            >
              {[...new Set([...VOICE_SPEEDS, speed])].sort((a, b) => a - b).map((one) => (
                <option key={one} value={one}>{WORDS.speed}: {speedName(one)}</option>
              ))}
            </select>
            {hearButton(value.service, lists[value.service]?.voices.find(({ voice }) => voice === value.voice) ?? unlistedVoice(value.voice))}
          </span>
        </div>
      )}
      <LoadStatusLine reading={readings['services']} what="The speech services" onLoad={() => load({ isByPerson: true })} />
      {services && ready.length === 0 && (
        <>
          <div className="gv-muted">{WORDS.noService}</div>
          <SpeechServices
            where="voice"
            client={client}
            call={call}
            services={services.filter(({ supportsTts }) => supportsTts)}
            onNotify={onNotify}
            onSaved={() => load({ isByPerson: true })}
          />
        </>
      )}
      {ready.length > 0 && (
        <>
          <div className="gv-row-wrap">
            <select className="gv-select" aria-label={WORDS.language} value={language} onChange={({ target }) => setLanguage(target.value)}>
              <option value="">{WORDS.anyLanguage}</option>
              {languages.map((one) => <option key={one.language} value={one.language}>{one.name}</option>)}
            </select>
            <input
              {...AS_TYPED}
              className="gv-input"
              style={{ flex: '1 1 160px', minWidth: 0 }}
              type="search"
              aria-label={WORDS.search}
              placeholder={WORDS.search}
              value={typed}
              onChange={({ target }) => setTyped(target.value)}
            />
          </div>
          <div className="gv-long-list" style={{ gap: 2, maxHeight: 'min(45vh, 420px)' }}>
            {found.map(({ service, rows }) => (
              <div key={service}>
                {ready.length > 1 && <div className="gv-section-label">{nameOf(service)}</div>}
                {!lists[service] && <LoadStatusLine reading={readings[service]} what={`The voices of ${nameOf(service)}`} onLoad={() => load({ isByPerson: true })} />}
                <VirtualList rows={rows}>{(voice) => row(service, voice)}</VirtualList>
                {!wanted && lists[service]?.areAll === false && rows.length === 0 && (
                  <div className="gv-muted" style={{ fontSize: 12 }}>{nameOf(service)} doesn't say which voices it has. Type the name of one.</div>
                )}
              </div>
            ))}
            {wanted && ready.map((service) => lists[service]?.areAll === false && !lists[service].voices.some(({ voice }) => voice === wanted) && (
              <div key={`typed ${service}`}>
                <div className="gv-section-label">{nameOf(service)}</div>
                {row(service, unlistedVoice(wanted))}
              </div>
            ))}
          </div>
          {!hasRows && !isLoading && wanted && ready.every((id) => lists[id]?.areAll) && <div className="gv-muted">{WORDS.none}</div>}
        </>
      )}
    </div>
  );
}
