/** Calls the assistant, at the top of its chat and its list. */
import { Phone, PhoneOff } from 'lucide-react';
import type { AssistantHere } from '../lib/assistant-state.ts';
import { useCallNow } from '../lib/voice/call-state.ts';

export function AssistantCall({ here: { state, name, call } }: { readonly here: AssistantHere }) {
  const now = useCallNow();
  const onIt = now && now.sessionId === state?.chat?.sessionId && now.phase !== 'over' ? now : undefined;
  return (
    <button
      type="button"
      className={`gv-icon-btn ${onIt ? 'active' : ''}`}
      title={onIt ? 'End the call' : `Call ${name}`}
      aria-label={onIt ? `End the call with ${name}` : `Call ${name}`}
      onClick={onIt ? onIt.end : call}
    >
      {onIt ? <PhoneOff size={16} /> : <Phone size={16} />}
    </button>
  );
}
