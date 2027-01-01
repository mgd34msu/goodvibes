/** The sign-in for a service with issues, under a heading that opens and closes. It is open by itself while one is missing. */
import { filledIn, type AccessField, type GoodVibesClient } from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-state.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { SignInForm } from './SignInForm.tsx';

type Entered = Readonly<Record<string, string | null>>;

export function SignInDetails({ client, service, fields, isNeeded, toSave = filledIn, onSaved, onNotify }: {
  readonly client: GoodVibesClient | null;
  readonly service: string;
  readonly fields: readonly AccessField[];
  readonly isNeeded: boolean;
  /** What is stored of what was typed; null takes something out that is stored. */
  readonly toSave?: ((typed: Readonly<Record<string, string>>) => Entered) | undefined;
  readonly onSaved: () => void;
  readonly onNotify: Notify;
}) {
  const [isOpened, setOpened] = usePlaceState<boolean | undefined>(`fold.signIn ${service}`, undefined);
  const { act, isBusy } = useAct(client, onNotify);
  const isOpen = isOpened ?? isNeeded;
  return (
    <details open={isOpen}>
      <summary
        onClick={(event) => {
          event.preventDefault();
          setOpened(!isOpen);
        }}
      >
        Sign-in
      </summary>
      <div style={{ marginTop: 8 }}>
        <SignInForm
          fields={fields}
          isBusy={isBusy}
          onSave={(typed) => act(async () => {
            await client?.call('secrets.setAll', { secrets: toSave(typed) });
            setOpened(undefined);
            onSaved();
            return `Saved the sign-in for ${service}.`;
          })}
        />
      </div>
    </details>
  );
}
