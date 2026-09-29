// A Stitch-run ComfyUI (this PC's or a linked PC's) on the GPUs page: honest state (starting… / stopping…),
// Start / Stop that show they're working, and — when it crashed or couldn't start — why, with its last log
// lines (a linked PC's come from that PC).
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AlertTriangle, Play, ScrollText, Square } from 'lucide-react'
import type { ComfyStatus } from '@shared/ipc'
import { errorText, invoke } from '@/lib/api'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Spinner, StatusDot } from '@/components/ui/misc'
import { Tooltip } from '@/components/ui/overlay'
import { toast } from '@/stores/toast'

/** "running", "starting…", "stopping…", "crashed", "couldn't start", "stopped". */
export function comfyStateText(c: ComfyStatus): string {
  if (c.processState === 'stopping') return 'stopping…'
  if (c.online) return 'running'
  if (c.processState === 'starting') return 'starting…'
  if (c.processState === 'crashed') return c.error && !c.log?.some((l) => l.includes('exited with code')) ? 'couldn’t start' : 'crashed'
  return c.processState === 'external' ? 'not reachable' : 'stopped'
}

export function comfyDot(c: ComfyStatus): 'online' | 'busy' | 'warn' | 'offline' {
  if (c.processState === 'stopping' || (!c.online && c.processState === 'starting')) return 'busy'
  if (c.online) return 'online'
  return c.processState === 'crashed' ? 'warn' : 'offline'
}

export function ComfyRow({ c, onLogs }: { c: ComfyStatus; onLogs: (lines: string[]) => void }): React.JSX.Element {
  const [pending, setPending] = useState<'start' | 'stop' | null>(null)
  // A click shows progress until the state it asked for is reported (or a while has passed).
  useEffect(() => {
    if (!pending) return
    const reached = pending === 'start' ? c.online || c.processState === 'starting' || c.processState === 'crashed' : !c.online && c.processState !== 'stopping'
    if (reached) {
      setPending(null)
      return
    }
    const t = setTimeout(() => setPending(null), 25_000)
    return () => clearTimeout(t)
  }, [pending, c.online, c.processState])
  const act = async (what: 'start' | 'stop'): Promise<void> => {
    setPending(what)
    try {
      await invoke(what === 'start' ? 'comfy:launch' : 'comfy:stop', c.connectorId)
    } catch (err) {
      setPending(null)
      toast.error(what === 'start' ? 'Could not start ComfyUI' : 'Could not stop ComfyUI', errorText(err))
    }
  }
  const up = c.online || c.processState === 'starting' || c.processState === 'running'
  const stopping = c.processState === 'stopping' || pending === 'stop'
  const starting = !c.online && (c.processState === 'starting' || pending === 'start')
  const failed = !c.online && c.processState === 'crashed' && pending !== 'start'
  const where = c.node ? `on ${c.node.name} · through the link` : c.url
  return (
    <div className="glass hairline rounded-xl px-4 py-3 max-md:px-3.5">
      <div className="flex items-center gap-3 max-md:flex-wrap">
        <StatusDot state={comfyDot(c)} />
        <div className="min-w-0 flex-1 max-md:basis-[calc(100%-2rem)]">
          <div className="text-[13px] font-medium">{c.name}</div>
          <div className="text-[11.5px] text-fg-3">
            {where} · {stopping ? 'stopping…' : starting ? 'starting…' : comfyStateText(c)}
            {c.online && !stopping ? ` · ${c.queueRemaining} queued` : ''}
          </div>
        </div>
        {(starting || stopping) && <Spinner className="size-3.5 text-fg-3" />}
        <Button size="sm" variant="ghost" className="max-md:ml-auto max-md:h-9" icon={<ScrollText className="size-3.5" />} onClick={async () => onLogs(await invoke('comfy:logs', c.connectorId).catch((e) => [errorText(e)]))}>
          Logs
        </Button>
        {up || stopping ? (
          c.nodeOwned ? (
            <Tooltip content={`Started on ${c.node?.name ?? 'that PC'} itself — stop it there`}>
              <span>
                <Button size="sm" className="max-md:h-9" icon={<Square className="size-3" />} disabled>
                  Stop
                </Button>
              </span>
            </Tooltip>
          ) : (
            <Button size="sm" className="max-md:h-9" icon={<Square className="size-3" />} loading={stopping} disabled={stopping} onClick={() => void act('stop')}>
              {stopping ? 'Stopping…' : 'Stop'}
            </Button>
          )
        ) : (
          <Button size="sm" className="max-md:h-9" icon={<Play className="size-3" />} loading={pending === 'start'} onClick={() => void act('start')}>
            {failed ? 'Try again' : 'Start'}
          </Button>
        )}
      </div>
      <AnimatePresence initial={false}>
        {failed && (c.error || c.log?.length) && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
            <div className="mt-2.5 rounded-lg border border-danger/20 bg-danger/[0.06] px-3 py-2">
              {c.error && (
                <div className="flex items-start gap-2 text-[12px] text-danger">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{c.error}</span>
                </div>
              )}
              {!!c.log?.length && (
                <pre className="selectable mt-1.5 max-h-28 overflow-auto font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-fg-3">{c.log.slice(-5).join('\n')}</pre>
              )}
            </div>
          </motion.div>
        )}
        {c.nodeOwned && (
          <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="mt-1.5 pl-5 text-[11px] text-fg-3">
            {c.node?.name ?? 'That PC'} started this ComfyUI itself and shares it — only {c.node?.name ?? 'that PC'} can stop it.
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}
