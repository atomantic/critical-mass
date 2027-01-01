import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from './lib/router'
import App from './App'
import { preloadInitialRoute } from './routeChunks'
import { installPreloadErrorRecovery } from './lib/lazyRetry'
import OperatorLogin from './components/OperatorLogin'
import './index.css'

installPreloadErrorRecovery()
preloadInitialRoute(window.location.pathname)

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <OperatorLogin>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </OperatorLogin>
  </StrictMode>,
)
