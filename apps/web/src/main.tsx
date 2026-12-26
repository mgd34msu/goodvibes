import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { carrySettingsToLocalhost } from './lib/address-settings.ts';
import { getAppBasePath } from './lib/desktop-bridge.ts';
import { keepPageOnDrop } from './lib/given-files.ts';
import { keepFocus } from './lib/kept-focus.ts';
import { onePress } from './lib/one-press.ts';
import { initPwaLifecycle } from './lib/pwa.ts';
import './styles.css';

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const basePath = getAppBasePath();
  if (basePath) {
    // Rebase root-hardcoded HTML icon & manifest <link> hrefs when deployed under a reverse-proxy subpath
    const links = document.querySelectorAll<HTMLLinkElement>(
      'link[rel="manifest"], link[rel="icon"], link[rel="apple-touch-icon"]',
    );
    for (const link of links) {
      const rawHref = link.getAttribute('href');
      if (rawHref && rawHref.startsWith('/') && !rawHref.startsWith(`${basePath}/`)) {
        link.setAttribute('href', `${basePath}${rawHref}`);
      }
    }
  }
}

if (!(await carrySettingsToLocalhost())) {
  initPwaLifecycle();
  onePress();
  keepFocus();
  keepPageOnDrop();

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
