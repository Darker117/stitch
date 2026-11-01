// What the 3D studio's inspector shows for a Gaussian splat (Idol's, or one imported). A splat is a cloud of soft points
// with no surface, so Clean, Rig and Animate have nothing to work on: they offer "Make a mesh" (the `splat-mesh` recipe, a
// new model that opens when it's in, the splat stays). Export writes splat files; the mesh formats come with the mesh.
import { useMemo, useState } from 'react'
import { Download, Shapes } from 'lucide-react'
import { SPLAT_EXPORT_FORMATS, SPLAT_MESH_RECIPE, type SplatExportFormat } from '@shared/three-d'
import type { Asset, ID } from '@shared/types'
import { errorText, fileUrl, invoke } from '@/lib/api'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/overlay'
import { downloadAssets } from '@/components/media'
import { ParamSections } from '@/features/generate/sections'
import { ParamControl } from '@/features/generate/params'
import { resolved, visible } from '@/features/generate/spec'
import { plyToDotSplat } from './engine/splat-data'
import { useThree } from './store'
import { splatMeshRequest } from './requests'

const WHY = { clean: 'clean it up', rig: 'rig it', animate: 'animate it', export: 'export it as GLB, OBJ, STL or USDZ' }

/** Make a mesh from a splat: its settings and the button. */
export function MakeMesh({ asset, onStarted, why }: { asset: Asset; onStarted: (jobs: ID[]) => void; why?: keyof typeof WHY }): React.JSX.Element {
  const recipe = useGen((s) => s.recipes.find((r) => r.id === SPLAT_MESH_RECIPE))
  const submit = useGen((s) => s.submit)
  const own = useThree((s) => s.splatMeshParams)
  const setOwn = useThree((s) => s.setSplatMeshParams)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const values = useMemo(() => resolved(recipe, own), [recipe, own])
  const run = async (): Promise<void> => {
    setBusy(true)
    try {
      onStarted((await submit(splatMeshRequest(asset, own))).map((j) => j.id))
      toast.info('Making a mesh from the splat', 'It opens here when it’s ready. The splat stays as it is.')
    } catch (err) {
      toast.error('Couldn’t start it', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[12px] leading-relaxed text-fg-2">
        This model is a Gaussian splat: a cloud of soft points with no surface. {why ? `To ${WHY[why]}, make a mesh from it first.` : 'A mesh gives it one.'} The mesh is a new model with the splat’s colours baked into a texture, and the splat stays as it is.
      </p>
      {recipe && (
        <>
          {!recipe.available && <p className="text-[12px] text-warning">Needs a ComfyUI that Stitch runs, version 0.42 or newer. Start one in Settings → GPUs.</p>}
          {recipe.params.filter((p) => !p.group && p.type !== 'file3d' && visible(p, values)).map((spec) => (
            <ParamControl key={spec.key} spec={spec} value={values[spec.key]} values={values} onChange={(v) => setOwn({ [spec.key]: v })} onPatch={setOwn} />
          ))}
          <ParamSections
            recipe={recipe}
            values={values}
            open={open}
            onOpen={(id, o) => setOpen((s) => ({ ...s, [id]: o }))}
            onToggle={(key, on) => setOwn({ [key]: on })}
            render={(spec) => <ParamControl key={spec.key} spec={spec} value={values[spec.key]} values={values} onChange={(v) => setOwn({ [spec.key]: v })} onPatch={setOwn} />}
          />
          <Button variant="primary" icon={<Shapes className="size-4" />} loading={busy} disabled={!recipe.available} onClick={() => void run()}>
            Make a mesh
          </Button>
        </>
      )}
    </div>
  )
}

/** Export a splat: its own file, or the smaller .splat; below it, the way to the mesh formats. */
export function SplatExport({ asset, onStarted }: { asset: Asset; onStarted: (jobs: ID[]) => void }): React.JSX.Element {
  const isPly = asset.path.toLowerCase().endsWith('.ply')
  const formats = SPLAT_EXPORT_FORMATS.filter((f) => isPly || f.id === 'splat')
  const [format, setFormat] = useState<SplatExportFormat>(formats[0].id)
  const [busy, setBusy] = useState(false)
  const info = formats.find((f) => f.id === format) ?? formats[0]
  const run = async (): Promise<void> => {
    setBusy(true)
    try {
      if (asset.path.toLowerCase().endsWith(`.${format}`)) return void (await downloadAssets([asset]))
      const bytes = plyToDotSplat(await (await fetch(fileUrl(asset.path))).arrayBuffer())
      const saved = await invoke('assets:saveBytes', bytes, '3d', format, { name: asset.name, source: 'edited', origin: { type: 'three', id: 'studio', sub: 'export' }, params: { exportedFrom: asset.id, format } })
      await downloadAssets([saved])
    } catch (err) {
      toast.error('Export failed', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <Select value={info.id} onChange={(v) => setFormat(v as SplatExportFormat)} options={formats.map((f) => ({ value: f.id, label: f.label, hint: f.hint }))} />
        <p className="text-[11.5px] leading-relaxed text-fg-3">{info.hint}.</p>
        <Button variant="primary" icon={<Download className="size-4" />} loading={busy} onClick={() => void run()}>
          Export {info.label}
        </Button>
      </div>
      <div className="border-t border-line pt-4">
        <MakeMesh asset={asset} onStarted={onStarted} why="export" />
      </div>
    </div>
  )
}
