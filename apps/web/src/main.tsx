import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { carrySettingsToLocalhost } from './lib/address-settings.ts';
import { keepPageOnDrop } from './lib/given-files.ts';
import { keepFocus } from './lib/kept-focus.ts';
import { onePress } from './lib/one-press.ts';
import { initPwaLifecycle } from './lib/pwa.ts';
import './styles.css';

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
