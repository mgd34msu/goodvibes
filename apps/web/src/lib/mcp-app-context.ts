/** What the page of an MCP server is told about where it is shown, as the MCP Apps extension has it. */
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { isTauriDesktop } from './desktop-bridge.ts';
import { isLightTheme } from './themes.ts';

/** The names of the extension, each with the token of the web app that has the same place. */
const VARIABLES: Readonly<Record<string, string>> = {
  '--color-background-primary': '--surface',
  '--color-background-secondary': '--surface-2',
  '--color-background-tertiary': '--canvas',
  '--color-background-inverse': '--primary-bg',
  '--color-background-info': '--info-soft',
  '--color-background-danger': '--bad-soft',
  '--color-background-success': '--ok-soft',
  '--color-background-warning': '--warn-soft',
  '--color-text-primary': '--text',
  '--color-text-secondary': '--text-2',
  '--color-text-tertiary': '--text-3',
  '--color-text-disabled': '--text-3',
  '--color-text-inverse': '--primary-fg',
  '--color-text-info': '--info',
  '--color-text-danger': '--bad',
  '--color-text-success': '--ok',
  '--color-text-warning': '--warn',
  '--color-border-primary': '--line-strong',
  '--color-border-secondary': '--line',
  '--color-border-tertiary': '--line',
  '--color-border-info': '--info',
  '--color-border-danger': '--bad',
  '--color-border-success': '--ok',
  '--color-border-warning': '--warn',
  '--color-ring-primary': '--accent',
  '--font-sans': '--font-sans',
  '--font-mono': '--font-mono',
  '--font-weight-normal': '--weight-regular',
  '--font-weight-medium': '--weight-medium',
  '--font-weight-semibold': '--weight-semibold',
  '--font-text-xs-size': '--text-xs',
  '--font-text-sm-size': '--text-sm',
  '--font-text-md-size': '--text-base',
  '--font-text-lg-size': '--text-lg',
  '--border-radius-xs': '--radius-xs',
  '--border-radius-sm': '--radius-sm',
  '--border-radius-md': '--radius-md',
  '--border-radius-lg': '--radius-lg',
  '--border-radius-xl': '--radius-xl',
  '--border-radius-full': '--radius-full',
  '--shadow-lg': '--shadow',
};

export function pageLooks(): { readonly theme: 'light' | 'dark'; readonly styles: { readonly variables: Readonly<Record<string, string>> } } {
  const root = document.documentElement;
  const tokens = typeof getComputedStyle === 'function' ? getComputedStyle(root) : undefined;
  const variables = Object.entries(VARIABLES).flatMap(([name, token]) => {
    const value = tokens?.getPropertyValue(token).trim();
    return value ? [[name, value] as const] : [];
  });
  return {
    theme: isLightTheme(root.getAttribute('data-theme')) ? 'light' : 'dark',
    styles: { variables: Object.fromEntries(variables) },
  };
}

/** A page grows with what it shows, up to most of the window; from there on it scrolls. */
export const highestPage = (): number => Math.max(240, Math.round((globalThis.innerHeight || 0) * 0.8));

export function pageSurroundings(): Readonly<Record<string, unknown>> {
  const isTouched = navigator.maxTouchPoints > 0;
  const canHover = window.matchMedia?.('(hover: hover)').matches ?? true;
  return {
    ...pageLooks(),
    displayMode: 'inline',
    availableDisplayModes: ['inline'],
    locale: navigator.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    userAgent: `GoodVibes/${GOODVIBES_VERSION}`,
    platform: isTauriDesktop() ? 'desktop' : canHover ? 'web' : 'mobile',
    deviceCapabilities: { touch: isTouched, hover: canHover },
  };
}
