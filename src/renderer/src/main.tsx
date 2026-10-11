import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { installAudioOutput } from './lib/audio-devices'
import { installToolRelay } from './lib/agent/registry'
import { installIdle } from './lib/idle'
import { installSlowLoops } from './lib/slow-loops'
import './styles.css'

installAudioOutput()
installToolRelay()
installIdle()
installSlowLoops()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
