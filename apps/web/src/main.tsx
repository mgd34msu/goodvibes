import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { loadRelayPartsWith } from '@goodvibes/client-runtime';
import { App } from './App.tsx';
import { carrySettingsToLocalhost } from './lib/address-settings.ts';
import { keepFocus } from './lib/kept-focus.ts';
import { partIfThere } from './lib/lazy-part.ts';
import { onePress } from './lib/one-press.ts';
import { keepPageOnDrop } from './lib/page-on-drop.ts';
import { initPwaLifecycle } from './lib/pwa.ts';
import './styles.css';

if (!(await carrySettingsToLocalhost())) {
  loadRelayPartsWith(partIfThere);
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
