import { createContext, useContext } from 'react';
import { Download } from 'lucide-react';

/**
 * Opens "Import conversations": with a program (its `programKey`) for all folders, without one for the
 * current project and all programs.
 */
export const OpenImport = createContext<((program?: string) => void) | undefined>(undefined);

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
