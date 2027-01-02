/** What the setup of the assistant and its settings have in common: how it looks, what it looks at, and what goes to which channel. */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Dices, ImagePlus } from 'lucide-react';
import {
  anotherFigure, ASSISTANT_WORDS, CHANNEL_GETS, channelGets, channelKindName, FIGURE_COLORS, FIGURE_PARTS, figureChoiceName, loadAssistantSources, lookedAtParts, withChannel,
  type AssistantFigureLook, type AssistantSources, type GoodVibesClient, type LookedAt, type MessagingChannel, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import type { AssistantChannel, AssistantLook, AssistantLooksAt } from '@goodvibes/contracts';
import { ASSISTANT_MODULE, BRIEFING_TIME, FIRST_LOOK } from '@goodvibes/contracts/assistant-calls';
import { callOf, type Asker } from '../lib/sequential-passkey.ts';
import type { AssistantHere } from '../lib/assistant-state.ts';
import { useTypedRef } from '../lib/page-state.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import { AssistantFace } from './AssistantFace.tsx';
import { CalendarSources, withoutSecrets, type TypedCalendarSource } from './CalendarSources.tsx';
import { EmailAccounts } from './MailSetup.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';
import { WatchChecksForm } from './WatchChecksForm.tsx';

const NO_CALL: ProgramRpcCall = async () => undefined;

/** The page these parts stand on. */
export interface AssistantPart {
  /** Asks for the passkey when the host wants that. */
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly hostId: string;
  readonly activeProjectId: string | undefined;
  readonly activeCwd: string;
  readonly onNotify: Notify;
}

export function NotSetUp({ onSetUp }: { readonly onSetUp: () => void }) {
  return (
    <div className="gv-card">
      <div className="gv-setting-row">
        <span>
          The assistant isn’t set up yet
          <small>{ASSISTANT_WORDS.whatItIs}</small>
        </span>
        <button type="button" className="gv-btn gv-btn-accent" onClick={onSetUp}>Set It Up</button>
      </div>
    </div>
  );
}

/** In the place of everything about it: while it is read, when that failed, and when it is switched off. */
export function AssistantAway({ here, client, onNotify, onLeave }: Pick<AssistantPart, 'client' | 'onNotify'> & {
  readonly here: AssistantHere | undefined;
  /** Before the page to set it up opens. */
  readonly onLeave?: (() => void) | undefined;
}) {
  const { tellError } = useClientCalls(client, onNotify);
  if (here?.begins === 'switchingOn') return <LoadStatusLine reading={undefined} what="The assistant and its list" />;
  if (here?.begins === 'new') return <NotSetUp onSetUp={() => { onLeave?.(); here.openList(); }} />;
  if (!here?.reading?.isOff) return <LoadStatusLine reading={here?.reading} what="The assistant and its list" onLoad={here?.load} />;
  return (
    <ModuleOffNotice client={client} call={client ? callOf(client) : NO_CALL} moduleId={ASSISTANT_MODULE} onOn={here.load} onError={tellError}>
      {ASSISTANT_WORDS.isOff}
    </ModuleOffNotice>
  );
}

/**
 * Whether there is a briefing, and when. The browser reports each key of a time as a whole one, 01:00 on the way to 18:30, so
 * it is stored when the field is left, also with the whole page.
 */
export function Briefing({ time, title, onChange }: { readonly time: string | null; readonly title: ReactNode; readonly onChange: (time: string | null) => void }) {
  const [typed, setTyped] = useState<string>();
  /** Switched on again, it comes when it came before. */
  const last = useRef(time ?? BRIEFING_TIME);
  if (time !== null) last.current = time;
  // Switched off on another device while a time was being typed here, it stays off when the page is left.
  else if (typed !== undefined) setTyped(undefined);
  const store = useStableCallback((): void => {
    setTyped(undefined);
    if (typed && typed !== time) onChange(typed);
  });
  useEffect(() => store, [store]);
  return (
    <>
      <div className="gv-setting-row">
        <span>{title}<small>{ASSISTANT_WORDS.aboutBriefing}</small></span>
        <Switch label={ASSISTANT_WORDS.briefing} isOn={time !== null} onChange={(isOn) => onChange(isOn ? last.current : null)} />
      </div>
      {time !== null && (
        <label className="gv-setting-row">
          <span>Time</span>
          <input
            className="gv-input gv-time"
            type="time"
            aria-label="Time of the briefing"
            value={typed ?? time}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={({ key }) => { if (key === 'Enter') store(); }}
            onBlur={store}
          />
        </label>
      )}
    </>
  );
}

/** What it wears and has, one row for each part of the figure. */
export function FigureChoices({ look, onChange }: { readonly look: AssistantFigureLook; readonly onChange: (look: AssistantFigureLook) => void }) {
  return (
    <>
      {FIGURE_PARTS.map(({ part, name, choices }) => (
        <div key={part} role="radiogroup" aria-label={name} className="gv-look-choices">
          {choices.map((choice) => (
            <button
              key={choice}
              type="button"
              role="radio"
              aria-checked={look[part] === choice}
              aria-label={figureChoiceName(choice)}
              title={figureChoiceName(choice)}
              className="gv-look-choice"
              onClick={() => onChange({ ...look, [part]: choice })}
            >
              {part === 'color'
                ? <span className="gv-look-color" style={{ background: FIGURE_COLORS[choice as AssistantFigureLook['color']] }} />
                : <AssistantFace look={{ ...look, [part]: choice }} size={34} />}
            </button>
          ))}
        </div>
      ))}
    </>
  );
}

/** The figure at random, and in the settings a picture of the user's own. */
export function LookButtons({ look, onChange, onPicture }: {
  readonly look: AssistantLook;
  readonly onChange: (look: AssistantFigureLook) => void;
  readonly onPicture?: ((file: File) => void) | undefined;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <div className="gv-row">
      {look.kind === 'figure'
        ? <button type="button" className="gv-btn" onClick={() => onChange(anotherFigure(look))}><Dices size={13} /> Another Look</button>
        : <button type="button" className="gv-btn" onClick={() => onChange(FIRST_LOOK)}>Back to a Figure</button>}
      {onPicture && (
        <>
          <button type="button" className="gv-btn" onClick={() => fileRef.current?.click()}><ImagePlus size={13} /> {look.kind === 'figure' ? 'Your Own Picture' : 'Another Picture'}</button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            aria-label="A picture for the assistant"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) onPicture(file);
            }}
          />
        </>
      )}
    </div>
  );
}

/** What connects something of a part that has nothing yet, right where it is switched on. */
function ConnectForm({ part, sources, calendarSource, onChanged, ...page }: AssistantPart & {
  readonly part: LookedAt['part'];
  readonly sources: AssistantSources;
  readonly calendarSource: RefObject<TypedCalendarSource | undefined>;
  readonly onChanged: () => Promise<void>;
}) {
  const { client, activeProjectId, onNotify } = page;
  const { run } = useClientCalls(client, onNotify);
  /** Every change to a calendar is followed by what there is now. */
  const changes = useRef((from: Asker): Asker => ({
    call: async <T,>(...asked: Parameters<GoodVibesClient['call']>): Promise<T> => {
      const answer = await from.call<T>(...asked);
      void onChanged();
      return answer;
    },
  }));
  if (part === 'mail') return sources.mail ? <EmailAccounts accounts={sources.mail} run={run} onChanged={onChanged} onNotify={onNotify} /> : null;
  if (part === 'calendar') {
    return sources.calendars ? <CalendarSources client={client} changes={changes} {...sources.calendars} unsaved={calendarSource} onNotify={onNotify} /> : null;
  }
  return (
    <WatchChecksForm
      client={client}
      isConnected={page.isConnected}
      hostId={page.hostId}
      cwd={page.activeCwd}
      from={activeProjectId ? { from: { projectId: activeProjectId } } : {}}
      isPart
      onAdded={() => void onChanged()}
      onNotify={onNotify}
    />
  );
}

/** What it looks at, each with a switch, and with a way to connect what isn't there yet. */
export function LooksAt({ chosen, onChange, ...page }: AssistantPart & { readonly chosen: AssistantLooksAt; readonly onChange: (chosen: AssistantLooksAt) => void }) {
  const { client, isConnected, onNotify } = page;
  const [sources, setSources] = useState<AssistantSources>();
  const [connecting, setConnecting] = useState<LookedAt['part']>();
  const [switching, setSwitching] = useState<LookedAt['part']>();
  const calendarSource = useTypedRef<TypedCalendarSource>('assistant.calendar', withoutSecrets);
  const { readings, load } = useReadings(client);
  const { run } = useClientCalls(client, onNotify);
  const read = (why?: WhyRead): Promise<void> => load('sources', async (from, isNewest) => {
    const now = await loadAssistantSources(from);
    if (!isNewest()) return false;
    setSources(now);
    return true;
  }, why);
  useReadingByItself(client, isConnected, undefined, (why) => void read(why));
  const turnOn = async ({ part, offModule }: LookedAt): Promise<void> => {
    if (offModule !== undefined) {
      setSwitching(part);
      const isDone = await run((c) => c.call('modules.setEnabled', { moduleId: offModule, enabled: true }));
      setSwitching(undefined);
      if (!isDone) return;
      void read({ isChanged: true });
    }
    onChange({ ...chosen, [part]: true });
  };
  return (
    <>
      <LoadStatusLine reading={readings['sources']} what="Your accounts" onLoad={() => void read({ isByPerson: true })} />
      {lookedAtParts(sources).map((one) => {
        const { part, name, text, offModule, connect } = one;
        const isOn = chosen[part] && offModule === undefined;
        /** Once something is connected the form is closed, and the rest is done where the accounts are. */
        const isConnecting = connecting === part && connect !== undefined;
        return (
          <div key={part} className="gv-dest-stack">
            <div className="gv-setting-row">
              <span>{name}<small>{text}</small></span>
              <span className="gv-row">
                {connect && sources && (
                  <button type="button" className="gv-btn" aria-expanded={isConnecting} onClick={() => setConnecting(isConnecting ? undefined : part)}>
                    {isConnecting ? 'Close' : connect}
                  </button>
                )}
                {/* Before it is known what is switched off, it would show the wrong side */}
                {(sources !== undefined || readings['sources']?.problem !== undefined) && (
                  <Switch label={name} isOn={isOn} disabled={switching === part} onChange={(on) => (on ? void turnOn(one) : onChange({ ...chosen, [part]: false }))} />
                )}
              </span>
            </div>
            {isConnecting && sources && (
              <div className="gv-connect-form">
                <ConnectForm
                  {...page}
                  part={part}
                  sources={sources}
                  calendarSource={calendarSource}
                  onChanged={() => read({ isChanged: true })}
                />
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

/** The messaging channels, once they are read. Undefined while there is nothing to choose. */
export function useChannels(client: GoodVibesClient | null, isConnected: boolean): readonly MessagingChannel[] | undefined {
  const [channels, setChannels] = useState<readonly MessagingChannel[]>();
  const { load } = useReadings(client);
  useReadingByItself(client, isConnected, undefined, (why) => void load('channels', async (from, isNewest) => {
    const { profiles } = await from.call<{ readonly profiles: readonly MessagingChannel[] }>('channels.listProfiles', {});
    if (!isNewest()) return false;
    setChannels(profiles);
    return true;
  }, why));
  return channels?.length ? channels : undefined;
}

/** What each channel gets of what it writes by itself. */
export function ChannelChoices({ channels, chosen, onChange }: {
  readonly channels: readonly MessagingChannel[];
  readonly chosen: readonly AssistantChannel[];
  readonly onChange: (chosen: AssistantChannel[]) => void;
}) {
  return channels.map(({ id, kind, label, enabled }) => (
    <label key={id} className="gv-setting-row">
      <span>{label}<small>{channelKindName(kind)}{enabled ? '' : ', switched off'}</small></span>
      <select
        className="gv-select"
        value={channelGets(chosen, id)}
        onChange={(event) => {
          const gets = CHANNEL_GETS.find(([choice]) => choice === event.target.value)?.[0];
          if (gets) onChange(withChannel(chosen, id, gets));
        }}
      >
        {CHANNEL_GETS.map(([choice, name]) => <option key={choice} value={choice}>{name}</option>)}
      </select>
    </label>
  ));
}
