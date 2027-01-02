/** The services that write down speech or read aloud, how each one stands, and what it needs. Also the servers of the user's own. */
import { useState } from 'react';
import {
  askOwnServers,
  ownServerLine,
  removeOwnServer,
  saveOwnServer,
  saveSpeechService,
  SPEECH_WORDS as WORDS,
  speechServiceDoes,
  speechServiceName,
  speechServiceNeeds,
  speechServiceStands,
  type SpeechService,
} from '@goodvibes/client-runtime';
import { typedSecret } from '@goodvibes/contracts';
import { callOf } from '../lib/sequential-passkey.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { WithFullRights } from '../lib/rights.ts';
import { useReadingByItself, useReadings } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import type { ScreenPart } from '../lib/use-client-calls.ts';
import { useNamesInEnvironment } from '../lib/use-names-in-environment.ts';
import { AS_TYPED, Field, Form, KeyField } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { SignInForm } from './SignInForm.tsx';

const OWN = 'own';
const SMALL = { fontSize: 12 } as const;

type Part = Pick<ScreenPart, 'client' | 'call' | 'onNotify'>;

interface TypedServer {
  readonly address: string;
  readonly name: string;
  readonly key?: string | null | undefined;
}

function ServerForm({ server, isBusy, onSave }: {
  /** The one that is changed. */
  readonly server?: SpeechService | undefined;
  readonly isBusy: boolean;
  readonly onSave: (typed: TypedServer) => void;
}) {
  const [address, setAddress] = useState(server?.server?.address ?? '');
  const [name, setName] = useState(server?.name ?? '');
  const [key, setKey] = useState({ typed: '', isRemoved: false });
  const isReady = address.trim() !== '' && !isBusy;
  return (
    <Form
      onSubmit={() => {
        if (isReady) onSave({ address, name, key: key.isRemoved ? null : typedSecret(key.typed) || undefined });
      }}
    >
      <Field label={WORDS.ownAddress}>
        <input {...AS_TYPED} className="gv-input gv-mono" inputMode="url" placeholder={WORDS.ownAddressExample} value={address} onChange={(event) => setAddress(event.target.value)} />
      </Field>
      <Field label={WORDS.ownName} help={WORDS.aboutOwnName}>
        <input className="gv-input" value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      <KeyField
        typed={key.typed}
        isRemoved={key.isRemoved}
        hasKey={server?.server?.hasKey === true}
        isRemovable={server?.server?.hasKey === true}
        help={WORDS.aboutOwnKey}
        onChange={(typed, isRemoved) => setKey({ typed, isRemoved })}
      />
      <button type="submit" className="gv-btn" disabled={!isReady}>Save</button>
    </Form>
  );
}

/** Asks them once, when they come up, whether each is there and what it can do. */
function OwnServers({ client, call, services, openId, isBusy, onOpen, onSave, onRemoved, onNotify }: Part & {
  readonly services: readonly SpeechService[];
  readonly openId: string | undefined;
  readonly isBusy: boolean;
  readonly onOpen: (id: string | undefined) => void;
  readonly onSave: (id: string, typed: TypedServer) => void;
  readonly onRemoved: () => void;
}) {
  const [removingId, setRemoving] = useState<string>();
  const { load } = useReadings(client);
  useReadingByItself(client, client !== null, undefined, (why) => void load('own', async (from) => { await askOwnServers(callOf(from)); }, why));
  const { act } = useAct(client, onNotify);
  const removing = services.find(({ id }) => id === removingId);
  return (
    <>
      {services.map((service) => {
        const { id, name = id, server } = service;
        const isOpen = openId === id;
        return (
          <div key={id} className="gv-dest-stack" style={{ gap: 8 }}>
            <div className="gv-row-between">
              <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <strong>{name}</strong> {ownServerLine(service)}
                {server?.problem !== undefined && <span className="gv-text-danger" style={{ ...SMALL, display: 'block' }}>{server.problem}</span>}
              </span>
              <WithFullRights><span className="gv-row" style={{ flexShrink: 0 }}>
                <button type="button" className="gv-btn" aria-expanded={isOpen} aria-label={`Change ${name}`} onClick={() => onOpen(isOpen ? undefined : id)}>{isOpen ? 'Close' : 'Change'}</button>
                <button type="button" className="gv-btn" aria-label={`Remove ${name}`} onClick={() => setRemoving(id)}>Remove</button>
              </span></WithFullRights>
            </div>
            {isOpen && <ServerForm server={service} isBusy={isBusy} onSave={(typed) => onSave(id, typed)} />}
          </div>
        );
      })}
      <ConfirmDialog
        open={removing !== undefined}
        title={`Remove ${removing?.name ?? 'It'}?`}
        message="GoodVibes forgets its address and its key. The server itself stays as it is."
        confirmLabel="Remove"
        danger
        onCancel={() => setRemoving(undefined)}
        onConfirm={() => {
          setRemoving(undefined);
          if (!removing) return;
          void act(async () => {
            await removeOwnServer(call, removing.id);
            onRemoved();
            return `Removed ${removing.name ?? 'it'}.`;
          });
        }}
      />
    </>
  );
}

export function SpeechServices({ where, client, call, services, isAdding = false, onNotify, onSaved }: Part & {
  /** The page they stand on. */
  readonly where: string;
  readonly services: readonly SpeechService[];
  /** Only what could still be set up stands here. */
  readonly isAdding?: boolean | undefined;
  /** Another one may be ready now. One of the user's own is asked first what it can do. */
  readonly onSaved: (id?: string) => void;
}) {
  const [openId, setOpenId] = usePlaceState<string | undefined>(`speech.open ${where}`, undefined);
  const inEnvironment = useNamesInEnvironment(client, openId !== undefined);
  const { act, isBusy } = useAct(client, onNotify, () => setOpenId(undefined));
  const close = (id: string): void => setOpenId((now) => (now === id ? undefined : now));
  const save = (id: string, typed: Readonly<Record<string, string>>): Promise<boolean> => act(async () => {
    const said = await saveSpeechService(call, id, typed);
    onSaved(id);
    close(id);
    return said;
  });
  const saveServer = (id: string | undefined, typed: TypedServer): Promise<boolean> => act(async () => {
    const saved = await saveOwnServer(call, { id, ...typed });
    onSaved(saved);
    close(id ?? OWN);
    return id === undefined ? 'Added your speech server.' : 'Saved your speech server.';
  });
  const own = isAdding ? [] : services.filter(({ server }) => server);
  return (
    <>
      {services.filter(({ server }) => !server).map((service) => {
        const { id, available } = service;
        const name = speechServiceName(id);
        const needs = speechServiceNeeds(id);
        const isOpen = openId === id;
        return (
          <div key={id} className="gv-dest-stack" style={{ gap: 8 }}>
            <div className="gv-row-between">
              <span><strong>{name}</strong> {speechServiceDoes(service)}</span>
              <span className="gv-row" style={{ flexShrink: 0 }}>
                {!available && needs.length === 0 && <span className="gv-muted">{speechServiceStands(service)}</span>}
                {needs.length > 0 && (
                  <WithFullRights instead={<span className="gv-muted">{speechServiceStands(service)}</span>}><button type="button" className="gv-btn" aria-expanded={isOpen} aria-label={`${available ? 'Change' : 'Set up'} ${name}`} onClick={() => setOpenId(isOpen ? undefined : id)}>
                    {isOpen ? 'Close' : available ? 'Change' : 'Set up'}
                  </button></WithFullRights>
                )}
              </span>
            </div>
            {isOpen && <SignInForm fields={needs} inEnvironment={inEnvironment} isBusy={isBusy} onSave={(typed) => save(id, typed)} />}
          </div>
        );
      })}
      {own.length > 0 && (
        <OwnServers
          client={client}
          call={call}
          services={own}
          openId={openId}
          isBusy={isBusy}
          onOpen={setOpenId}
          onSave={(id, typed) => void saveServer(id, typed)}
          onRemoved={() => onSaved()}
          onNotify={onNotify}
        />
      )}
      <WithFullRights><div className="gv-dest-stack" style={{ gap: 8 }}>
        <div className="gv-row-between">
          <span><strong>{WORDS.own}</strong><span className="gv-muted" style={{ ...SMALL, display: 'block' }}>{WORDS.aboutOwn}</span></span>
          <button type="button" className="gv-btn" style={{ flexShrink: 0 }} aria-expanded={openId === OWN} aria-label={`Add ${WORDS.own.toLowerCase()}`} onClick={() => setOpenId(openId === OWN ? undefined : OWN)}>
            {openId === OWN ? 'Close' : 'Set up'}
          </button>
        </div>
        {openId === OWN && <ServerForm isBusy={isBusy} onSave={(typed) => void saveServer(undefined, typed)} />}
      </div></WithFullRights>
    </>
  );
}
