// A studio app's models: every file its own code names (read out of it when it was built — `@shared/studio-apps
// studioModels`), what this PC already has in any folder Stitch's ComfyUI reads, and downloading the rest — the
// recommended set, or any files picked — through Stitch's downloads manager. A folder of models the user already has
// can be added (Stitch's ComfyUIs read it once their renders are done).
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, FolderPlus, HardDriveDownload, KeyRound } from 'lucide-react'
import type { StudioAppId, StudioModelState } from '@shared/studio-apps'
import { studioApp } from '@shared/studio-apps'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/controls'
import { Badge, ProgressBar } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { toast } from '@/stores/toast'
import { isPhone } from '@/lib/platform'

function useModels(app: StudioAppId | undefined, live: boolean): { list: StudioModelState[] | null; reload: () => void } {
  const [list, setList] = useState<StudioModelState[] | null>(null)
  const reload = useCallback(() => {
    if (!app || isPhone) return
    void invoke('studioApps:models', app)
      .then(setList)
      .catch(() => setList([]))
  }, [app])
  useEffect(() => {
    reload()
    if (!live) return
    const t = setInterval(reload, 2500)
    return () => clearInterval(t)
  }, [reload, live])
  return { list, reload }
}

/** How many recommended files are here / to get, and roughly how much to download. */
export function useModelSummary(app: StudioAppId | undefined, live: boolean): { have: number; total: number; missing: number; gb: number } | undefined {
  const { list } = useModels(app, live)
  return useMemo(() => {
    if (!list) return undefined
    const core = list.filter((m) => m.core)
    const missing = core.filter((m) => !m.have)
    return { have: core.length - missing.length, total: core.length, missing: missing.length, gb: missing.reduce((s, m) => s + (m.gb ?? 0), 0) }
  }, [list])
}

const gbText = (gb?: number): string => (gb === undefined ? '' : gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.max(1, Math.round(gb * 1024))} MB`)

export function StudioModelsDialog({ app, open, onOpenChange }: { app: StudioAppId; open: boolean; onOpenChange: (open: boolean) => void }): React.JSX.Element {
  const def = studioApp(app)!
  const { list, reload } = useModels(open ? app : undefined, open)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const core = (list ?? []).filter((m) => m.core)
  const optional = (list ?? []).filter((m) => !m.core)
  const missingCore = core.filter((m) => !m.have && m.progress === undefined)
  const pickedFiles = [...picked].filter((f) => list?.some((m) => m.file === f && !m.have))

  const download = async (files?: string[]): Promise<void> => {
    setBusy(true)
    try {
      const r = await invoke('studioApps:download', app, files ?? null)
      if (r.started) toast.success(def.name, `${r.started} file${r.started === 1 ? '' : 's'} downloading — the job tray shows them.`)
      if (r.skipped.length) toast.error(`${def.name}: some files weren’t started`, r.skipped.slice(0, 3).join(' · '))
      setPicked(new Set())
      reload()
    } catch (err) {
      toast.error(def.name, errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const addFolder = async (): Promise<void> => {
    const dir = await invoke('sys:pickFolder', { title: 'The folder that holds your model folders (diffusion_models, vae, loras…)' })
    if (!dir) return
    try {
      const r = await invoke('models:addDir', dir)
      toast.success(r.known ? 'Stitch already reads that folder' : 'Folder added', `${r.dir}${r.restarting ? ' — ComfyUI restarts to read it once its renders are done.' : ''}`)
      reload()
    } catch (err) {
      toast.error('Couldn’t add that folder', errorText(err))
    }
  }

  const gated = (list ?? []).some((m) => m.gated && !m.have)

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      width={760}
      title={
        <span className="flex items-center gap-2.5">
          <span className="grid size-7 place-items-center rounded-lg bg-grad text-white">
            <HardDriveDownload className="size-3.5" />
          </span>
          {def.name} — models
        </span>
      }
      description="Files already on this PC are used where they are. The recommended ones make its main feature work; the rest are for its other features."
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          <Button variant="ghost" icon={<FolderPlus className="size-3.5" />} onClick={() => void addFolder()}>
            Add a folder you already have
          </Button>
          <div className="ml-auto flex gap-2">
            {!!pickedFiles.length && (
              <Button loading={busy} onClick={() => void download(pickedFiles)}>
                Download {pickedFiles.length} picked
              </Button>
            )}
            <Button variant="primary" loading={busy} disabled={!missingCore.length} icon={<HardDriveDownload className="size-3.5" />} onClick={() => void download()}>
              {missingCore.length ? `Download the recommended (${missingCore.length} · ${gbText(missingCore.reduce((s, m) => s + (m.gb ?? 0), 0)) || 'size on download'})` : 'Recommended files are here'}
            </Button>
          </div>
        </div>
      }
    >
      {gated && (
        <div className="mb-3 flex items-start gap-2 rounded-xl bg-[color-mix(in_oklab,var(--accent)_8%,transparent)] px-3 py-2 text-[12px] text-fg-2">
          <KeyRound className="mt-0.5 size-3.5 shrink-0 text-accent" />
          Some files are gated on Hugging Face: accept each model’s licence on its page (signed in) and add your Hugging Face token in Connectors → Keys, then download.
        </div>
      )}
      {!list ? (
        <div className="py-8 text-center text-[12px] text-fg-3">Reading…</div>
      ) : !list.length ? (
        <div className="py-8 text-center text-[12px] text-fg-3">{def.name} doesn’t need model files of its own{def.id === 'comfyart' ? ' here — ComfyArt names what it needs on its own page' : ''}.</div>
      ) : (
        <div className="max-h-[56vh] space-y-4 overflow-y-auto pr-1">
          {!!core.length && <Group title="Recommended" list={core} picked={picked} setPicked={setPicked} />}
          {!!optional.length && <Group title="For its other features" list={optional} picked={picked} setPicked={setPicked} />}
        </div>
      )}
    </Dialog>
  )
}

function Group({ title, list, picked, setPicked }: { title: string; list: StudioModelState[]; picked: Set<string>; setPicked: (s: Set<string>) => void }): React.JSX.Element {
  const have = list.filter((m) => m.have).length
  return (
    <div>
      <div className="label-caps mb-1.5 flex items-center gap-2 text-fg-3">
        {title}
        <span className="normal-case tracking-normal">
          {have} of {list.length} here
        </span>
      </div>
      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line">
        {list.map((m) => (
          <div key={m.file} className="flex items-center gap-2.5 px-3 py-2 text-[12px]">
            {m.have ? (
              <Check className="size-3.5 shrink-0 text-success" />
            ) : (
              <Checkbox
                checked={picked.has(m.file)}
                onChange={(v) => {
                  const next = new Set(picked)
                  if (v) next.add(m.file)
                  else next.delete(m.file)
                  setPicked(next)
                }}
              />
            )}
            <div className="min-w-0 flex-1">
              <div className={cn('truncate font-mono text-[11.5px]', m.have ? 'text-fg-2' : 'text-fg')} title={m.have ?? m.file}>
                {m.file}
              </div>
              <div className="truncate text-[11px] text-fg-3">
                {m.haveAs ? <span className="text-success">You have it as {m.haveAs} · </span> : null}
                {m.folder}
                {m.repo ? ` · ${m.repo}` : ''}
                {m.for?.length ? ` · for ${m.for.slice(0, 3).join(', ')}` : ''}
                {m.license ? ` · ${m.license}` : ''}
              </div>
              {m.progress !== undefined && <ProgressBar value={m.progress} className="mt-1" />}
            </div>
            {m.gated && !m.have && <Badge tone="outline">gated</Badge>}
            {m.noSource && <Badge tone="warning">no known source</Badge>}
            <span className="w-16 shrink-0 text-right text-[11px] text-fg-3">{gbText(m.gb)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
