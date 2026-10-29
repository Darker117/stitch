// Stitch on the Rabbit R1 (`r1.html`): its own small page — the app's renderer is far too big for the r1.
import { createRoot } from 'react-dom/client'
import { R1App } from './app'
import { installDevice } from './device'
import { linkBackend, startLink } from './link'
import { setR1Backend } from './backend'
import './r1.css'

document.documentElement.classList.add('r1-page')
setR1Backend(linkBackend)
installDevice()
void startLink()
// Nothing moves while the creation isn't on screen.
const idle = (): void => {
  document.documentElement.dataset.idle = String(document.visibilityState !== 'visible')
}
document.addEventListener('visibilitychange', idle)
idle()

createRoot(document.getElementById('r1')!).render(<R1App />)
