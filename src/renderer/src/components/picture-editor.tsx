// Edit picture (the lightbox's Edit on any picture in the library): boxes drawn over the picture, two ways —
// - Change parts: an image editor changes only what the boxes say (Qwen Image 2.1 Edit reads the boxes outlined on
//   the picture; editors that read none — Flux.2 Klein, Kontext — get the boxes in words);
// - Make it again: a picture made on a layout model (MOSS-Image, Ideogram 4, or Qwen Image / Klein with boxes in
//   words) rendered again with its boxes moved, added or rewritten — same prompt, same seed.
// Find text = the text reader (main `services/ocr`) puts a box around every line of words in the picture with what it
// reads, so retyping a sign or a bubble is changing its words.
import { useEffect, useMemo, useState } from 'react'
import { ScanText, Wand2 } from 'lucide-react'
import type { Asset, GenRequest, ID, RecipeInfo, ShotLine } from '@shared/types'
import { normalizeBoxes, proseLayout, type LayoutBox, type LayoutMode } from '@shared/layout'
import { errorText, invoke } from '@/lib/api'
import { withEditSettings } from '@/lib/characters'
import { useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { LayoutEditor } from './layout-editor'
import { Button } from './ui/button'
import { Textarea } from './ui/input'
import { Dialog, Select } from './ui/overlay'

interface Way {
  key: string
  label: string
  hint: string
  recipe: RecipeInfo
  /** 'edit' = changes parts of this picture; else the layout model's own boxes (make it again). */
  mode: LayoutMode
  remake: boolean
}

/** Params of the picture that aren't settings to make it again with (what Stitch noted on it). */
const NOT_SETTINGS = /^(?:story|production|shot|lettering|inspection|chainedFrom|userImages|burnedFrom|comfyPromptId|connectorId|editedFrom)/

/**
 * A story still's own notes carried onto its edit (the turn takes it: main's adventure hook), so its bubbles still
 * read: the lines go along, lettered again where the boxes say (`line<n>` = the n-th line's bubble) and read back by
 * the lettering check once it's in; a bubble whose box was removed is Stitch's to draw.
 */
function carryStory(asset: Asset, boxes?: LayoutBox[]): Record<string, unknown> {
  const p = asset.params ?? {}
  const out = Object.fromEntries(Object.entries(p).filter(([k]) => /^story(?:Lines|People|Lettering|Page|PageStyle|TextSig|Setting|Place)$/.test(k)))
  if (Array.isArray(p.storyLines)) {
    out.storyLines = (p.storyLines as ShotLine[]).map((l, i) => {
      const { lettered: _, ...line } = l
      if (!boxes) return line
      const b = boxes.find((x) => x.id === `line${i + 1}`)
      return b ? { ...line, text: b.text?.trim() || line.text, box: { x: b.x, y: b.y, w: b.w, h: b.h } } : { ...line, box: undefined }
    })
  }
  return out
}

const editorMode = (r: RecipeInfo): boolean => r.params.some((p) => p.type === 'layout' && p.layout === 'edit')
const layoutMode = (r: RecipeInfo | undefined): LayoutMode | undefined => r?.params.find((p) => p.type === 'layout' && p.layout !== 'edit')?.layout as LayoutMode | undefined

function waysFor(asset: Asset | undefined, recipes: RecipeInfo[]): Way[] {
  if (!asset) return []
  const out: Way[] = []
  const own = recipes.find((r) => r.id === asset.recipeId && r.available)
  const ownLayout = layoutMode(own)
  if (own && ownLayout) out.push({ key: 'remake', label: `Make it again with these boxes · ${own.name}`, hint: 'The same prompt and seed, with the boxes as you set them.', recipe: own, mode: ownLayout, remake: true })
  const editors = recipes.filter((r) => r.kind === 'image' && r.available && (editorMode(r) || r.mode === 'image-edit' || r.mode === 'reference'))
  for (const r of editors.sort((a, b) => Number(editorMode(b)) - Number(editorMode(a)))) {
    out.push({ key: `edit:${r.id}`, label: `Change the boxed parts · ${r.name}`, hint: editorMode(r) ? 'Only what’s inside the boxes changes; everything else stays exactly as it is.' : 'This editor reads no boxes: they go to it in words, so the rest of the picture may shift a little.', recipe: r, mode: 'edit', remake: false })
  }
  return out
}

export default function PictureEditor({ assetId, open, onOpenChange }: { assetId: ID; open: boolean; onOpenChange: (o: boolean) => void }): React.JSX.Element {
  const asset = useDoc('assets', assetId)
  const recipes = useGen((s) => s.recipes)
  const ways = useMemo(() => waysFor(asset ?? undefined, recipes), [asset, recipes])
  const [key, setKey] = useState<string>()
  const way = ways.find((w) => w.key === key) ?? ways[0]
  const madeWith = useMemo(() => normalizeBoxes(asset?.params?.boxes), [asset?.params?.boxes])
  const [layout, setLayout] = useState<LayoutBox[]>(madeWith)
  const [parts, setParts] = useState<LayoutBox[]>([])
  const [instruction, setInstruction] = useState('')
  // What Find text read in each box it made: a box left as it was isn't lettered again.
  const [found, setFound] = useState<Record<string, { text: string; desc: string }>>({})
  const [reading, setReading] = useState(false)
  const [sending, setSending] = useState(false)
  useEffect(() => {
    if (!open) return
    setLayout(madeWith)
    setParts([])
    setInstruction('')
    setFound({})
    setKey(undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, assetId])
  const boxes = way?.remake ? layout : parts
  const setBoxes = way?.remake ? setLayout : setParts
  const aspect = asset?.width && asset.height ? asset.width / asset.height : 1

  const findText = async (): Promise<void> => {
    setReading(true)
    try {
      const r = await invoke('ocr:read', { assetId })
      if (!r.lines.length) return void toast.info('No text found', 'The text reader found no words in this picture.')
      const found: LayoutBox[] = r.lines.map((l, i) => {
        const px = l.w * 0.06
        const py = l.h * 0.25
        const x = Math.max(0, l.x - px)
        const y = Math.max(0, l.y - py)
        return { id: `ocr${Date.now().toString(36)}${i}`, kind: 'text', x, y, w: Math.min(1 - x, l.w + 2 * px), h: Math.min(1 - y, l.h + 2 * py), desc: 'the same lettering style, colour and size', text: l.text }
      })
      // A line already boxed (by Find text before, or by hand) isn't boxed again.
      const fresh = found.filter((f) => !boxes.some((b) => b.kind === 'text' && Math.abs(b.x - f.x) < 0.02 && Math.abs(b.y - f.y) < 0.02))
      setBoxes([...boxes, ...fresh])
      setFound((f) => ({ ...f, ...Object.fromEntries(fresh.map((b) => [b.id, { text: b.text ?? '', desc: b.desc }])) }))
      toast.success(`Found ${r.lines.length} line${r.lines.length === 1 ? '' : 's'} of text`, 'Change the words in a box to have them lettered again.')
    } catch (err) {
      toast.error('Couldn’t read the text', errorText(err))
    } finally {
      setReading(false)
    }
  }

  const send = async (): Promise<void> => {
    if (!asset || !way) return
    const unchanged = (b: LayoutBox): boolean => !!found[b.id] && found[b.id].text === (b.text ?? '').trim() && found[b.id].desc === b.desc && b.kind === 'text'
    const usable = boxes.filter((b) => (b.desc.trim() || (b.kind === 'text' && b.text?.trim())) && (way?.remake || !unchanged(b)))
    if (!way.remake && !usable.length && !instruction.trim()) return void toast.info('Nothing to change', 'Draw a box around a part and say what it becomes, or write what to change.')
    setSending(true)
    try {
      const origin: GenRequest['origin'] = asset.origin && ['adventure', 'generate', 'chat', 'timeline'].includes(asset.origin.type) && asset.origin.sub !== 'cover-option' ? asset.origin : { type: 'generate', id: 'image' }
      let req: GenRequest
      if (way.remake) {
        const kept = Object.fromEntries(Object.entries(asset.params ?? {}).filter(([k]) => !NOT_SETTINGS.test(k)))
        req = { recipeId: way.recipe.id, params: { ...kept, prompt: String(asset.params?.userPrompt ?? asset.prompt ?? asset.params?.prompt ?? ''), boxes: usable, ...carryStory(asset, usable), editedFrom: asset.id }, origin, label: 'Edit picture', characterIds: asset.characterIds }
      } else {
        const boxed = editorMode(way.recipe)
        const ask = instruction.trim() || 'Change only what the boxes say. Keep everything else exactly as it is.'
        const sizeFrom = way.recipe.params.find((p) => p.key === 'sizeFrom')
        const sizeKey = sizeFrom?.options?.some((o) => o.value === 'reference') ? 'reference' : sizeFrom?.options?.some((o) => o.value === 'image') ? 'image' : undefined
        req = withEditSettings({
          recipeId: way.recipe.id,
          params: { prompt: boxed ? ask : proseLayout(ask, usable), images: [asset.id], ...(boxed && usable.length ? { boxes: usable } : {}), ...(sizeKey ? { sizeFrom: sizeKey } : {}), ...carryStory(asset), editedFrom: asset.id },
          origin,
          label: 'Edit picture',
          characterIds: asset.characterIds
        })
      }
      await useGen.getState().submit(req)
      toast.success('Editing the picture', 'It goes into the library next to this one when it’s done.')
      onOpenChange(false)
    } catch (err) {
      toast.error('Couldn’t start the edit', errorText(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      width={1040}
      title="Edit picture"
      description={way ? way.hint : 'No image editor is installed — Models → Image has Qwen Image 2.1 Edit.'}
      footer={
        <>
          <Button variant="ghost" icon={<ScanText className="size-3.5" />} loading={reading} disabled={!asset} onClick={() => void findText()}>
            Find text
          </Button>
          <span className="flex-1" />
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" icon={<Wand2 className="size-3.5" />} loading={sending} disabled={!way || !asset} onClick={() => void send()}>
            {way?.remake ? 'Make it again' : 'Change it'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        {ways.length > 1 && <Select value={way?.key} onChange={setKey} options={ways.map((w) => ({ value: w.key, label: w.label }))} />}
        {asset && way && <LayoutEditor value={boxes} onChange={setBoxes} aspect={aspect} backdrop={asset.id} mode={way.mode} />}
        {way && !way.remake && <Textarea value={instruction} onChange={(e) => setInstruction(e.target.value)} placeholder="What to change, in your words (optional when each box says it) — “make it night”, “she smiles”…" minRows={2} maxRows={5} />}
      </div>
    </Dialog>
  )
}
