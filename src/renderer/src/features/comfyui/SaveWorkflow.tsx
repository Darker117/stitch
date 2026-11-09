// Save the canvas's workflow into Stitch: what it makes and where it fits, the inputs Stitch will drive in it, what
// ComfyUI would refuse, then — once saved — where to use it (Generate, the kinds of picture in Settings → Images).
// Saved workflows are the recipes `workflow:<id>` (main `comfy/saved-workflows.ts`), listed by every picker of their kind.
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AlertTriangle, CircleCheck, ImageIcon, Save, Sparkles } from 'lucide-react'
import { workflowRecipeId, workflowUses, type ApiGraph, type ComfyWorkflowDoc, type WorkflowAnalysis, type WorkflowIssue } from '@shared/comfy-workflows'
import type { ImageUse } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { IMAGE_USES, saveImageChoice } from '@/lib/image-settings'
import { Button } from '@/components/ui/button'
import { Input, Textarea } from '@/components/ui/input'
import { Badge, Field, Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'

export const MAKES: Record<string, string> = {
  'image:text': 'Pictures from words',
  'image:image-edit': 'Edits of a picture',
  'image:reference': 'Pictures from several pictures',
  'video:first-frame': 'Clips from a start frame',
  'video:text': 'Clips from words',
  'video:reference': 'Clips from reference pictures',
  'audio:text': 'Sounds and music'
}

const INPUT_LABEL: Record<string, string> = {
  prompt: 'Prompt',
  negative: 'Negative prompt',
  lyrics: 'Lyrics',
  seed: 'Seed',
  steps: 'Steps',
  cfg: 'CFG',
  width: 'Size',
  height: 'Size',
  initImage: 'Start picture',
  denoise: 'Denoise',
  firstFrame: 'Start frame',
  lastFrame: 'End frame',
  duration: 'Length',
  refVideo: 'Reference clip'
}

/** The inputs Stitch drives, in words ("Pictures ×3", "Size"…). */
export function inputLabels(bindings: WorkflowAnalysis['bindings']): string[] {
  const out: string[] = []
  for (const b of bindings) {
    const n = bindings.filter((x) => x.key === b.key).length
    const label = b.key === 'images' ? (n > 1 ? `Pictures ×${n}` : 'Picture') : b.key === 'audios' ? (n > 1 ? `Sounds ×${n}` : 'Sound') : (INPUT_LABEL[b.key] ?? b.label)
    if (!out.includes(label)) out.push(label)
  }
  return out
}

interface Loaded {
  graph: ApiGraph
  ui?: unknown
  name?: string
  analysis?: WorkflowAnalysis
  issues: WorkflowIssue[]
  checked: boolean
}

export function SaveWorkflowDialog({ open, onOpenChange, connectorId }: { open: boolean; onOpenChange: (open: boolean) => void; connectorId?: string }): React.JSX.Element {
  const saved = useCollection('comfyWorkflows')
  const [loaded, setLoaded] = useState<Loaded | { error: string } | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [replace, setReplace] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<ComfyWorkflowDoc | null>(null)

  useEffect(() => {
    if (!open) return
    setLoaded(null)
    setDone(null)
    if (!connectorId) return setLoaded({ error: 'Open a ComfyUI first.' })
    let live = true
    void (async () => {
      try {
        const read = await invoke('comfy:canvasRead', connectorId)
        if (!read.ready) throw new Error('ComfyUI is still loading — try again in a moment.')
        if (!read.graph || !Object.keys(read.graph).length) throw new Error('The canvas is empty — build or open a workflow first.')
        const check = await invoke('comfy:validateWorkflow', read.graph, connectorId)
        if (!live) return
        const same = read.name ? saved.find((s) => s.name.toLowerCase() === read.name!.toLowerCase()) : undefined
        setName(same?.name ?? (read.name && !/^unsaved workflow/i.test(read.name) ? read.name : 'My workflow'))
        setDescription(same?.description ?? '')
        setReplace(same?.id)
        setLoaded({ graph: read.graph, ui: read.ui, name: read.name, analysis: check.analysis, issues: check.issues, checked: check.checked })
      } catch (err) {
        if (live) setLoaded({ error: errorText(err) })
      }
    })()
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once per opening
  }, [open, connectorId])

  const ok = loaded && !('error' in loaded) ? loaded : null
  const errors = ok?.issues.filter((i) => i.level === 'error') ?? []
  const warnings = ok?.issues.filter((i) => i.level === 'warning') ?? []
  const target = replace ? saved.find((s) => s.id === replace) : undefined

  const save = async (): Promise<void> => {
    if (!ok) return
    setBusy(true)
    try {
      const r = await invoke('comfy:saveWorkflow', { id: replace, name, description, graph: ok.graph, ui: ok.ui, connectorId })
      setDone(r.doc)
      toast.success(replace ? 'Workflow updated' : 'Workflow saved', `${r.doc.name} is now a model you can pick in Stitch.`)
    } catch (err) {
      toast.error('Couldn’t save it', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={done ? `${done.name} is ready` : 'Save to Stitch'}
      description={done ? 'Pick it wherever a model of its kind is picked.' : 'The workflow on the canvas becomes a model you can use anywhere in Stitch.'}
      width={560}
      footer={
        done ? (
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button variant="primary" icon={<Save className="size-3.5" />} disabled={!ok || !name.trim() || busy} onClick={() => void save()}>
              {busy ? 'Saving…' : target ? `Update “${target.name}”` : 'Save workflow'}
            </Button>
          </>
        )
      }
    >
      {done ? (
        <SavedNext doc={done} />
      ) : !loaded ? (
        <div className="grid h-40 place-items-center px-5">
          <Spinner className="size-10" label="Reading the canvas" />
        </div>
      ) : 'error' in loaded ? (
        <div className="m-5 flex items-start gap-2 rounded-xl border border-line px-3 py-3 text-[12.5px] text-fg-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          {loaded.error}
        </div>
      ) : (
        <div className="flex flex-col gap-4 px-5 py-4">
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Anime portraits, hires" maxLength={80} />
          </Field>
          {saved.length > 0 && (
            <div className="-mt-2 flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-3">
              {target ? (
                <>
                  Updates your saved “{target.name}”.
                  <button type="button" className="text-fg-2 underline-offset-2 hover:underline" onClick={() => setReplace(undefined)}>
                    Save as a new one instead
                  </button>
                </>
              ) : (
                'Saved as a new workflow.'
              )}
            </div>
          )}
          <Field label="What it’s for (optional)">
            <Textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Soft anime portraits with a hires fix" maxLength={400} />
          </Field>
          {ok?.analysis && (
            <div className="milled flex flex-col gap-2.5 rounded-xl px-3.5 py-3">
              <div className="flex items-center gap-2 text-[12.5px]">
                <Sparkles className="size-3.5 text-accent" />
                <span className="font-medium text-fg">{MAKES[`${ok.analysis.kind}:${ok.analysis.mode}`] ?? ok.analysis.kind}</span>
                <span className="text-fg-3">· {Object.keys(ok.graph).length} nodes</span>
              </div>
              <div>
                <div className="label-caps mb-1.5">Stitch fills in</div>
                <div className="flex flex-wrap gap-1.5">
                  {inputLabels(ok.analysis.bindings).map((l) => (
                    <Badge key={l} tone="accent">
                      {l}
                    </Badge>
                  ))}
                  {!ok.analysis.bindings.length && <span className="text-[12px] text-fg-3">Nothing — it always renders the same. Use a CLIP Text Encode for the prompt so Stitch can write it.</span>}
                </div>
              </div>
              <div>
                <div className="label-caps mb-1">Works in</div>
                <ul className="list-disc pl-4 text-[12px] leading-relaxed text-fg-2">
                  {workflowUses(ok.analysis).map((u) => (
                    <li key={u}>{u}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {ok && (errors.length > 0 || warnings.length > 0) && (
            <div className="flex flex-col gap-1.5">
              <div className="label-caps">{errors.length ? 'ComfyUI would refuse this' : 'Worth a look'}</div>
              {[...errors, ...warnings].slice(0, 8).map((i, n) => (
                <div key={n} className="flex items-start gap-2 text-[12px] leading-snug">
                  <AlertTriangle className={i.level === 'error' ? 'mt-0.5 size-3.5 shrink-0 text-danger' : 'mt-0.5 size-3.5 shrink-0 text-warning'} />
                  <span className="text-fg-2">
                    {i.message}
                    {i.options?.length ? <span className="text-fg-3"> Try: {i.options.slice(0, 3).join(', ')}</span> : null}
                  </span>
                </div>
              ))}
              {errors.length > 0 && <p className="text-[11.5px] text-fg-3">You can still save it and fix it later — Stitch lists it as not ready until it runs.</p>}
            </div>
          )}
          {ok && !ok.checked && <p className="text-[11.5px] text-fg-3">No ComfyUI answered, so it wasn’t checked.</p>}
          {ok && ok.checked && !errors.length && !warnings.length && (
            <div className="flex items-center gap-2 text-[12px] text-fg-2">
              <CircleCheck className="size-3.5 text-success" /> ComfyUI has every node and file it needs.
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

/** After saving: open it in Generate, or make it the model for a kind of picture. */
function SavedNext({ doc }: { doc: ComfyWorkflowDoc }): React.JSX.Element {
  const navigate = useNavigate()
  const recipeId = workflowRecipeId(doc.id)
  const uses = useMemo(() => (doc.kind === 'image' ? (Object.entries(IMAGE_USES) as [ImageUse, (typeof IMAGE_USES)[ImageUse]][]).filter(([, u]) => u.modes.includes(doc.mode)) : []), [doc])
  const [set, setSet] = useState<ImageUse[]>([])
  const openGenerate = (): void => {
    if (doc.kind === 'audio') return void navigate('/generate/audio')
    void import('@/features/canvas/entry').then((m) => m.recipeOnCanvas(recipeId, doc.kind))
  }
  return (
    <div className="flex flex-col gap-4 px-5 py-4">
      <ul className="list-disc pl-4 text-[12.5px] leading-relaxed text-fg-2">
        {workflowUses(doc).map((u) => (
          <li key={u}>{u}</li>
        ))}
      </ul>
      <Button variant="secondary" icon={<ImageIcon className="size-3.5" />} onClick={openGenerate} className="self-start">
        {doc.kind === 'audio' ? 'Open it in Generate' : 'Open it on the canvas'}
      </Button>
      {uses.length > 0 && (
        <div>
          <div className="label-caps mb-1.5">Use it for</div>
          <div className="flex flex-wrap gap-1.5">
            {uses.map(([use, u]) => {
              const on = set.includes(use)
              return (
                <button
                  key={use}
                  type="button"
                  data-on={on || undefined}
                  className="clay-ghost flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] text-fg-2 hover:text-fg data-[on]:text-fg"
                  onClick={() => {
                    saveImageChoice(use, { recipeId, params: {} })
                    setSet((s) => (s.includes(use) ? s : [...s, use]))
                  }}
                >
                  {on && <CircleCheck className="size-3.5 text-success" />}
                  {u.label}
                </button>
              )
            })}
          </div>
          <p className="mt-1.5 text-[11.5px] text-fg-3">Changes Settings → Images for that kind of picture. Story pictures pick their model in the story’s side panel.</p>
        </div>
      )}
    </div>
  )
}
