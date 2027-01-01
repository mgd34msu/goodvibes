/** Customize: all that the user can make of the assistant, in one place. */
import { useState, type ReactNode } from 'react';
import {
  askForBriefing, ASSISTANT_WORDS, assistantVoiceLine, MANNER_WORDS, readMachineGroup, setAssistantPicture, type MachineGroup,
} from '@goodvibes/client-runtime';
import { VOICE_CHOICE_WORDS } from '@goodvibes/client-runtime/speech-voices';
import { programsOfChat } from '@goodvibes/client-runtime/voice-pipeline';
import type { AnsweringModels as Answering, AssistantState } from '@goodvibes/contracts';
import { ASSISTANT_MANNERS, MAX_ASSISTANT_NAME } from '@goodvibes/contracts/assistant-calls';
import { callOf } from '../lib/sequential-passkey.ts';
import { useAssistant, type AssistantHere } from '../lib/assistant-state.ts';
import { useActiveState } from '../lib/use-changes.ts';
import { LIBRARY_MODULES, MACHINE_PAGE_MODULES, PLACES_MODULES } from '../lib/page-modules.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { isSwitchedOff } from '../lib/rights.ts';
import { useReadingByItself, useReadings } from '../lib/use-readings.ts';
import { squarePicture } from '../lib/avatar-image.ts';
import { useClientCalls } from '../lib/use-client-calls.ts';
import { CallModels } from './CallModels.tsx';
import { AssistantFace } from './AssistantFace.tsx';
import { AssistantAway, Briefing, ChannelChoices, FigureChoices, LookButtons, LooksAt, NotSetUp, useChannels, type AssistantPart } from './AssistantParts.tsx';
import { Field } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { VoiceChooser } from './VoiceChooser.tsx';

/** What is typed stays while something else is open, and until it is saved. */
function useTyped(name: string, onSave: (text: string) => Promise<boolean>): {
  readonly typed: string | undefined;
  readonly type: (text: string) => void;
  readonly save: () => void;
} {
  const [typed, setTyped] = usePlaceState<string | undefined>(`typed.assistant.${name}`, undefined);
  return {
    typed,
    type: setTyped,
    save: () => {
      if (typed === undefined) return;
      void onSave(typed.trim()).then((isSaved) => {
        if (isSaved) setTyped((now) => (now === typed ? undefined : now));
      });
    },
  };
}

/** Text of the user's own, which is there only once it is saved. */
function OwnWords({ name, label, help, example, saved, rows, onSave }: {
  readonly name: string;
  readonly label: string;
  readonly help?: string | undefined;
  readonly example: string;
  readonly saved: string;
  readonly rows: number;
  readonly onSave: (text: string) => Promise<boolean>;
}) {
  const { typed, type, save } = useTyped(name, onSave);
  const text = typed ?? saved;
  return (
    <>
      <Field label={label} help={help}>
        <textarea
          className="gv-input"
          rows={rows}
          placeholder={example}
          value={text}
          onChange={(event) => type(event.target.value)}
        />
      </Field>
      <button type="button" className="gv-btn" disabled={text.trim() === saved.trim()} onClick={save}>Save</button>
    </>
  );
}

function NameField({ saved, onSave }: { readonly saved: string; readonly onSave: (name: string) => Promise<boolean> }) {
  const { typed, type, save } = useTyped('name', onSave);
  const name = (typed ?? saved).trim();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (name && name !== saved) save();
      }}
    >
      <Field label="Name">
        <span className="gv-row">
          <input className="gv-input" style={{ flex: 1 }} aria-label="Name" maxLength={MAX_ASSISTANT_NAME} value={typed ?? saved} onChange={(event) => type(event.target.value)} />
          <button type="submit" className="gv-btn" disabled={!name || name === saved}>Save</button>
        </span>
      </Field>
    </form>
  );
}

function Card({ title, about, children }: { readonly title: string; readonly about?: string | undefined; readonly children: ReactNode }) {
  return (
    <div className="gv-card">
      <div>
        <strong>{title}</strong>
        {about && <div className="gv-muted" style={{ fontSize: 12 }}>{about}</div>}
      </div>
      {children}
    </div>
  );
}

/** The voices are many, so they come only once they are asked for. */
function Voice({ client, isConnected, onNotify, voice, onChoose }: Pick<AssistantPart, 'client' | 'isConnected' | 'onNotify'> & {
  readonly voice: AssistantState['settings']['voice'];
  readonly onChoose: (voice: AssistantState['settings']['voice']) => void;
}) {
  const [isOpen, setOpen] = useState(false);
  return (
    <div className="gv-card">
      <div className="gv-setting-row">
        <span>
          <strong>{VOICE_CHOICE_WORDS.title}</strong>
          <small>{assistantVoiceLine(voice)}</small>
        </span>
        <button type="button" className="gv-btn" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>{isOpen ? 'Done' : 'Choose'}</button>
      </div>
      {isOpen && client && <VoiceChooser client={client} call={callOf(client)} isConnected={isConnected} onNotify={onNotify} value={voice} onChoose={onChoose} />}
    </div>
  );
}

/** For the program that answers in its chat, and those a model was chosen for. */
function InCalls({ client, isConnected, chat, chosen, onChange }: Pick<AssistantPart, 'client' | 'isConnected'> & {
  readonly chat: string | undefined;
  readonly chosen: Answering;
  readonly onChange: (chosen: Answering | null) => void;
}) {
  const session = useActiveState(({ sessions }) => sessions.find(({ id }) => id === chat));
  const drivers = useActiveState((state) => state.drivers) ?? [];
  return (
    <Card title={ASSISTANT_WORDS.inCalls} about={ASSISTANT_WORDS.aboutInCalls}>
      <CallModels
        client={client}
        isOff={!isConnected}
        programs={programsOfChat(drivers, session, chosen)}
        value={chosen}
        unset={ASSISTANT_WORDS.asInCalls}
        onChange={(next) => onChange(Object.keys(next).length > 0 ? next : null)}
      />
    </Card>
  );
}

/** Only with several machines there is something to choose. */
function MainMachine({ client, isConnected, chosen, onChange }: Pick<AssistantPart, 'client' | 'isConnected'> & {
  readonly chosen: string | undefined;
  readonly onChange: (nodeId: string) => void;
}) {
  const [group, setGroup] = useState<MachineGroup>();
  const { load } = useReadings(client);
  useReadingByItself(client, isConnected, undefined, (why) => void load('group', async (from, isNewest) => {
    const now = await readMachineGroup(callOf(from));
    if (!isNewest()) return false;
    setGroup(now);
    return true;
  }, why));
  if (!group || group.machines.length < 2) return null;
  return (
    <div className="gv-card">
      <label className="gv-setting-row">
        <span><strong>{ASSISTANT_WORDS.mainMachine}</strong><small>{ASSISTANT_WORDS.aboutMainMachine}</small></span>
        <select className="gv-select" value={chosen ?? ''} onChange={(event) => onChange(event.target.value)}>
          {!group.machines.some(({ id }) => id === chosen) && <option value="" disabled>Choose one</option>}
          {group.machines.map(({ id, name, isThis }) => <option key={id} value={id}>{isThis ? `${name} (this one)` : name}</option>)}
        </select>
      </label>
    </div>
  );
}

interface CustomizeProps extends AssistantPart {
  readonly onClose: () => void;
}

function Customize({ here, state, onClose, ...page }: CustomizeProps & { readonly here: AssistantHere; readonly state: AssistantState }) {
  const { client, isConnected, onNotify } = page;
  const { settings } = state;
  const { change, put, picture } = here;
  const { look } = settings;
  const { run, tellError } = useClientCalls(client, onNotify);
  const channels = useChannels(client, isConnected);
  const modulesOff = useActiveState((known) => known.modulesOff);
  const isOn = (moduleId: string): boolean => !isSwitchedOff({ modulesOff }, moduleId);
  const [isAsking, setAsking] = useState(false);
  /** Leads away from the settings. */
  const go = (where: () => void) => (): void => {
    onClose();
    where();
  };
  const own = async (file: File): Promise<void> => {
    try {
      const small = await squarePicture(file);
      await run((c) => setAssistantPicture(callOf(c), small), put);
    } catch (err) {
      tellError(err);
    }
  };
  const briefNow = async (): Promise<void> => {
    setAsking(true);
    const isDone = await run((c) => askForBriefing(callOf(c)), put);
    setAsking(false);
    if (isDone) go(here.open)();
  };
  return (
    <div className="gv-dest-stack">
      <Card title="Name and look">
        <div className="gv-assistant-look">
          <AssistantFace look={look} picture={picture} size={96} />
          <NameField saved={settings.name} onSave={(name) => change({ name })} />
          <LookButtons look={look} onChange={(next) => change({ look: next })} onPicture={(file) => void own(file)} />
        </div>
        {look.kind === 'figure' && <FigureChoices look={look} onChange={(next) => change({ look: next })} />}
      </Card>

      <Card title="How it talks">
        <div role="radiogroup" aria-label="How it talks" className="gv-dest-stack">
          {ASSISTANT_MANNERS.map((manner) => (
            <label key={manner} className="gv-choice-row">
              <input type="radio" name="assistant-manner" checked={settings.manner === manner} onChange={() => change({ manner })} />
              <span>{MANNER_WORDS[manner].name}<small>{MANNER_WORDS[manner].example}</small></span>
            </label>
          ))}
        </div>
        <OwnWords
          name="character"
          label={ASSISTANT_WORDS.character}
          example={ASSISTANT_WORDS.characterExample}
          saved={settings.character}
          rows={3}
          onSave={(character) => change({ character })}
        />
      </Card>

      <Card title={ASSISTANT_WORDS.instructions}>
        <OwnWords
          name="instructions"
          label={ASSISTANT_WORDS.aboutInstructions}
          example={ASSISTANT_WORDS.instructionsExample}
          saved={settings.instructions}
          rows={5}
          onSave={(instructions) => change({ instructions })}
        />
      </Card>

      {isOn(MACHINE_PAGE_MODULES.voice) && (
        <>
          <Voice client={client} isConnected={isConnected} onNotify={onNotify} voice={settings.voice} onChoose={(voice) => change({ voice })} />
          <InCalls client={client} isConnected={isConnected} chat={state.chat?.sessionId} chosen={settings.answering ?? {}} onChange={(answering) => change({ answering })} />
        </>
      )}

      <Card title="What it does by itself">
        <div className="gv-setting-row">
          <span>{ASSISTANT_WORDS.works}<small>{ASSISTANT_WORDS.aboutWorks}</small></span>
          <Switch label={ASSISTANT_WORDS.works} isOn={!settings.isPaused} onChange={(isOn) => change({ isPaused: !isOn })} />
        </div>
        <Briefing time={settings.briefingTime} title={ASSISTANT_WORDS.briefing} onChange={(briefingTime) => change({ briefingTime })} />
        <button type="button" className="gv-btn" disabled={isAsking} onClick={() => void briefNow()}>{ASSISTANT_WORDS.briefNow}</button>
      </Card>

      <Card title="What it looks at">
        <LooksAt {...page} chosen={settings.looksAt} onChange={(looksAt) => change({ looksAt })} />
      </Card>

      {isOn(PLACES_MODULES.channels) && <Card title="Channels" about={channels && 'What it writes by itself comes to your phone, and here as well:'}>
        {channels
          ? <ChannelChoices channels={channels} chosen={settings.channels} onChange={(next) => change({ channels: next })} />
          : (
            <div className="gv-setting-row">
              <span>No channel is set up<small>Such as Telegram, Slack or Discord. What you write there comes into its chat.</small></span>
              <button type="button" className="gv-btn" onClick={go(here.openChannels)}>Channels</button>
            </div>
          )}
      </Card>}

      <MainMachine client={client} isConnected={isConnected} chosen={settings.mainMachine} onChange={(mainMachine) => change({ mainMachine })} />

      {isOn(LIBRARY_MODULES.memory) && (
        <div className="gv-card">
          <div className="gv-setting-row">
            <span><strong>{ASSISTANT_WORDS.memory}</strong><small>{ASSISTANT_WORDS.aboutMemory}</small></span>
            <button type="button" className="gv-btn" onClick={go(here.openMemory)}>Open Memory</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The section of the settings. Before it is set up, the way to do that. */
export function AssistantSettings({ onClose, ...page }: CustomizeProps) {
  const here = useAssistant();
  if (!here?.state) return <AssistantAway here={here} client={page.client} onNotify={page.onNotify} onLeave={onClose} />;
  if (here.state.chat) return <Customize {...page} here={here} state={here.state} onClose={onClose} />;
  return <NotSetUp onSetUp={() => { onClose(); here.openList(); }} />;
}
