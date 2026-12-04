// Settings → Text engine → Runtime: which llama.cpp build runs (CUDA 12 / CUDA 13 / Vulkan / ROCm / CPU),
// installed builds, the newest release, updates (tried on the next load, the old build kept until
// the new one works) and removing old builds.
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Boxes, CircleArrowUp, ExternalLink, PackageCheck, RefreshCw, RotateCcw, Trash } from 'lucide-react'
import type { LlamaRuntime } from '@shared/llama'
import type { LlamaFlavorSetting } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes, timeAgo } from '@/lib/utils'
import { ease, springSoft } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { Badge, ProgressBar, SectionTitle, Spinner } from '@/components/ui/misc'
import { useLlama } from '@/stores/cluster'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { useLlamaRuntime } from './common'

const FLAVOR_LABEL: Record<string, string> = { cuda13: 'CUDA 13', cuda12: 'CUDA 12', vulkan: 'Vulkan', rocm: 'ROCm', cpu: 'CPU' }
const RELEASES = 'https://github.com/ggml-org/llama.cpp/releases'

export function EngineRuntime(): React.JSX.Element {
  const [rt, setRt] = useLlamaRuntime()
  const update = useSettings((s) => s.update)
  const llama = useLlama()
  const [checking, setChecking] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  if (!rt) {
    return (
      <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-fg-3">
        <Spinner className="size-3.5" /> Reading llama.cpp builds…
      </div>
    )
  }
  const current = rt.builds.find((b) => b.current)
  const next = rt.builds.find((b) => b.next)
  const failed = rt.builds.find((b) => b.failed)
  const effective = rt.flavor === 'auto' ? rt.auto : rt.flavor

  const act = async (id: string, fn: () => Promise<LlamaRuntime>, done?: string): Promise<void> => {
    setBusy(id)
    try {
      setRt(await fn())
      if (done) toast.success('llama.cpp', done)
    } catch (err) {
      toast.error('llama.cpp', errorText(err))
    } finally {
      setBusy(null)
    }
  }
  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      setRt(await invoke('llama:runtime', true))
    } finally {
      setChecking(false)
    }
  }
  const setFlavor = (flavor: LlamaFlavorSetting): void =>
    void update({ llama: { flavor } }).then(async () => {
      setRt(await invoke('llama:runtime', true))
    })

  return (
    <div className="space-y-7">
      <div className="space-y-3">
        <SectionTitle
          icon={<Boxes />}
          action={
            <Button size="sm" variant="ghost" loading={checking} icon={<RefreshCw className="size-3.5" />} onClick={() => void check()} className="max-md:h-9">
              Check for updates
            </Button>
          }
        >
          Engine
        </SectionTitle>
        <div className="flex flex-col gap-2">
          {rt.flavors.map((f) => {
            const active = rt.flavor === f.value
            const flavorKey = f.value === 'auto' ? rt.auto : f.value
            const have = rt.builds.filter((b) => b.flavor === flavorKey).sort((a, b) => Number(b.tag.slice(1)) - Number(a.tag.slice(1)))[0]
            return (
              <motion.button
                key={f.value}
                whileTap={f.ok ? { scale: 0.99 } : undefined}
                disabled={!f.ok}
                onClick={() => f.ok && !active && setFlavor(f.value)}
                className={cn(
                  'flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-[background,border-color] duration-200 max-md:flex-wrap',
                  active ? 'border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)]' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]',
                  !f.ok && 'cursor-not-allowed opacity-45 hover:bg-white/[0.03]'
                )}
              >
                <span className={cn('grid size-5 shrink-0 place-items-center rounded-full border transition-all duration-300', active ? 'border-transparent bg-grad' : 'border-line-strong')}>
                  <motion.span className="size-1.5 rounded-full bg-white" initial={false} animate={{ opacity: active ? 1 : 0, scale: active ? 1 : 0.4 }} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium">{f.label} llama.cpp</span>
                  {f.note && <span className="block text-[11.5px] text-fg-3">{f.note}</span>}
                </span>
                <span className="flex items-center gap-1.5 text-[11.5px] text-fg-3 tabular-nums max-md:ml-8">
                  {have ? <Badge tone="outline">{have.tag}</Badge> : f.ok && <span>Not installed</span>}
                  {rt.latest && active && have && Number(rt.latest.tag.slice(1)) > Number(have.tag.slice(1)) && (
                    <>
                      <span>→</span>
                      <Badge tone="accent">{rt.latest.tag}</Badge>
                    </>
                  )}
                </span>
              </motion.button>
            )
          })}
        </div>

        <div className="glass hairline space-y-3 rounded-2xl p-4 max-md:p-3.5">
          <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
            <PackageCheck className="size-4 text-accent" />
            <span className="font-medium">{current ? `Running ${current.tag} · ${FLAVOR_LABEL[current.flavor] ?? current.flavor}` : 'Not installed yet — the first load downloads it'}</span>
            {rt.latest && (
              <button onClick={() => void invoke('sys:openExternal', rt.latest!.url)} className="flex items-center gap-1 text-[11.5px] text-fg-3 transition hover:text-fg">
                Newest: {rt.latest.tag}
                {rt.latest.publishedAt && ` · ${timeAgo(Date.parse(rt.latest.publishedAt))}`}
                <ExternalLink className="size-3" />
              </button>
            )}
            <span className="ml-auto text-[11px] text-fg-3 max-md:ml-0 max-md:w-full">{rt.checkedAt ? `Checked ${timeAgo(rt.checkedAt)}` : 'Not checked yet'}</span>
          </div>
          {rt.checkError && <div className="text-[11.5px] text-warning">{rt.checkError}</div>}
          <AnimatePresence initial={false} mode="popLayout">
            {rt.downloading ? (
              <motion.div key="dl" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="space-y-2">
                <div className="flex items-center gap-2 text-[12px] text-fg-2">
                  <Spinner className="size-3.5" /> {rt.downloading.label}
                  {rt.downloading.progress !== undefined && <span className="text-fg-3 tabular-nums">{Math.round(rt.downloading.progress * 100)}%</span>}
                </div>
                <ProgressBar value={rt.downloading.progress} />
              </motion.div>
            ) : next ? (
              <motion.div key="next" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="rounded-xl border border-line bg-white/[0.03] px-3 py-2.5 text-[12px] text-fg-2">
                <b className="text-fg">{next.tag}</b> is downloaded — the text engine switches to it on the next load and keeps {current?.tag ?? 'the old build'} until it works.
              </motion.div>
            ) : rt.updateAvailable ? (
              <motion.div key="upd" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" icon={<CircleArrowUp className="size-3.5" />} loading={busy === 'update'} onClick={() => void act('update', () => invoke('llama:update'), 'The new build is used from the next load.')} className="max-md:h-9">
                  {current && current.flavor === effective ? `Update to ${rt.latest?.tag}` : `Get ${FLAVOR_LABEL[effective] ?? effective} ${rt.latest?.tag ?? ''}`}
                </Button>
                <span className="text-[11.5px] text-fg-3">Downloads in the background; nothing changes until the next load.</span>
              </motion.div>
            ) : (
              rt.latest && (
                <motion.div key="ok" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-[12px] text-success">
                  Up to date.
                </motion.div>
              )
            )}
          </AnimatePresence>
          {failed && (
            <div className="rounded-xl border border-warning/25 bg-warning/[0.06] px-3 py-2.5 text-[12px] text-warning">
              {failed.tag} couldn’t load a model ({failed.failed}) — still on {current?.tag}. Try it again with “Use”, or wait for the next build.
            </div>
          )}
          <SwitchRow label="Auto-update" help="Download new llama.cpp builds by themselves (checked every few hours). Linked PCs always install the build this PC runs." checked={rt.autoUpdate} onChange={(autoUpdate) => void update({ llama: { autoUpdate } }).then(() => invoke('llama:runtime').then(setRt))} />
        </div>
      </div>

      <div className="space-y-3">
        <SectionTitle
          icon={<PackageCheck />}
          action={
            <Button size="sm" variant="ghost" icon={<ExternalLink className="size-3.5" />} onClick={() => void invoke('sys:openExternal', current ? `${RELEASES}/tag/${current.tag}` : RELEASES)} className="max-md:h-9">
              Release notes
            </Button>
          }
        >
          Installed builds
        </SectionTitle>
        {rt.builds.length === 0 ? (
          <div className="rounded-xl border border-dashed border-line px-4 py-5 text-center text-[12.5px] text-fg-3">None yet — loading a model downloads the right build (about 150–600 MB).</div>
        ) : (
          <div className="flex flex-col gap-2">
            <AnimatePresence initial={false}>
              {rt.builds.map((b) => (
                <motion.div key={b.id} layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: -12 }} transition={springSoft} className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.025] px-3.5 py-2.5 max-md:flex-wrap">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[12.5px]">{b.tag}</span>
                      <Badge tone="outline">{FLAVOR_LABEL[b.flavor] ?? b.flavor}</Badge>
                      {b.current && <Badge tone="success">In use</Badge>}
                      {b.next && <Badge tone="accent">Next load</Badge>}
                      {b.failed && <Badge tone="warning">Failed</Badge>}
                    </div>
                    <div className="mt-0.5 text-[11px] text-fg-3 tabular-nums">{b.size ? formatBytes(b.size) : ' '}</div>
                  </div>
                  <div className="flex items-center gap-1.5 max-md:ml-auto">
                    <Button size="sm" variant="ghost" className="max-md:h-9" icon={<ExternalLink className="size-3.5" />} onClick={() => void invoke('sys:openExternal', `${RELEASES}/tag/${b.tag}`)}>
                      Notes
                    </Button>
                    {!b.current && (
                      <Button size="sm" variant="ghost" className="max-md:h-9" icon={<RotateCcw className="size-3.5" />} loading={busy === `use:${b.id}`} onClick={() => void act(`use:${b.id}`, () => invoke('llama:useBuild', b.id), `${b.tag} is used from the next load.`)}>
                        Use
                      </Button>
                    )}
                    {!b.current && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="max-md:h-9"
                        icon={<Trash className="size-3.5" />}
                        disabled={llama?.state === 'running' && llama.installed?.tag === b.tag && llama.installed.flavor === b.flavor}
                        loading={busy === `rm:${b.id}`}
                        onClick={() => void act(`rm:${b.id}`, () => invoke('llama:removeBuild', b.id))}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        )}
      </div>
    </div>
  )
}
