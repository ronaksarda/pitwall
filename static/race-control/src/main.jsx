import React from 'react';
import ReactDOM from 'react-dom/client';
import { view } from '@forge/bridge';
import '@atlaskit/css-reset';
import './styles.css';
import App from './App';

async function boot() {
  try {
    await view.theme.enable();
  } catch {
    // Allow local dev preview outside Forge host
  }
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}

boot();
