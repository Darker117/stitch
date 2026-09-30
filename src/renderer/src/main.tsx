import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { installAudioOutput } from './lib/audio-devices'
import { installToolRelay } from './lib/agent/registry'
import './styles.css'

installAudioOutput()
installToolRelay()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
