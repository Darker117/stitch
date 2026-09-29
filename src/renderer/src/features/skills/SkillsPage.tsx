// Skills: plugins for any part of Stitch. Installed skills by area (switch each on/off), a detail sheet per
// skill, the in-app editor, import (link / GitHub / folder / zip / paste / ComfyUI workflow) and the quick
// starts that used to be the whole page.
import { useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import {
  AudioLines,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Clock,
  Download,
  Film,
  FolderOpen,
  MessageSquareQuote,
  Mic2,
  Palette,
  Plus,
  Puzzle,
  RefreshCw,
  Rocket,
  ScanFace,
  ShieldCheck,
  Sparkles,
  Wand2,
  Workflow,
  Wrench,
  Zap
} from 'lucide-react'
import type { SkillArea, SkillDoc } from '@shared/types'
import { SKILL_AREAS } from '@shared/skills'
import { errorText, invoke } from '@/lib/api'
import { appliesTo } from '@/lib/skills'
import { themedHue } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { isPhone, useCompact } from '@/lib/platform'
import { ease, rise, spring, stagger } from '@/lib/motion'
import { Page } from '@/components/shell/page'
import { Button } from '@/components/ui/button'
import { Segmented, Switch, Tabs } from '@/components/ui/controls'
import { SearchField } from '@/components/ui/input'
import { Badge, EmptyState, Spinner } from '@/components/ui/misc'
import { Menu, MenuItem } from '@/components/ui/overlay'
import { useCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { startChat } from '../create/runtime'
import { missingGrants, setEnabled } from './actions'
import { ApproveDialog } from './ApproveDialog'
import { ImportSkill } from './ImportSkill'
import { AreaChips, skillIcon, SkillGlyph } from './meta'
import { SkillDetail } from './SkillDetail'
import { WebSearchSkill } from './WebSearchSkill'

// ─── Quick starts (guided flows elsewhere in Stitch) ─────────────────────────

interface QuickStart {
  id: string
  name: string
  blurb: string
  icon: React.ReactNode
  minutes: number
  type: 'Skill' | 'Use case'
  art: [string, string, string]
  run: (nav: ReturnType<typeof useNavigate>) => void | Promise<void>
}

const chat = (nav: ReturnType<typeof useNavigate>, text: string) => async (): Promise<void> => {
  const id = await startChat(text, [], { askBeforeGenerating: true })
  nav(`/chat/${id}`)
}

const QUICK_STARTS: QuickStart[] = [
  { id: 'charlock', name: 'Character Lock', blurb: 'One reference → a full character sheet that never drifts.', icon: <ScanFace />, minutes: 3, type: 'Skill', art: ['#6d65b8', '#ad849d', '#cc7b62'], run: (n) => n('/characters') },
  { id: 'story', name: 'Illustrated Adventure', blurb: 'Play a text adventure that paints and voices itself.', icon: <BookOpen />, minutes: 5, type: 'Use case', art: ['#8e3452', '#c85d56', '#312b47'], run: (n) => n('/stories/new') },
  { id: 'talking', name: 'Talking Character', blurb: 'A locked character speaks a line in an H3 shot with native audio.', icon: <MessageSquareQuote />, minutes: 4, type: 'Skill', art: ['#cc7b62', '#8f78b2', '#312b47'], run: (n) => chat(n, 'Make a 6-second H3 video of one of my characters speaking a line to camera. Ask me which character and what they say.')() },
  { id: 'drama', name: 'Short-form Drama', blurb: 'Plan and shoot a 3-shot micro-drama with consistent cast and sound.', icon: <Clapperboard />, minutes: 10, type: 'Use case', art: ['#312b47', '#6d65b8', '#aa3b51'], run: (n) => chat(n, 'Help me make a three-shot short-form drama (vertical 9:16). Plan the beats, then generate each shot with sound. Ask me for the premise first.')() },
  { id: 'scene', name: 'Story Scene', blurb: 'Stage your characters together in any setting, on-model.', icon: <Palette />, minutes: 1, type: 'Skill', art: ['#ad849d', '#6d65b8', '#1b1830'], run: (n) => n('/generate/image') },
  { id: 'animate', name: 'Animate a Still', blurb: 'Bring any image to life with motion, dialogue and ambience.', icon: <Film />, minutes: 3, type: 'Skill', art: ['#c85d56', '#cc7b62', '#8e3452'], run: (n) => n('/generate/video') },
  { id: 'score', name: 'Soundtrack', blurb: 'Compose a theme for a scene, faction or whole adventure.', icon: <AudioLines />, minutes: 2, type: 'Skill', art: ['#8f78b2', '#312b47', '#cc7b62'], run: (n) => n('/generate/audio') },
  { id: 'voice', name: 'Voice Clone', blurb: 'Clone a voice from a few seconds, or design one from words.', icon: <Mic2 />, minutes: 1, type: 'Skill', art: ['#aa3b51', '#ad849d', '#6d65b8'], run: (n) => n('/generate/voice') },
  { id: 'edit', name: 'Wardrobe & Relight', blurb: 'Change outfits, props or lighting while keeping identity.', icon: <Wand2 />, minutes: 1, type: 'Skill', art: ['#6d65b8', '#cc7b62', '#aa3b51'], run: (n) => chat(n, 'I want to edit one of my images — change the outfit or lighting but keep the character identical. I will attach the image.')() }
]

const PALETTES: [string, string, string][] = [
  ['#6d65b8', '#ad849d', '#cc7b62'],
  ['#8e3452', '#c85d56', '#312b47'],
  ['#cc7b62', '#8f78b2', '#312b47'],
  ['#312b47', '#6d65b8', '#aa3b51'],
  ['#ad849d', '#6d65b8', '#1b1830'],
  ['#c85d56', '#cc7b62', '#8e3452']
]

function SkillArt({ colors, icon, className }: { colors: [string, string, string]; icon: React.ReactNode; className?: string }): React.JSX.Element {
  const [a, b, c] = colors.map(themedHue)
  return (
    <div className={cn('relative overflow-hidden', className)} style={{ background: `linear-gradient(135deg, ${a}, ${b} 55%, ${c})` }}>
      <div className="absolute inset-0 opacity-40" style={{ background: 'radial-gradient(circle at 25% 20%, rgb(255 255 255 / 0.5), transparent 45%)' }} />
      <div className="absolute inset-0 opacity-[0.12]" style={{ backgroundImage: 'radial-gradient(rgb(255 255 255) 1px, transparent 1px)', backgroundSize: '14px 14px' }} />
      <div className="absolute -right-6 -bottom-6 text-white/15 [&>svg]:size-40">{icon}</div>
      <div className="absolute inset-0 grid place-items-center text-white drop-shadow-[0_8px_20px_rgb(0_0_0/0.35)] [&>svg]:size-11">{icon}</div>
    </div>
  )
}

// ─── Cards ───────────────────────────────────────────────────────────────────

function SkillCard({ s, onOpen }: { s: SkillDoc; onOpen: () => void }): React.JSX.Element {
  const webOn = useSettings((st) => st.settings?.web?.enabled !== false)
  const on = s.native === 'web' ? webOn : s.enabled
  const missing = missingGrants(s)
  return (
    <motion.div
      variants={rise}
      layout
      transition={spring}
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onOpen()}
      className={cn('glass hairline group flex cursor-default flex-col rounded-2xl p-4 text-left transition-[background,opacity] duration-300 hover:bg-white/[0.045] max-md:p-3.5', !on && 'opacity-70')}
    >
      <div className="flex items-start gap-3">
        <SkillGlyph skill={s} className={cn('transition-[filter] duration-300', !on && 'grayscale-[0.6]')} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13.5px] font-semibold">{s.name}</span>
            {s.version && <span className="shrink-0 text-[10.5px] text-fg-3">v{s.version}</span>}
          </div>
          <div className="truncate text-[11px] text-fg-3">{s.source === 'builtin' ? 'Built into Stitch' : s.author ? `by ${s.author}` : s.source === 'import' ? 'Imported' : 'Yours'}</div>
        </div>
        <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <Switch size="sm" checked={on} onChange={(v) => void setEnabled(s, v)} />
        </div>
      </div>
      <p className="mt-2.5 line-clamp-2 min-h-[34px] text-[12px] leading-snug text-fg-2">{s.description}</p>
      <AreaChips areas={s.areas} off={s.areaOff} className="mt-3" />
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {s.tools.length > 0 && (
          <Badge>
            <Wrench className="size-2.5" /> {s.tools.length} {s.tools.length === 1 ? 'tool' : 'tools'}
          </Badge>
        )}
        {s.workflows.length > 0 && (
          <Badge>
            <Workflow className="size-2.5" /> {s.workflows.length} {s.workflows.length === 1 ? 'workflow' : 'workflows'}
          </Badge>
        )}
        {missing.length > 0 && (
          <Badge tone="warning">
            <ShieldCheck className="size-2.5" /> needs approval
          </Badge>
        )}
      </div>
    </motion.div>
  )
}

type AreaFilter = 'all' | SkillArea

// ─── Page ────────────────────────────────────────────────────────────────────

export function SkillsPage(): React.JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const all = useCollection('skills')
  const skills = useMemo(() => all.filter((s) => Array.isArray(s.areas)), [all])
  const [tab, setTab] = useState<'installed' | 'explore'>('installed')
  const [area, setArea] = useState<AreaFilter>('all')
  const [q, setQ] = useState('')
  const [slide, setSlide] = useState(0)
  const [importing, setImporting] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [rescanning, setRescanning] = useState(false)
  const compact = useCompact()

  // Arriving from the editor (or elsewhere) with a skill to show.
  const wantOpen = (location.state as { open?: string } | null)?.open
  useEffect(() => {
    if (wantOpen) {
      setOpenId(wantOpen)
      navigate('.', { replace: true, state: null })
    }
  }, [wantOpen, navigate])

  const featured = useMemo(() => skills.filter((s) => s.source === 'builtin').sort((a, b) => a.name.localeCompare(b.name)), [skills])
  useEffect(() => {
    if (featured.length < 2) return
    const t = setInterval(() => setSlide((s) => (s + 1) % featured.length), 6500)
    return () => clearInterval(t)
  }, [featured.length])
  const f = featured.length ? featured[slide % featured.length] : undefined
  const fArt = PALETTES[(slide % featured.length) % PALETTES.length] ?? PALETTES[0]

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return skills
      .filter((s) => area === 'all' || appliesTo(s, area))
      .filter((s) => !needle || `${s.name} ${s.slug} ${s.description} ${s.author ?? ''}`.toLowerCase().includes(needle))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [skills, area, q])
  const mine = list.filter((s) => s.source !== 'builtin')
  const builtin = list.filter((s) => s.source === 'builtin')
  const open = skills.find((s) => s.id === openId) ?? null

  const rescan = async (): Promise<void> => {
    setRescanning(true)
    try {
      const n = await invoke('skills:rescan')
      toast.success('Skills folder re-read', `${n} skills installed.`)
    } catch (err) {
      toast.error('Could not read the skills folder', errorText(err))
    } finally {
      setRescanning(false)
    }
  }

  const addMenu = (trigger: React.ReactNode): React.JSX.Element => (
    <Menu align="end" trigger={trigger}>
      <MenuItem icon={<Plus />} onSelect={() => navigate('/skills/edit/new')} description="Instructions, tools and permissions, in the editor">
        Create a skill
      </MenuItem>
      <MenuItem icon={<Download />} onSelect={() => setImporting(true)} description="GitHub, a link, a folder, a .zip or a ComfyUI workflow">
        Import a skill
      </MenuItem>
      {!isPhone && (
        <MenuItem icon={<FolderOpen />} onSelect={() => void invoke('skills:dir').then((p) => invoke('sys:openPath', p))} description="Drop skill folders here, then re-read">
          Open skills folder
        </MenuItem>
      )}
      <MenuItem icon={<RefreshCw />} onSelect={() => void rescan()}>
        Re-read skills folder
      </MenuItem>
    </Menu>
  )

  return (
    <Page>
      {compact ? (
        <div className="px-4 pt-5">
          <div className="flex items-center gap-2">
            <h1 className="display min-w-0 flex-1 truncate text-[23px]">Skills</h1>
            {addMenu(
              <Button variant="primary" className="h-10 rounded-xl px-4" icon={<Sparkles className="size-4" />}>
                Add
              </Button>
            )}
          </div>
          <p className="mt-1 text-[12.5px] leading-snug text-fg-3">Plugins for chat, stories, characters and generation — instructions, tools and workflows.</p>
          {f && (
            <motion.div
              className="relative mt-4 h-[156px] touch-pan-y overflow-hidden rounded-[20px] ring-1 ring-line"
              drag="x"
              dragConstraints={{ left: 0, right: 0 }}
              dragElastic={0.18}
              onDragEnd={(_, info) => {
                if (info.offset.x < -50) setSlide((s) => (s + 1) % featured.length)
                else if (info.offset.x > 50) setSlide((s) => (s - 1 + featured.length) % featured.length)
              }}
            >
              <AnimatePresence mode="sync" initial={false}>
                <motion.div key={f.id} className="absolute inset-0" initial={{ opacity: 0, scale: 1.05 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.6, ease }}>
                  <SkillArt colors={fArt} icon={skillIcon(f)} className="absolute inset-0" />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent" />
                </motion.div>
              </AnimatePresence>
              <div className="absolute top-3.5 right-3.5 flex gap-1.5">
                {featured.map((s, i) => (
                  <button key={s.id} onClick={() => setSlide(i)} className="relative h-1 w-4 overflow-hidden rounded-full bg-white/25" aria-label={s.name}>
                    {i === slide % featured.length && <motion.span layoutId="skill-dot-m" className="absolute inset-0 rounded-full bg-white" transition={spring} />}
                  </button>
                ))}
              </div>
              <AnimatePresence mode="wait" initial={false}>
                <motion.div key={f.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.35, ease }} className="absolute inset-x-4 bottom-3.5 flex items-end gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="label-caps text-white/60">Built in</div>
                    <div className="truncate text-[16px] font-semibold text-white">{f.name}</div>
                    <div className="line-clamp-1 text-[12px] text-white/70">{f.description}</div>
                  </div>
                  <button onClick={() => setOpenId(f.id)} className="flex h-9 shrink-0 items-center gap-1 rounded-full bg-white/15 px-4 text-[12.5px] font-semibold text-white backdrop-blur active:scale-95">
                    Open <ChevronRight className="size-3.5" />
                  </button>
                </motion.div>
              </AnimatePresence>
            </motion.div>
          )}
        </div>
      ) : (
        <div className="relative h-[330px] overflow-hidden border-b border-line">
          <AnimatePresence mode="sync">
            {f && (
              <motion.div key={f.id} className="absolute inset-0" initial={{ opacity: 0, scale: 1.04 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.9, ease }}>
                <SkillArt colors={fArt} icon={skillIcon(f)} className="absolute inset-y-0 right-0 w-[70%] opacity-80" />
                <div className="absolute inset-0 bg-gradient-to-r from-[var(--panel-solid)] via-[color-mix(in_oklab,var(--panel-solid)_85%,transparent)] to-transparent" />
              </motion.div>
            )}
          </AnimatePresence>
          <div className="relative z-10 flex h-full flex-col justify-center gap-5 px-10">
            <h1 className="display text-[34px] uppercase">Skills</h1>
            <ul className="space-y-2 text-[13px] text-fg-3">
              <li className="flex items-center gap-2.5">
                <Puzzle className="size-3.5 shrink-0 text-fg-2" />
                <span>
                  <b className="font-semibold text-fg">A skill is a plugin</b> — instructions, tools and workflows for any part of Stitch
                </span>
              </li>
              <li className="flex items-center gap-2.5">
                <Zap className="size-3.5 shrink-0 text-fg-2" />
                <span>
                  <b className="font-semibold text-fg">Chat, stories, the composer, characters, generation</b> — each picks up the skills made for it
                </span>
              </li>
              <li className="flex items-center gap-2.5">
                <Rocket className="size-3.5 shrink-0 text-fg-2" />
                <span>
                  <b className="font-semibold text-fg">Agent Skills format</b>, sandboxed tools that only get the permissions you approve
                </span>
              </li>
            </ul>
            <div className="flex gap-2">
              <Button variant="primary" icon={<Sparkles className="size-4" />} onClick={() => navigate('/skills/edit/new')}>
                Create skill
              </Button>
              <Button variant="secondary" icon={<Download className="size-4" />} onClick={() => setImporting(true)}>
                Import
              </Button>
            </div>
          </div>
          {f && (
            <>
              <div className="absolute right-8 bottom-6 z-10 max-w-[360px] text-right">
                <div className="text-[15px] font-semibold">{f.name}</div>
                <div className="line-clamp-2 text-[12px] text-fg-2">{f.description}</div>
                <button onClick={() => setOpenId(f.id)} className="mt-2 inline-flex items-center gap-1 rounded-full bg-black/40 px-3 py-1 text-[12px] font-medium backdrop-blur hover:bg-black/60">
                  Open <ChevronRight className="size-3.5" />
                </button>
              </div>
              <div className="absolute top-5 right-8 z-10 flex gap-1.5">
                {featured.map((s, i) => (
                  <button key={s.id} onClick={() => setSlide(i)} className="relative h-1 w-6 overflow-hidden rounded-full bg-white/20" aria-label={s.name}>
                    {i === slide % featured.length && <motion.span layoutId="skill-dot" className="absolute inset-0 rounded-full bg-white" transition={spring} />}
                  </button>
                ))}
              </div>
              <button onClick={() => setSlide((s) => (s - 1 + featured.length) % featured.length)} className="absolute top-1/2 right-[68px] z-10 grid size-9 -translate-y-1/2 place-items-center rounded-full bg-black/35 text-white backdrop-blur transition hover:bg-black/55">
                <ChevronLeft className="size-4" />
              </button>
              <button onClick={() => setSlide((s) => (s + 1) % featured.length)} className="absolute top-1/2 right-6 z-10 grid size-9 -translate-y-1/2 place-items-center rounded-full bg-black/35 text-white backdrop-blur transition hover:bg-black/55">
                <ChevronRight className="size-4" />
              </button>
            </>
          )}
        </div>
      )}

      <div className="px-10 pt-6 pb-16 max-md:px-4 max-md:pt-4 max-md:pb-10">
        <div className="flex items-end justify-between gap-3">
          <Tabs
            value={tab}
            onChange={setTab}
            className="flex-1 max-md:[&>button]:h-10"
            items={[
              { value: 'installed', label: 'Installed', count: skills.length },
              { value: 'explore', label: 'Explore' }
            ]}
          />
          {!compact && addMenu(
            <Button variant="outline" size="sm" icon={<Plus className="size-3.5" />} className="mb-1.5">
              Add
            </Button>
          )}
        </div>

        <AnimatePresence mode="wait">
          {tab === 'installed' ? (
            <motion.div key="installed" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.3, ease }}>
              <div className="mt-5 flex items-center justify-between gap-3 max-md:mt-4 max-md:flex-col max-md:items-stretch max-md:gap-2.5">
                <div className="-mx-1 overflow-x-auto px-1 pb-1 max-md:-mx-4 max-md:px-4">
                  <Segmented
                    value={area}
                    onChange={setArea}
                    size="sm"
                    className="max-md:[&>button]:h-8.5"
                    items={[{ value: 'all', label: 'All' }, ...SKILL_AREAS.map((a) => ({ value: a.id, label: a.label }))]}
                  />
                </div>
                <SearchField value={q} onChange={setQ} className="w-[260px] max-md:w-full" />
              </div>

              {mine.length > 0 || (area === 'all' && !q) ? (
                <>
                  <div className="mt-7 mb-3 flex items-center gap-2 text-[13px] font-bold tracking-tight uppercase max-md:mt-5">
                    <span className="grid size-5 place-items-center rounded-full bg-grad text-white">
                      <Puzzle className="size-3" />
                    </span>
                    Your skills
                  </div>
                  {mine.length ? (
                    <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="grid grid-cols-3 gap-4 max-lg:grid-cols-2 max-md:grid-cols-1 max-md:gap-2.5">
                      {mine.map((s) => (
                        <SkillCard key={s.id} s={s} onOpen={() => setOpenId(s.id)} />
                      ))}
                    </motion.div>
                  ) : (
                    <div className="glass hairline flex items-center gap-4 rounded-2xl p-5 max-md:flex-col max-md:items-start max-md:p-4">
                      <div className="min-w-0 flex-1">
                        <div className="text-[14px] font-semibold">Make Stitch yours</div>
                        <p className="mt-1 text-[12.5px] leading-snug text-fg-3">
                          Write a narration style for your stories, a prompt guide for a model, a character rubric or a tool the chat can call — or import skills made for other agents (anything with a SKILL.md).
                        </p>
                      </div>
                      <div className="flex gap-2 max-md:w-full">
                        <Button variant="primary" icon={<Sparkles className="size-3.5" />} onClick={() => navigate('/skills/edit/new')} className="max-md:h-10 max-md:flex-1">
                          Create
                        </Button>
                        <Button variant="secondary" icon={<Download className="size-3.5" />} onClick={() => setImporting(true)} className="max-md:h-10 max-md:flex-1">
                          Import
                        </Button>
                      </div>
                    </div>
                  )}
                </>
              ) : null}

              {builtin.length > 0 && (
                <>
                  <div className="mt-8 mb-3 flex items-center gap-2 text-[13px] font-bold tracking-tight uppercase max-md:mt-6">
                    <span className="grid size-5 place-items-center rounded-full bg-grad text-white">
                      <Zap className="size-3" />
                    </span>
                    Built into Stitch
                  </div>
                  <motion.div variants={stagger(0.03)} initial="initial" animate="animate" className="grid grid-cols-3 gap-4 max-lg:grid-cols-2 max-md:grid-cols-1 max-md:gap-2.5">
                    {builtin.map((s) => (
                      <SkillCard key={s.id} s={s} onOpen={() => setOpenId(s.id)} />
                    ))}
                  </motion.div>
                </>
              )}
              {!list.length && (q || area !== 'all') && <EmptyState icon={<Puzzle />} title="No skills match" body="Try another area or search, or create one for it." />}
              <div className="mt-6 flex items-center gap-2 text-[11.5px] text-fg-3">
                {rescanning ? <Spinner className="size-3" /> : <RefreshCw className="size-3" />}
                <span>
                  Skills live in {isPhone ? 'your PC’s' : 'your'} skills folder as SKILL.md folders — edit them by hand and{' '}
                  <button onClick={() => void rescan()} className="font-medium text-fg-2 underline-offset-2 hover:underline">
                    re-read
                  </button>
                  .
                </span>
              </div>
            </motion.div>
          ) : (
            <motion.div key="explore" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.3, ease }}>
              <div className="mt-8 mb-4 flex items-center gap-2 text-[15px] font-bold tracking-tight uppercase max-md:mt-6 max-md:mb-3 max-md:text-[14px]">
                <span className="grid size-5 place-items-center rounded-full bg-grad text-white">
                  <Zap className="size-3" />
                </span>
                For your text models
              </div>
              <WebSearchSkill />
              <div className="mt-10 mb-4 flex items-center gap-2 text-[15px] font-bold tracking-tight uppercase max-md:mt-8 max-md:mb-3 max-md:text-[14px]">
                <span className="grid size-5 place-items-center rounded-full bg-grad text-white">
                  <Rocket className="size-3" />
                </span>
                Quick starts
              </div>
              <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="grid grid-cols-3 gap-4 max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-4">
                {QUICK_STARTS.map((s) => (
                  <motion.button key={s.id} variants={rise} whileHover={{ y: -4 }} transition={spring} onClick={() => void s.run(navigate)} className="group text-left">
                    <SkillArt colors={s.art} icon={s.icon} className="aspect-[16/9] rounded-2xl ring-1 ring-line max-md:aspect-[4/3]" />
                    <div className="mt-3 flex items-center gap-2.5 max-md:mt-2 max-md:flex-wrap max-md:gap-x-2.5 max-md:gap-y-0.5">
                      <span className="grid size-7 place-items-center rounded-lg border border-line bg-white/[0.05] text-fg-2 max-md:hidden [&>svg]:size-3.5">{s.icon}</span>
                      <span className="flex-1 truncate text-[14px] font-semibold max-md:basis-full max-md:text-[13px]">{s.name}</span>
                      <span className="flex items-center gap-1 text-[11.5px] text-fg-3">
                        <Clock className="size-3" /> {s.minutes} min
                      </span>
                      <span className="flex items-center gap-1 text-[11.5px] text-fg-3">
                        <Zap className="size-3" /> {s.type}
                      </span>
                    </div>
                  </motion.button>
                ))}
              </motion.div>
              <div className="glass hairline mt-10 rounded-[22px] p-6 max-md:mt-8 max-md:p-4">
                <div className="flex items-start gap-3.5 max-md:flex-col">
                  <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-grad text-white">
                    <Download className="size-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[16px] font-semibold tracking-tight">Skills from anywhere</div>
                    <p className="mt-1 text-[12.5px] leading-relaxed text-fg-2">
                      Stitch reads the open Agent Skills format — a folder with a SKILL.md — so skills written for other agents and harnesses install as they are. Paste a GitHub link (a skill folder, or a repository full of them), a .zip or a SKILL.md. Before anything is switched on you see what it adds and what its tools may do.
                    </p>
                  </div>
                  <Button variant="primary" icon={<Download className="size-3.5" />} onClick={() => setImporting(true)} className="max-md:h-10 max-md:w-full">
                    Import a skill
                  </Button>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <SkillDetail skill={open} onClose={() => setOpenId(null)} />
      <ImportSkill
        open={importing}
        onClose={() => setImporting(false)}
        onInstalled={(id) => {
          setImporting(false)
          setOpenId(id)
          setTab('installed')
        }}
      />
      <ApproveDialog />
    </Page>
  )
}
