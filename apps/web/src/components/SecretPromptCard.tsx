import { useEffect, useRef, useState } from 'react';
import { KeyRound, ShieldAlert } from 'lucide-react';
import { askerElsewhere, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { OneUseSecretPromptRecord } from '@goodvibes/contracts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { keepSecretDraft, secretDraftOf, type SecretDraft } from '../lib/secret-drafts.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';
import { SecretInput } from './SecretInput.tsx';

export interface SecretPromptCardProps {
  readonly prompt: OneUseSecretPromptRecord;
  readonly client: GoodVibesClient | null;
  /** The computer the asking agent runs on. */
  readonly hostId?: string | undefined;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
  readonly onResolved?: ((status: 'submitted' | 'cancelled') => void) | undefined;
}

/**
 * The agent's request for a secret, in its chat; render it with the prompt's id as its key.
 * - Keeps the typed secret in memory only (NEVER writes to localStorage, sessionStorage, URL, or DOM attributes).
 * - Optional "Save to Vault" checkbox passes explicit `'daemon-needed'` scope literal.
 */
export function SecretPromptCard(props: SecretPromptCardProps) {
  const { prompt, client, hostId = 'default', onNotify, onResolved } = props;
  const { callWithStepUp, pendingPrompt, handleVerified, handleCancel: handleStepUpCancel } = useStepUpRpc(client);
  const [draft, setDraft] = useState(() => secretDraftOf(prompt.id));
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const { value, saveToVault, vaultKey } = draft;

  const change = (part: Partial<SecretDraft>): void => {
    const next = { ...secretDraftOf(prompt.id), ...part };
    setDraft(next);
    keepSecretDraft(hostId, prompt.id, next);
  };

  // When the request ends elsewhere halfway through the secret, the rest of it must not land in the message.
  const field = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const input = field.current;
    return () => { if (input && input === document.activeElement) input.blur(); };
  }, []);

  /** The field is empty while the call runs; what it held comes back when the call fails. */
  const answer = async (method: string, params: Record<string, unknown>, done: () => void): Promise<void> => {
    setSubmitting(true);
    setErrorText(null);
    change({ value: '' });
    try {
      await callWithStepUp(method, { promptId: prompt.id, ...params });
      done();
    } catch (err) {
      change({ value });
      if (isStepUpCancelledError(err)) {
        setErrorText('Passkey verification was cancelled. Nothing was sent.');
      } else {
        const msg = errMsg(err);
        setErrorText(msg);
        onNotify?.(msg, 'error');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = (): Promise<void> => answer('secretPrompt.cancel', {}, () => {
    onNotify?.(`Declined to give the secret "${prompt.label}"`, 'info');
    onResolved?.('cancelled');
  });

  const handleSubmit = async (): Promise<void> => {
    if (!client || submitting || !value) return;
    if (saveToVault && !vaultKey.trim()) {
      setErrorText('Enter the name it is kept under.');
      return;
    }
    await answer('secretPrompt.submit', {
      value,
      ...(saveToVault ? { saveToVaultKey: vaultKey.trim(), saveToVaultScope: 'daemon-needed' as const } : {}),
    }, () => {
      onNotify?.(`Sent the secret "${prompt.label}"`, 'success');
      onResolved?.('submitted');
    });
  };

  return (
    <div className="gv-approval-card" role="alert" data-testid="secret-prompt">
      <div className="gv-approval-head">
        <strong className="gv-row" style={{ gap: 6 }}>
          <KeyRound size={15} /> The agent asks for a secret: {prompt.label}
        </strong>
      </div>
      {prompt.elsewhere && <div className="gv-muted" style={{ fontSize: 12 }}>Asked by {askerElsewhere(prompt)}</div>}
      {prompt.description && <div>{prompt.description}</div>}
      <div className="gv-muted" style={{ fontSize: 12 }}>
        <ShieldAlert size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
        The agent gets it as you type it, and it stands in the conversation from then on. It is hidden only in logs.
      </div>
      <SecretInput
        ref={field}
        className="gv-input"
        style={{ width: '100%' }}
        aria-label={`Secret value for ${prompt.label}`}
        autoComplete="off"
        spellCheck={false}
        placeholder="Type or paste it here"
        value={value}
        disabled={submitting}
        onText={(text) => change({ value: text })}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && value) {
            e.preventDefault();
            void handleSubmit();
          }
        }}
      />
      <label className="gv-row" style={{ gap: 6, fontSize: 12 }}>
        <input
          type="checkbox"
          checked={saveToVault}
          disabled={submitting}
          onChange={(e) => change({ saveToVault: e.target.checked })}
        />
        <span>Also keep it, encrypted, under Places, Keys and Passwords</span>
      </label>
      {saveToVault && (
        <input
          type="text"
          className="gv-input gv-mono"
          style={{ width: '100%' }}
          aria-label="Name it is kept under"
          autoComplete="off"
          placeholder="Name, such as mcp.my_server.token"
          value={vaultKey}
          disabled={submitting}
          onChange={(e) => change({ vaultKey: e.target.value })}
        />
      )}
      {errorText && (
        <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
          {errorText}
        </div>
      )}
      <div className="gv-row-wrap">
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={!client || submitting || !value}
          onClick={() => void handleSubmit()}
        >
          {submitting ? 'Sending…' : 'Send'}
        </button>
        <button type="button" className="gv-btn gv-btn-danger" disabled={submitting} onClick={() => void handleCancel()}>
          Decline
        </button>
      </div>
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleStepUpCancel}
        onVerified={handleVerified}
      />
    </div>
  );
}
