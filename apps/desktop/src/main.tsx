import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import ErrorBoundary from './components/ErrorBoundary';
import PreviewWindowApp from './components/PreviewWindowApp';
import { parsePreviewHash } from './lib/previewWindow';
import 'highlight.js/styles/github.css';
import './styles.css';

const preview = Boolean(parsePreviewHash(window.location.hash));

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary title={preview ? '预览窗口渲染异常' : '应用渲染出现异常'}>
      {preview ? <PreviewWindowApp /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
);
