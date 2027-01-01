/** Connects a phone or another computer: a code for it that works once, as a picture to scan, a link to open, or typed by hand. */
import { useRef, useState, type ReactNode } from 'react';
import { QrCode } from 'lucide-react';
import { makePairingCode, PAIRING_WORDS, type GoodVibesClient, type PairingCode, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-state.ts';
import { assessPairingOrigin, savePairingOrigin } from '../lib/pairing-origin.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { useLinkAddress } from '../lib/use-link-address.ts';
import { AS_TYPED, Field, WARNING } from './FormField.tsx';
import { OneTimeSecret } from './OneTimeSecret.tsx';

const SMALL = { fontSize: 12 } as const;

export function PairDevice({ client, call, onNotify, children }: {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly onNotify: Notify;
  /** What else can be pressed there. */
  readonly children?: ReactNode;
}) {
  const [typed, setTyped] = useState<string>();
  const [mayDoAll, setMayDoAll] = usePlaceState('typed.devices.mayDoAll', true);
  const [made, setMade] = useState<PairingCode>();
  /** A code is for the address and the rights it was made with. */
  const wanted = useRef(0);
  const { act, isBusy } = useAct(client, onNotify, () => {
    setTyped(undefined);
    setMade(undefined);
  });
  const known = useLinkAddress(client);
  const address = typed ?? known;
  const { origin, posture, warning } = assessPairingOrigin(address);
  const drop = (): void => {
    wanted.current += 1;
    setMade(undefined);
  };
  const make = (): Promise<boolean> => act(async () => {
    // One that was found can be another one the next time
    if (typed !== undefined) savePairingOrigin(origin, client);
    const turn = ++wanted.current;
    const code = await makePairingCode(call, origin, mayDoAll);
    if (wanted.current === turn) setMade(code);
    return PAIRING_WORDS.code;
  });
  return (
    <div className="gv-card" data-testid="pair-device">
      <strong className="gv-row"><QrCode size={13} /> Connect a phone or another computer</strong>
      <Field label="Address of this computer" help={PAIRING_WORDS.address}>
        <input
          {...AS_TYPED}
          className="gv-input gv-mono"
          type="url"
          placeholder="https://laptop.example.ts.net"
          value={address}
          onChange={(event) => {
            drop();
            setTyped(event.target.value);
          }}
        />
      </Field>
      {warning && address.trim() && <div style={WARNING}>{warning}</div>}
      <label className="gv-check-label">
        <input
          type="checkbox"
          checked={mayDoAll}
          onChange={(event) => {
            drop();
            setMayDoAll(event.target.checked);
          }}
        />
        It may do everything you can, not only read and write in chats
      </label>
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={isBusy || posture === 'invalid'} onClick={() => void make()}>
          {isBusy ? 'Making it…' : 'Show a code'}
        </button>
        {children}
      </div>
      {made && (
        <>
          {made.warning && <div style={WARNING}>{made.warning}</div>}
          <div style={SMALL}>
            Scan it with that device, or open the link there. Where GoodVibes already asks for a pairing code, enter <strong className="gv-mono">{made.code}</strong>
          </div>
          <OneTimeSecret text={made.url} picture={made.svg} onHide={drop} onNotify={onNotify} />
        </>
      )}
    </div>
  );
}
