import { useState } from 'react';
import {
  BookOpen,
  Bug,
  ChevronRight,
  CircleHelp,
  CircleUserRound,
  ExternalLink,
  Keyboard,
  LogOut,
  Megaphone,
  Settings,
  Smartphone,
  Sparkles,
} from 'lucide-react';
import type { ClientRuntimeState, EnvironmentPoolRecord } from '@goodvibes/client-runtime';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { ShortcutHint } from '../components/ShortcutHint.tsx';
import type { SettingsSection } from '../components/SettingsModal.tsx';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { hasDestination, hasSettings, type Rights } from '../lib/rights.ts';
import { MOD_KEY } from '../lib/shortcut-registry.ts';
import type { UiTheme } from '../lib/themes.ts';

export interface AppAccountMenuProps {
  readonly rights?: Rights;
  readonly activeProjectName: string | undefined;
  readonly connection: ClientRuntimeState['connection'];
  readonly approvalsCount: number;
  readonly theme: UiTheme;
  readonly poolEnvironments: readonly EnvironmentPoolRecord[];
  readonly activeEnvId: string;
  readonly onClose: () => void;
  readonly onOpenProfile: () => void;
  readonly onOpenSettingsTab: (tab?: SettingsSection) => void;
  readonly onOpenShortcuts: () => void;
  readonly onSelectTheme: (theme: UiTheme) => void;
  readonly onToggleNeonTheme: () => void;
  readonly onSwitchPoolEnvironment: (envId: string) => void;
  readonly onSignOut: () => void;
}

const CONNECTION_WORDS: Readonly<Record<ClientRuntimeState['connection'], string>> = {
  connected: 'Connected',
  connecting: 'Connecting',
  reconnecting: 'Connecting again',
  disconnected: 'Not connected',
};

const PROJECT_PAGE = 'https://github.com/mgd34msu/goodvibes';
const HELP_PAGES = [
  ['Documentation', BookOpen, `${PROJECT_PAGE}/blob/main/docs/README.md`],
  ["What's new", Megaphone, `${PROJECT_PAGE}/releases`],
  ['Report a bug', Bug, `${PROJECT_PAGE}/issues/new?body=${encodeURIComponent(`\n\nGoodVibes ${GOODVIBES_VERSION}`)}`],
] as const;

/** Beside the menu, and on a narrow page below its own row. */
function HelpMenu({ onClose, onOpenShortcuts }: { readonly onClose: () => void; readonly onOpenShortcuts: () => void }) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={`gv-nav-item ${isOpen ? 'active' : ''}`}
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onPointerEnter={(e) => { if (e.pointerType === 'mouse') setIsOpen(true); }}
        // A click with the mouse comes after it was opened by pointing at it.
        onClick={(e) => setIsOpen((now) => !now || (e.nativeEvent as PointerEvent).pointerType === 'mouse')}
      >
        <span className="gv-row"><CircleHelp size={14} /> Help</span>
        <ChevronRight size={14} className="gv-help-sign" />
      </button>
      {isOpen && (
        <div className="gv-help-menu" role="menu" aria-label="Help">
          <button
            type="button"
            className="gv-nav-item"
            role="menuitem"
            onClick={() => {
              onClose();
              onOpenShortcuts();
            }}
          >
            <span className="gv-row"><Keyboard size={14} /> Keyboard shortcuts</span>
            <ShortcutHint>?</ShortcutHint>
          </button>
          {HELP_PAGES.map(([label, Icon, url]) => (
            <button
              key={label}
              type="button"
              className="gv-nav-item"
              role="menuitem"
              onClick={() => {
                onClose();
                void openExternalUrl(url);
              }}
            >
              <span className="gv-row"><Icon size={14} /> {label}</span>
              <ExternalLink size={12} style={{ color: 'var(--text-3)' }} />
            </button>
          ))}
          <div className="gv-account-menu-divider" />
          <div className="gv-account-menu-head">GoodVibes {GOODVIBES_VERSION}</div>
        </div>
      )}
    </>
  );
}

export function AppAccountMenu(props: AppAccountMenuProps) {
  const {
    rights,
    activeProjectName,
    connection,
    approvalsCount,
    theme,
    poolEnvironments,
    activeEnvId,
    onClose,
    onOpenProfile,
    onOpenSettingsTab,
    onOpenShortcuts,
    onSelectTheme,
    onToggleNeonTheme,
    onSwitchPoolEnvironment,
    onSignOut,
  } = props;

  return (
    <div className="gv-account-menu gv-glass" role="menu" aria-label="Account and appearance">
      <div className="gv-account-menu-head">
        GoodVibes{activeProjectName ? ` · ${activeProjectName}` : ''}
      </div>
      {hasDestination(rights, 'profile') && (
        <button
          type="button"
          className="gv-nav-item"
          role="menuitem"
          onClick={() => {
            onClose();
            onOpenProfile();
          }}
        >
          <span className="gv-row"><CircleUserRound size={14} /> Profile</span>
        </button>
      )}
      <button
        type="button"
        className="gv-nav-item"
        role="menuitem"
        onClick={() => {
          onClose();
          onOpenSettingsTab();
        }}
      >
        <span className="gv-row"><Settings size={14} /> Settings</span>
        <ShortcutHint>{`${MOD_KEY} ,`}</ShortcutHint>
      </button>
      {hasSettings(rights, 'remote') && (
        <button
          type="button"
          className="gv-nav-item"
          role="menuitem"
          onClick={() => {
            onClose();
            onOpenSettingsTab('remote');
          }}
        >
          <span className="gv-row"><Smartphone size={14} /> Devices and pairing</span>
        </button>
      )}
      <HelpMenu onClose={onClose} onOpenShortcuts={onOpenShortcuts} />

      <div className="gv-account-menu-divider" />

      <div className="gv-account-menu-row">
        <span>Theme</span>
        <div className="gv-segmented" role="group" aria-label="Theme">
          {(['light', 'dark', 'auto'] as const).map((t) => (
            <button
              key={t}
              type="button"
              className={`gv-segmented-btn ${theme === t ? 'active' : ''}`}
              aria-pressed={theme === t}
              onClick={() => onSelectTheme(t)}
            >
              {t[0]!.toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
      </div>
      <div className="gv-account-menu-row">
        <span className="gv-row" style={{ gap: 6 }}>
          <Sparkles size={13} style={{ color: theme === 'neon' ? 'var(--accent)' : 'var(--text-3)' }} />
          GoodVibes Neon
        </span>
        <button
          type="button"
          role="switch"
          aria-checked={theme === 'neon'}
          aria-label="Toggle GoodVibes Neon theme"
          className="gv-switch"
          onClick={onToggleNeonTheme}
        >
          <span className="gv-switch-thumb" />
        </button>
      </div>

      <div className="gv-account-menu-divider" />

      <div className="gv-account-status-row">
        <span className={`gv-dot ${connection === 'connected' ? 'done' : 'running'}`} />
        <span>
          {CONNECTION_WORDS[connection]}
          {approvalsCount > 0 ? ` · ${approvalsCount} waiting for your answer` : ''}
        </span>
      </div>
      {poolEnvironments.length > 1 && (
        <>
          <div className="gv-account-menu-divider" />
          <div className="gv-account-menu-head" style={{ fontSize: 11 }}>
            Computers ({poolEnvironments.filter((e) => e.connected).length} of {poolEnvironments.length} connected)
          </div>
          {poolEnvironments.map((env) => {
            const isCurrent = env.environmentId === activeEnvId;
            const blocked = env.powerState === 'sleeping' || env.powerState === 'offline';
            return (
              <button
                key={env.environmentId}
                type="button"
                className={`gv-nav-item ${isCurrent ? 'active' : ''}`}
                role="menuitem"
                disabled={blocked || isCurrent}
                onClick={() => {
                  onClose();
                  onSwitchPoolEnvironment(env.environmentId);
                }}
              >
                <span className="gv-row" style={{ gap: 6, minWidth: 0 }}>
                  <span className={`gv-dot ${env.connected ? 'done' : env.connection === 'disconnected' ? '' : 'running'}`} />
                  <span className="gv-truncate">{env.label ?? env.environmentId}</span>
                </span>
                <span className="gv-muted" style={{ fontSize: 11 }}>
                  {isCurrent ? 'shown here' : env.powerState === 'sleeping' ? 'asleep' : CONNECTION_WORDS[env.connection].toLowerCase()}
                </span>
              </button>
            );
          })}
        </>
      )}
      <button
        type="button"
        className="gv-nav-item"
        role="menuitem"
        style={{ color: 'var(--bad)' }}
        onClick={() => {
          onClose();
          onSignOut();
        }}
      >
        <span className="gv-row"><LogOut size={14} /> Sign out</span>
      </button>
    </div>
  );
}
