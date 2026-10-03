// Stitch for Android and iOS. The bridge is installed first so every desktop module sees `window.stitch`.
import './bridge/install'
import './mobile.css'
import { mountLaunch } from './shell/launch'

// The logo ripple starts at once, while the rest of the app loads.
mountLaunch()
void import('./boot').then((m) => m.boot())
