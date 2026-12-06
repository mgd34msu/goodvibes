/**
 * AppShell, Phase-2 composition module.
 *
 * Nests all UX provider modules into ONE mountable shell, removing the
 * serialization bottleneck from App.tsx. App.tsx edit is exactly 3 lines:
 *
 * ```tsx
 * // 1. Add import:
 * import AppShell from './components/shell/AppShell';
 * // 2. Add hook call inside App (before JSX):
 * const { view, setView } = useUrlState();
 * // 3. Wrap children with AppShell:
 * return <AppShell view={view} onNavigate={setView}>{children}</AppShell>;
 * ```
 *
 * Provider nesting (outermost → innermost):
 *   ThemeProvider → ErrorBoundary → ToastProvider → CommandProvider → ShellProvider → PeekProvider
 *
 * ShellProvider owns the sidebar state and the auto-collapse API
 * (useRightPanel); it sits outside PeekProvider so a peek drawer can announce
 * itself as a right-side panel.
 *
 * Always-on chrome rendered inside PeekProvider:
 *   <ToastViewport />, <AnnouncerRegion />
 * (The bottom status strip is gone: connection state lives on the account
 * avatar and in the account menu; see ShellLayout.)
 *
 * AppShell registers two commands not covered by CommandProvider:
 *   - system.toggleTheme  (group: 'system')
 *   - view.toggleDensity   (group: 'view')
 *
 * CommandProvider already registers nav + chat + system.palette + system.shortcuts;
 * those are NOT re-registered here to prevent double-registration.
 */

import { useEffect, type ReactNode } from 'react';
import { ThemeProvider, useTheme } from '../../hooks/useTheme';
import ErrorBoundary from '../feedback/ErrorBoundary';
import { ToastProvider } from '../../lib/toast';
import { ToastViewport } from '../toast/ToastViewport';
import { OwnerApprovalNotices } from './OwnerApprovalNotices';
import { SpendingAlertNotice } from './SpendingAlertNotice';
import { clearOwnerApprovals } from '../../lib/owner-approval';
import CommandProvider from '../command/CommandProvider';
import { PeekProvider } from '../peek/PeekPanel';
import { ShellProvider } from './ShellContext';
import { useAnnouncer } from '../../hooks/useAnnouncer';
import { registerCommand, unregisterCommand } from '../../lib/commands';
import { useHotkeys } from '../../hooks/useHotkeys';
import type { ViewId } from '../../lib/router';

/**
 * The theme toggle's keys, shown in the palette and the shortcut list and bound
 * here: a two-key sequence, since every browser keeps Ctrl+Shift+T (reopen a
 * closed tab) for itself.
 */
const TOGGLE_THEME_KEYS = 'g t';

// ─── Props ─────────────────────────────────────────────────────────────────

export interface AppShellProps {
  children: ReactNode;
  /**
   * The currently active view. Read from useUrlState() in App.
   * Passed through to CommandProvider.onNavigate so palette commands
   * can trigger view transitions.
   */
  view: ViewId;
  /**
   * Navigation callback. Wire to App's navigate handler:
   *   <AppShell view={view} onNavigate={handleNavigate}>
   *
   * Receives an optional options bag; when options.newChat is true the
   * caller should start a fresh chat draft in addition to switching to
   * the chat view.
   */
  onNavigate: (view: ViewId, options?: { newChat?: boolean; tab?: string }) => void;
  /** Open the settings dialog (palette commands, g p / g a). */
  onOpenSettings?: (section?: string) => void;
  /** True only when the operator is signed in; gates live alerts, command palette, and navigation hotkeys. */
  signedIn?: boolean;
}

// ─── Inner shell (rendered inside ThemeProvider so useTheme is available) ──

interface InnerShellProps {
  children: ReactNode;
  onNavigate: (view: ViewId, options?: { newChat?: boolean; tab?: string }) => void;
  onOpenSettings?: (section?: string) => void;
  signedIn?: boolean;
}

function InnerShell({ children, onNavigate, onOpenSettings, signedIn }: InnerShellProps) {
  const { toggleTheme, density, setDensity } = useTheme();
  const { AnnouncerRegion } = useAnnouncer();

  // Register AppShell-owned commands (theme + density toggles).
  // Guard: registerCommand is idempotent on id, if this runs twice in
  // StrictMode the second call silently overwrites with the same def.
  // Cleanup unregisters so they are removed on unmount.
  useEffect(() => {
    registerCommand({
      id: 'system.toggleTheme',
      title: 'Toggle Theme',
      group: 'system',
      keywords: ['theme', 'dark', 'light', 'color'],
      shortcut: TOGGLE_THEME_KEYS,
      run: toggleTheme,
    });
    registerCommand({
      id: 'view.toggleDensity',
      title: 'Toggle Density',
      group: 'view',
      keywords: ['density', 'compact', 'comfortable', 'spacious'],
      run: () => setDensity(density === 'compact' ? 'default' : 'compact'),
    });

    return () => {
      unregisterCommand('system.toggleTheme');
      unregisterCommand('view.toggleDensity');
    };
    // Re-register if theme/density callbacks change identity.
  }, [toggleTheme, density, setDensity]);

  useHotkeys([{ combo: TOGGLE_THEME_KEYS, handler: () => toggleTheme() }]);

  const isSignedIn = signedIn === true;

  // When the operator is signed out (explicit sign-out or 401 expiry), drop tracked owner-approval
  // entries immediately so Account A's 'left' summaries can never toast to Account B on next sign-in.
  useEffect(() => {
    if (!isSignedIn) clearOwnerApprovals();
  }, [isSignedIn]);

  return (
    <ErrorBoundary>
      <ToastProvider signedIn={isSignedIn}>
        <CommandProvider onNavigate={onNavigate} onOpenSettings={onOpenSettings} signedIn={isSignedIn}>
          <ShellProvider>
            <PeekProvider signedIn={isSignedIn}>
              {children}
              {isSignedIn ? <OwnerApprovalNotices /> : null}
              {isSignedIn ? <SpendingAlertNotice enabled={isSignedIn} /> : null}
              <ToastViewport />
              <AnnouncerRegion />
            </PeekProvider>
          </ShellProvider>
        </CommandProvider>
      </ToastProvider>
    </ErrorBoundary>
  );
}

// ─── AppShell (public export) ───────────────────────────────────────────────

export default function AppShell({ children, view: _view, onNavigate, onOpenSettings, signedIn }: AppShellProps) {
  // _view is accepted but not used internally, CommandProvider receives
  // onNavigate and fires it; the current view is owned by App via useUrlState.
  // It is in the prop signature so App.tsx has a clear contract and can
  // conditionally pass data-view attributes or similar in a future iteration.
  return (
    <ThemeProvider>
      <InnerShell onNavigate={onNavigate} onOpenSettings={onOpenSettings} signedIn={signedIn}>
        {children}
      </InnerShell>
    </ThemeProvider>
  );
}
