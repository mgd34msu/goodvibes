import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Radio } from 'lucide-react';
import { typedSecret } from '@goodvibes/contracts';
import {
  parseRelayPairingPayload,
  redeemPairingCodeOverRelay,
  WHICH_TOKEN_LASTS,
  type ParsedRelayPairingPayload,
} from '@goodvibes/client-runtime';
import { partIfThere } from '../lib/lazy-part.ts';
import { savePushDeviceId } from '../lib/push-client.ts';
import { relayScope } from '../lib/push-scope.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { AS_TYPED } from './FormField.tsx';
import { SecretInput } from './SecretInput.tsx';

/** Called ahead: it is needed most when the computer the page came from can't be reached. */
export const loadSignIn = partIfThere(() => import('../lib/relay-code-sign-in.ts'));
const lookFor = async (relayCode: string) => (relayCode.trim() ? (await loadSignIn())?.signInOfRelayCode(relayCode) : undefined);

export type RelayAuthMode = 'pair' | 'token';

export function resolveInitialRelayAuthMode(input: {
  readonly pairCode: string;
  readonly token: string;
}): RelayAuthMode {
  if (input.pairCode.trim()) return 'pair';
  if (input.token.trim()) return 'token';
  return 'pair';
}

export interface RelayPairFormProps {
  readonly relayPayload: string;
  readonly onChangeRelayPayload: (value: string) => void;
  /** Reads the relay code from its picture. */
  readonly scan: ReactNode;
  readonly pairCode: string;
  readonly onChangePairCode: (value: string) => void;
  readonly deviceName: string;
  readonly onChangeDeviceName: (value: string) => void;
  readonly token: string;
  readonly onChangeToken: (value: string) => void;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onStatus: (status: string) => void;
  readonly onConnectRelay: (relay: ParsedRelayPairingPayload, token: string) => void;
  /** Optional injection point for tests (defaults to `redeemPairingCodeOverRelay`). */
  readonly redeemOverRelay?: typeof redeemPairingCodeOverRelay | undefined;
  /** Optional parent attempt guard returning `isCurrent()` to drop stale async completions. */
  readonly beginAttempt?: (() => () => boolean) | undefined;
}

/**
 * Connects over a relay: as what this browser is paired already, with a pairing code, which pairs this device and gives it a
 * token of its own, or with a token that is entered.
 */
export function RelayPairForm(props: RelayPairFormProps) {
  const [authMode, setAuthMode] = useState<RelayAuthMode>(() =>
    resolveInitialRelayAuthMode({ pairCode: props.pairCode, token: props.token }),
  );
  const [found, setFound] = useState<Awaited<ReturnType<typeof lookFor>>>();
  const { relayPayload } = props;
  useEffect(() => {
    let isOver = false;
    void lookFor(relayPayload).then((now) => { if (!isOver) setFound(now); });
    return () => { isOver = true; };
  }, [relayPayload]);
  const isPaired = authMode === 'pair' && found?.signIn !== undefined;
  const mountedRef = useRef(true);
  const localAttemptGenRef = useRef(0);
  const prevPairCodeRef = useRef(props.pairCode);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      localAttemptGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const prev = prevPairCodeRef.current;
    prevPairCodeRef.current = props.pairCode;
    if (!prev.trim() && props.pairCode.trim()) {
      setAuthMode('pair');
    }
  }, [props.pairCode]);

  const startAttempt = (): (() => boolean) => {
    const localGen = ++localAttemptGenRef.current;
    const parentIsCurrent = props.beginAttempt?.();
    return () =>
      mountedRef.current
      && localAttemptGenRef.current === localGen
      && (parentIsCurrent ? parentIsCurrent() : true);
  };

  const handleSubmit = async (): Promise<void> => {
    if (props.busy) return;
    const raw = props.relayPayload.trim();
    if (!raw) {
      props.onStatus('The relay code is missing. The other computer shows it in Places, under Remote Access.');
      return;
    }

    if (isPaired) {
      const isCurrent = startAttempt();
      // It is gone again when the computer has refused it meanwhile
      const now = await lookFor(raw);
      if (!isCurrent()) return;
      setFound(now);
      if (!now?.signIn) return;
      const { relay, token, deviceId } = now.signIn;
      if (deviceId) savePushDeviceId(deviceId, relayScope(relay));
      props.onStatus('Connecting over the relay…');
      props.onConnectRelay(relay, token);
      return;
    }
    if (authMode === 'pair') {
      const cleanCode = props.pairCode.trim();
      if (!cleanCode) {
        props.onStatus('The pairing code is missing. The other computer shows it with the relay code.');
        return;
      }
      const isCurrent = startAttempt();
      props.onBusyChange(true);
      props.onStatus('Pairing this device over the relay…');
      try {
        const redeemFn = props.redeemOverRelay ?? redeemPairingCodeOverRelay;
        const redeemed = await redeemFn({
          pairing: raw,
          pairCode: cleanCode,
          deviceName: props.deviceName.trim() || 'Browser',
        });
        if (!isCurrent()) return;
        if (redeemed.deviceId.trim()) {
          savePushDeviceId(redeemed.deviceId.trim(), relayScope(redeemed.pairing));
        }
        props.onChangePairCode('');
        props.onStatus('This device is paired. Connecting over the relay…');
        props.onConnectRelay(redeemed.pairing, redeemed.token);
      } catch (err) {
        if (isCurrent()) {
          props.onStatus(`This device is not paired: ${errMsg(err)}`);
        }
      } finally {
        if (isCurrent()) {
          props.onBusyChange(false);
        }
      }
      return;
    }

    const token = typedSecret(props.token);
    if (!token) {
      props.onStatus('The access token is missing.');
      return;
    }
    const isCurrent = startAttempt();
    props.onBusyChange(true);
    try {
      const parsed = await parseRelayPairingPayload(raw);
      if (!isCurrent()) return;
      props.onStatus(`Connecting over the relay ${parsed.relayUrl}…`);
      props.onConnectRelay(parsed, token);
    } catch (err) {
      if (isCurrent()) {
        props.onStatus(errMsg(err));
      }
    } finally {
      if (isCurrent()) {
        props.onBusyChange(false);
      }
    }
  };

  const hint = authMode === 'token' ? WHICH_TOKEN_LASTS : found?.said;
  const canSubmit = Boolean(props.relayPayload.trim())
    && (isPaired || Boolean((authMode === 'pair' ? props.pairCode : props.token).trim()))
    && !props.busy;

  return (
    <>
      <input
        {...AS_TYPED}
        className="gv-input gv-mono"
        style={{ width: 220 }}
        aria-label="Relay code"
        placeholder="Relay code: gvrelay1.…"
        value={props.relayPayload}
        onChange={(e) => props.onChangeRelayPayload(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void handleSubmit();
        }}
      />
      {props.scan}
      <div className="gv-segmented" role="group" aria-label="What this device signs in with">
        <button
          type="button"
          className={`gv-segmented-btn ${authMode === 'pair' ? 'active' : ''}`}
          aria-pressed={authMode === 'pair'}
          data-testid="relay-auth-pair"
          onClick={() => setAuthMode('pair')}
        >
          Pairing Code
        </button>
        <button
          type="button"
          className={`gv-segmented-btn ${authMode === 'token' ? 'active' : ''}`}
          aria-pressed={authMode === 'token'}
          data-testid="relay-auth-token"
          onClick={() => setAuthMode('token')}
        >
          Access Token
        </button>
      </div>
      {isPaired ? null : authMode === 'pair' ? (
        <>
          <input
            className="gv-input gv-mono"
            style={{ width: 130 }}
            aria-label="Pairing code"
            placeholder="Pairing code"
            value={props.pairCode}
            onChange={(e) => props.onChangePairCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSubmit();
            }}
          />
          <input
            className="gv-input"
            style={{ width: 160 }}
            aria-label="Name of this device"
            placeholder="Name of this device"
            value={props.deviceName}
            onChange={(e) => props.onChangeDeviceName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSubmit();
            }}
          />
        </>
      ) : (
        <SecretInput
          className="gv-input"
          style={{ width: 140 }}
          aria-label="Access token"
          placeholder="Access token"
          value={props.token}
          onText={props.onChangeToken}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleSubmit();
          }}
        />
      )}
      <button
        type="button"
        className="gv-btn gv-btn-accent"
        data-testid="relay-connect-submit"
        disabled={!canSubmit}
        onClick={() => void handleSubmit()}
      >
        <Radio size={13} /> {authMode === 'pair' && !isPaired ? 'Pair and Connect' : 'Connect'}
      </button>
      {hint && <div className="gv-muted" style={{ flexBasis: '100%', fontSize: 11 }}>{hint}</div>}
    </>
  );
}
