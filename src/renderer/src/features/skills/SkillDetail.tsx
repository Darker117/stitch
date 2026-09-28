// One skill: its instructions (SKILL.md), tools with a tester, ComfyUI workflows, permissions, where it
// works (per area, and per story for story skills) and its files. A dialog (a bottom sheet on phones).
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ClipboardCopy, CopyPlus, Download, FileText, FolderOpen, MoreHorizontal, Pencil, Play, ShieldAlert, Trash2, TriangleAlert, Workflow, Wrench } from 'lucide-react'
import type { SkillArea, SkillDoc, SkillWorkflowDoc } from '@shared/types'
import { AREA_IDS, SKILL_AREAS } from '@shared/skills'
import { errorText, invoke } from '@/lib/api'
import { appliesTo } from '@/lib/skills'
import { isPhone } from '@/lib/platform'
import { cn, formatBytes } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, Switch } from '@/components/ui/controls'
import { Badge } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { useGen } from '@/stores/gen'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { ParamControl } from '../generate/params'
import { copySkillText, deleteSkill, exportSkill, isOn, missingGrants, setAreaOn, setEnabled, setGrant } from './actions'
import { AreaChips, CapabilityRow, SkillGlyph, SkillMarkdown } from './meta'
import { SkillStoriesList } from './StorySkills'
import { ToolTester } from './ToolTester'
import { WebSearchSkill } from './WebSearchSkill'

type Tab = 'about' | 'tools' | 'workflows' | 'permissions' | 'where' | 'files'

const SOURCE_LABEL: Record<SkillDoc['source'], string> = { builtin: 'Built in', user: 'Yours', import: 'Imported' }

function RunWorkflow({ skill, wf, index, onClose }: { skill: SkillDoc; wf: SkillWorkflowDoc | null; index: number; onClose: () => void }): React.JSX.Element {
  const submit = useGen((s) => s.submit)
  const navigate = useNavigate()
  const [values, setValues] = useState<Record<string, unknown>>({})
  useEffect(() => setValues({}), [wf?.id])
  return (
    <Dialog
      open={!!wf}
      onOpenChange={(o) => !o && onClose()}
      title={wf?.name}
      description={wf?.description || skill.description}
      width={560}
      footer={
        <Button
          variant="primary"
          className="max-md:h-10 max-md:flex-1"
          icon={<Play className="size-3.5" />}
          onClick={async () => {
            if (!wf) return
            try {
              if (!skill.enabled) throw new Error('Switch the skill on first')
              await submit({ recipeId: index === 0 ? `skill:${skill.id}` : `skill:${skill.id}/${wf.id}`, params: values, label: wf.name })
              toast.success(`${wf.name} started`)
              onClose()
              navigate(`/generate/${wf.kind}`)
            } catch (err) {
              toast.error('Could not run', errorText(err))
            }
          }}
        >
          Run workflow
        </Button>
      }
    >
      <div className="space-y-4 p-5">
        {wf?.bindings.map((b) => (
          <ParamControl key={b.key} spec={{ key: b.key, label: b.label, type: b.type, default: b.default, min: b.min, max: b.max, options: b.options }} value={values[b.key]} onChange={(v) => setValues((s) => ({ ...s, [b.key]: v }))} />
        ))}
        {!wf?.bindings.length && <div className="text-[12px] text-fg-3">This workflow has no inputs — it runs as saved.</div>}
      </div>
    </Dialog>
  )
}

function FileViewer({ skill, path }: { skill: SkillDoc; path: string }): React.JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    setText(null)
    setErr(null)
    invoke('skills:readFile', skill.id, path).then(setText, (e) => setErr(errorText(e)))
  }, [skill.id, path])
  if (err) return <div className="p-3 text-[12px] text-fg-3">{err}</div>
  if (text === null) return <div className="shimmer m-3 h-20 rounded-lg" />
  return path.toLowerCase().endsWith('.md') ? <SkillMarkdown text={text} className="p-3.5" /> : <pre className="selectable max-h-80 overflow-auto p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg-2">{text}</pre>
}

export function SkillDetail({ skill, onClose }: { skill: SkillDoc | null; onClose: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const [tab, setTab] = useState<Tab>('about')
  const [openTool, setOpenTool] = useState<string | null>(null)
  const [openFile, setOpenFile] = useState<string | null>(null)
  const [running, setRunning] = useState<number | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const webOn = useSettings((st) => st.settings?.web?.enabled !== false)
  useEffect(() => {
    setTab('about')
    setOpenTool(null)
    setOpenFile(null)
    setConfirmDelete(false)
  }, [skill?.id])

  const s = skill
  const on = s ? (s.native === 'web' ? webOn : s.enabled) : false
  const missing = s ? missingGrants(s) : []
  const areas: SkillArea[] = s ? (s.areas.includes('any') ? AREA_IDS : (s.areas.filter((a) => a !== 'any') as SkillArea[])) : []
  const tabs = s
    ? ([
        { value: 'about', label: 'About' },
        ...(s.tools.length ? [{ value: 'tools', label: 'Tools', count: s.tools.length }] : []),
        ...(s.workflows.length ? [{ value: 'workflows', label: 'Workflows', count: s.workflows.length }] : []),
        ...(s.capabilities.length ? [{ value: 'permissions', label: 'Permissions', count: s.capabilities.length }] : []),
        { value: 'where', label: 'Where' },
        ...(s.files.length ? [{ value: 'files', label: 'Files', count: s.files.length }] : [])
      ] as { value: Tab; label: string; count?: number }[])
    : []

  return (
    <>
      <Dialog
        open={!!s}
        onOpenChange={(o) => !o && onClose()}
        width={780}
        title={
          s && (
            <span className="flex items-center gap-3">
              <SkillGlyph skill={s} size="md" />
              <span className="min-w-0">
                <span className="block truncate">{s.name}</span>
                <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] font-normal text-fg-3">
                  {s.version && <span>v{s.version}</span>}
                  {s.author && <span>· {s.author}</span>}
                  <Badge tone={s.source === 'builtin' ? 'outline' : 'accent'}>{SOURCE_LABEL[s.source]}</Badge>
                </span>
              </span>
            </span>
          )
        }
        headerAction={
          s && (
            <div className="flex items-center gap-1">
              <Switch checked={on} onChange={(v) => void setEnabled(s, v)} />
              <Menu
                align="end"
                trigger={
                  <IconButton label="More" size="sm" className="max-md:size-9">
                    <MoreHorizontal className="size-4" />
                  </IconButton>
                }
              >
                {s.source === 'builtin' ? (
                  <MenuItem icon={<CopyPlus />} onSelect={() => navigate(`/skills/edit/copy:${s.id}`)} description="Built-ins are read-only — edit a copy">
                    Duplicate & edit
                  </MenuItem>
                ) : (
                  <>
                    <MenuItem icon={<Pencil />} onSelect={() => navigate(`/skills/edit/${s.id}`)}>
                      Edit
                    </MenuItem>
                    <MenuItem icon={<CopyPlus />} onSelect={() => navigate(`/skills/edit/copy:${s.id}`)}>
                      Duplicate
                    </MenuItem>
                  </>
                )}
                <MenuSeparator />
                <MenuItem icon={<Download />} onSelect={() => void exportSkill(s)}>
                  Export .zip
                </MenuItem>
                <MenuItem icon={<ClipboardCopy />} onSelect={() => void copySkillText(s)} description="One SKILL.md with its tools inline">
                  Copy SKILL.md
                </MenuItem>
                {s.dir && !isPhone && (
                  <MenuItem icon={<FolderOpen />} onSelect={() => void invoke('skills:dir', s.id).then((p) => invoke('sys:openPath', p))}>
                    Open folder
                  </MenuItem>
                )}
                {s.source !== 'builtin' && (
                  <>
                    <MenuSeparator />
                    <MenuItem icon={<Trash2 />} danger onSelect={() => setConfirmDelete(true)}>
                      Remove…
                    </MenuItem>
                  </>
                )}
              </Menu>
            </div>
          )
        }
      >
        {s && (
          <div className="p-5 max-md:p-4">
            <p className="text-[13px] leading-relaxed text-fg-2">{s.description}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <AreaChips areas={s.areas} off={s.areaOff} />
              {s.sourceUrl && (
                <button onClick={() => /^https?:/.test(s.sourceUrl!) && void invoke('sys:openExternal', s.sourceUrl!)} className="truncate text-[11px] text-fg-3 hover:text-fg-2 max-md:max-w-full">
                  from {s.sourceUrl.replace(/^https?:\/\//, '')}
                </button>
              )}
            </div>

            <AnimatePresence>
              {confirmDelete && (
                <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-danger/25 bg-danger/10 px-3.5 py-3">
                  <span className="min-w-0 flex-1 text-[12.5px] text-fg">Remove {s.name}? {isPhone ? 'Its folder is deleted on your PC.' : 'Its folder goes to the Recycle Bin.'}</span>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)} className="max-md:h-9">
                    Keep
                  </Button>
                  <Button size="sm" variant="danger" icon={<Trash2 className="size-3.5" />} onClick={() => void deleteSkill(s).then((ok) => ok && onClose())} className="max-md:h-9">
                    Remove
                  </Button>
                </motion.div>
              )}
            </AnimatePresence>

            {!on && missing.length === 0 && s.native !== 'web' && (
              <div className="mt-4 rounded-xl border border-line bg-white/[0.03] px-3.5 py-2.5 text-[12px] text-fg-3">Switched off — nothing in Stitch uses it until you switch it on.</div>
            )}
            {missing.length > 0 && (
              <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-warning/25 bg-warning/10 px-3.5 py-2.5 text-[12px] leading-snug text-fg">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
                <span className="min-w-0 flex-1">
                  Its tools ask for {missing.length === 1 ? 'a permission' : `${missing.length} permissions`} you haven't approved — they are blocked until you allow them under Permissions.
                </span>
              </div>
            )}
            {!!s.warnings?.length && (
              <div className="mt-3 space-y-1.5">
                {s.warnings.map((w, i) => (
                  <div key={i} className={cn('flex items-start gap-2 text-[11.5px] leading-snug', w.level === 'info' ? 'text-fg-3' : w.level === 'danger' ? 'text-danger' : 'text-warning')}>
                    <TriangleAlert className="mt-0.5 size-3 shrink-0" /> {w.message}
                  </div>
                ))}
              </div>
            )}

            <div className="-mx-1 mt-5 overflow-x-auto px-1 pb-1">
              <Segmented value={tab} onChange={setTab} items={tabs} className="max-md:[&>button]:h-8.5" />
            </div>

            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={tab} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.22, ease }} className="mt-4">
                {tab === 'about' && (
                  <div className="space-y-4">
                    {s.native === 'web' && <WebSearchSkill />}
                    {s.instructions.trim() ? (
                      <SkillMarkdown
                        text={s.instructions}
                        onFile={(p) => {
                          const f = s.files.find((x) => x.path === p || x.path.endsWith(`/${p}`))
                          if (!f) return
                          setTab('files')
                          setOpenFile(f.path)
                        }}
                      />
                    ) : (
                      <div className="text-[12px] text-fg-3">No instructions.</div>
                    )}
                    {Object.entries(s.prompts).map(([area, text]) =>
                      text ? (
                        <div key={area} className="rounded-xl border border-line bg-white/[0.025]">
                          <div className="border-b border-line px-3.5 py-2 text-[11.5px] font-semibold text-fg-2">Added to {SKILL_AREAS.find((a) => a.id === area)?.label ?? area}</div>
                          <div className="px-3.5 py-2.5 text-[12px] leading-relaxed whitespace-pre-wrap text-fg-2">{text}</div>
                          {area === 'generate' && s.formats?.length ? <div className="px-3.5 pb-2.5 text-[11px] text-fg-3">For models that read: {s.formats.join(', ')}</div> : null}
                        </div>
                      ) : null
                    )}
                  </div>
                )}

                {tab === 'tools' && (
                  <div className="space-y-2.5">
                    <p className="text-[12px] text-fg-3">
                      In chat the assistant loads this skill, then calls these tools. They run in a sandbox with only the permissions you approved{appliesTo(s, 'chat') ? '' : ' — this skill is not for Chat, so only you can run them, here'}.
                    </p>
                    {s.tools.map((t) => (
                      <div key={t.name} className="rounded-xl border border-line bg-white/[0.025]">
                        <button onClick={() => setOpenTool((x) => (x === t.name ? null : t.name))} className="flex w-full items-start gap-3 px-3.5 py-3 text-left">
                          <Wrench className="mt-0.5 size-3.5 shrink-0 text-fg-3" />
                          <div className="min-w-0 flex-1">
                            <div className="font-mono text-[12.5px] font-semibold text-fg">{t.name}</div>
                            <div className="mt-0.5 text-[12px] leading-snug text-fg-2">{t.description}</div>
                            {Object.keys((t.parameters.properties ?? {}) as object).length > 0 && (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {Object.entries(t.parameters.properties as Record<string, { type?: string }>).map(([k, p]) => (
                                  <span key={k} className="rounded-md bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10.5px] text-fg-3">
                                    {k}
                                    {p.type ? `: ${p.type}` : ''}
                                    {((t.parameters.required as string[] | undefined) ?? []).includes(k) ? '' : '?'}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                          <span className="shrink-0 text-[11px] font-medium text-accent">{openTool === t.name ? 'Close' : 'Try'}</span>
                        </button>
                        <AnimatePresence initial={false}>
                          {openTool === t.name && (
                            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden">
                              <div className="border-t border-line p-3">
                                <ToolTester skill={s} tool={t} grants={s.grants} chatContext={s.grants.includes('db:read:chats')} />
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    ))}
                  </div>
                )}

                {tab === 'workflows' && (
                  <div className="space-y-2">
                    <p className="text-[12px] text-fg-3">ComfyUI workflows run on your GPUs. While the skill is on they are listed in Generate with the {[...new Set(s.workflows.map((w) => w.kind))].join(' / ')} models.</p>
                    {s.workflows.map((w, i) => (
                      <div key={w.id} className="flex items-center gap-3 rounded-xl border border-line bg-white/[0.025] px-3.5 py-3 max-md:flex-wrap">
                        <Workflow className="size-4 shrink-0 text-fg-3" />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium">{w.name}</div>
                          <div className="text-[11px] text-fg-3">
                            {w.kind} · {Object.keys(w.graph).length} nodes · {w.bindings.length} inputs
                          </div>
                        </div>
                        <Button size="sm" variant="primary" icon={<Play className="size-3" />} onClick={() => setRunning(i)} className="max-md:h-9 max-md:flex-1">
                          Run
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                {tab === 'permissions' && (
                  <div className="space-y-2">
                    <p className="text-[12px] text-fg-3">What its tools may do. Anything not ticked is blocked when a tool tries it.{s.source === 'builtin' ? ' Built-in skills have theirs granted.' : ''}</p>
                    <div className="divide-y divide-line rounded-xl border border-line bg-white/[0.025]">
                      {s.capabilities.map((c) => (
                        <CapabilityRow key={c} cap={c} granted={s.grants.includes(c)} disabled={s.source === 'builtin'} onChange={(v) => void setGrant(s, c, v)} />
                      ))}
                    </div>
                  </div>
                )}

                {tab === 'where' && (
                  <div className="space-y-3">
                    <div className="divide-y divide-line rounded-xl border border-line bg-white/[0.025]">
                      {areas.map((a) => {
                        const meta = SKILL_AREAS.find((x) => x.id === a)!
                        return (
                          <label key={a} className="flex items-center gap-3 px-3.5 py-2.5 max-md:py-3">
                            <div className="min-w-0 flex-1">
                              <div className="text-[12.5px] font-medium">{meta.label}</div>
                              <div className="text-[11.5px] leading-snug text-fg-3">{meta.hint}</div>
                            </div>
                            <Switch size="sm" checked={!s.areaOff?.includes(a)} disabled={!isOn(s)} onChange={(v) => void setAreaOn(s, a, v)} />
                          </label>
                        )
                      })}
                    </div>
                    {appliesTo(s, 'stories') && (
                      <div>
                        <div className="label-caps mb-2">Per story</div>
                        <div className="rounded-xl border border-line bg-white/[0.025]">
                          <SkillStoriesList skill={s} />
                        </div>
                        <p className="mt-2 text-[11.5px] text-fg-3">A story's own switch wins — use it to try a style in one story without switching it on everywhere.</p>
                      </div>
                    )}
                  </div>
                )}

                {tab === 'files' && (
                  <div className="divide-y divide-line rounded-xl border border-line bg-white/[0.025]">
                    {s.files.map((f) => (
                      <div key={f.path}>
                        <button onClick={() => setOpenFile((x) => (x === f.path ? null : f.path))} className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left max-md:py-3">
                          <FileText className="size-3.5 shrink-0 text-fg-3" />
                          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-2">{f.path}</span>
                          <span className="shrink-0 text-[11px] text-fg-3">{formatBytes(f.size)}</span>
                        </button>
                        <AnimatePresence initial={false}>
                          {openFile === f.path && (
                            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease }} className="overflow-hidden border-t border-line bg-black/10">
                              <FileViewer skill={s} path={f.path} />
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    ))}
                  </div>
                )}
              </motion.div>
            </AnimatePresence>
          </div>
        )}
      </Dialog>
      {s && <RunWorkflow skill={s} wf={running === null ? null : (s.workflows[running] ?? null)} index={running ?? 0} onClose={() => setRunning(null)} />}
    </>
  )
}
