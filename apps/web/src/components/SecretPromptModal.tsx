import { useEffect, useRef, useState } from 'react';
import { KeyRound, ShieldAlert, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { OneUseSecretPromptRecord } from '@goodvibes/contracts';
import { isEditableKeyTarget } from '../lib/keyboard-shortcut-guards.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStepUpRpc } from '../lib/use-step-up-rpc.ts';
import { StepUpVerificationModal } from './Overlays.tsx';

export interface SecretPromptModalProps {
  readonly prompt: OneUseSecretPromptRecord;
  readonly client: GoodVibesClient | null;
  readonly onNotify?: ((msg: string, tone?: 'info' | 'success' | 'error') => void) | undefined;
  readonly onResolved?: ((status: 'submitted' | 'cancelled') => void) | undefined;
}

const isTyping = (dialog?: HTMLElement | null): boolean =>
  typeof document !== 'undefined' && isEditableKeyTarget(document.activeElement) && !dialog?.contains(document.activeElement);

/**
 * Masked modal for one-use `secret_prompt.requested` events. While the person is typing somewhere it waits
 * as a line with a button, so that it doesn't take their keys; render it with the prompt's id as its key.
 * - Strictly keeps entered secret text in ephemeral React component state only
 *   (NEVER writes to localStorage, sessionStorage, URL, or DOM attributes).
 * - Optional "Save to Vault" checkbox passes explicit `'daemon-needed'` scope literal.
 */
export function SecretPromptModal(props: SecretPromptModalProps) {
  const { prompt, client, onNotify, onResolved } = props;
  const {
    callWithStepUp,
    pendingPrompt,
    handleVerified,
    handleCancel: handleStepUpCancel,
    cancelAll,
  } = useStepUpRpc(client);
  const [secretValue, setSecretValue] = useState('');
  const [saveToVault, setSaveToVault] = useState(false);
  const [vaultKey, setVaultKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [open, setOpen] = useState(() => !isTyping());

  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const typedIn = useRef<HTMLElement | null>(null);
  const isEntering = useRef(false);
  isEntering.current = open && !submitting && secretValue !== '';

  // The prompt before this one gives the focus back to the message only after this one was drawn.
  useEffect(() => {
    if (!isTyping(dialogRef.current)) return;
    typedIn.current = document.activeElement as HTMLElement;
    setOpen(false);
  }, []);

  // Clear in-memory value whenever prompt identity changes or modal unmounts
  useEffect(() => {
    setSecretValue('');
    setSaveToVault(false);
    setVaultKey('');
    setErrorText(null);
    return () => {
      setSecretValue('');
      cancelAll('Secret prompt closed before passkey step-up completed.');
    };
  }, [prompt.id, cancelAll]);

  const handleCancel = async (): Promise<void> => {
    if (submitting) return;
    setSubmitting(true);
    setSecretValue('');
    setErrorText(null);
    try {
      if (client) {
        await callWithStepUp('secretPrompt.cancel', {
          promptId: prompt.id,
        });
      }
      onNotify?.(`Cancelled secret prompt "${prompt.label}"`, 'info');
      onResolved?.('cancelled');
    } catch (err) {
      if (!isStepUpCancelledError(err)) {
        const msg = errMsg(err);
        setErrorText(msg);
        onNotify?.(msg, 'error');
      }
    } finally {
      setSubmitting(false);
    }
  };

  useModalFocusTrap({
    open,
    backdropRef,
    dialogRef,
    portalTarget,
    layer: 'confirm',
    onEscape: () => {
      void handleCancel();
    },
  });

  // When the prompt ends elsewhere halfway through the secret, the rest of it must not land in the message.
  useEffect(() => () => {
    if (isEntering.current) (document.activeElement as HTMLElement | null)?.blur?.();
  }, []);

  const handleSubmit = async (): Promise<void> => {
    if (!client || submitting || !secretValue) return;
    if (saveToVault && !vaultKey.trim()) {
      setErrorText('Enter a vault key name when "Save to Vault" is enabled.');
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    const valueToSend = secretValue;
    // Immediately clear local state before awaiting network round-trip;
    // valueToSend remains strictly in closure memory for step-up retry if prompted.
    setSecretValue('');
    try {
      await callWithStepUp('secretPrompt.submit', {
        promptId: prompt.id,
        value: valueToSend,
        ...(saveToVault
          ? {
              saveToVaultKey: vaultKey.trim(),
              saveToVaultScope: 'daemon-needed' as const,
            }
          : {}),
      });
      onNotify?.(`Submitted one-use secret for "${prompt.label}"`, 'success');
      onResolved?.('submitted');
    } catch (err) {
      if (isStepUpCancelledError(err)) {
        setErrorText('Passkey verification was cancelled. Re-enter the secret to try again.');
      } else {
        const msg = errMsg(err);
        setErrorText(msg);
        onNotify?.(msg, 'error');
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) {
    return (
      <div
        className="gv-banner"
        role="status"
        data-testid="secret-prompt-waiting"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 12px', fontSize: 12, flexWrap: 'wrap' }}
      >
        <span>
          <KeyRound size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
          <strong>The agent asks for a secret: {prompt.label}</strong>{' '}
          {prompt.description}
        </span>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          onClick={() => {
            // So that the focus goes back to the message afterwards.
            if (typedIn.current?.isConnected) typedIn.current.focus();
            setOpen(true);
          }}
        >
          Type it
        </button>
      </div>
    );
  }

  return (
    <>
      {renderInModalPortal(
        <div
          ref={backdropRef}
          className="gv-modal-backdrop"
          data-testid="secret-prompt-modal"
          role="presentation"
        >
      <div
        ref={dialogRef}
        className="gv-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="gv-secret-prompt-title"
        style={{ maxWidth: 460 }}
      >
        <div className="gv-modal-header">
          <strong id="gv-secret-prompt-title" className="gv-row" style={{ gap: 6 }}>
            <KeyRound size={15} /> One-Use Secret Required
          </strong>
          <button
            type="button"
            className="gv-icon-btn"
            aria-label="Cancel secret prompt"
            disabled={submitting}
            onClick={() => void handleCancel()}
          >
            <X size={15} />
          </button>
        </div>

        <div className="gv-modal-body gv-dest-stack" style={{ gap: 10 }}>
          <div>
            <div style={{ fontWeight: 600 }}>{prompt.label}</div>
            {prompt.description && (
              <div className="gv-muted" style={{ fontSize: 12, marginTop: 4 }}>{prompt.description}</div>
            )}
          </div>

          <div className="gv-row-wrap" style={{ gap: 6, fontSize: 11 }}>
            <span className="gv-pill">session: {prompt.sessionId}</span>
            {prompt.allowedToolName && <span className="gv-pill">tool: {prompt.allowedToolName}</span>}
            {prompt.allowedHost && <span className="gv-pill">host: {prompt.allowedHost}</span>}
          </div>

          <div className="gv-muted" style={{ fontSize: 11 }}>
            <ShieldAlert size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            The agent never sees it. It is filled in once, when the agent uses it with a tool, and isn&apos;t kept in the conversation or in this browser.
          </div>

          <label className="gv-dest-stack" style={{ gap: 4, fontSize: 12 }}>
            <span>Secret Value</span>
            <input
              type="password"
              className="gv-input"
              data-modal-initial-focus
              aria-label={`Secret value for ${prompt.label}`}
              autoComplete="off"
              spellCheck={false}
              placeholder="Enter secret value..."
              value={secretValue}
              disabled={submitting}
              onChange={(e) => setSecretValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && secretValue && !submitting) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
          </label>

          <label className="gv-row" style={{ gap: 6, fontSize: 12 }}>
            <input
              type="checkbox"
              checked={saveToVault}
              disabled={submitting}
              onChange={(e) => setSaveToVault(e.target.checked)}
            />
            <span>Save to Vault (scope: <code>daemon-needed</code>)</span>
          </label>

          {saveToVault && (
            <input
              type="text"
              className="gv-input gv-mono"
              aria-label="Vault key name"
              autoComplete="off"
              placeholder="Vault key (e.g. mcp.my_server.token)"
              value={vaultKey}
              disabled={submitting}
              onChange={(e) => setVaultKey(e.target.value)}
            />
          )}

          {errorText && (
            <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
              {errorText}
            </div>
          )}
        </div>

        <div className="gv-modal-footer gv-row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="gv-btn"
            disabled={submitting}
            onClick={() => void handleCancel()}
          >
            Cancel
          </button>
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={!client || submitting || !secretValue}
            onClick={() => void handleSubmit()}
          >
            {submitting ? 'Submitting…' : 'Submit Once'}
          </button>
        </div>
      </div>
    </div>,
        portalTarget,
      )}
      <StepUpVerificationModal
        open={pendingPrompt !== null}
        prompt={pendingPrompt}
        client={client}
        onCancel={handleStepUpCancel}
        onVerified={handleVerified}
      />
    </>
  );
}
