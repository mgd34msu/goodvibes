/** All that is set for speaking with GoodVibes, in one place: each part for itself, the services that do them, and the wake word. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SPEECH_WORDS, speechServiceName, VOICE_MODULE, type ClientRuntimeState, type SpeechService } from '@goodvibes/client-runtime';
import { ownSample, speedName, VOICE_CHOICE_WORDS, VOICE_SPEEDS } from '@goodvibes/client-runtime/speech-voices';
import {
  answeringPrograms,
  choicesFor,
  missingFor,
  modelsFor,
  otherService,
  otherVoice,
  PART_WORDS as WORDS,
  readAcpAgents,
  readVoiceParts,
  saveVoiceParts,
  whyNotFor,
  type SpeechPart,
  type VoiceParts,
} from '@goodvibes/client-runtime/voice-pipeline';
import type { SpeechVoices } from '@goodvibes/contracts';
import { speechLanguage, speechLanguageChoices, speechLanguageName } from '@goodvibes/contracts/speech-language';
import type { InsteadOf, WritingNow } from '@goodvibes/contracts/voice-settings';
import { callOf } from '../lib/sequential-passkey.ts';
import { useChangesOf } from '../lib/use-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { mayDoEverything, useRights, WithFullRights } from '../lib/rights.ts';
import { insteadOf, isRead, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { CallModels } from './CallModels.tsx';
import { ModelField } from './ModelField.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SpeechServices } from './SpeechServices.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { VoiceChooser } from './VoiceChooser.tsx';
import { WakeWord } from './WakeWord.tsx';

const SMALL = { fontSize: 12 } as const;

function Part({ title, about, problem, children }: { readonly title: string; readonly about: string; readonly problem?: string | undefined; readonly children: ReactNode }) {
  return (
    <section className="gv-dest-stack" style={{ gap: 8 }} aria-label={title}>
      <div>
        <strong>{title}</strong>
        <div className="gv-muted" style={SMALL}>{about}</div>
      </div>
      {children}
      {problem !== undefined && <div className="gv-text-danger" style={SMALL}>{problem}</div>}
    </section>
  );
}

export function VoiceSettings({ client, call, isConnected, onNotify, drivers }: ScreenPart & { readonly drivers: ClientRuntimeState['drivers'] }) {
  const [services, setServices] = useState<readonly SpeechService[]>();
  /** The service that would write down a dictation now. */
  const [writerNow, setWriterNow] = useState<string>();
  const [parts, setParts] = useState<VoiceParts>();
  const [agents, setAgents] = useState<ReadonlyMap<string, string>>(new Map());
  const [adding, setAdding] = usePlaceState<SpeechPart | undefined>('voice.adding', undefined);
  const [isChoosing, setChoosing] = usePlaceState('voice.choosing', false);
  /** What was chosen here and is on its way. Until it is stored, what is read is older. */
  const saving = useRef(0);
  const playing = useRef<HTMLAudioElement>(undefined);
  const isEverythingHere = mayDoEverything(useRights());
  const { readings, load, read } = useReadings(client);
  const { run, tellError } = useClientCalls(client, onNotify, () => {
    setServices(undefined);
    setParts(undefined);
    setAgents(new Map());
  });

  const readServices = (why: WhyRead): void => void read<{ readonly providers: readonly SpeechService[]; readonly writing?: WritingNow }>('services', 'voice.providers', {}, ({ providers, writing }) => {
    setServices(providers);
    setWriterNow(writing?.by);
  }, why);
  const readParts = (why: WhyRead): void => void load('parts', async (from, isNewest) => {
    const now = await readVoiceParts(callOf(from));
    if (!isNewest() || saving.current > 0) return false;
    setParts(now);
    return true;
  }, why);
  const readAll = (why: WhyRead): void => {
    readServices(why);
    readParts(why);
  };
  useReadingByItself(client, isConnected, useChangesOf('speech'), readAll);
  // Without them, only the programs GoodVibes knows itself are there to choose for
  useReadingByItself(client, isConnected, undefined, (why) => void load('agents', async (from) => {
    setAgents(await readAcpAgents(callOf(from)).catch(insteadOf(new Map<string, string>())));
  }, why));
  useEffect(() => () => playing.current?.pause(), [client]);
  const { reader = '', voice = '' } = parts ?? {};
  const [voices, setVoices] = useState<{ readonly service: string; readonly list: SpeechVoices }>();
  // Only for its name: some services know a voice by a row of letters
  useReadingByItself(client, isConnected && voice !== '' && reader !== '' && voices?.service !== reader, reader, (why) => void read<SpeechVoices>(
    'voices', 'voice.voices', { provider: reader }, (list) => setVoices({ service: reader, list }), why,
  ));
  const voiceName = voices?.service === reader ? voices.list.voices.find((one) => one.voice === voice)?.name ?? voice : voice;

  if (readings['services']?.isOff) {
    return (
      <div className="gv-dest-stack">
        <ModuleOffNotice client={client} call={call} moduleId={VOICE_MODULE} onOn={() => readAll({ isByPerson: true })} onError={tellError}>{SPEECH_WORDS.isOff}</ModuleOffNotice>
        <WakeWord onNotify={onNotify} />
      </div>
    );
  }

  const change = async (next: Partial<VoiceParts>): Promise<void> => {
    if (!parts) return;
    saving.current += 1;
    setParts({ ...parts, ...next });
    const isSaved = await run(() => saveVoiceParts(call, next));
    saving.current -= 1;
    if (!isSaved || saving.current === 0) readParts({ isChanged: true });
  };
  const isOff = !isConnected || !parts;
  const known = services ?? [];
  /** What was just set up for a part does it from now on, unless it can't. */
  const take = async (part: SpeechPart, id: string): Promise<void> => {
    setAdding(undefined);
    await run(() => whyNotFor(call, part, id), async (why) => {
      if (why === undefined) await change(otherService(part, id));
      else onNotify(why, 'error');
    });
  };
  const hear = (): Promise<boolean> => {
    // Safari plays only what began to load during the press
    playing.current?.pause();
    const audio = new Audio();
    audio.load();
    playing.current = audio;
    return run(() => call('voice.synthesize', ownSample(parts?.language || navigator.language)), async (answer) => {
      const { mimeType, audioBase64, speed = 1, instead } = answer as { readonly mimeType: string; readonly audioBase64: string; readonly speed?: number; readonly instead?: InsteadOf };
      if (playing.current !== audio) return;
      if (instead) onNotify(`${instead.by} stands in for ${instead.of} right now: ${instead.why}`, 'error');
      audio.src = `data:${mimeType};base64,${audioBase64}`;
      audio.playbackRate = speed;
      await audio.play();
    });
  };

  const problemOf = (id: string): string | undefined => {
    const service = known.find((one) => one.id === id);
    return service?.server?.problem === undefined ? undefined : `${service.name ?? id}: ${service.server.problem}`;
  };
  const chooser = (part: SpeechPart, chosen: string, unset: string, model?: ReactNode) => (
    <div className="gv-row-wrap">
      {!isEverythingHere ? choicesFor(part, known, chosen, unset).find(({ id }) => id === chosen)?.name : <select
        className="gv-select"
        style={{ minWidth: 0, maxWidth: '100%' }}
        aria-label={{ listener: WORDS.listener, writer: WORDS.writer, reader: WORDS.reader }[part]}
        value={chosen}
        disabled={isOff}
        onChange={({ target }) => void change(otherService(part, target.value))}
      >
        {choicesFor(part, known, chosen, unset).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
      </select>}
      {model}
      <WithFullRights><button type="button" className="gv-btn" aria-expanded={adding === part} aria-label={`${WORDS.add} a service for ${{ listener: 'listening', writer: 'writing down', reader: 'speaking' }[part]}`} onClick={() => setAdding(adding === part ? undefined : part)}>
        {adding === part ? 'Close' : WORDS.add}
      </button></WithFullRights>
    </div>
  );
  const setUp = (part: SpeechPart) => adding === part && (
    <SpeechServices
      where={`for ${part}`}
      client={client}
      call={call}
      services={missingFor(part, known)}
      isAdding
      onNotify={onNotify}
      onSaved={(id) => { if (id) void take(part, id); }}
    />
  );
  const modelField = (part: 'writer' | 'reader') => {
    const models = parts && modelsFor(part, known, parts[part]);
    if (!parts || !models) return null;
    const which = part === 'writer' ? 'writingModel' : 'readingModel';
    if (!isEverythingHere) return <span className="gv-muted">{parts[which]}</span>;
    return <ModelField label={`${part === 'writer' ? WORDS.writer : WORDS.reader}: ${WORDS.model.toLowerCase()}`} models={models} value={parts[which]} isOff={isOff} onChange={(model) => void change({ [which]: model })} />;
  };
  const { listener = '', writer = '', language = '', speed = 1, early = false, answering = {} } = parts ?? {};

  return (
    <div className="gv-dest-stack">
      <div className="gv-card" style={{ gap: 18 }}>
        <div>
          <strong>{WORDS.title}</strong>
          <div className="gv-muted" style={SMALL}>{WORDS.about}</div>
          {isRead(readings['services'])
            ? <LoadStatusLine reading={readings['parts']} what="The parts you have chosen" onLoad={() => readAll({ isByPerson: true })} />
            : <LoadStatusLine reading={readings['services']} what="The speech services" onLoad={() => readAll({ isByPerson: true })} />}
        </div>

        <Part title={WORDS.listener} about={WORDS.aboutListener} problem={problemOf(listener)}>
          {chooser('listener', listener, '')}
          {adding === 'listener' && <div className="gv-muted" style={SMALL}>{WORDS.noListener}</div>}
          {setUp('listener')}
        </Part>

        <Part title={WORDS.writer} about={WORDS.aboutWriter} problem={problemOf(writer)}>
          {chooser('writer', writer, 'The browser', modelField('writer'))}
          {setUp('writer')}
          <label className="gv-row-between" style={{ flexWrap: 'wrap' }}>
            <span>{WORDS.language}<span className="gv-muted" style={{ ...SMALL, display: 'block' }}>{WORDS.aboutLanguage}</span></span>
            <WithFullRights instead={<span>{language ? speechLanguageName(speechLanguage(language) ?? language) : 'Automatic'}</span>}><select className="gv-select" value={speechLanguage(language) ?? ''} disabled={isOff} onChange={({ target }) => void change({ language: target.value })}>
              <option value="">Automatic ({speechLanguageName(speechLanguage(navigator.language) ?? 'en-US')})</option>
              {speechLanguageChoices().map(({ tag, name }) => <option key={tag} value={tag}>{name}</option>)}
            </select></WithFullRights>
          </label>
        </Part>

        <Part title={WORDS.answering} about={WORDS.aboutAnswering}>
          <CallModels
            client={client}
            isOff={isOff}
            programs={answeringPrograms(drivers, agents, answering)}
            value={answering}
            unset={WORDS.asInChat}
            onChange={(next) => void change({ answering: next })}
          />
          <div className="gv-row-between">
            <span>{WORDS.early}<span className="gv-muted" style={{ ...SMALL, display: 'block' }}>{WORDS.aboutEarly}</span></span>
            <WithFullRights instead={<span className="gv-pill">{early ? 'on' : 'off'}</span>}>
              <Switch label={WORDS.early} isOn={early} disabled={isOff} onChange={(isOn) => void change({ early: isOn })} />
            </WithFullRights>
          </div>
        </Part>

        <Part title={WORDS.reader} about={WORDS.aboutReader} problem={problemOf(reader)}>
          {chooser('reader', reader, 'The browser', modelField('reader'))}
          {setUp('reader')}
          <div className="gv-row-between" style={{ flexWrap: 'wrap' }}>
            <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{WORDS.voice} <span className="gv-muted">{voiceName || WORDS.anyVoice}</span></span>
            <span className="gv-row-wrap">
              <WithFullRights instead={<span>{WORDS.speed}: {speedName(speed)}</span>}><select className="gv-select" aria-label={WORDS.speed} value={speed} disabled={isOff} onChange={({ target }) => void change({ speed: Number(target.value) })}>
                {[...new Set([...VOICE_SPEEDS, speed])].sort((a, b) => a - b).map((one) => <option key={one} value={one}>{WORDS.speed}: {speedName(one)}</option>)}
              </select>
              <button type="button" className="gv-btn" aria-expanded={isChoosing} aria-label="Choose the voice" onClick={() => setChoosing(!isChoosing)}>{isChoosing ? 'Done' : 'Choose'}</button></WithFullRights>
              <button type="button" className="gv-btn" disabled={!isConnected} onClick={() => void hear()}>{VOICE_CHOICE_WORDS.hear}</button>
            </span>
          </div>
          {isChoosing && parts && isEverythingHere && (
            <VoiceChooser
              client={client}
              call={call}
              isConnected={isConnected}
              onNotify={onNotify}
              value={voice ? { service: reader, voice, ...(speed === 1 ? {} : { speed }) } : null}
              unset={{ name: WORDS.anyVoice, about: WORDS.anyVoiceAbout }}
              onChoose={(chosen) => void change(otherVoice(parts, chosen))}
            />
          )}
        </Part>
      </div>

      <div className="gv-card">
        <strong>{SPEECH_WORDS.title}</strong>
        <div className="gv-muted" style={SMALL}>{SPEECH_WORDS.about}</div>
        {services && <SpeechServices where="settings" client={client} call={call} services={services} onNotify={onNotify} onSaved={() => readServices({ isChanged: true })} />}
      </div>
      <WakeWord service={writerNow && speechServiceName(writerNow, known)} onNotify={onNotify} />
    </div>
  );
}
