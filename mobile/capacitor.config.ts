import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'com.stitch.mobile',
  appName: 'Stitch',
  webDir: 'dist',
  // The page is served from http://localhost so it can reach the PC over plain
  // LAN HTTP/WebSocket without mixed-content blocking (localhost stays a secure context).
  server: {
    androidScheme: 'http',
    cleartext: true,
    // Dev live reload: `CAP_LIVE_URL=http://<pc-ip>:5174 npx cap sync android` loads the UI from Vite.
    ...(process.env.CAP_LIVE_URL ? { url: process.env.CAP_LIVE_URL } : {})
  },
  android: {
    backgroundColor: '#07060b',
    allowMixedContent: true
  },
  // iOS: the page lays itself out under the status bar / home indicator (safe areas come from StitchDevice.insets),
  // nothing behind it scrolls or rubber-bands, and no link previews on long-press.
  ios: {
    backgroundColor: '#07060b',
    contentInset: 'never',
    scrollEnabled: false,
    allowsLinkPreview: false,
    preferredContentMode: 'mobile',
    webContentsDebuggingEnabled: true
  },
  // Debug builds logged every plugin call into logcat with its whole payload — each offline-copy save stringified
  // megabytes of JSON there, work a phone in a pocket did for nobody. Release builds never logged.
  loggingBehavior: 'none',
  plugins: {
    SplashScreen: { launchShowDuration: 0, backgroundColor: '#07060b', showSpinner: false },
    Keyboard: { resize: 'native', resizeOnFullScreen: true },
    StatusBar: { overlaysWebView: true, style: 'DARK', backgroundColor: '#00000000' },
    // Stitch's mind: its idle thoughts as notifications — shown by the app while it runs (LocalNotifications), and
    // looked for every ~15 minutes while it doesn't (public/runners/thoughts.js; the label is iOS's
    // BGTaskSchedulerPermittedIdentifiers entry too).
    LocalNotifications: { smallIcon: 'ic_stat_stitch', iconColor: '#e8875a' },
    BackgroundRunner: { label: 'com.stitch.mobile.thoughts', src: 'runners/thoughts.js', event: 'checkThoughts', repeat: true, interval: 15, autoStart: true }
  }
}

export default config
