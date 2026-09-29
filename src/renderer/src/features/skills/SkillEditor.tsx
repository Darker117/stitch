// Create or edit a skill: the SKILL.md front matter as a form, the instructions (Markdown, with preview),
// what it adds to each area, sandboxed JavaScript tools with a live tester, the permissions they may use
// and ComfyUI workflows. Route: /skills/edit/new, /skills/edit/<id>, /skills/edit/copy:<id>.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, ChevronDown, FileJson, Plus, Save, Trash2, Workflow, Wrench, X } from 'lucide-react'
import type { SkillArea } from '@shared/types'
import { AREA_IDS, capabilityInfo, DB_READABLE, DB_WRITABLE, EMPTY_PARAMS, PROMPT_FORMATS, SKILL_AREAS, slugify, SLUG_RE, TOOL_NAME_RE, TOOL_TEMPLATE, type SkillDraft } from '@shared/skills'
import { errorText, invoke } from '@/lib/api'
import { useCompact } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { ease, rise, stagger } from '@/lib/motion'
import { Page } from '@/components/shell/page'
import { Button, Chip, IconButton } from '@/components/ui/button'
import { Segmented } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { EmptyState, Field, SectionTitle, Spinner } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
import { useCollection, useCollectionLoaded } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { CodeEditor } from '../stories/components/scripts/CodeEditor'
import { draftFrom, emptyDraft } from './actions'
import { CapabilityRow, SKILL_ICONS, SkillMarkdown } from './meta'
import { ToolTester } from './ToolTester'

type DraftTool = SkillDraft['tools'][number] & { key: string; paramsText: string }

const AREA_TEXT_HINT: Partial<Record<SkillArea, string>> = {
  chat: 'Always in the chat assistant’s system prompt — keep it to a few lines. The instructions above load only when the model asks for them.',
  stories: 'Added to the story narrator’s instructions on every turn (narration style, house rules, genre conventions).',
  composer: 'Added to every Scenario Composer prompt (how to write cards, openings, rules…).',
  characters: 'Added when Character Studio invents a character from an idea (a rubric, a style).',
  generate: 'Added to the prompt-writing guide for the image and video models below (story stills, portraits, chat images).'
}

let keySeq = 0
const nextKey = (): string => `t${++keySeq}`

function toDraftTool(t: SkillDraft['tools'][number]): DraftTool {
  return { ...t, key: nextKey(), paramsText: JSON.stringify(t.parameters, null, 2) }
}

function parseParams(text: string): { value?: Record<string, unknown>; error?: string } {
  try {
    const v = JSON.parse(text) as unknown
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'Must be a JSON object (a JSON schema with "type": "object")' }
    return { value: v as Record<string, unknown> }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

function Section({ title, icon, action, children, hint }: { title: string; icon?: React.ReactNode; action?: React.ReactNode; hint?: React.ReactNode; children: React.ReactNode }): React.JSX.Element {
  return (
    <motion.section variants={rise} className="glass hairline rounded-[20px] p-5 max-md:rounded-2xl max-md:p-4">
      <SectionTitle icon={icon} action={action}>
        {title}
      </SectionTitle>
      {hint && <p className="mt-1 text-[12px] leading-snug text-fg-3">{hint}</p>}
      <div className="mt-4">{children}</div>
    </motion.section>
  )
}

function ToolEditor({ tool, draft, onChange, onRemove }: { tool: DraftTool; draft: SkillDraft; onChange: (t: DraftTool) => void; onRemove: () => void }): React.JSX.Element {
  const [open, setOpen] = useState(!tool.code || tool.code === TOOL_TEMPLATE)
  const compact = useCompact()
  const params = parseParams(tool.paramsText)
  const nameOk = TOOL_NAME_RE.test(tool.name)
  return (
    <div className="rounded-xl border border-line bg-white/[0.025]">
      <div className="flex items-center gap-3 px-3.5 py-3">
        <button onClick={() => setOpen((o) => !o)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <Wrench className="size-3.5 shrink-0 text-fg-3" />
          <div className="min-w-0 flex-1">
            <div className={cn('truncate font-mono text-[12.5px] font-semibold', !nameOk && 'text-danger')}>{tool.name || 'unnamed_tool'}</div>
            <div className="truncate text-[11.5px] text-fg-3">{tool.description || 'No description yet'}</div>
          </div>
          <ChevronDown className={cn('size-4 shrink-0 text-fg-3 transition-transform duration-300', open && 'rotate-180')} />
        </button>
        <IconButton label="Remove tool" size="sm" onClick={onRemove} className="max-md:size-9">
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} className="overflow-hidden">
            <div className="space-y-4 border-t border-line p-3.5">
              <div className="grid grid-cols-[1fr_120px] gap-3 max-md:grid-cols-1">
                <Field label="Name" help={nameOk ? 'The model calls it by this name.' : 'Letters, digits and _ — start with a letter.'}>
                  <Input value={tool.name} onChange={(e) => onChange({ ...tool, name: e.target.value.replace(/\s+/g, '_') })} className="font-mono" />
                </Field>
                <Field label="Time limit (s)">
                  <Input type="number" min={5} max={1800} value={tool.timeout ?? 300} onChange={(e) => onChange({ ...tool, timeout: Math.max(5, Math.min(1800, Number(e.target.value) || 300)) })} />
                </Field>
              </div>
              <Field label="Description" help="What it does and when to call it — the model reads this.">
                <Textarea value={tool.description} onChange={(e) => onChange({ ...tool, description: e.target.value })} minRows={2} />
              </Field>
              <Field label="Arguments (JSON schema)" help={params.error ? <span className="text-danger">{params.error}</span> : 'The model fills these in; your code gets them as args.'}>
                <Textarea value={tool.paramsText} onChange={(e) => onChange({ ...tool, paramsText: e.target.value, parameters: parseParams(e.target.value).value ?? tool.parameters })} minRows={4} maxRows={14} spellCheck={false} className="font-mono text-[11.5px]" />
              </Field>
              <Field label="Code" help="async function run(args, stitch) — runs in a sandbox with no network or files; stitch.* needs the permissions below.">
                <div className="h-72 overflow-hidden rounded-xl border border-line bg-black/20 max-md:h-64">
                  <CodeEditor value={tool.code} resetKey={tool.key} onChange={(code) => onChange({ ...tool, code })} wrap={compact} dense={compact} className="h-full" />
                </div>
              </Field>
              <ToolTester
                skill={{ id: draft.id ?? '', name: draft.name || 'Draft', slug: draft.slug || 'draft', version: draft.version }}
                tool={{ name: tool.name, code: tool.code, timeout: tool.timeout, parameters: tool.parameters }}
                grants={draft.grants}
                chatContext={draft.capabilities.includes('db:read:chats')}
              />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function PermissionsEditor({ draft, set }: { draft: SkillDraft; set: (p: Partial<SkillDraft>) => void }): React.JSX.Element {
  const [col, setCol] = useState<string>('characters')
  const [mode, setMode] = useState<'read' | 'write'>('read')
  const [host, setHost] = useState('')
  const add = (cap: string): void => {
    const c = cap.trim().toLowerCase()
    if (!capabilityInfo(c).valid) {
      toast.error('Not a permission Stitch knows', c)
      return
    }
    if (draft.capabilities.includes(c)) return
    set({ capabilities: [...draft.capabilities, c], grants: [...new Set([...draft.grants, c])] })
  }
  const remove = (cap: string): void => set({ capabilities: draft.capabilities.filter((c) => c !== cap), grants: draft.grants.filter((c) => c !== cap) })
  const cols = mode === 'read' ? DB_READABLE : DB_WRITABLE
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {(['llm', 'web', 'generate'] as const).map((c) => (
          <Chip key={c} active={draft.capabilities.includes(c)} onClick={() => (draft.capabilities.includes(c) ? remove(c) : add(c))} className="max-md:h-9">
            {capabilityInfo(c).label}
          </Chip>
        ))}
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label="Your data">
          <div className="flex gap-2">
            <Segmented value={mode} onChange={setMode} size="sm" items={[{ value: 'read', label: 'Read' }, { value: 'write', label: 'Change' }]} className="shrink-0" />
            <Select value={cols.includes(col as never) ? col : cols[0]} onChange={setCol} options={cols.map((c) => ({ value: c, label: c }))} className="min-w-0 flex-1" />
            <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />} onClick={() => add(`db:${mode}:${cols.includes(col as never) ? col : cols[0]}`)} className="h-9">
              Add
            </Button>
          </div>
        </Field>
        <Field label="A website">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (host.trim()) {
                add(`fetch:${host.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`)
                setHost('')
              }
            }}
          >
            <Input value={host} onChange={(e) => setHost(e.target.value)} placeholder="api.example.com" className="min-w-0 flex-1" />
            <Button type="submit" size="sm" variant="secondary" icon={<Plus className="size-3.5" />} className="h-9">
              Add
            </Button>
          </form>
        </Field>
      </div>
      {draft.capabilities.length > 0 ? (
        <div className="divide-y divide-line rounded-xl border border-line bg-white/[0.025]">
          {draft.capabilities.map((c) => (
            <div key={c} className="flex items-center">
              <div className="min-w-0 flex-1">
                <CapabilityRow cap={c} granted={draft.grants.includes(c)} onChange={(v) => set({ grants: v ? [...new Set([...draft.grants, c])] : draft.grants.filter((g) => g !== c) })} />
              </div>
              <IconButton label="Remove permission" size="sm" onClick={() => remove(c)} className="mr-2 max-md:size-9">
                <X className="size-3.5" />
              </IconButton>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-[12px] text-fg-3">No permissions: its tools can only compute with their arguments (and read the skill's own files).</p>
      )}
    </div>
  )
}

export function SkillEditorPage(): React.JSX.Element {
  const { id = 'new' } = useParams()
  const navigate = useNavigate()
  const skills = useCollection('skills')
  const loaded = useCollectionLoaded('skills')
  const [draft, setDraft] = useState<SkillDraft | null>(null)
  const [tools, setTools] = useState<DraftTool[]>([])
  const [slugTouched, setSlugTouched] = useState(false)
  const [preview, setPreview] = useState<'write' | 'preview'>('write')
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [adding, setAdding] = useState(false)
  const inited = useRef<string | null>(null)

  const source = useMemo(() => {
    const ref = id.startsWith('copy:') ? id.slice(5) : id
    return ref === 'new' ? null : skills.find((s) => s.id === ref)
  }, [id, skills])

  useEffect(() => {
    if (inited.current === id || !loaded) return
    if (id !== 'new' && !source) return
    inited.current = id
    const d = source ? draftFrom(source, id.startsWith('copy:') || source.source === 'builtin') : emptyDraft()
    setDraft(d)
    setTools(d.tools.map(toDraftTool))
    setSlugTouched(!!source)
    setDirty(false)
  }, [id, loaded, source])

  const set = (p: Partial<SkillDraft>): void => {
    setDraft((d) => (d ? { ...d, ...p } : d))
    setDirty(true)
  }
  const setTool = (key: string, t: DraftTool): void => {
    setTools((list) => list.map((x) => (x.key === key ? t : x)))
    setDirty(true)
  }

  if (!draft) {
    return (
      <Page>
        {loaded && id !== 'new' && !source ? (
          <EmptyState title="That skill is not installed" action={<Button onClick={() => navigate('/skills')}>Back to Skills</Button>} />
        ) : (
          <div className="grid h-60 place-items-center">
            <Spinner className="size-10" label="Loading" />
          </div>
        )}
      </Page>
    )
  }

  const full: SkillDraft = { ...draft, tools: tools.map(({ key: _k, paramsText: _p, ...t }) => t) }
  const areas = draft.areas.includes('any') ? AREA_IDS : (draft.areas as SkillArea[])
  const textAreas = areas.filter((a) => a !== 'studio')
  const toggleArea = (a: SkillArea | 'any'): void => {
    if (a === 'any') return set({ areas: draft.areas.includes('any') ? ['chat'] : ['any'] })
    const cur = draft.areas.filter((x) => x !== 'any') as SkillArea[]
    const next = cur.includes(a) ? cur.filter((x) => x !== a) : [...cur, a]
    set({ areas: next.length ? next : ['chat'] })
  }

  const save = async (): Promise<void> => {
    const bad = tools.find((t) => parseParams(t.paramsText).error)
    if (bad) return toast.error(`Tool ${bad.name}: the arguments schema isn't valid JSON`)
    setSaving(true)
    try {
      const doc = await invoke('skills:save', full)
      if (doc.workflows.length) await useGen.getState().refreshRecipes()
      toast.success(`${doc.name} saved`, doc.enabled ? undefined : 'It is switched off — switch it on in Skills.')
      setDirty(false)
      navigate('/skills', { state: { open: doc.id }, replace: true })
    } catch (err) {
      toast.error('Could not save the skill', errorText(err))
    } finally {
      setSaving(false)
    }
  }

  const addWorkflow = async (): Promise<void> => {
    const [path] = await invoke('sys:pickFiles', { title: 'Choose a ComfyUI workflow', filters: [{ name: 'Workflow', extensions: ['json'] }] })
    if (!path) return
    setAdding(true)
    try {
      const label = path.split(/[\\/]/).pop()!.replace(/\.json$/i, '').replace(/[_-]+/g, ' ')
      const wf = await invoke('skills:analyze', await invoke('sys:readText', path), label)
      let wid = wf.id
      for (let n = 2; draft.workflows.some((w) => w.id === wid); n++) wid = `${wf.id}-${n}`
      set({ workflows: [...draft.workflows, { ...wf, id: wid }], areas: draft.areas.includes('generate') || draft.areas.includes('any') ? draft.areas : [...draft.areas, 'generate'] })
    } catch (err) {
      toast.error('Could not read the workflow', errorText(err))
    } finally {
      setAdding(false)
    }
  }

  const slugOk = SLUG_RE.test(draft.slug)
  return (
    <Page>
      <div className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-line bg-[color-mix(in_oklab,var(--panel-solid)_75%,transparent)] px-4 backdrop-blur-xl max-md:gap-2 max-md:px-2">
        <IconButton label="Back" className="max-md:size-10" onClick={() => navigate('/skills')}>
          <ArrowLeft className="size-4" />
        </IconButton>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold">{draft.id ? `Edit ${draft.name || 'skill'}` : draft.name ? draft.name : 'New skill'}</div>
          <div className="truncate text-[11px] text-fg-3">{dirty ? 'Unsaved changes' : draft.id ? 'Saved' : 'A folder with a SKILL.md in your skills library'}</div>
        </div>
        <Button variant="primary" icon={<Save className="size-3.5" />} loading={saving} onClick={() => void save()} className="max-md:h-10">
          Save
        </Button>
      </div>

      <motion.div variants={stagger(0.05)} initial="initial" animate="animate" className="mx-auto max-w-[920px] space-y-4 px-6 pt-6 pb-20 max-md:px-3 max-md:pt-3">
        <Section title="Basics">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Name">
              <Input
                value={draft.name}
                autoFocus={!draft.id}
                onChange={(e) => set({ name: e.target.value, ...(slugTouched ? {} : { slug: slugify(e.target.value) }) })}
                placeholder="Noir narrator"
              />
            </Field>
            <Field label="Id" help={slugOk ? 'Folder and SKILL.md name: lowercase, digits, hyphens.' : <span className="text-danger">Lowercase letters, digits and single hyphens.</span>}>
              <Input
                value={draft.slug}
                onChange={(e) => {
                  setSlugTouched(true)
                  set({ slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-') })
                }}
                className="font-mono"
                placeholder="noir-narrator"
              />
            </Field>
          </div>
          <Field label="Description" className="mt-3" count={draft.description.length} max={1024} help="What it does and when to use it — models decide from this.">
            <Textarea value={draft.description} onChange={(e) => set({ description: e.target.value })} minRows={2} placeholder="Narrates stories in hard-boiled noir style. Use for detective and crime stories." />
          </Field>
          <div className="mt-3 grid grid-cols-2 gap-3">
            <Field label="Version">
              <Input value={draft.version ?? ''} onChange={(e) => set({ version: e.target.value })} placeholder="1.0.0" />
            </Field>
            <Field label="Author">
              <Input value={draft.author ?? ''} onChange={(e) => set({ author: e.target.value })} />
            </Field>
          </div>
          <Field label="Icon" className="mt-3">
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(SKILL_ICONS).map(([k, icon]) => (
                <button
                  key={k}
                  title={k}
                  onClick={() => set({ icon: draft.icon === k ? undefined : k })}
                  className={cn(
                    'grid size-8.5 place-items-center rounded-[10px] border transition [&>svg]:size-4 max-md:size-10',
                    draft.icon === k ? 'border-transparent bg-grad text-white' : 'border-line bg-white/[0.03] text-fg-2 hover:bg-white/[0.07]'
                  )}
                >
                  {icon}
                </button>
              ))}
            </div>
          </Field>
        </Section>

        <Section title="Where it works" hint="Pick the parts of Stitch this skill is for. Each can be switched off later without editing.">
          <div className="flex flex-wrap gap-2">
            <Chip active={draft.areas.includes('any')} onClick={() => toggleArea('any')} className="max-md:h-9">
              Everywhere
            </Chip>
            {SKILL_AREAS.map((a) => (
              <Chip key={a.id} active={draft.areas.includes('any') || draft.areas.includes(a.id)} onClick={() => toggleArea(a.id)} className="max-md:h-9">
                {a.label}
              </Chip>
            ))}
          </div>
          <div className="mt-3 space-y-1">
            {SKILL_AREAS.filter((a) => areas.includes(a.id)).map((a) => (
              <div key={a.id} className="text-[11.5px] leading-snug text-fg-3">
                <b className="font-semibold text-fg-2">{a.label}:</b> {a.hint}
              </div>
            ))}
          </div>
        </Section>

        <Section
          title="Instructions"
          hint="The body of SKILL.md. The chat assistant loads it when a request matches the description; other areas use it unless you write text for them below."
          action={<Segmented value={preview} onChange={setPreview} size="sm" items={[{ value: 'write', label: 'Write' }, { value: 'preview', label: 'Preview' }]} />}
        >
          {preview === 'write' ? (
            <Textarea value={draft.instructions} onChange={(e) => set({ instructions: e.target.value })} minRows={8} maxRows={30} placeholder={'# How to use this skill\n\nSteps, rules, examples…'} className="font-mono text-[12px]" />
          ) : draft.instructions.trim() ? (
            <SkillMarkdown text={draft.instructions} className="min-h-40 rounded-xl border border-line bg-white/[0.02] p-4" />
          ) : (
            <div className="text-[12px] text-fg-3">Nothing to preview yet.</div>
          )}
        </Section>

        {textAreas.length > 0 && (
          <Section title="What it adds to each area" hint="Optional. Leave empty to use the instructions (chat and generate only use what you write here).">
            <div className="space-y-4">
              {textAreas.map((a) => (
                <Field key={a} label={SKILL_AREAS.find((x) => x.id === a)!.label} help={AREA_TEXT_HINT[a]}>
                  <Textarea value={draft.prompts[a] ?? ''} onChange={(e) => set({ prompts: { ...draft.prompts, [a]: e.target.value } })} minRows={3} maxRows={14} />
                  {a === 'generate' && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <span className="mr-1 text-[11.5px] text-fg-3">For models that read:</span>
                      {PROMPT_FORMATS.map((f) => (
                        <Chip key={f} active={draft.formats.includes(f)} onClick={() => set({ formats: draft.formats.includes(f) ? draft.formats.filter((x) => x !== f) : [...draft.formats, f] })} className="h-7 max-md:h-8.5">
                          {f}
                        </Chip>
                      ))}
                      <span className="text-[11px] text-fg-3">{draft.formats.length ? '' : '(none picked = all)'}</span>
                    </div>
                  )}
                </Field>
              ))}
            </div>
          </Section>
        )}

        <Section
          title="Tools"
          icon={<Wrench />}
          hint="JavaScript the chat assistant can call once it loads this skill. Each run gets a fresh sandbox; the tester runs your unsaved code."
          action={
            <Button
              size="sm"
              variant="secondary"
              icon={<Plus className="size-3.5" />}
              onClick={() => {
                let name = 'my_tool'
                for (let n = 2; tools.some((t) => t.name === name); n++) name = `my_tool_${n}`
                setTools((l) => [...l, toDraftTool({ name, description: '', parameters: { ...EMPTY_PARAMS, properties: { text: { type: 'string', description: 'Input text' } }, required: ['text'] }, code: TOOL_TEMPLATE })])
                setDirty(true)
              }}
              className="max-md:h-9"
            >
              Add tool
            </Button>
          }
        >
          {tools.length ? (
            <div className="space-y-2.5">
              {tools.map((t) => (
                <ToolEditor key={t.key} tool={t} draft={full} onChange={(n) => setTool(t.key, n)} onRemove={() => { setTools((l) => l.filter((x) => x.key !== t.key)); setDirty(true) }} />
              ))}
            </div>
          ) : (
            <p className="text-[12px] text-fg-3">No tools — this skill is instructions only.</p>
          )}
        </Section>

        <Section title="Permissions" hint="What its tools may use. Ticked = allowed on this PC; a skill you share asks each person again.">
          <PermissionsEditor draft={draft} set={set} />
        </Section>

        <Section
          title="ComfyUI workflows"
          icon={<Workflow />}
          hint="Workflows run on your GPUs and are listed in Generate while the skill is on."
          action={
            <Button size="sm" variant="secondary" icon={adding ? <Spinner className="size-3.5" /> : <FileJson className="size-3.5" />} onClick={() => void addWorkflow()} className="max-md:h-9">
              Add workflow
            </Button>
          }
        >
          {draft.workflows.length ? (
            <div className="space-y-2">
              {draft.workflows.map((w) => (
                <div key={w.id} className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.025] px-3.5 py-2.5">
                  <Workflow className="size-3.5 shrink-0 text-fg-3" />
                  <div className="min-w-0 flex-1">
                    <Input value={w.name} onChange={(e) => set({ workflows: draft.workflows.map((x) => (x.id === w.id ? { ...x, name: e.target.value } : x)) })} className="h-8 text-[12.5px] max-md:h-9" />
                    <div className="mt-1 text-[11px] text-fg-3">
                      {w.kind} · {Object.keys(w.graph).length} nodes · {w.bindings.length} inputs
                    </div>
                  </div>
                  <IconButton label="Remove workflow" size="sm" onClick={() => set({ workflows: draft.workflows.filter((x) => x.id !== w.id) })} className="max-md:size-9">
                    <Trash2 className="size-3.5" />
                  </IconButton>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-[12px] text-fg-3">None.</p>
          )}
        </Section>
      </motion.div>
    </Page>
  )
}
