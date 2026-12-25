import { isImportNote } from '@goodvibes/contracts/program-conversations';
import { useClientStore, type ClientStore } from '../lib/client-store.ts';

/** Says at the beginning of an imported conversation what of it is not here. */
export function ImportNote(props: { readonly store: ClientStore; readonly sessionId: string | undefined }) {
  const { store, sessionId } = props;
  const text = useClientStore(store, ({ notesBySession }) =>
    (sessionId ? notesBySession?.[sessionId]?.find(isImportNote)?.text : undefined));
  return text ? <p className="gv-chat-import-note gv-muted">{text}</p> : null;
}
