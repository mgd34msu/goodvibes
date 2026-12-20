import { useEffect, useRef, useState } from 'react';
import { Radio } from 'lucide-react';
import {
  parseRelayPairingPayload,
  redeemPairingCodeOverRelay,
  type ParsedRelayPairingPayload,
} from '@goodvibes/client-runtime';
import { savePushDeviceId } from '../lib/push-client.ts';
import { errMsg } from '../lib/rpc-helpers.ts';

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
 * Cold-device and existing-token E2EE Relay connection form rendered inside `ConnectionGate`.
 * Supports either:
 * - **Pair Code (cold-pair)**: redeems a one-time pairing code over the `gvrelay1.*` tunnel
 *   via `redeemPairingCodeOverRelay(...)` and connects immediately with the minted device token.
 * - **Bearer Token**: parses `gvrelay1.*` and connects directly with an existing device/owner token.
 */
export function RelayPairForm(props: RelayPairFormProps) {
  const [authMode, setAuthMode] = useState<RelayAuthMode>(() =>
    resolveInitialRelayAuthMode({ pairCode: props.pairCode, token: props.token }),
  );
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
      props.onStatus('Paste a gvrelay1.* relay pairing payload to connect via E2EE relay.');
      return;
    }

    const useColdPair = authMode === 'pair' || (!props.token.trim() && Boolean(props.pairCode.trim()));
    if (useColdPair) {
      const cleanCode = props.pairCode.trim();
      if (!cleanCode) {
        props.onStatus('Enter a one-time pairing code to pair over the relay, or switch to Bearer Token.');
        return;
      }
      const isCurrent = startAttempt();
      props.onBusyChange(true);
      props.onStatus('Pairing via E2EE relay…');
      try {
        const redeemFn = props.redeemOverRelay ?? redeemPairingCodeOverRelay;
        const redeemed = await redeemFn({
          pairing: raw,
          pairCode: cleanCode,
          deviceName: props.deviceName.trim() || 'GoodVibes Client',
        });
        if (!isCurrent()) return;
        if (redeemed.deviceId.trim()) {
          savePushDeviceId(redeemed.deviceId.trim(), redeemed.pairing.relayUrl);
        }
        props.onChangePairCode('');
        props.onStatus(`Paired via relay (${redeemed.pairing.rendezvousId.slice(0, 12)}…) — connecting…`);
        props.onConnectRelay(redeemed.pairing, redeemed.token);
      } catch (err) {
        if (isCurrent()) {
          props.onStatus(`Relay pairing failed: ${errMsg(err)}`);
        }
      } finally {
        if (isCurrent()) {
          props.onBusyChange(false);
        }
      }
      return;
    }

    const isCurrent = startAttempt();
    props.onBusyChange(true);
    try {
      const parsed = await parseRelayPairingPayload(raw);
      if (!isCurrent()) return;
      props.onStatus(`Connecting via relay ${parsed.relayUrl} (${parsed.rendezvousId.slice(0, 12)}…)`);
      props.onConnectRelay(parsed, props.token.trim());
    } catch (err) {
      if (isCurrent()) {
        props.onStatus(`Invalid relay payload: ${errMsg(err)}`);
      }
    } finally {
      if (isCurrent()) {
        props.onBusyChange(false);
      }
    }
  };

  const canSubmit = Boolean(props.relayPayload.trim())
    && (authMode === 'pair' ? Boolean(props.pairCode.trim()) : true)
    && !props.busy;

  return (
    <>
      <input
        className="gv-input gv-mono"
        style={{ width: 220 }}
        aria-label="Relay pairing payload"
        placeholder="gvrelay1...."
        value={props.relayPayload}
        onChange={(e) => props.onChangeRelayPayload(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void handleSubmit();
        }}
      />
      <div className="gv-segmented" role="group" aria-label="Relay authentication mode">
        <button
          type="button"
          className={`gv-segmented-btn ${authMode === 'pair' ? 'active' : ''}`}
          data-testid="relay-auth-pair"
          onClick={() => setAuthMode('pair')}
        >
          Pair Code
        </button>
        <button
          type="button"
          className={`gv-segmented-btn ${authMode === 'token' ? 'active' : ''}`}
          data-testid="relay-auth-token"
          onClick={() => setAuthMode('token')}
        >
          Bearer Token
        </button>
      </div>
      {authMode === 'pair' ? (
        <>
          <input
            className="gv-input gv-mono"
            style={{ width: 130 }}
            aria-label="Relay pairing code"
            placeholder="Pairing code"
            value={props.pairCode}
            onChange={(e) => props.onChangePairCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSubmit();
            }}
          />
          <input
            className="gv-input"
            style={{ width: 120 }}
            aria-label="Relay device name"
            placeholder="Device name"
            value={props.deviceName}
            onChange={(e) => props.onChangeDeviceName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSubmit();
            }}
          />
        </>
      ) : (
        <input
          className="gv-input"
          style={{ width: 140 }}
          type="password"
          aria-label="Relay bearer token"
          placeholder="Bearer token..."
          value={props.token}
          onChange={(e) => props.onChangeToken(e.target.value)}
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
        <Radio size={13} /> {authMode === 'pair' ? 'Pair & Connect via Relay' : 'Connect via Relay'}
      </button>
    </>
  );
}
