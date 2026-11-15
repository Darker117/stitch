// Free GPU memory: live VRAM per GPU, what holds it (Stitch's engines, Strata, ComfyUI, LM Studio, Ollama)
// with an Unload per row and one "Free GPU memory" for all, and the other programs using the GPU.
import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Box, ChevronDown, Eraser, Layers, MemoryStick, MessageSquareText, Mic2, RefreshCw, Server, Workflow } from 'lucide-react'
import type { GpuHolder, GpuMemory as Mem } from '@shared/ipc'
import { errorText, invoke } from '@/lib/api'
import { cn, formatBytes } from '@/lib/utils'
import { rise, spring, stagger } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Badge, SectionTitle, Spinner } from '@/components/ui/misc'
import { freeSummary } from '@/lib/gpu-memory'
import { toast } from '@/stores/toast'

const ICON: Record<GpuHolder['kind'], React.ReactNode> = {
  llama: <MessageSquareText />,
  voice: <Mic2 />,
  comfy: <Workflow />,
  lmstudio: <Box />,
  ollama: <Box />,
  strata: <Layers />,
  haru: <AudioLines />
}

export function GpuMemoryPanel({ className }: { className?: string }): React.JSX.Element {
  const [mem, setMem] = useState<Mem | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [others, setOthers] = useState(false)
  const alive = useRef(true)
  const inFlight = useRef(false)
  const lastAt = useRef(0)

  const load = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    lastAt.current = Date.now()
    try {
      const m = await invoke('gpu:memory')
      if (alive.current) setMem(m)
    } catch {
      /* keep the last reading */
    } finally {
      inFlight.current = false
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void load()
    // Every 4 s while it's looked at; nothing while the window is hidden; every 15 s while another app has focus
    // (the meters may be on a second screen).
    const t = setInterval(() => {
      if (document.hidden) return
      if (document.documentElement.dataset.idle === 'true' && Date.now() - lastAt.current < 15_000) return
      void load()
    }, 4000)
    return () => {
      alive.current = false
      clearInterval(t)
    }
  }, [load])

  const free = async (ids?: string[]): Promise<void> => {
    setBusy(ids?.[0] ?? 'all')
    try {
      const r = await invoke('gpu:free', ids)
      const s = freeSummary(r)
      if (s.ok) toast.success(s.title, s.detail)
      else toast.error(s.title, s.detail)
    } catch (err) {
      toast.error('Couldn’t free GPU memory', errorText(err))
    } finally {
      setBusy(null)
      void load()
    }
  }

  const gpus = mem?.gpus ?? []
  const holders = mem?.holders ?? []
  const programs = mem?.others ?? []

  return (
    <div className={className}>
      <SectionTitle
        icon={<MemoryStick />}
        action={
          <div className="flex items-center gap-1.5">
            <IconButton label="Refresh" size="sm" onClick={() => void load()}>
              <RefreshCw className="size-3.5" />
            </IconButton>
            <Button variant="primary" size="sm" icon={<Eraser className="size-3.5" />} loading={busy === 'all'} disabled={!!busy || !holders.length} onClick={() => void free()}>
              Free GPU memory
            </Button>
          </div>
        }
      >
        GPU memory
      </SectionTitle>
      <p className="mt-1 text-[12.5px] text-fg-3">Unload every model Stitch, Strata, ComfyUI, LM Studio and Ollama keep on your GPUs. They load again the next time you use them.</p>

      {/* Per-GPU usage */}
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="mt-4 grid grid-cols-2 gap-2.5 max-md:grid-cols-1">
        {!mem && [0, 1].map((i) => <div key={i} className="h-[58px] animate-pulse rounded-xl border border-line bg-white/[0.02]" />)}
        {gpus.map((g) => {
          const pct = g.total ? g.used / g.total : 0
          return (
            <motion.div key={g.key} variants={rise} className="rounded-xl border border-line bg-white/[0.02] px-3.5 py-3">
              <div className="flex items-baseline justify-between gap-2 text-[12px]">
                <span className="min-w-0 truncate font-medium text-fg">
                  {g.label}
                  {g.pc !== 'This PC' && <span className="ml-1.5 font-normal text-fg-3">· {g.pc}</span>}
                </span>
                <span className="shrink-0 text-fg-3 tabular-nums">
                  {formatBytes(g.used)} / {formatBytes(g.total)}
                </span>
              </div>
              <div className="relative mt-2 h-1.5 overflow-hidden rounded-full bg-white/[0.08]">
                <motion.div className={cn('h-full rounded-full', pct > 0.9 ? 'bg-danger' : 'bg-grad')} initial={false} animate={{ width: `${Math.max(1.5, pct * 100)}%` }} transition={spring} />
              </div>
            </motion.div>
          )
        })}
      </motion.div>

      {/* What holds it */}
      <div className="mt-3 overflow-hidden rounded-2xl border border-line bg-white/[0.02]">
        <AnimatePresence initial={false}>
          {holders.map((h) => (
            <motion.div
              key={h.id}
              layout
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, height: 0 }}
              transition={spring}
              className="flex items-center gap-3 border-b border-line px-3.5 py-3 last:border-b-0"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-line bg-white/[0.04] text-fg-2 [&>svg]:size-4">{ICON[h.kind]}</span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[13px] font-medium">
                  <span className="truncate">{h.label}</span>
                  {h.pc && (
                    <Badge className="shrink-0 [&>svg]:size-3">
                      <Server /> {h.pc}
                    </Badge>
                  )}
                  {h.busy && (
                    <Badge tone="warning" className="shrink-0">
                      Working
                    </Badge>
                  )}
                </div>
                {h.detail && <div className="truncate text-[11.5px] text-fg-3">{h.detail}</div>}
              </div>
              {h.bytes ? <span className="shrink-0 text-[12px] text-fg-2 tabular-nums max-md:hidden">{formatBytes(h.bytes)}</span> : null}
              <Button size="sm" variant="secondary" loading={busy === h.id} disabled={!!busy} onClick={() => void free([h.id])}>
                Unload
              </Button>
            </motion.div>
          ))}
        </AnimatePresence>
        {mem && !holders.length && (
          <div className="flex items-center gap-2 px-3.5 py-3.5 text-[12.5px] text-fg-3">
            <span className="size-1.5 rounded-full bg-success" /> No models loaded — Stitch, ComfyUI, LM Studio and Ollama aren’t holding GPU memory.
          </div>
        )}
        {!mem && (
          <div className="flex items-center gap-2 px-3.5 py-3.5 text-[12.5px] text-fg-3">
            <Spinner className="size-3.5" /> Checking what’s loaded…
          </div>
        )}
      </div>

      {/* Other programs */}
      {programs.length > 0 && (
        <div className="mt-2">
          <button onClick={() => setOthers((o) => !o)} className="flex items-center gap-1.5 rounded-md px-1 py-1 text-[12px] text-fg-3 transition-colors hover:text-fg-2">
            <motion.span animate={{ rotate: others ? 0 : -90 }} transition={spring}>
              <ChevronDown className="size-3.5" />
            </motion.span>
            Other programs using GPU memory · {formatBytes(programs.reduce((n, p) => n + p.bytes, 0))}
          </button>
          <AnimatePresence initial={false}>
            {others && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25 }} className="overflow-hidden">
                <div className="mt-1 space-y-1 rounded-xl border border-line bg-white/[0.02] p-2.5">
                  {programs.map((p) => (
                    <div key={p.pid} className="flex items-center justify-between gap-3 px-1 text-[12px]">
                      <span className="min-w-0 truncate text-fg-2">
                        {p.self ? 'Stitch (this window, wallpaper)' : p.name}
                        <span className="ml-1.5 text-fg-3">pid {p.pid}</span>
                      </span>
                      <span className="shrink-0 text-fg-3 tabular-nums">{formatBytes(p.bytes)}</span>
                    </div>
                  ))}
                  <p className="px-1 pt-1 text-[11.5px] text-fg-3">Stitch doesn’t close other programs — quit them yourself to free their share.</p>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </div>
  )
}
