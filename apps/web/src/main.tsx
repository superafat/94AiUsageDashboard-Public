import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { AppClientServices } from '@94ai/client';
import { AppRoot } from '@94ai/ui';
import { createE2EServices } from './e2e-fixtures';
import { createWebClientServices } from './services';
import { registerPwaUpdates } from './pwa-update';
import './pwa-update.css';
import '@94ai/ui/styles/tokens.css';
import '@94ai/ui/styles/app.css';

function servicesForRuntime(): AppClientServices {
  return import.meta.env.VITE_E2E === '1'
    ? createE2EServices(new URLSearchParams(location.search).get('fixture'))
    : createWebClientServices();
}

try {
  const services = servicesForRuntime();
  createRoot(document.getElementById('root')!).render(<StrictMode><AppRoot services={services} /></StrictMode>);
  window.dispatchEvent(new Event('94ai:app-started'));
} catch {
  window.dispatchEvent(new Event('94ai:app-startup-failed'));
}
registerPwaUpdates();
