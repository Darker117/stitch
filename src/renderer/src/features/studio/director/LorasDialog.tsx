// The production's recommended LoRAs (`loras.ts`): for its video model and its keyframes' image model, what each is for
// (style, motion, camera, lip sync) and why, with Download (Civitai — the user's click) and Use (onto the production's
// clips or keyframes, trigger words included). In use ones say so; Remove takes one off.
import { useEffect, useMemo, useState } from 'react'
import { motion } from 'motion/react'
import { Check, Download, ExternalLink, Film, ImageIcon, Layers, RotateCcw, X } from 'lucide-react'
import type { Production } from '@shared/production'
import type { LoraRef } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { formatBytes } from '@/lib/utils'
import { rise, stagger } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Dialog, Tooltip } from '@/components/ui/overlay'
import { Badge, EmptyState, Skeleton } from '@/components/ui/misc'
import { useCivitai } from '@/features/models/store'
import { toast } from '@/stores/toast'
import { recommendLoras, applyLora, type LoraPick, type LoraRecommendations } from './loras'
import { updateProduction } from './production'

const PURPOSE: Record<LoraPick['purpose'], string> = { style: 'Style', motion: 'Motion', camera: 'Camera', 'lip sync': 'Lip sync', detail: 'Detail' }

/** Is a pick's LoRA on the production already (its clips or its keyframes)? */
function inUse(p: Production, pick: LoraPick): boolean {
  if (!pick.installed) return false
  const loras = pick.target === 'video' ? (p.videoLoras ?? []) : Array.isArray(p.image?.params?.loras) ? (p.image!.params!.loras as LoraRef[]) : []
  return loras.some((l) => l.name === pick.installed)
}

function remove(p: Production, pick: LoraPick): Production {
  if (pick.target === 'video') return { ...p, videoLoras: (p.videoLoras ?? []).filter((l) => l.name !== pick.installed) }
  const params = { ...(p.image?.params ?? {}) }
  params.loras = (Array.isArray(params.loras) ? (params.loras as LoraRef[]) : []).filter((l) => l.name !== pick.installed)
  return { ...p, image: { ...(p.image ?? {}), params } }
}

export function LorasDialog({ production: p, open, onOpenChange }: { production: Production; open: boolean; onOpenChange: (o: boolean) => void }): React.JSX.Element {
  const [recs, setRecs] = useState<LoraRecommendations | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const downloads = useCivitai((s) => s.downloads)
  const initDownloads = useCivitai((s) => s.initDownloads)
  useEffect(() => initDownloads(), [initDownloads])
  useEffect(() => {
    if (!open) return
    let gone = false
    setError(null)
    void recommendLoras(p)
      .then((r) => !gone && setRecs(r))
      .catch((err) => !gone && setError(errorText(err)))
    return () => {
      gone = true
    }
    // The production's look, kind and shots decide what to look for; a finished download re-reads what's installed.
  }, [open, p.look, p.kind, p.shots.length, tick]) // eslint-disable-line react-hooks/exhaustive-deps
  // A download that just finished: read again so its pick can be used.
  const done = useMemo(() => Object.values(downloads).filter((d) => d.status === 'done' && d.folder === 'loras').length, [downloads])
  useEffect(() => setTick((t) => t + 1), [done])

  const groups = useMemo(() => {
    const out = new Map<string, LoraPick[]>()
    for (const x of recs?.picks ?? []) out.set(`${x.target}|${x.recipeName}`, [...(out.get(`${x.target}|${x.recipeName}`) ?? []), x])
    return [...out]
  }, [recs])

  const download = async (x: LoraPick): Promise<void> => {
    try {
      await invoke('civitai:download', { modelId: x.modelId, versionId: x.versionId, fileId: x.fileId, folder: 'loras' })
      toast.info(`Downloading ${x.name}`, `${x.sizeMb ? `${formatBytes(x.sizeMb * 1024 * 1024)} ` : ''}from Civitai, into your LoRAs folder.`)
    } catch (err) {
      toast.error(`Couldn’t download ${x.name}`, errorText(err))
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      width={620}
      title={
        <span className="flex items-center gap-2.5">
          <span className="grid size-7 place-items-center rounded-lg bg-grad text-white">
            <Layers className="size-3.5" />
          </span>
          LoRAs for {p.title}
        </span>
      }
      description="Picked for what this production needs — its look, its camera moves, lip sync — among LoRAs made for exactly the models its shots run on."
      headerAction={
        <Tooltip content="Look again">
          <IconButton label="Look again" size="sm" onClick={() => (setRecs(null), setTick((t) => t + 1))}>
            <RotateCcw className="size-3.5" />
          </IconButton>
        </Tooltip>
      }
    >
      <div className="min-w-0 space-y-4 p-5">
        {error && <div className="rounded-xl border border-danger/25 bg-danger/10 p-3 text-[12px] text-danger">{error}</div>}
        {!recs && !error && (
          <div className="space-y-2">
            <Skeleton className="h-16" />
            <Skeleton className="h-16" />
            <Skeleton className="h-16" />
          </div>
        )}
        {recs && !recs.picks.length && <EmptyState icon={<Layers />} title="Nothing to suggest yet" body={recs.notes[0] ?? 'Civitai has no LoRAs for these models that fit this production.'} />}
        {groups.map(([key, picks]) => {
          const [target, name] = key.split('|')
          return (
            <section key={key} className="space-y-1.5">
              <div className="label-caps flex items-center gap-1.5">
                {target === 'video' ? <Film className="size-3.5" /> : <ImageIcon className="size-3.5" />}
                {target === 'video' ? `Clips · ${name}` : `Keyframes · ${name}`}
              </div>
              <motion.div variants={stagger()} initial="initial" animate="animate" className="divide-y divide-line rounded-xl border border-line">
                {picks.map((x) => {
                  const on = inUse(p, x)
                  const dl = Object.values(downloads).find((d) => d.versionId === x.versionId && (d.status === 'downloading' || d.status === 'queued'))
                  return (
                    <motion.div key={x.versionId} variants={rise} className="flex items-start gap-3 px-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[12.5px] font-semibold text-fg">{x.name}</span>
                          <Badge tone="accent">{PURPOSE[x.purpose]}</Badge>
                          {on && <Badge tone="success">In use</Badge>}
                        </div>
                        <div className="mt-0.5 truncate text-[11px] text-fg-3">
                          {[x.by && `by ${x.by}`, x.base, x.sizeMb ? formatBytes(x.sizeMb * 1024 * 1024) : '', x.downloads ? `${x.downloads.toLocaleString()} downloads` : ''].filter(Boolean).join(' · ')}
                        </div>
                        <div className="mt-1 text-[11.5px] leading-snug text-fg-2">
                          Because {x.why}.{x.trigger.length ? <span className="text-fg-3"> Trigger: {x.trigger.join(', ')}</span> : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Tooltip content="Its Civitai page">
                          <IconButton label={`Open ${x.name} on Civitai`} size="sm" onClick={() => void invoke('sys:openExternal', x.url)}>
                            <ExternalLink className="size-3.5" />
                          </IconButton>
                        </Tooltip>
                        {!x.installed ? (
                          <Button size="sm" variant="secondary" loading={!!dl} icon={<Download className="size-3.5" />} onClick={() => void download(x)}>
                            {dl ? `${dl.total ? Math.round((dl.received / dl.total) * 100) : 0}%` : 'Download'}
                          </Button>
                        ) : on ? (
                          <Button size="sm" variant="ghost" icon={<X className="size-3.5" />} onClick={() => void updateProduction(p.id, (cur) => remove(cur, x))}>
                            Remove
                          </Button>
                        ) : (
                          <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} onClick={() => void updateProduction(p.id, (cur) => applyLora(cur, x)).then(() => toast.success(`${x.name} is on the ${x.target === 'video' ? 'clips' : 'keyframes'}`, x.trigger.length ? `Its trigger words (${x.trigger.join(', ')}) are in the look.` : undefined))}>
                            Use
                          </Button>
                        )}
                      </div>
                    </motion.div>
                  )
                })}
              </motion.div>
            </section>
          )
        })}
        {!!recs?.notes.length && !!recs.picks.length && (
          <div className="space-y-1">
            {recs.notes.map((n) => (
              <p key={n} className="text-[11.5px] leading-snug text-fg-3">{n}</p>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  )
}
