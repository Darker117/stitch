// What the canvas does with a node's media: Frame Capture (current / first / last frame → a connected Image node),
// Edit Video (trim → a new Video node, the source kept), and Save as Subject (a named set of references).
import { useEffect, useRef, useState } from 'react'
import { Camera, Pause, Play, Repeat } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { CanvasNodeData } from '@shared/canvas'
import type { Asset, ID } from '@shared/types'
import { VIDEO_EDIT_RECIPE } from '@shared/video-edit'
import { importFiles } from '@/components/media'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Dialog, Menu, MenuItem } from '@/components/ui/overlay'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { db } from '@/stores/db'
import { toast } from '@/stores/toast'
import { addNode, connect, docNow, nodeData, spotBeside, useCanvas } from './store'

const at = (id: ID): { x: number; y: number } => docNow().nodes.find((n) => n.id === id)?.position ?? { x: 0, y: 0 }

function videoEl(nodeId: ID): HTMLVideoElement | null {
  return document.querySelector<HTMLVideoElement>(`.react-flow__node[data-id="${CSS.escape(nodeId)}"] video`)
}

/** A frame of a Video node as a new Image node, connected to it so it can be a first / last frame or reference. */
export async function frameCapture(nodeId: ID, which: 'current' | 'first' | 'last'): Promise<void> {
  const d = nodeData(nodeId)
  const asset = d?.assetId ? db.get('assets', d.assetId) : undefined
  if (!asset || asset.kind !== 'video') return
  try {
    const canvasId = useCanvas.getState().id!
    let path: string
    if (which === 'last') path = await invoke('editor:lastFrame', asset.id)
    else path = (await invoke('editor:frameAt', asset.id, which === 'first' ? 0 : (videoEl(nodeId)?.currentTime ?? 0))).path
    const [frame] = await importFiles([path], { origin: { type: 'canvas', id: canvasId, sub: nodeId }, name: `${d!.label} - ${which === 'last' ? 'Last frame' : which === 'first' ? 'First frame' : 'Frame'}` })
    if (!frame) return
    const data = { assetId: frame.id, takes: [frame.id], source: 'upload' as const, label: frame.name.slice(0, 60), naturalWidth: frame.width, naturalHeight: frame.height }
    const id = addNode('image', spotBeside(nodeId, 'image', data), data)
    connect(nodeId, id)
  } catch (err) {
    toast.error('Couldn’t capture the frame', errorText(err))
  }
}

export function FrameCaptureMenu({ nodeId, trigger }: { nodeId: ID; trigger: React.ReactNode }): React.JSX.Element {
  return (
    <Menu trigger={trigger} side="top">
      <MenuItem icon={<Camera />} onSelect={() => void frameCapture(nodeId, 'current')}>
        Capture Current Frame
      </MenuItem>
      <MenuItem icon={<Camera />} onSelect={() => void frameCapture(nodeId, 'first')}>
        Capture First Frame
      </MenuItem>
      <MenuItem icon={<Camera />} onSelect={() => void frameCapture(nodeId, 'last')}>
        Capture Last Frame
      </MenuItem>
    </Menu>
  )
}

/** Edit with Words: a Video Edit node (Ditto) wired from this clip, selected so its panel takes the instruction. */
export function editWithWords(nodeId: ID): void {
  const d = nodeData(nodeId)
  if (!d?.assetId) return
  const id = addNode('video', spotBeside(nodeId, 'video'), { label: `${d.label} - Edited`.slice(0, 80), gen: { prompt: '', params: {}, recipeId: VIDEO_EDIT_RECIPE, mode: 'edit' } })
  connect(nodeId, id)
}

export function openVideoEditor(nodeId: ID): void {
  useCanvas.setState({ videoEdit: nodeId })
}

const clock = (s: number): string => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`

/** Edit Video: drag the handles to keep a range, play / loop it, confirm → a new Video node from it. */
export function VideoTrimDialog(): React.JSX.Element | null {
  const nodeId = useCanvas((s) => s.videoEdit)
  const d = nodeId ? (useCanvas.getState().nodes.find((n) => n.id === nodeId)?.data as CanvasNodeData | undefined) : undefined
  const asset = d?.assetId ? db.get('assets', d.assetId) : undefined
  const close = (): void => useCanvas.setState({ videoEdit: null })
  return <Dialog open={!!nodeId && !!asset} onOpenChange={(o) => !o && close()} title="Edit Video" width={760}>{asset && nodeId ? <Trim key={asset.id} nodeId={nodeId} asset={asset} onDone={close} /> : <span />}</Dialog>
}

function Trim({ nodeId, asset, onDone }: { nodeId: ID; asset: Asset; onDone: () => void }): React.JSX.Element {
  const video = useRef<HTMLVideoElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const total = asset.duration ?? 0
  const [range, setRange] = useState<[number, number]>([0, total])
  const [now, setNow] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [loop, setLoop] = useState(true)
  const [snap, setSnap] = useState(false)
  const [busy, setBusy] = useState(false)
  const dur = total || video.current?.duration || 0
  useEffect(() => {
    const v = video.current
    if (!v) return
    const tick = (): void => {
      setNow(v.currentTime)
      if (v.currentTime >= range[1]) {
        if (loop) v.currentTime = range[0]
        else v.pause()
      }
    }
    v.addEventListener('timeupdate', tick)
    return () => v.removeEventListener('timeupdate', tick)
  }, [range, loop])
  const toTime = (clientX: number): number => {
    const r = track.current!.getBoundingClientRect()
    const t = Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * (dur || 1)
    return snap ? Math.round(t) : t
  }
  const drag = (k: 0 | 1) => (e: React.PointerEvent): void => {
    e.preventDefault()
    const move = (ev: PointerEvent): void => {
      const t = toTime(ev.clientX)
      setRange((r) => (k === 0 ? [Math.min(t, r[1] - 0.2), r[1]] : [r[0], Math.max(t, r[0] + 0.2)]))
      if (video.current) video.current.currentTime = t
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const pct = (t: number): string => `${dur ? (t / dur) * 100 : 0}%`
  const confirm = async (): Promise<void> => {
    setBusy(true)
    try {
      const canvasId = useCanvas.getState().id!
      const out = await invoke('canvas:trimVideo', asset.id, range[0], range[1], { type: 'canvas', id: canvasId, sub: nodeId })
      const d = docNow().nodes.find((n) => n.id === nodeId)
      const data = { assetId: out.id, takes: [out.id], source: 'upload' as const, label: `${d?.data.label ?? 'Video'} - Trimmed`.slice(0, 80), naturalWidth: out.width, naturalHeight: out.height, duration: out.duration }
      const id = addNode('video', d ? spotBeside(nodeId, 'video', data) : at(nodeId), data)
      connect(nodeId, id)
      toast.success('Video trimmed')
      onDone()
    } catch (err) {
      toast.error('Unable to trim the video. Please try again.', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-4 p-5 max-md:p-4">
      <video ref={video} src={fileUrl(asset.path)} className="max-h-[52vh] w-full rounded-2xl bg-black object-contain" playsInline onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onLoadedMetadata={(e) => !total && setRange([0, e.currentTarget.duration])} />
      <div ref={track} className="milled relative h-10 rounded-xl">
        <div className="absolute inset-y-0 rounded-xl bg-[color-mix(in_oklab,var(--accent)_22%,transparent)] [box-shadow:inset_0_0_0_1.5px_var(--accent)]" style={{ left: pct(range[0]), width: `calc(${pct(range[1])} - ${pct(range[0])})` }} />
        <div className="absolute inset-y-1 w-0.5 rounded bg-fg" style={{ left: pct(now) }} />
        {([0, 1] as const).map((k) => (
          <button key={k} type="button" aria-label={k === 0 ? 'Trim start' : 'Trim end'} onPointerDown={drag(k)} className="clay absolute top-1/2 h-8 w-3 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize rounded-md" style={{ left: pct(range[k]) }} />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          icon={playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
          onClick={() => {
            const v = video.current
            if (!v) return
            if (playing) return v.pause()
            if (v.currentTime < range[0] || v.currentTime >= range[1]) v.currentTime = range[0]
            void v.play()
          }}
        >
          Play selection
        </Button>
        <label className="flex items-center gap-2 text-[12px] text-fg-2">
          <Repeat className="size-3.5" /> Loop selection <Switch size="sm" checked={loop} onChange={setLoop} />
        </label>
        <label className="flex items-center gap-2 text-[12px] text-fg-2">
          Snap to whole seconds <Switch size="sm" checked={snap} onChange={setSnap} />
        </label>
        <span className="ml-auto text-[12px] text-fg-3 tabular-nums">
          {clock(range[0])} – {clock(range[1])} · {(range[1] - range[0]).toFixed(1)} s
        </span>
        <Button variant="primary" loading={busy} onClick={() => void confirm()}>
          Confirm trim
        </Button>
      </div>
    </div>
  )
}

/** Save nodes as a Subject (a named set of references), or add them to one. */
export function saveAsSubject(nodeIds: ID[]): void {
  useCanvas.setState({ subjectDraft: nodeIds })
}

export function SubjectDialog(): React.JSX.Element | null {
  const draft = useCanvas((s) => s.subjectDraft)
  const [name, setName] = useState('')
  const close = (): void => useCanvas.setState({ subjectDraft: null })
  const items: { assetId?: ID; text?: string }[] = []
  for (const id of draft ?? []) {
    const d = nodeData(id)
    if (d?.assetId) items.push({ assetId: d.assetId })
    else if (d?.content) items.push({ text: d.content })
  }
  return (
    <Dialog
      open={!!draft}
      onOpenChange={(o) => !o && close()}
      title="Save as Subject"
      description="A Subject keeps related references together — a character’s views, a place’s pictures — to add to any canvas."
      width={420}
      footer={
        <Button
          variant="primary"
          disabled={!name.trim() || !items.length}
          onClick={async () => {
            await db.put('canvasSubjects', { id: nanoid(), name: name.trim().slice(0, 120), items, createdAt: Date.now(), updatedAt: Date.now() })
            toast.success('Subject saved', 'It’s in Asset management → Subject.')
            setName('')
            close()
          }}
        >
          Save
        </Button>
      }
    >
      <div className={cn('flex flex-col gap-3 p-5 max-md:p-4')}>
        <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Enter a subject name" maxLength={120} />
        <p className="text-[12px] text-fg-3">{items.length ? `${items.length} item${items.length === 1 ? '' : 's'} from the canvas` : 'This node has nothing to save yet.'}</p>
      </div>
    </Dialog>
  )
}
