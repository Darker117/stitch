import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { installErrorReporting, RootBoundary } from './components/error-boundary'
import { installAudioOutput } from './lib/audio-devices'
import { installToolRelay } from './lib/agent/registry'
import { installIdle } from './lib/idle'
import { installSlowLoops } from './lib/slow-loops'
import { installMindPresence } from './lib/mind-presence'
import { installR1Turns } from './lib/r1-turns'
import './styles.css'

installErrorReporting()
installAudioOutput()
installToolRelay()
installIdle()
installSlowLoops()
installMindPresence()
installR1Turns()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootBoundary>
      <App />
    </RootBoundary>
  </StrictMode>
)
