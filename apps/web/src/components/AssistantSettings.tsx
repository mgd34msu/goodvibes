/** Customize: all that the user can make of the assistant, in one place. */
import { useState, type ReactNode } from 'react';
import {
  askForBriefing, ASSISTANT_WORDS, assistantVoiceLine, MANNER_WORDS, readMachineGroup, setAssistantPicture, type MachineGroup,
} from '@goodvibes/client-runtime';
import { VOICE_CHOICE_WORDS } from '@goodvibes/client-runtime/speech-voices';
import type { AssistantState } from '@goodvibes/contracts';
import { ASSISTANT_MANNERS, BRIEFING_TIME, MAX_ASSISTANT_NAME } from '@goodvibes/contracts/assistant-calls';
import { callOf } from '../lib/asking-in-turn.ts';
import { useAssistant, type AssistantHere } from '../lib/assistant-here.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { useReadingByItself, useReadings } from '../lib/readings.ts';
import { squarePicture } from '../lib/square-picture.ts';
import { useClientCalls } from '../lib/use-client-calls.ts';
import { AssistantFace } from './AssistantFace.tsx';
import { AssistantAway, BriefingTime, ChannelChoices, FigureChoices, LookButtons, LooksAt, useChannels, type AssistantPart } from './AssistantParts.tsx';
import { Field } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';
import { VoiceChooser } from './VoiceChooser.tsx';

/** Text of the user's own, which is there only once it is saved. What is typed stays while something else is open. */
function OwnWords({ name, label, help, example, saved, rows, onSave }: {
  readonly name: string;
  readonly label: string;
  readonly help?: string | undefined;
  readonly example: string;
  readonly saved: string;
  readonly rows: number;
  readonly onSave: (text: string) => void;
}) {
  const [typed, setTyped] = usePlaceState<string | undefined>(`typed.assistant.${name}`, undefined);
  const text = typed ?? saved;
  return (
    <>
      <Field label={label} help={help}>
        <textarea
          className="gv-input"
          rows={rows}
          placeholder={example}
          value={text}
          onChange={(event) => setTyped(event.target.value)}
        />
      </Field>
      <button
        type="button"
        className="gv-btn"
        disabled={text.trim() === saved.trim()}
        onClick={() => {
          onSave(text.trim());
          setTyped(undefined);
        }}
      >
        Save
      </button>
    </>
  );
}

function NameField({ saved, onSave }: { readonly saved: string; readonly onSave: (name: string) => void }) {
  const [typed, setTyped] = usePlaceState<string | undefined>('typed.assistant.name', undefined);
  const name = (typed ?? saved).trim();
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (name && name !== saved) onSave(name);
        setTyped(undefined);
      }}
    >
      <Field label="Name">
        <span className="gv-row">
          <input className="gv-input" style={{ flex: 1 }} maxLength={MAX_ASSISTANT_NAME} value={typed ?? saved} onChange={(event) => setTyped(event.target.value)} />
          <button type="submit" className="gv-btn" disabled={!name || name === saved}>Save</button>
        </span>
      </Field>
    </form>
  );
}

function Card({ title, about, children }: { readonly title: string; readonly about?: string; readonly children: ReactNode }) {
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
  const isBriefed = settings.briefingTime !== null;
  return (
    <div className="gv-dest-stack">
      <Card title="Name and look">
        <div className="gv-assistant-look">
          <AssistantFace look={look} picture={picture} size={96} />
          <div className="gv-dest-stack">
            <NameField saved={settings.name} onSave={(name) => change({ name })} />
            <LookButtons look={look} onChange={(next) => change({ look: next })} onPicture={(file) => void own(file)} />
          </div>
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

      <Voice client={client} isConnected={isConnected} onNotify={onNotify} voice={settings.voice} onChoose={(voice) => change({ voice })} />

      <Card title="What it does by itself">
        <div className="gv-setting-row">
          <span>{ASSISTANT_WORDS.works}<small>{ASSISTANT_WORDS.aboutWorks}</small></span>
          <Switch label={ASSISTANT_WORDS.works} isOn={!settings.isPaused} onChange={(isOn) => change({ isPaused: !isOn })} />
        </div>
        <div className="gv-setting-row">
          <span>{ASSISTANT_WORDS.briefing}<small>{ASSISTANT_WORDS.aboutBriefing}</small></span>
          <span className="gv-row">
            {isBriefed && <BriefingTime time={settings.briefingTime ?? BRIEFING_TIME} onChange={(briefingTime) => change({ briefingTime })} />}
            <Switch label={ASSISTANT_WORDS.briefing} isOn={isBriefed} onChange={(isOn) => change({ briefingTime: isOn ? BRIEFING_TIME : null })} />
          </span>
        </div>
        <button type="button" className="gv-btn" disabled={isAsking} onClick={() => void briefNow()}>{ASSISTANT_WORDS.briefNow}</button>
      </Card>

      <Card title="What it looks at">
        <LooksAt {...page} chosen={settings.looksAt} onChange={(looksAt) => change({ looksAt })} />
      </Card>

      <Card title="Channels" about="What it writes by itself comes to your phone, and here as well:">
        {channels
          ? <ChannelChoices channels={channels} chosen={settings.channels} onChange={(next) => change({ channels: next })} />
          : (
            <div className="gv-setting-row">
              <span>No channel is set up<small>Such as Telegram, Slack or Matrix. What you write there comes into its chat.</small></span>
              <button type="button" className="gv-btn" onClick={go(here.openChannels)}>Channels</button>
            </div>
          )}
      </Card>

      <MainMachine client={client} isConnected={isConnected} chosen={settings.mainMachine} onChange={(mainMachine) => change({ mainMachine })} />

      <div className="gv-card">
        <div className="gv-setting-row">
          <span><strong>{ASSISTANT_WORDS.memory}</strong><small>{ASSISTANT_WORDS.aboutMemory}</small></span>
          <button type="button" className="gv-btn" onClick={go(here.openMemory)}>Open Memory</button>
        </div>
      </div>
    </div>
  );
}

/** The section of the settings. Before it is set up, the way to do that. */
export function AssistantSettings({ onClose, ...page }: CustomizeProps) {
  const here = useAssistant();
  if (!here?.state) return <AssistantAway here={here} client={page.client} onNotify={page.onNotify} />;
  if (here.state.chat) return <Customize {...page} here={here} state={here.state} onClose={onClose} />;
  return (
    <div className="gv-card">
      <div className="gv-setting-row">
        <span>
          The assistant isn’t set up yet
          <small>One lasting chat with an agent that also works between your messages: it keeps an eye on your mail, your calendar and your checks, and writes to you when something matters.</small>
        </span>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          onClick={() => {
            onClose();
            here.openList();
          }}
        >
          Set It Up
        </button>
      </div>
    </div>
  );
}
