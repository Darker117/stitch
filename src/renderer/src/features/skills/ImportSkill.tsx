// Add a skill: from a link (GitHub folder or repo path, raw SKILL.md, .zip), a folder, a .zip or SKILL.md
// file, pasted text, or a ComfyUI workflow. Every source is read and checked first; the preview shows what
// the skill adds and the permissions it asks for, and nothing is switched on without the user saying so.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, ClipboardPaste, FileArchive, FileJson, FolderOpen, Link2, RefreshCw, ShieldCheck, TriangleAlert, Workflow, Wrench } from 'lucide-react'
import type { GenKind, SkillWorkflowDoc } from '@shared/types'
import { capabilityInfo, slugify, type SkillPreview, type SkillSource } from '@shared/skills'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Segmented, Switch } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { Badge, Field, Spinner } from '@/components/ui/misc'
import { Dialog, Select } from '@/components/ui/overlay'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { AreaChips, CapabilityRow, SkillGlyph, SkillMarkdown } from './meta'

type Source = 'link' | 'folder' | 'file' | 'paste' | 'comfy'

const SOURCES: { value: Source; label: string; icon: React.ReactNode }[] = [
  { value: 'link', label: 'Link', icon: <Link2 /> },
  { value: 'folder', label: 'Folder', icon: <FolderOpen /> },
  { value: 'file', label: 'Zip / file', icon: <FileArchive /> },
  { value: 'paste', label: 'Paste', icon: <ClipboardPaste /> },
  { value: 'comfy', label: 'ComfyUI', icon: <Workflow /> }
]

function ComfyWorkflow({ onDone }: { onDone: (id: string) => void }): React.JSX.Element {
  const [wf, setWf] = useState<SkillWorkflowDoc | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [enabled, setEnabled] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const pick = async (): Promise<void> => {
    const [path] = await invoke('sys:pickFiles', { title: 'Choose a ComfyUI workflow', filters: [{ name: 'Workflow', extensions: ['json'] }] })
    if (!path) return
    setBusy(true)
    try {
      const json = await invoke('sys:readText', path)
      const label = path.split(/[\\/]/).pop()!.replace(/\.json$/i, '').replace(/[_-]+/g, ' ')
      const w = await invoke('skills:analyze', json, label)
      setWf(w)
      setName(label.replace(/^\w/, (c) => c.toUpperCase()))
      setDescription(w.description ?? '')
      setEnabled(Object.fromEntries(w.bindings.map((b) => [b.key, true])))
    } catch (err) {
      toast.error('Could not read the workflow', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const save = async (): Promise<void> => {
    if (!wf) return
    setBusy(true)
    try {
      const slug = slugify(name)
      const doc = await invoke('skills:save', {
        slug,
        name: name.trim() || 'Workflow skill',
        description: description.trim() || `Runs the ComfyUI workflow "${name}".`,
        version: '1.0.0',
        areas: ['generate'],
        capabilities: [],
        grants: [],
        instructions: `Runs the ComfyUI workflow **${name.trim() || 'Workflow'}** on your GPUs. Pick it in Generate (it is listed with the ${wf.kind} models) or run it from Skills.`,
        prompts: {},
        formats: [],
        tools: [],
        workflows: [{ ...wf, id: 'workflow', name: name.trim() || wf.name, description: description.trim() || undefined, bindings: wf.bindings.filter((b) => enabled[b.key]) }]
      })
      await useGen.getState().refreshRecipes()
      toast.success(`${doc.name} added`, 'It is also in the Generate model list.')
      onDone(doc.id)
    } catch (err) {
      toast.error('Could not save', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  if (!wf) {
    return (
      <div className="space-y-3">
        <button onClick={() => void pick()} className="flex h-36 w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-line-strong text-fg-3 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:text-fg-2">
          {busy ? <RefreshCw className="size-5 animate-spin" /> : <FileJson className="size-6" />}
          <span className="text-[13px] font-medium">{busy ? 'Reading workflow…' : 'Choose workflow .json'}</span>
        </button>
        <p className="text-[11.5px] text-fg-3">Export it from ComfyUI (Workflow → Export (API) works best; UI workflows need ComfyUI running). It becomes a skill with the inputs you pick, listed in Generate.</p>
      </div>
    )
  }
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-[1fr_140px] gap-3 max-md:grid-cols-1">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Output">
          <Select value={wf.kind} onChange={(v) => setWf({ ...wf, kind: v as GenKind })} options={['image', 'video', 'audio'].map((k) => ({ value: k, label: k[0].toUpperCase() + k.slice(1) }))} />
        </Field>
      </div>
      <Field label="Description">
        <Textarea value={description} onChange={(e) => setDescription(e.target.value)} minRows={2} />
      </Field>
      <Field label={`Exposed inputs (${wf.bindings.length} detected)`}>
        <div className="divide-y divide-line rounded-xl border border-line">
          {wf.bindings.map((b, i) => (
            <div key={b.key} className="flex items-center gap-3 px-3 py-2 max-md:flex-wrap max-md:gap-2 max-md:py-2.5">
              <Input
                value={b.label}
                onChange={(e) => setWf({ ...wf, bindings: wf.bindings.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })}
                className="h-8 flex-1 text-[12.5px] max-md:h-9 max-md:basis-full"
              />
              <Badge>{b.type}</Badge>
              <span className="w-28 truncate font-mono text-[10.5px] text-fg-3 max-md:w-auto max-md:min-w-0 max-md:flex-1">
                #{b.node}.{b.input}
              </span>
              <Switch size="sm" checked={enabled[b.key] ?? true} onChange={(v) => setEnabled((s) => ({ ...s, [b.key]: v }))} />
            </div>
          ))}
          {!wf.bindings.length && <div className="p-3 text-[12px] text-fg-3">No inputs detected — the workflow will run as-is.</div>}
        </div>
      </Field>
      <div className="flex justify-end">
        <Button variant="primary" loading={busy} onClick={() => void save()} className="max-md:h-10 max-md:w-full">
          Save skill
        </Button>
      </div>
    </div>
  )
}

function Preview({ p, grants, setGrants, replace, setReplace }: { p: SkillPreview; grants: string[]; setGrants: (g: string[]) => void; replace: boolean; setReplace: (v: boolean) => void }): React.JSX.Element {
  const d = p.doc
  const prompts = Object.entries(d.prompts).filter(([, v]) => v)
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <SkillGlyph skill={d} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[15px] font-semibold tracking-tight">{d.name}</span>
            {d.version && <Badge>v{d.version}</Badge>}
          </div>
          <div className="mt-0.5 truncate text-[11.5px] text-fg-3">
            {d.author ? `${d.author} · ` : ''}
            {p.origin}
          </div>
        </div>
      </div>
      <p className="text-[12.5px] leading-relaxed text-fg-2">{d.description}</p>
      <AreaChips areas={d.areas} />
      {p.existing && (
        <label className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.03] px-3.5 py-2.5">
          <div className="min-w-0 flex-1 text-[12.5px]">
            Update your installed <b className="font-semibold">{p.existing.name}</b>
            {p.existing.version && d.version && p.existing.version !== d.version ? ` (v${p.existing.version} → v${d.version})` : ''} — keeps where it's switched on.
          </div>
          <Switch size="sm" checked={replace} onChange={setReplace} />
        </label>
      )}
      <div className="grid gap-2 md:grid-cols-3">
        <div className="rounded-xl border border-line bg-white/[0.025] px-3 py-2.5">
          <div className="label-caps">Tools</div>
          <div className="mt-1 text-[12px] text-fg-2">{d.tools.length ? d.tools.map((t) => t.name).join(', ') : 'none'}</div>
        </div>
        <div className="rounded-xl border border-line bg-white/[0.025] px-3 py-2.5">
          <div className="label-caps">Adds to</div>
          <div className="mt-1 text-[12px] text-fg-2">{prompts.length ? prompts.map(([a]) => a).join(', ') : 'chat (on demand)'}</div>
        </div>
        <div className="rounded-xl border border-line bg-white/[0.025] px-3 py-2.5">
          <div className="label-caps">Workflows · files</div>
          <div className="mt-1 text-[12px] text-fg-2">
            {d.workflows.length} · {d.files.length}
          </div>
        </div>
      </div>
      {d.capabilities.length > 0 && (
        <div>
          <div className="label-caps mb-2">Asks for</div>
          <div className="divide-y divide-line rounded-xl border border-line bg-white/[0.025]">
            {d.capabilities.map((c) => (
              <CapabilityRow key={c} cap={c} granted={grants.includes(c)} onChange={(v) => setGrants(v ? [...grants, c] : grants.filter((x) => x !== c))} />
            ))}
          </div>
        </div>
      )}
      {!!d.warnings?.length && (
        <div className="space-y-1.5 rounded-xl border border-warning/20 bg-warning/[0.06] px-3.5 py-2.5">
          {d.warnings.map((w, i) => (
            <div key={i} className={cn('flex items-start gap-2 text-[11.5px] leading-snug', w.level === 'info' ? 'text-fg-3' : w.level === 'danger' ? 'text-danger' : 'text-warning')}>
              <TriangleAlert className="mt-0.5 size-3 shrink-0" /> {w.message}
            </div>
          ))}
        </div>
      )}
      {d.tools.length > 0 && (
        <details className="group rounded-xl border border-line bg-white/[0.025]">
          <summary className="flex cursor-default list-none items-center gap-2 px-3.5 py-2.5 text-[12px] font-medium text-fg-2">
            <Wrench className="size-3.5 text-fg-3" /> Read the tool code
          </summary>
          <div className="space-y-2 border-t border-line p-3">
            {d.tools.map((t) => (
              <div key={t.name}>
                <div className="mb-1 font-mono text-[11px] text-fg-3">{t.script ?? t.name}</div>
                <pre className="selectable max-h-60 overflow-auto rounded-lg bg-black/25 p-2.5 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap text-fg-2">{t.code}</pre>
              </div>
            ))}
          </div>
        </details>
      )}
      {d.instructions.trim() && (
        <details className="rounded-xl border border-line bg-white/[0.025]">
          <summary className="cursor-default list-none px-3.5 py-2.5 text-[12px] font-medium text-fg-2">Read the instructions</summary>
          <div className="max-h-80 overflow-auto border-t border-line p-3.5">
            <SkillMarkdown text={d.instructions} />
          </div>
        </details>
      )}
    </div>
  )
}

export function ImportSkill({ open, onClose, onInstalled }: { open: boolean; onClose: () => void; onInstalled: (id: string) => void }): React.JSX.Element {
  const [source, setSource] = useState<Source>('link')
  const [url, setUrl] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<SkillPreview | null>(null)
  const [last, setLast] = useState<SkillSource | null>(null)
  const [grants, setGrants] = useState<string[]>([])
  const [replace, setReplace] = useState(true)
  useEffect(() => {
    if (open) return
    setPreview(null)
    setError(null)
    setBusy(false)
  }, [open])

  const read = async (src: SkillSource): Promise<void> => {
    setBusy(true)
    setError(null)
    setLast(src)
    try {
      const p = await invoke('skills:preview', src)
      setPreview(p)
      // High-risk permissions (changing your data, any website) start unticked: the user opts in.
      setGrants(p.doc.capabilities.filter((c) => capabilityInfo(c).valid && capabilityInfo(c).risk !== 'high'))
      setReplace(!!p.existing)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const pickFolder = async (): Promise<void> => {
    const path = await invoke('sys:pickFolder', { title: 'Choose a skill folder (with SKILL.md)' })
    if (path) await read({ kind: 'folder', path })
  }
  const pickFile = async (): Promise<void> => {
    const [path] = await invoke('sys:pickFiles', { title: 'Choose a skill .zip or SKILL.md', filters: [{ name: 'Skill', extensions: ['zip', 'md'] }] })
    if (path) await read({ kind: 'zip', path })
  }

  const install = async (enable: boolean): Promise<void> => {
    if (!preview) return
    setBusy(true)
    try {
      const doc = await invoke('skills:install', preview.token, { enable, grants, replaceId: replace ? preview.existing?.id : undefined })
      if (doc.workflows.length) await useGen.getState().refreshRecipes()
      toast.success(`${doc.name} installed`, enable ? 'Switched on.' : 'Switch it on when you want to use it.')
      onInstalled(doc.id)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const candidates = preview?.candidates
  const showPreview = preview && !candidates
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      width={680}
      title={showPreview ? 'Install this skill?' : 'Add a skill'}
      description={showPreview ? 'Check what it adds and what its tools may do. You can change permissions later.' : 'Skills use the Agent Skills format — a folder with a SKILL.md — so skills made for other agents work too.'}
      footer={
        showPreview ? (
          <>
            <Button variant="ghost" icon={<ArrowLeft className="size-3.5" />} onClick={() => setPreview(null)} className="mr-auto max-md:h-10">
              Back
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => void install(false)} className="max-md:h-10">
              Install
            </Button>
            <Button variant="primary" loading={busy} icon={<ShieldCheck className="size-3.5" />} onClick={() => void install(true)} className="max-md:h-10">
              Install & switch on
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="p-5 max-md:p-4">
        <AnimatePresence mode="wait" initial={false}>
          {showPreview ? (
            <motion.div key="preview" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.25, ease }}>
              <Preview p={preview} grants={grants} setGrants={setGrants} replace={replace} setReplace={setReplace} />
              {error && <div className="mt-3 rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-[12px] text-danger">{error}</div>}
            </motion.div>
          ) : candidates ? (
            <motion.div key="pick" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} className="space-y-3">
              <div className="flex items-center gap-2">
                <Button size="sm" variant="ghost" icon={<ArrowLeft className="size-3.5" />} onClick={() => setPreview(null)}>
                  Back
                </Button>
                <span className="text-[12.5px] text-fg-2">
                  {preview!.origin} holds {candidates.length} skills — pick one.
                </span>
              </div>
              <div className="max-h-[50vh] divide-y divide-line overflow-y-auto rounded-xl border border-line">
                {candidates.map((c) => (
                  <button key={c} disabled={busy} onClick={() => last && last.kind !== 'text' && void read({ ...last, subpath: c })} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left transition hover:bg-white/[0.04] max-md:py-3">
                    <FolderOpen className="size-3.5 shrink-0 text-fg-3" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px]">{c}</span>
                  </button>
                ))}
              </div>
              {busy && <Spinner className="size-4" />}
            </motion.div>
          ) : (
            <motion.div key="source" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, x: -12 }} transition={{ duration: 0.25, ease }} className="space-y-4">
              <div className="-mx-1 overflow-x-auto px-1 pb-1">
                <Segmented value={source} onChange={(v) => { setSource(v); setError(null) }} items={SOURCES} className="max-md:[&>button]:h-9" />
              </div>
              {source === 'link' && (
                <form
                  className="space-y-3"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (url.trim()) void read({ kind: 'url', url: url.trim() })
                  }}
                >
                  <div className="flex gap-2 max-md:flex-col">
                    <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="github.com/owner/repo/tree/main/skills/my-skill" className="min-w-0 flex-1" icon={<Link2 className="size-3.5" />} />
                    <Button type="submit" variant="primary" loading={busy} disabled={!url.trim()} className="max-md:h-10">
                      Read skill
                    </Button>
                  </div>
                  <ul className="space-y-1 text-[11.5px] leading-snug text-fg-3">
                    <li>· A GitHub folder or repository — <span className="font-mono">github.com/owner/repo/tree/main/path</span>, or just <span className="font-mono">owner/repo/path</span></li>
                    <li>· A raw SKILL.md link, or a link to a skill .zip</li>
                    <li>· A repository with many skills lets you pick one</li>
                  </ul>
                </form>
              )}
              {source === 'folder' && (
                <button onClick={() => void pickFolder()} disabled={busy} className="flex h-32 w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-line-strong text-fg-3 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:text-fg-2">
                  {busy ? <Spinner className="size-5" /> : <FolderOpen className="size-6" />}
                  <span className="text-[13px] font-medium">{busy ? 'Reading…' : 'Choose a folder with a SKILL.md'}</span>
                </button>
              )}
              {source === 'file' && (
                <button onClick={() => void pickFile()} disabled={busy} className="flex h-32 w-full flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-line-strong text-fg-3 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:text-fg-2">
                  {busy ? <Spinner className="size-5" /> : <FileArchive className="size-6" />}
                  <span className="text-[13px] font-medium">{busy ? 'Reading…' : 'Choose a .zip or SKILL.md'}</span>
                </button>
              )}
              {source === 'paste' && (
                <div className="space-y-3">
                  <Textarea value={text} onChange={(e) => setText(e.target.value)} minRows={8} maxRows={18} spellCheck={false} placeholder={'---\nname: my-skill\ndescription: What it does and when to use it.\nareas: [chat]\n---\n\nInstructions…'} className="font-mono text-[11.5px]" />
                  <div className="flex justify-end">
                    <Button variant="primary" loading={busy} disabled={!text.trim()} onClick={() => void read({ kind: 'text', text })} className="max-md:h-10 max-md:w-full">
                      Read skill
                    </Button>
                  </div>
                </div>
              )}
              {source === 'comfy' && <ComfyWorkflow onDone={onInstalled} />}
              {error && <div className="rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-[12px] leading-snug text-danger">{error}</div>}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </Dialog>
  )
}
