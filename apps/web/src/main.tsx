import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { getAppBasePath, isTauriDesktop } from './lib/desktop-bridge.ts';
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

if (typeof window !== 'undefined' && !isTauriDesktop() && 'serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    const basePath = getAppBasePath();
    void navigator.serviceWorker.register(`${basePath}/sw.js`, { scope: `${basePath}/` }).catch(() => {});
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
