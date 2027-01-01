import { createContext } from 'react';

/**
 * Opens "Import conversations": with a program (its `programKey`) for all folders, without one for the
 * current project and all programs.
 */
export const OpenImport = createContext<((program?: string) => void) | undefined>(undefined);
