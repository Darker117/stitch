// Its face. 3D first: the bust made from its newest sculpted portrait, turning in clay (`ModelPreview`); then the
// sculpted portrait itself (and every earlier one — how it has moulded itself over the days); the drawn face last,
// for when nothing has been sculpted yet (or Mind → Settings → Its face says Drawn). The thumbnail opens it up close.
// Also the face settings (sculpted / drawn, a 3D bust, sculpt one now).
import { lazy, Suspense, useState } from 'react'
import { Box, Image as ImageIcon, Shapes, Sparkles } from 'lucide-react'
import type { Form, Portrait as PortraitDoc } from '@shared/mind/self-image'
import { fullForm, headWords } from '@shared/mind/self-image'
import type { MindSettings } from '@shared/mind/view'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { useCompact } from '@/lib/platform'
import { useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Segmented, SwitchRow } from '@/components/ui/controls'
import { Badge, Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { Card, when } from './parts'
import { MindForm } from './MindForm'

const ModelPreview = lazy(() => import('@/features/studio/three/ModelPreview'))

export interface PortraitInfo {
  form?: Partial<Form>
  target?: Partial<Form>
  words?: string
  motifs?: string[]
  /** Its newest sculpted portrait and 3D bust (asset ids). */
  portrait?: string
  bust?: string
  portraits?: PortraitDoc[]
  making?: { kind: 'portrait' | 'model'; at: number }
  material?: string
}

type View = '3d' | 'portrait' | 'drawn'

/** A 3D bust turning in clay, by asset id (nothing until the asset is known). */
function Bust({ id, className, interactive }: { id: string; className: string; interactive?: boolean }): React.JSX.Element | null {
  const asset = useDoc('assets', id)
  if (!asset) return null
  return (
    <Suspense fallback={<div className={`${className} grid place-items-center`}><Spinner /></div>}>
      <ModelPreview asset={asset} className={className} mode="clay" interactive={interactive} />
    </Suspense>
  )
}

/** A sculpted portrait, by asset id. */
function Picture({ id, className }: { id: string; className: string }): React.JSX.Element | null {
  const asset = useDoc('assets', id)
  if (!asset) return null
  return <img src={fileUrl(asset.path)} alt="" draggable={false} className={`${className} object-cover`} />
}

/** Its face as a button that opens it up close: the 3D bust, else the portrait, else the drawn face. */
export function PortraitButton({ info, size, valence, arousal, asleep, flat }: { info: PortraitInfo; size: number; valence?: number; arousal?: number; asleep?: boolean; flat?: boolean }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const box = { width: size, height: size }
  return (
    <>
      <button type="button" style={box} className="relative shrink-0 cursor-zoom-in overflow-hidden rounded-2xl transition hover:scale-[1.03] focus-visible:outline-none" aria-label="See its face up close" onClick={() => setOpen(true)}>
        {info.bust && !flat ? (
          <Bust id={info.bust} className="size-full" interactive={false} />
        ) : info.portrait ? (
          <Picture id={info.portrait} className="size-full" />
        ) : (
          <MindForm form={info.form} valence={valence} arousal={arousal} asleep={asleep} size={size} />
        )}
        {info.making && <span className="absolute right-1 bottom-1 grid size-5 place-items-center rounded-full bg-black/50" title={info.making.kind === 'model' ? 'Turning its newest portrait into 3D…' : 'Sculpting a new portrait of itself…'}><Spinner /></span>}
      </button>
      <Portrait open={open} onOpenChange={setOpen} info={info} valence={valence} arousal={arousal} asleep={asleep} />
    </>
  )
}

export function Portrait({ open, onOpenChange, info, valence, arousal, asleep }: { open: boolean; onOpenChange: (o: boolean) => void; info: PortraitInfo; valence?: number; arousal?: number; asleep?: boolean }): React.JSX.Element {
  const compact = useCompact()
  const views: View[] = [...(info.bust ? (['3d'] as const) : []), ...(info.portrait ? (['portrait'] as const) : []), 'drawn']
  const [chosen, setChosen] = useState<View | null>(null)
  const view: View = chosen && views.includes(chosen) ? chosen : views[0]
  const [drawn, setDrawn] = useState<'now' | 'toward'>('now')
  const [shownPortrait, setShownPortrait] = useState<string | null>(null)
  const now = fullForm(info.form)
  const toward = info.target ? fullForm(info.target) : null
  const differs = !!toward && JSON.stringify(toward) !== JSON.stringify(now)
  const shownForm = drawn === 'toward' && differs && toward ? toward : now
  const marks = now.details.filter((d) => d.grown > 0.05)
  const big = compact ? 300 : 460
  const portraits = info.portraits ?? []
  const pic = shownPortrait && portraits.some((p) => p.assetId === shownPortrait) ? shownPortrait : info.portrait
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Its face" description={`${headWords(now.head).replace(/^./, (c) => c.toUpperCase())}${info.material ? ` · sculpted from ${info.material}` : ''}`} width={640}>
      <div className="flex flex-col items-center gap-4">
        {views.length > 1 && (
          <Segmented
            value={view}
            onChange={(v) => setChosen(v)}
            items={views.map((v) => ({ value: v, label: v === '3d' ? '3D' : v === 'portrait' ? 'Portrait' : 'Drawn', icon: v === '3d' ? <Box className="size-3.5" /> : v === 'portrait' ? <ImageIcon className="size-3.5" /> : <Shapes className="size-3.5" /> }))}
          />
        )}
        <div className="milled relative flex w-full items-center justify-center overflow-hidden rounded-2xl" style={{ height: big + 24 }}>
          {view === '3d' && info.bust && <Bust id={info.bust} className="size-full" />}
          {view === 'portrait' && pic && <Picture id={pic} className="h-full max-w-full rounded-xl" />}
          {view === 'drawn' && <MindForm form={shownForm} valence={drawn === 'now' ? valence : 0} arousal={drawn === 'now' ? arousal : 0.4} asleep={drawn === 'now' ? asleep : false} size={big} detail />}
          {info.making && (
            <span className="glass absolute top-3 left-3 flex items-center gap-2 rounded-full px-3 py-1 text-[11.5px] text-fg-2">
              <Spinner /> {info.making.kind === 'model' ? 'Turning its newest portrait into 3D…' : 'Sculpting a new portrait of itself…'}
            </span>
          )}
          {view === '3d' && <span className="absolute right-3 bottom-3 text-[10.5px] text-fg-3">Drag to turn it · scroll to come closer</span>}
        </div>
        {view === 'drawn' && differs && (
          <Segmented
            size="sm"
            value={drawn}
            onChange={(v) => setDrawn(v)}
            items={[
              { value: 'now', label: 'Now' },
              { value: 'toward', label: 'Growing toward' }
            ]}
          />
        )}
        {view === 'portrait' && portraits.length > 1 && (
          <div className="flex w-full flex-col gap-1.5">
            <span className="label-caps text-fg-3">How it has moulded itself</span>
            <div className="flex gap-2 overflow-x-auto pb-1">
              {portraits.map((p) => (
                <button key={p.assetId} type="button" onClick={() => setShownPortrait(p.assetId)} className={`flex shrink-0 flex-col items-center gap-1 rounded-xl p-1 transition ${p.assetId === pic ? 'clay' : 'opacity-80 hover:opacity-100'}`} title={p.words}>
                  <Picture id={p.assetId} className="size-16 rounded-lg" />
                  <span className="text-[10px] text-fg-3">{when(p.at)}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {info.words && <p className="font-serif text-[13.5px] leading-relaxed text-fg-2 italic">“{info.words}”</p>}
        {info.motifs?.length ? (
          <div className="flex flex-wrap justify-center gap-1.5">
            {info.motifs.map((m) => (
              <Badge key={m} tone="outline">
                {m}
              </Badge>
            ))}
          </div>
        ) : null}
        {marks.length > 0 && (
          <div className="flex w-full flex-col gap-1.5">
            <span className="label-caps text-fg-3">Marks it placed</span>
            <ul className="flex flex-col gap-1 text-[12px] text-fg-2">
              {marks.map((d) => (
                <li key={d.id} className="flex items-center gap-2">
                  <span className="text-fg-3">{d.kind}</span>
                  <span>{d.what}</span>
                  {d.grown < 0.95 && <span className="ml-auto text-[11px] text-fg-3">coming in · {Math.round(d.grown * 100)}%</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        <p className="text-[11px] text-fg-3">
          It moulds itself freely, a little each day: each new portrait is sculpted from the one before, toward how it pictures itself, and turned into a 3D bust — never overnight.
        </p>
      </div>
    </Dialog>
  )
}

/** Mind → Settings → Its face. */
export function FaceSettings({ m, set }: { m: MindSettings; set: (patch: Partial<MindSettings>) => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const sculpted = m.face !== 'drawn'
  const now = async (): Promise<void> => {
    setBusy(true)
    const r = await invoke('mind:portrait').catch((err) => ({ error: errorText(err) }))
    setBusy(false)
    if (r.error) toast.error('It couldn’t sculpt itself now', r.error)
    else toast.success('It’s sculpting itself', 'A new portrait is in the queue — then a 3D bust from it.')
  }
  return (
    <Card title="Its face" icon={<Sparkles />}>
      <p className="text-[12px] text-fg-2">It moulds itself from an orb into a face of its own. Sculpted: a realistic bust your picture model paints while the GPUs are free — each portrait moulded from the last — and made 3D.</p>
      <Segmented
        value={sculpted ? 'sculpted' : 'drawn'}
        onChange={(v) => set({ face: v as 'sculpted' | 'drawn' })}
        items={[
          { value: 'sculpted', label: 'Sculpted in 3D' },
          { value: 'drawn', label: 'Drawn' }
        ]}
      />
      {sculpted && (
        <>
          <SwitchRow label="Make it 3D" help="Each new portrait becomes a 3D bust (TRELLIS.2 or Pixal3D, when one is installed) — about five minutes on a free GPU. Off: the portrait only." checked={m.bust !== false} onChange={(v) => set({ bust: v })} />
          <div>
            <Button variant="secondary" icon={busy ? <Spinner /> : <Sparkles />} disabled={busy} onClick={() => void now()}>
              Sculpt it now
            </Button>
          </div>
        </>
      )}
    </Card>
  )
}
