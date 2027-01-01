import { useContext } from 'react';
import { Download } from 'lucide-react';
import { OpenImport } from '../lib/import-dialog-state.ts';

/** The way into "Import conversations" from a project, a new conversation and the settings of a program. */
export function ImportButton(props: { readonly className: string; readonly program?: string | undefined; readonly iconSize?: number | undefined }) {
  const openImport = useContext(OpenImport);
  if (!openImport) return null;
  return (
    <button type="button" className={`${props.className} gv-import-button`} onClick={() => openImport(props.program)}>
      <span className="gv-row"><Download size={props.iconSize ?? 13} /> Import conversations</span>
    </button>
  );
}
