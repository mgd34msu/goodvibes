/** The page of the assistant: setting it up in one go, and its list once that is done. Its chat is a chat like any other. */
import { useState } from 'react';
import { ASSISTANT_WORDS, startAssistant } from '@goodvibes/client-runtime';
import type { AssistantState } from '@goodvibes/contracts';
import { ASSISTANT_NAME, BRIEFING_TIME, MAX_ASSISTANT_NAME } from '@goodvibes/contracts/assistant-calls';
import { callOf } from '../lib/asking-in-turn.ts';
import { useAssistant, type AssistantHere } from '../lib/assistant-here.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { useClientCalls } from '../lib/use-client-calls.ts';
import { AssistantFace } from './AssistantFace.tsx';
import { AssistantItems } from './AssistantItems.tsx';
import { AssistantAway, BriefingTime, ChannelChoices, LookButtons, LooksAt, useChannels, type AssistantPart } from './AssistantParts.tsx';
import { Field } from './FormField.tsx';
import { Switch } from './ProgramAccountForm.tsx';

function Setup({ here, state, onStarted, ...page }: AssistantPart & {
  readonly here: AssistantHere;
  readonly state: AssistantState;
  readonly onStarted: (sessionId: string) => void;
}) {
  const { client, isConnected, onNotify } = page;
  const [chosen, setChosen] = usePlaceState('typed.assistant.setup', () => {
    const { name, look, briefingTime, looksAt, channels } = state.settings;
    return { name: name === ASSISTANT_NAME ? '' : name, look, briefingTime, looksAt, channels };
  });
  const [isStarting, setStarting] = useState(false);
  const channels = useChannels(client, isConnected);
  const { run } = useClientCalls(client, onNotify);
  const change = (part: Partial<typeof chosen>): void => setChosen((now) => ({ ...now, ...part }));
  const start = async (): Promise<void> => {
    setStarting(true);
    await run((c) => startAssistant(callOf(c), { ...chosen, name: chosen.name.trim() || ASSISTANT_NAME }), (now) => {
      here.put(now);
      if (now.chat) onStarted(now.chat.sessionId);
    });
    setStarting(false);
  };
  const isBriefed = chosen.briefingTime !== null;
  return (
    // No form of its own: what connects an account is one, and Enter there must not start it
    <div className="gv-assistant-setup gv-dest-stack" style={{ gap: 20 }}>
      <div className="gv-assistant-look">
        <AssistantFace look={chosen.look} picture={here.picture} size={96} />
        <div className="gv-dest-stack">
          <Field label="Name">
            <input
              className="gv-input"
              placeholder={ASSISTANT_NAME}
              maxLength={MAX_ASSISTANT_NAME}
              autoComplete="off"
              value={chosen.name}
              onChange={(event) => change({ name: event.target.value })}
            />
          </Field>
          <LookButtons look={chosen.look} onChange={(look) => change({ look })} />
        </div>
      </div>
      <div className="gv-muted">
        One lasting chat with an agent that also works between your messages. It keeps an eye on what you choose here and writes to you when something matters.
        How it looks, talks and sounds can be changed at any time.
      </div>
      <div className="gv-card">
        <strong>What it looks at</strong>
        <LooksAt {...page} chosen={chosen.looksAt} onChange={(looksAt) => change({ looksAt })} />
      </div>
      <div className="gv-card">
        <div className="gv-setting-row">
          <span><strong>{ASSISTANT_WORDS.briefing}</strong><small>{ASSISTANT_WORDS.aboutBriefing}</small></span>
          <span className="gv-row">
            {chosen.briefingTime !== null && <BriefingTime time={chosen.briefingTime} onChange={(briefingTime) => change({ briefingTime })} />}
            <Switch label={ASSISTANT_WORDS.briefing} isOn={isBriefed} onChange={(isOn) => change({ briefingTime: isOn ? BRIEFING_TIME : null })} />
          </span>
        </div>
      </div>
      {channels && (
        <div className="gv-card">
          <div>
            <strong>Channels</strong>
            <div className="gv-muted" style={{ fontSize: 12 }}>What it writes by itself comes to your phone, and here as well:</div>
          </div>
          <ChannelChoices channels={channels} chosen={chosen.channels} onChange={(next) => change({ channels: next })} />
        </div>
      )}
      <button type="button" className="gv-btn gv-btn-primary" style={{ alignSelf: 'flex-start' }} disabled={!client || isStarting} onClick={() => void start()}>
        {isStarting ? 'Starting…' : 'Start'}
      </button>
    </div>
  );
}

export function AssistantPage({ onStarted, ...page }: AssistantPart & { readonly onStarted: (sessionId: string) => void }) {
  const here = useAssistant();
  return (
    <div className="gv-dest-root">
      {!here?.state ? <AssistantAway here={here} client={page.client} onNotify={page.onNotify} />
        : here.state.chat
          ? <AssistantItems here={here} client={page.client} isConnected={page.isConnected} onNotify={page.onNotify} />
          : <Setup {...page} here={here} state={here.state} onStarted={onStarted} />}
    </div>
  );
}
