import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'

/**
 * Application entry point.
 *
 * Mounts the React tree onto the `#root` DOM node and renders {@link App}
 * inside {@link StrictMode} to surface potential problems during development.
 */
createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
