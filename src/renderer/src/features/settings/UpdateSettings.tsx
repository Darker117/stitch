// Settings → Updates: current version, check / download / restart, release notes.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUpRight, Check, Download, FileText, RefreshCw, RotateCw, TriangleAlert } from 'lucide-react'
import type { UpdateChannel, UpdateState } from '@shared/types'
import type { CraftStatus } from '@shared/craft'
import { useCraftStatus } from '@/features/studio/craft'
import { DEV_RELEASES_URL, DEV_REPO, RELEASES_URL } from '@shared/release'
import { errorText, invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { ease, spring } from '@/lib/motion'
import { sanitizeHtml } from '@/lib/sanitize-html'
import { cn, timeAgo } from '@/lib/utils'
import { LogoMark } from '@/components/shell/logo'
import { Button } from '@/components/ui/button'
import { Segmented, SwitchRow } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { ProgressBar, SectionTitle, Spinner, Surface } from '@/components/ui/misc'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { formatBytes, useUpdate } from '@/stores/update'

function statusLine(s: UpdateState): { text: string; tone: 'muted' | 'good' | 'accent' | 'bad'; icon?: React.ReactNode } {
  switch (s.status) {
    case 'unsupported':
      return { text: 'This is a development build — updates install in the packaged app.', tone: 'muted' }
    case 'checking':
      return { text: 'Checking GitHub for updates…', tone: 'muted', icon: <Spinner className="size-3.5" /> }
    case 'not-available':
      return { text: `You’re up to date${s.checkedAt ? ` · checked ${timeAgo(s.checkedAt)}` : ''}`, tone: 'good', icon: <Check className="size-3.5" /> }
    case 'available':
      return { text: `Stitch ${s.version} is available.`, tone: 'accent' }
    case 'downloading':
      return { text: `Downloading Stitch ${s.version ?? ''}… ${Math.round(s.progress?.percent ?? 0)}%`, tone: 'accent' }
    case 'downloaded':
      return { text: `Stitch ${s.version} is ready — restart to finish updating.`, tone: 'accent', icon: <Check className="size-3.5" /> }
    case 'error':
      return { text: s.error ?? 'The update check failed.', tone: 'bad', icon: <TriangleAlert className="size-3.5" /> }
    default:
      return { text: s.checkedAt ? `Checked ${timeAgo(s.checkedAt)}` : 'Stitch checks for updates when it starts and every few hours.', tone: 'muted' }
  }
}

/** Stable (public releases) or Dev (the private source repo, every release first) — this PC only. */
function Channel({ s }: { s: UpdateState }): React.JSX.Element {
  const channel: UpdateChannel = s.channel ?? 'stable'
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      toast.error('Couldn’t change the update channel', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const access =
    s.devAccess === 'token' ? 'Reads it with the GitHub token saved here.' : s.devAccess === 'gh' ? 'Reads it with your GitHub CLI sign-in.' : s.devAccess === 'none' ? 'Needs GitHub access: sign in with the GitHub CLI (gh auth login) or add a token.' : ''
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-[13px] font-medium text-fg">Update channel</div>
          <div className="text-[12px] text-fg-3">Saved on this PC.</div>
        </div>
        <Segmented<UpdateChannel>
          value={channel}
          onChange={(c) => void run(() => invoke('update:setChannel', c))}
          items={[
            { value: 'stable', label: 'Stable' },
            { value: 'dev', label: 'Dev' }
          ]}
        />
      </div>
      <p className="max-w-[620px] text-[12px] leading-relaxed text-fg-3">
        {channel === 'dev' ? (
          <>
            Every release from the private <span className="font-mono text-[11.5px] text-fg-2">{DEV_REPO}</span> repo as soon as it’s published — before it goes public. {access}
          </>
        ) : (
          'The public releases everyone gets.'
        )}
      </p>
      <AnimatePresence initial={false}>
        {channel === 'dev' && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div data-agent-block="credentials" className="flex max-w-[520px] items-center gap-2 pt-1">
              <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={s.devAccess === 'token' ? 'A token is saved — paste a new one to replace it' : 'GitHub token (optional — the GitHub CLI sign-in works too)'} className="flex-1" />
              <Button size="md" disabled={!token.trim() || busy} onClick={() => void run(async () => (await invoke('update:setDevToken', token), setToken('')))}>
                Save
              </Button>
              {s.devAccess === 'token' && (
                <Button size="md" variant="ghost" disabled={busy} onClick={() => void run(() => invoke('update:setDevToken', ''))}>
                  Forget
                </Button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

export function UpdateSettings(): React.JSX.Element {
  const state = useUpdate((s) => s.state)
  const init = useUpdate((s) => s.init)
  const check = useUpdate((s) => s.check)
  const download = useUpdate((s) => s.download)
  const install = useUpdate((s) => s.install)
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    void init()
  }, [init])

  const s: UpdateState = state ?? { status: 'idle', current: '' }
  const line = statusLine(s)
  const notes = s.releaseNotes ? sanitizeHtml(s.releaseNotes) : ''
  const checking = s.status === 'checking' || (asked && s.status === 'idle')

  const action = ((): React.ReactNode => {
    if (s.status === 'downloaded')
      return (
        <Button variant="primary" icon={<RotateCw className="size-3.5" />} onClick={() => void install()}>
          Restart & update
        </Button>
      )
    if (s.status === 'available')
      return (
        <Button variant="primary" icon={<Download className="size-3.5" />} onClick={() => void download()}>
          Download
        </Button>
      )
    if (s.status === 'downloading') return null
    return (
      <Button
        variant="secondary"
        disabled={s.status === 'unsupported' || checking}
        icon={checking ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
        onClick={async () => {
          setAsked(true)
          try {
            await check()
          } finally {
            setAsked(false)
          }
        }}
      >
        Check for updates
      </Button>
    )
  })()

  return (
    <div className="space-y-6">
      <SectionTitle>Updates</SectionTitle>
      <Surface className="relative overflow-hidden p-5 max-md:p-4">
        <motion.div
          className="pointer-events-none absolute -top-20 -right-16 size-64 rounded-full bg-grad blur-3xl"
          animate={{ opacity: s.status === 'downloaded' || s.status === 'downloading' ? 0.28 : 0.12 }}
          transition={{ duration: 0.8, ease }}
        />
        <div className="relative flex items-center gap-4 max-md:flex-wrap max-md:gap-3.5">
          <div className="grid size-14 shrink-0 place-items-center rounded-2xl border border-line bg-white/[0.04] max-md:size-12">
            <LogoMark size={36} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[15px] font-semibold">Stitch {s.current}</div>
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={`${s.status}-${line.text}`}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.2 }}
                className={cn('mt-0.5 flex items-center gap-1.5 text-[12.5px]', line.tone === 'good' && 'text-success', line.tone === 'accent' && 'text-accent', line.tone === 'bad' && 'text-danger', line.tone === 'muted' && 'text-fg-3')}
              >
                {line.icon}
                <span>{line.text}</span>
              </motion.div>
            </AnimatePresence>
          </div>
          <motion.div layout transition={spring} className="max-md:basis-full max-md:empty:hidden max-md:[&>button]:h-10 max-md:[&>button]:w-full">
            {action}
          </motion.div>
        </div>
        <AnimatePresence initial={false}>
          {s.status === 'downloading' && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="relative overflow-hidden">
              <ProgressBar value={(s.progress?.percent ?? 0) / 100} className="mt-4 h-1.5" />
              <div className="mt-2 flex justify-between text-[11.5px] text-fg-3 tabular-nums">
                <span>
                  {formatBytes(s.progress?.transferred ?? 0)} of {formatBytes(s.progress?.total ?? 0)}
                </span>
                <span>{formatBytes(s.progress?.bytesPerSecond ?? 0)}/s</span>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </Surface>

      <AnimatePresence initial={false}>
        {notes && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.3, ease }}>
            <div className="label-caps mb-2">What’s new in {s.releaseName || s.version}</div>
            <div className="prose-stitch max-h-[320px] overflow-y-auto rounded-2xl border border-line bg-white/[0.02] px-5 py-4 text-[13px]" dangerouslySetInnerHTML={{ __html: notes }} />
          </motion.div>
        )}
      </AnimatePresence>

      <div className="space-y-4">
        <SwitchRow
          label="Download updates automatically"
          help="Stitch checks GitHub when it starts and every few hours, downloads new versions in the background and asks before restarting."
          checked={settings.updates?.autoDownload !== false}
          onChange={(v) => void update({ updates: { autoDownload: v } })}
        />
        {!isPhone && s.status !== 'unsupported' && <Channel s={s} />}
        <Button variant="ghost" className="max-md:-ml-3.5" iconRight={<ArrowUpRight className="size-3.5" />} onClick={() => void invoke('sys:openExternal', s.channel === 'dev' ? DEV_RELEASES_URL : RELEASES_URL)}>
          All releases on GitHub
        </Button>
        {/* What went wrong, for the times something did: crashes, hangs, connection errors (logs/main.log). */}
        {!isPhone && (
          <Button variant="ghost" className="max-md:-ml-3.5" icon={<FileText className="size-3.5" />} onClick={() => void invoke('app:openLogs')}>
            Open logs folder
          </Button>
        )}
      </div>
      <CraftEngines />
    </div>
  )
}

const CRAFT_NAME: Record<CraftStatus['app'], { name: string; what: string; repo: string }> = {
  filmcraft: { name: 'FilmCraft', what: 'The Studio’s Edit tab — cutting, colour, titles, captions, sound and export.', repo: 'https://github.com/storytold/filmcraft' },
  effectcraft: { name: 'EffectCraft', what: 'The Studio’s Effects tab — compositions, motion graphics and effects.', repo: 'https://github.com/storytold/effectcraft' }
}

/** ArtCraft's engines behind the Studio: what runs, where from, and their own updates (checked, tested, then used). */
function CraftEngines(): React.JSX.Element {
  const status = useCraftStatus()
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  const [checking, setChecking] = useState(false)
  return (
    <div className="space-y-4">
      <SectionTitle>Studio engines</SectionTitle>
      <p className="-mt-2 text-[12.5px] text-fg-2">
        The Studio edits with ArtCraft’s open-source engines (MIT / Apache-2.0). They come with Stitch; when a new release is out, Stitch downloads it, checks it and only switches once it passes.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        {(status ?? []).map((e) => {
          const meta = CRAFT_NAME[e.app]
          const u = e.update
          const state =
            u.state === 'checking'
              ? 'Checking for a new version…'
              : u.state === 'downloading'
                ? `Downloading ${u.latest ?? ''}… ${u.progress !== undefined ? `${Math.round(u.progress * 100)}%` : ''}`
                : u.state === 'testing'
                  ? `Testing ${u.latest ?? ''}…`
                  : u.state === 'ready'
                    ? `Updated to ${u.latest} — used from the next session`
                    : u.state === 'error'
                      ? `Couldn’t update: ${u.error ?? 'unknown error'}`
                      : u.latest && u.latest !== e.version
                        ? `${u.latest} is available`
                        : u.checkedAt
                          ? `Up to date · checked ${timeAgo(u.checkedAt)}`
                          : 'Up to date'
          return (
            <Surface key={e.app} className="p-4">
              <div className="flex items-center gap-2">
                <span className="text-[13.5px] font-semibold">{meta.name}</span>
                <span className="font-mono text-[11.5px] text-fg-3">{e.version ?? (e.source === 'missing' ? 'not installed' : '')}</span>
                <span className="ml-auto text-[11px] text-fg-3">{e.source === 'bundled' ? 'Bundled' : e.source === 'updated' ? 'Updated' : e.source === 'dev' ? 'Dev build' : ''}</span>
              </div>
              <p className="mt-1 text-[12px] text-fg-2">{meta.what}</p>
              <div className={cn('mt-2 flex items-center gap-1.5 text-[12px]', u.state === 'error' ? 'text-danger' : u.state === 'ready' ? 'text-success' : 'text-fg-3')}>
                {(u.state === 'checking' || u.state === 'downloading' || u.state === 'testing') && <Spinner className="size-3.5" />}
                {state}
              </div>
              {u.state === 'downloading' && u.progress !== undefined && <ProgressBar value={u.progress} className="mt-2" />}
              <Button variant="ghost" size="sm" className="mt-2 -ml-2.5" iconRight={<ArrowUpRight className="size-3.5" />} onClick={() => void invoke('sys:openExternal', meta.repo)}>
                {meta.name} on GitHub
              </Button>
            </Surface>
          )
        })}
      </div>
      <SwitchRow
        label="Keep the Studio engines up to date"
        help="Checks their GitHub releases every few hours; a new version is checksum-verified and smoke-tested before Stitch uses it."
        checked={settings.craft?.autoUpdate !== false}
        onChange={(v) => void update({ craft: { autoUpdate: v } })}
      />
      <Button
        variant="secondary"
        size="sm"
        loading={checking}
        icon={<RefreshCw className="size-3.5" />}
        onClick={async () => {
          setChecking(true)
          try {
            await invoke('craft:checkUpdates')
          } catch (err) {
            toast.error('Couldn’t check the Studio engines', errorText(err))
          } finally {
            setChecking(false)
          }
        }}
      >
        Check the engines now
      </Button>
    </div>
  )
}
