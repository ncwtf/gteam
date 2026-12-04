import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import PreviewWindowApp from './components/PreviewWindowApp';
import { parsePreviewHash } from './lib/previewWindow';
import 'highlight.js/styles/github.css';
import './styles.css';

const preview = Boolean(parsePreviewHash(window.location.hash));

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {preview ? <PreviewWindowApp /> : <App />}
  </React.StrictMode>
);
