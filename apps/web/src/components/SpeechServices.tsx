/** The services that write down speech or read aloud, how each one stands, and what it needs. */
import { saveSpeechService, speechServiceDoes, speechServiceName, speechServiceNeeds, speechServiceStands, type SpeechService } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-place.ts';
import { useAct } from '../lib/use-act.ts';
import type { ScreenPart } from '../lib/use-client-calls.ts';
import { useNamesInEnvironment } from '../lib/use-names-in-environment.ts';
import { SignInForm } from './SignInForm.tsx';

export function SpeechServices({ where, client, call, services, onNotify, onSaved }: Pick<ScreenPart, 'client' | 'call' | 'onNotify'> & {
  /** The page they stand on. */
  readonly where: string;
  readonly services: readonly SpeechService[];
  /** Another one may be ready now. */
  readonly onSaved: () => void;
}) {
  const [openId, setOpenId] = usePlaceState<string | undefined>(`speech.open ${where}`, undefined);
  const inEnvironment = useNamesInEnvironment(client, openId !== undefined);
  const { act, isBusy } = useAct(client, onNotify, () => setOpenId(undefined));
  const save = (id: string, typed: Readonly<Record<string, string>>): Promise<boolean> => act(async () => {
    const said = await saveSpeechService(call, id, typed);
    onSaved();
    setOpenId((now) => (now === id ? undefined : now));
    return said;
  });
  return services.map((service) => {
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
              <button type="button" className="gv-btn" aria-expanded={isOpen} aria-label={`${available ? 'Change' : 'Set up'} ${name}`} onClick={() => setOpenId(isOpen ? undefined : id)}>
                {isOpen ? 'Close' : available ? 'Change' : 'Set up'}
              </button>
            )}
          </span>
        </div>
        {isOpen && <SignInForm fields={needs} inEnvironment={inEnvironment} isBusy={isBusy} onSave={(typed) => save(id, typed)} />}
      </div>
    );
  });
}
