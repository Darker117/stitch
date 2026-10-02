// Chub account: the sign-in dialog (API key, or signing in on chub.ai itself) and the account panel
// (Settings → Chub.ai): reachability, account, NSFW, and card files that work without Chub.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ExternalLink, FileUp, Globe, KeyRound, LogIn, LogOut, RefreshCw, ShieldAlert, ShieldCheck, WifiOff } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Avatar, Field, SectionTitle, StatusDot } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { errorText, invoke } from '@/lib/api'
import { timeAgo } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { isPhone } from '@/lib/platform'
import { NEEDS_PC, useOffline } from '@/lib/offline'
import { toast } from '@/stores/toast'
import { chubCall, useChub } from './api'
import { useCardFile } from './Files'
import { ChubMark, NsfwToggle, useChubStatus } from './parts'
import { PresetList } from './Presets'
import { NsfwModeField } from '@/components/nsfw'

/**
 * Sign in. Chub offers apps OAuth ("Sign in with Chub": chub.ai opens in the browser — Google / Apple / GitHub
 * accounts work — or in a Stitch window) and the pasted API key (chub.ai's session token, the key SillyTavern asks
 * for). There's no password sign-in for apps. The phone app only pastes a key (the browser sign-in returns to the PC).
 */
export function SignInDialog({ open, onClose }: { open: boolean; onClose: () => void }): React.JSX.Element {
  const signIn = useChub((s) => s.signIn)
  const [key, setKey] = useState('')
  const [showKey, setShowKey] = useState(isPhone)
  const [busy, setBusy] = useState<'key' | 'browser' | 'window' | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!open) return
    setKey('')
    setError(null)
    setBusy(null)
    setShowKey(isPhone)
  }, [open])

  const run = async (how: 'key' | 'browser' | 'window'): Promise<void> => {
    setBusy(how)
    setError(null)
    try {
      const s = await signIn(how === 'key' ? { apiKey: key.trim() } : { method: how })
      if (s.signedIn) {
        toast.success(s.user?.name ? `Signed in to Chub as ${s.user.name}` : 'Signed in to Chub')
        onClose()
      } else setError(s.message || 'Chub didn’t accept that.')
    } catch (err) {
      const msg = errorText(err)
      if (!/cancel/i.test(msg)) setError(msg)
    } finally {
      setBusy(null)
    }
  }
  const waiting = busy === 'browser' || busy === 'window'
  const cancel = (): void => {
    if (waiting) void chubCall('chub:cancelSignIn').catch(() => {})
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (o) return
        if (waiting) cancel()
        if (busy !== 'key') onClose()
      }}
      title="Sign in to Chub"
      description="Browsing and importing work without an account. Signing in adds uploads, favourites, your own items and chats."
      width={460}
    >
      {/* data-agent-block: signing in is the user's — agents operating the screen (ui_act) stay out. */}
      <div data-agent-block="credentials" className="flex flex-col gap-4 p-5 max-md:p-4">
        <AnimatePresence mode="wait" initial={false}>
          {waiting ? (
            <motion.div key="waiting" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.25, ease }} className="flex flex-col items-center gap-3 py-4 text-center">
              <span className="relative grid size-12 place-items-center">
                <span className="absolute inset-0 animate-ping rounded-full bg-[color-mix(in_oklab,var(--accent)_25%,transparent)]" style={{ animationDuration: '2.2s' }} />
                <ChubMark size={44} />
              </span>
              <div className="text-[14px] font-semibold">{busy === 'browser' ? 'Finish signing in in your browser' : 'Finish signing in in the Chub window'}</div>
              <p className="max-w-[320px] text-[12.5px] leading-snug text-fg-2">Approve Stitch on chub.ai — this closes by itself when Chub sends you back.</p>
              <Button variant="ghost" size="sm" onClick={cancel}>
                Cancel
              </Button>
            </motion.div>
          ) : (
            <motion.div key="choose" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.25, ease }} className="flex flex-col gap-4">
              {!isPhone && (
                <div className="flex flex-col gap-2">
                  <Button variant="primary" size="lg" icon={<Globe className="size-4" />} disabled={!!busy} onClick={() => void run('browser')} className="w-full">
                    Sign in with Chub
                  </Button>
                  <div className="flex items-center justify-between gap-2 text-[11.5px] text-fg-3">
                    <span>Opens chub.ai in your browser.</span>
                    <button className="font-semibold text-fg-2 hover:text-fg" disabled={!!busy} onClick={() => void run('window')}>
                      Use a Stitch window
                    </button>
                  </div>
                </div>
              )}
              {!isPhone && (
                <button onClick={() => setShowKey((v) => !v)} className="flex items-center gap-3 text-[11px] text-fg-3 hover:text-fg-2">
                  <span className="h-px flex-1 bg-line" /> {showKey ? 'or paste an API key' : 'or paste an API key…'} <span className="h-px flex-1 bg-line" />
                </button>
              )}
              <AnimatePresence initial={false}>
                {showKey && (
                  <motion.form
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.25, ease }}
                    className="overflow-hidden"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (key.trim().length >= 8 && !busy) void run('key')
                    }}
                  >
                    <Field
                      label="Chub API key"
                      help={
                        <>
                          chub.ai’s sign-in token (what SillyTavern calls the Chub API key): on chub.ai, open DevTools → Application → Local Storage → <span className="font-mono">URQL_TOKEN</span>.{' '}
                          <button type="button" className="font-semibold text-accent hover:brightness-125" onClick={() => void invoke('sys:openExternal', 'https://chub.ai')}>
                            Open chub.ai
                          </button>
                        </>
                      }
                    >
                      <div className="flex gap-2">
                        <Input type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste your key" className="min-w-0 flex-1 font-mono text-[12.5px]" autoFocus={isPhone} />
                        <Button type="submit" variant={isPhone ? 'primary' : 'secondary'} icon={<KeyRound className="size-3.5" />} disabled={key.trim().length < 8 || !!busy} loading={busy === 'key'}>
                          Sign in
                        </Button>
                      </div>
                    </Field>
                  </motion.form>
                )}
              </AnimatePresence>
              <p className="text-[11.5px] leading-snug text-fg-3">Stitch never asks for your Chub password. It keeps only the sign-in token, encrypted on this PC; signing out removes it.</p>
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence>
          {error && (
            <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="overflow-hidden">
              <div className="rounded-xl border border-danger/25 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Dialog>
  )
}

/** Settings → Chub.ai */
export function ChubAccountPanel(): React.JSX.Element {
  const status = useChubStatus()
  const load = useChub((s) => s.load)
  const checking = useChub((s) => s.checking)
  const signOut = useChub((s) => s.signOut)

  const offline = useOffline((s) => s.offline)
  const [signIn, setSignIn] = useState(false)
  const file = useCardFile()
  const reach = status?.reachable
  const state: 'online' | 'warn' | 'offline' = !status ? 'offline' : reach === 'yes' ? 'online' : reach === 'unknown' ? 'warn' : reach === 'blocked' ? 'warn' : 'offline'
  const reachText = offline ? 'Needs your PC' : !status ? 'Checking…' : reach === 'yes' ? 'Reachable' : reach === 'blocked' ? 'Blocked in your region' : reach === 'offline' ? 'Not reachable' : 'Not checked yet'
  return (
    <div className="space-y-6">
      <SectionTitle icon={<Globe />}>Chub.ai</SectionTitle>
      <p className="-mt-3 text-[12.5px] leading-relaxed text-fg-2">
        Characters, lorebooks, presets and scenarios from chub.ai for your stories and characters — and your own, uploaded back. Tavern card files (PNG, JSON, CharX) import and export here too, with or without Chub.
      </p>

      <div className="rounded-2xl border border-line bg-white/[0.03] p-4">
        <div className="flex items-center gap-3 max-md:flex-wrap">
          <ChubMark size={36} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-semibold">
              <StatusDot state={state} /> {reachText}
            </div>
            <div className="text-[11.5px] text-fg-3">
              {offline ? NEEDS_PC : status?.message || (status?.checkedAt ? `Checked ${timeAgo(status.checkedAt)}` : 'chub.ai')}
            </div>
          </div>
          <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} loading={checking} disabled={offline} onClick={() => void load(true)}>
            Check again
          </Button>
        </div>
        {status && !offline && reach !== 'yes' && reach !== 'unknown' && (
          <div className="mt-3 flex items-start gap-2 rounded-xl bg-[color-mix(in_oklab,var(--warning)_8%,transparent)] p-3 text-[12px] leading-snug text-fg-2">
            {reach === 'blocked' ? <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warning" /> : <WifiOff className="mt-0.5 size-3.5 shrink-0 text-warning" />}
            <span>{reach === 'blocked' ? 'Chub refuses connections from your region. ' : 'Stitch got no answer from chub.ai. '}Browsing, sign-in and uploads wait for it; card files keep working.</span>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <div className="label-caps">Account</div>
        {status?.signedIn ? (
          <div className="flex items-center gap-3 rounded-2xl border border-line bg-white/[0.03] p-3.5">
            <Avatar src={status.user?.avatarUrl} name={status.user?.name ?? 'Chub'} size={38} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px] font-semibold">{status.user?.name ?? 'Signed in'}</div>
              <div className="text-[11.5px] text-fg-3">Uploads, favourites, your items and chats are on</div>
            </div>
            {status.user?.name && (
              <Button size="sm" variant="ghost" icon={<ExternalLink className="size-3.5" />} onClick={() => void invoke('sys:openExternal', `https://chub.ai/users/${encodeURIComponent(status.user?.name ?? '')}`)} className="max-md:hidden">
                Profile
              </Button>
            )}
            <Button size="sm" variant="secondary" icon={<LogOut className="size-3.5" />} onClick={() => void signOut()}>
              Sign out
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-3 rounded-2xl border border-dashed border-line-strong p-3.5 max-md:flex-col max-md:items-stretch">
            <div className="min-w-0 flex-1 text-[12.5px] leading-snug text-fg-2">Not signed in. Browsing and importing work anyway; sign in to upload, favourite and see your own items and chats.</div>
            <Button variant="primary" icon={<LogIn className="size-3.5" />} disabled={offline || !status || (reach !== 'yes' && reach !== 'unknown')} onClick={() => setSignIn(true)}>
              Sign in
            </Button>
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <div className="label-caps">Mature content</div>
        <div className="flex flex-col gap-4 rounded-2xl border border-line bg-white/[0.03] p-4">
          <div className="flex items-center justify-between gap-4 max-md:flex-col max-md:items-stretch">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold">NSFW on Chub</div>
              <div className="mt-0.5 text-[12px] leading-snug text-fg-2">Blocked: NSFW items are never asked for or shown. Shown: they appear in search and recommendations{status?.signedIn ? '' : ' (Chub may need a signed-in account)'}.</div>
            </div>
            <NsfwToggle />
          </div>
          <div className="flex items-center justify-between gap-4 max-md:flex-col max-md:items-stretch">
            <div className="min-w-0">
              <div className="text-[13px] font-semibold">NSFW pictures</div>
              <div className="mt-0.5 text-[12px] leading-snug text-fg-2">Everywhere in Stitch: Chub cards marked NSFW, NSFW stories, their characters and everything made from them. Blurred ones show with a tap.</div>
            </div>
            <NsfwModeField />
          </div>
        </div>
      </div>

      <PresetList />

      <div className="flex flex-col gap-3">
        <div className="label-caps">Card files</div>
        <div className="flex items-center gap-3 rounded-2xl border border-line bg-white/[0.03] p-4 max-md:flex-col max-md:items-stretch">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-[13px] font-semibold">
              <ShieldCheck className="size-3.5 text-success" /> Works without Chub
            </div>
            <div className="mt-0.5 text-[12px] leading-snug text-fg-2">Character cards (PNG, JSON, CharX — V2 and V3), lorebooks and presets. Drop one on the Stories or Characters page, or pick a file. Export any character, scenario or story cards from their menus.</div>
          </div>
          <Button icon={<FileUp className="size-3.5" />} onClick={() => void file.pick()}>
            Import card file
          </Button>
        </div>
      </div>
      <SignInDialog open={signIn} onClose={() => setSignIn(false)} />
      {file.element}
    </div>
  )
}
