import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { CommandPalette, type PaletteAction } from '../components/Overlays.tsx';
import { buildAppPaletteActions, type AppPaletteContext } from './commands-and-palette.ts';

export function LazyCommandPaletteHost(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly paletteContext: AppPaletteContext;
  readonly recentSessions: readonly { readonly id: string; readonly title: string }[];
  readonly onSelectSession: (sessionId: string) => void;
}) {
  const [actions, setActions] = useState<PaletteAction[]>(() =>
    buildAppPaletteActions(props.paletteContext),
  );
  useEffect(() => {
    setActions(buildAppPaletteActions(props.paletteContext));
  }, [props.paletteContext]);

  return (
    <CommandPalette
      open={props.open}
      onClose={props.onClose}
      client={props.client}
      actions={actions}
      recentSessions={props.recentSessions}
      onSelectSession={props.onSelectSession}
    />
  );
}
