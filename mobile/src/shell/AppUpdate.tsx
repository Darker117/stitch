// "A newer Stitch is out": the phone looks up the newest release (never a chain of updates) and offers its APK.
// The APK downloads in the system browser; Android installs it over this one. The iPhone app is installed from the PC
// (Sideloadly), so there the banner opens the release page with the .ipa. Dismissed per version.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Download, X } from 'lucide-react'
import { Browser } from '@capacitor/browser'
import { Capacitor } from '@capacitor/core'
import { spring } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { APP_VERSION } from '@mobile/bridge/pairing'

const LATEST = 'https://api.github.com/repos/Darker117/stitch-releases/releases/latest'
const EVERY_MS = 6 * 60 * 60 * 1000
const KEY = 'stitch.appUpdate'
const IOS = Capacitor.getPlatform() === 'ios'

interface Found {
  version: string
  url: string
  checkedAt: number
}

/** a > b for plain x.y.z versions. */
function newer(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0)
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  return false
}

function stored(): (Found & { dismissed?: string }) | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null')
  } catch {
    return null
  }
}

function store(v: Found & { dismissed?: string }): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(v))
  } catch {
    /* private storage */
  }
}

async function lookUp(): Promise<Found | null> {
  const res = await fetch(LATEST, { headers: { Accept: 'application/vnd.github+json' } })
  if (!res.ok) return null
  const j = (await res.json()) as { tag_name?: string; html_url?: string; assets?: { name: string; browser_download_url: string }[] }
  const version = (j.tag_name ?? '').replace(/^v/, '')
  if (IOS) {
    const ipa = j.assets?.find((a) => /\.ipa$/i.test(a.name))
    return version && ipa && j.html_url ? { version, url: j.html_url, checkedAt: Date.now() } : null
  }
  const apk = j.assets?.find((a) => /\.apk$/i.test(a.name))
  return version && apk ? { version, url: apk.browser_download_url, checkedAt: Date.now() } : null
}

export function AppUpdateBanner(): React.JSX.Element {
  const [found, setFound] = useState<(Found & { dismissed?: string }) | null>(() => stored())

  useEffect(() => {
    if (import.meta.env.DEV) return
    let alive = true
    const run = (): void => {
      const last = stored()
      if (last && Date.now() - last.checkedAt < EVERY_MS) return
      lookUp()
        .then((f) => {
          if (!f || !alive) return
          const next = { ...f, dismissed: stored()?.dismissed }
          store(next)
          setFound(next)
        })
        .catch(() => {})
    }
    run()
    const t = setInterval(run, 30 * 60 * 1000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])

  const show = !!found && newer(found.version, APP_VERSION) && found.dismissed !== found.version
  const dismiss = (): void => {
    if (!found) return
    const next = { ...found, dismissed: found.version }
    store(next)
    setFound(next)
  }

  return (
    <AnimatePresence>
      {show && (
        <motion.div
          initial={{ y: 40, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 40, opacity: 0 }}
          transition={spring}
          className="pointer-events-none absolute inset-x-0 bottom-[calc(var(--sab)+var(--tabbar,64px)+20px)] z-50 flex justify-center px-4"
        >
          <div className="glass-strong pointer-events-auto flex items-center gap-2.5 rounded-full py-1.5 pr-1.5 pl-3.5 text-[12px] shadow-[var(--shadow-pop)]">
            <Download className="size-3.5 text-accent drop-shadow-[0_0_4px_var(--glow-soft)]" />
            <span className="font-medium">{IOS ? `Stitch ${found!.version} is out — install it with Sideloadly` : `Stitch ${found!.version} is available`}</span>
            <Button size="xs" variant="primary" onClick={() => void Browser.open({ url: found!.url })}>
              {IOS ? 'See it' : 'Get it'}
            </Button>
            <button onClick={dismiss} className="clay-ghost grid size-7 place-items-center rounded-full text-fg-3 hover:text-fg" aria-label="Later">
              <X className="size-3.5" />
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
