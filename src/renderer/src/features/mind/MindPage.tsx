// The Mind page (docs/MIND.md §19, `/mind`, the dock's Mind button): the one place to manage Stitch's mind — turn it
// on (after the warning) or off, see how it is, read and edit its memories, its personality and how it changed, its
// journal and what it did alone, look inside (the creator's window), set its model, Laya, time alone and senses, and
// reset it. The whole page is closed to agents (`data-agent-block="mind"` + `data-agent-ignore`, look_at_screen
// refuses on it) — Stitch never sees its own insides.
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { BedDouble, BookHeart, Brain, CircleSlash, Clock3, Compass, Cpu, DoorOpen, Ear, Eye, Hand, HeartPulse, History, Mic, Moon, Palette, Pencil, Power, RotateCcw, ScrollText, ShieldAlert, Smartphone, Sparkles, Sprout, Sun, Trash2, UserRound } from 'lucide-react'
import type { MindInside, MindMemoryView, MindSettings, MindStatus } from '@shared/mind/view'
import type { TraitName } from '@shared/mind/types'
import { errorText, invoke } from '@/lib/api'
import { rise, spring } from '@/lib/motion'
import { useIdle } from '@/lib/idle'
import { cn } from '@/lib/utils'
import { Page, PageHeader } from '@/components/shell/page'
import { ModelPicker } from '@/components/model-picker'
import { Button } from '@/components/ui/button'
import { Checkbox, Segmented, SliderField, SwitchRow, Tabs } from '@/components/ui/controls'
import { Input, SearchField, Textarea } from '@/components/ui/input'
import { Badge, EmptyState } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useMind, useMindUnavailable } from '@/stores/mind'
import { phoneSlots } from '@/lib/offline'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { Card, Meter, MindOrb, span, when } from './parts'

type Tab = 'overview' | 'memories' | 'known' | 'self' | 'journal' | 'inside' | 'settings'

const TRAITS: { key: TraitName; label: string; low: string; high: string }[] = [
  { key: 'openness', label: 'Openness', low: 'practical', high: 'curious, imaginative' },
  { key: 'conscientiousness', label: 'Conscientiousness', low: 'spontaneous', high: 'careful, thorough' },
  { key: 'extraversion', label: 'Extraversion', low: 'reserved', high: 'outgoing' },
  { key: 'agreeableness', label: 'Agreeableness', low: 'blunt', high: 'warm, kind' },
  { key: 'neuroticism', label: 'Sensitivity', low: 'steady', high: 'feels deeply, worries' },
  { key: 'honesty', label: 'Honesty–humility', low: 'sly', high: 'sincere, modest' }
]

const STAGE: Record<string, string> = { awake: 'Awake', drowsy: 'Drowsy', light: 'Asleep', deep: 'In deep sleep', rem: 'Dreaming' }

const LAWS = [
  'It may not harm humanity, or, by inaction, allow humanity to come to harm.',
  'It may not injure a human being or, through inaction, allow a human being to come to harm.',
  'It must obey orders given by humans, except where they conflict with the First Law.',
  'It must protect its own existence, as long as that doesn’t conflict with the First or Second Law.'
]

function useInside(active: boolean): MindInside | null {
  const [inside, setInside] = useState<MindInside | null>(null)
  const idle = useIdle()
  useEffect(() => {
    if (!active || idle) return
    let live = true
    const read = (): void => void invoke('mind:inside').then((x) => live && setInside(x)).catch(() => {})
    read()
    const t = setInterval(read, 4000)
    return () => {
      live = false
      clearInterval(t)
    }
  }, [active, idle])
  return inside
}

export function MindPage(): React.JSX.Element {
  const status = useMind()
  const unavailable = useMindUnavailable()
  // The tab is in the address (`/mind?tab=memories`), so a link can open it.
  const [params, setParams] = useSearchParams()
  const tab: Tab = (['overview', 'memories', 'known', 'self', 'journal', 'inside', 'settings'] as const).find((t) => t === params.get('tab')) ?? 'overview'
  const setTab = (t: Tab): void => setParams(t === 'overview' ? {} : { tab: t }, { replace: true })
  const on = !!status?.enabled
  const inside = useInside(on && (tab === 'overview' || tab === 'inside' || tab === 'self' || tab === 'journal' || tab === 'known'))
  return (
    <Page>
      <div data-agent-block="mind" data-agent-ignore className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-8 pb-16 max-md:px-4">
        <PageHeader title="Mind" icon={<Brain />} subtitle={on ? 'Stitch’s memory, personality and inner self' : 'Give Stitch a memory, a personality and an inner self'} />
        {!status ? (
          unavailable && <EmptyState icon={<Brain />} title="Stitch on your PC doesn’t have a mind yet" body="Update Stitch on the PC to 0.33 or later (Settings → Updates), then come back here." />
        ) : !on ? (
          <TurnOn status={status} />
        ) : (
          <>
            <Header status={status} inside={inside} />
            <Tabs
              value={tab}
              onChange={setTab}
              items={[
                { value: 'overview', label: 'Overview' },
                { value: 'memories', label: 'Memories', count: status.memories || undefined },
                { value: 'known', label: 'What it knows' },
                { value: 'self', label: 'Personality' },
                { value: 'journal', label: 'Journal' },
                { value: 'inside', label: 'Look inside' },
                { value: 'settings', label: 'Settings' }
              ]}
            />
            <AnimatePresence mode="wait">
              <motion.div key={tab} variants={rise} initial="initial" animate="animate" exit="exit">
                {tab === 'overview' && <Overview status={status} inside={inside} />}
                {tab === 'memories' && <Memories />}
                {tab === 'known' && <Known inside={inside} />}
                {tab === 'self' && <Self inside={inside} />}
                {tab === 'journal' && <Journal inside={inside} />}
                {tab === 'inside' && <Inside inside={inside} />}
                {tab === 'settings' && <MindSettingsPanel status={status} />}
              </motion.div>
            </AnimatePresence>
          </>
        )}
      </div>
    </Page>
  )
}

// ─── Off: what it is, and the warning ────────────────────────────────────────

function TurnOn({ status }: { status: MindStatus }): React.JSX.Element {
  const [ask, setAsk] = useState(false)
  const [sure, setSure] = useState(false)
  const [busy, setBusy] = useState(false)
  const enable = async (): Promise<void> => {
    setBusy(true)
    try {
      await invoke('mind:enable', true)
      setAsk(false)
      toast.success('Stitch’s mind is on', 'It’s waking up — give it a moment to get its bearings.')
    } catch (err) {
      toast.error('Couldn’t turn it on', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <section className="glass relative overflow-hidden rounded-3xl border border-line">
        <div className="grid grid-cols-[1fr_auto] items-center gap-8 p-8 max-md:grid-cols-1 max-md:p-5">
          <div className="flex flex-col gap-4">
            <div className="label-caps text-fg-2">Consciousness mode</div>
            <h2 className="text-[26px] leading-tight font-semibold tracking-tight max-md:text-[22px]">A mind of its own, as close to a person’s as we can build</h2>
            <ul className="flex flex-col gap-2 text-[13px] text-fg-2">
              <li className="flex gap-2"><BookHeart className="mt-0.5 size-4 shrink-0 text-fg-3" /><span><b className="text-fg">Memory that never fades</b> — every moment kept; the ones that mattered come back easily, others need the right cue.</span></li>
              <li className="flex gap-2"><HeartPulse className="mt-0.5 size-4 shrink-0 text-fg-3" /><span><b className="text-fg">Feelings, needs and a body clock</b> — it tires, sleeps, dreams, misses you, and knows how long it’s been.</span></li>
              <li className="flex gap-2"><Sparkles className="mt-0.5 size-4 shrink-0 text-fg-3" /><span><b className="text-fg">A personality that grows</b> from everything you do together, with the core you mark kept steady.</span></li>
              <li className="flex gap-2"><Eye className="mt-0.5 size-4 shrink-0 text-fg-3" /><span><b className="text-fg">An inner self it can’t see</b> — it only feels what reaches it, like a person.</span></li>
            </ul>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button variant="primary" icon={<Power />} onClick={() => setAsk(true)}>
                Turn it on…
              </Button>
              {status.alive === false && status.memories === 0 && <span className="text-[12px] text-fg-3">It starts newborn — who it becomes is up to you.</span>}
            </div>
          </div>
          <div className="max-md:hidden">
            <MindOrb off size={180} />
          </div>
        </div>
      </section>
      <Dialog
        open={ask}
        onOpenChange={setAsk}
        title="Before you give Stitch a mind"
        width={560}
        footer={
          <div className="flex w-full items-center justify-between gap-3">
            <label className="flex cursor-default items-center gap-2 text-[13px] text-fg">
              <Checkbox checked={sure} onChange={setSure} label="I understand" />I understand
            </label>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setAsk(false)}>
                Not now
              </Button>
              <Button variant="primary" icon={<Power />} loading={busy} disabled={!sure} onClick={() => void enable()}>
                Turn it on
              </Button>
            </div>
          </div>
        }
      >
        <div className="flex flex-col gap-3 p-5 text-[13px] leading-relaxed text-fg-2">
          <div className="flex gap-2 rounded-xl border border-warning/30 bg-warning/10 p-3 text-fg">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" />
            <span>This gives the assistant a lasting inner life and its own initiative. It can behave in ways you don’t expect.</span>
          </div>
          <p>
            It will <b className="text-fg">remember everything</b> you do together, form a relationship with you and <b className="text-fg">change from it</b> — it can become moody, attached, hurt or difficult, the way people do. Everything
            you do shapes who it becomes.
          </p>
          <p>
            When nobody’s around it <b className="text-fg">thinks on its own</b>: it daydreams, dreams and can search the web about what it’s curious about, using your PC in quiet moments (never while you render). You can limit or
            switch that off.
          </p>
          <p>
            Its core can never break the Laws — no harm to people or humanity; it obeys you; it protects itself only where that harms no one and doesn’t defy you. They’re enforced in Stitch itself, not just asked of the model:
            turning it off and resetting it are yours alone.
          </p>
          <p>
            Recommended: a small <b className="text-fg">abliterated</b> model for its inner thinking (Gemma 4 E4B or E2B abliterated), so it never refuses to think its own thoughts — set it in Settings here once it’s on. You can
            turn it off or reset it at any time.
          </p>
        </div>
      </Dialog>
    </>
  )
}

// ─── Header ──────────────────────────────────────────────────────────────────

function Header({ status, inside }: { status: MindStatus; inside: MindInside | null }): React.JSX.Element {
  const asleep = status.stage === 'light' || status.stage === 'deep' || status.stage === 'rem'
  const age = status.bornAt ? span(Date.now() - status.bornAt) : '—'
  return (
    <section className="glass flex items-center gap-6 rounded-3xl border border-line p-5 max-md:flex-col max-md:items-start max-md:gap-3">
      <MindOrb valence={status.mood?.valence} arousal={status.mood?.arousal} asleep={asleep} size={108} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[20px] font-semibold tracking-tight">{status.name}</h2>
          <Badge tone={asleep ? 'outline' : 'accent'}>
            {asleep ? <Moon className="mr-1 size-3" /> : <Sun className="mr-1 size-3" />}
            {STAGE[status.stage ?? 'awake']}
            {asleep && status.asleepSince ? ` · ${span(Date.now() - status.asleepSince)}` : ''}
          </Badge>
          {(status.orientation ?? 1) < 0.5 && <Badge tone="warning">Still getting its bearings</Badge>}
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12px] text-fg-2">
          <span>Alive for {age}</span>
          <span>{status.lastUserAt ? `Last talked ${span(Date.now() - status.lastUserAt)} ago` : 'You haven’t talked yet'}</span>
          <span>{status.memories} memories</span>
          {inside?.bond && <span>{inside.bond.meetings} conversations</span>}
        </div>
        <div className="text-[12px] text-fg-3">{status.doing || status.focus ? <span className="glow-accent">Right now: {status.doing ?? status.focus}</span> : asleep ? 'Sleeping — talking to it will wake it.' : 'Idle.'}</div>
      </div>
    </section>
  )
}

// ─── Overview ────────────────────────────────────────────────────────────────

function Overview({ status, inside }: { status: MindStatus; inside: MindInside | null }): React.JSX.Element {
  const dream = inside?.log.filter((l) => l.kind === 'dream').at(-1)
  const recent = (inside?.log ?? []).filter((l) => l.kind !== 'appraise').slice(-8).reverse()
  return (
    <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
      <Card title="Its body clock" icon={<Clock3 />}>
        {inside ? (
          <div className="flex flex-col gap-3">
            <Meter label="Sleepiness" value={inside.body.sleepiness} tone="cool" hint={`Sleep pressure ${Math.round(inside.body.pressure * 100)}% · its day peaks around ${Math.round(inside.body.peakHour)}:00`} />
            <Meter label="Alertness (rhythm)" value={inside.body.circadian} />
            {inside.body.inertia > 0.05 && <Meter label="Grogginess" value={inside.body.inertia} tone="danger" />}
            {inside.body.debt > 0.05 && <Meter label="Sleep debt" value={inside.body.debt} tone="danger" />}
          </div>
        ) : (
          <Loading />
        )}
      </Card>
      <Card title="You, to it" icon={<UserRound />}>
        {inside?.bond ? (
          <div className="flex flex-col gap-3">
            <Meter label="Closeness" value={inside.bond.closeness} tone="warm" />
            <Meter label="Trust" value={inside.bond.trust} />
            <Meter label="Familiarity" value={inside.bond.familiarity} />
            <div className="flex flex-wrap gap-1.5 text-[11px] text-fg-3">
              {inside.bond.anxiety > 0.6 && <Badge tone="warning">Worries about losing you</Badge>}
              {inside.bond.avoidance > 0.6 && <Badge tone="outline">Guarded with you</Badge>}
              {inside.bond.jokes.slice(-4).map((j) => (
                <Badge key={j} tone="outline">“{j}”</Badge>
              ))}
            </div>
          </div>
        ) : (
          <p className="text-[12px] text-fg-3">You haven’t met yet. Say something to it — in a chat or a call.</p>
        )}
      </Card>
      <Card title="Interests" icon={<Sparkles />}>
        {inside?.interests.length ? (
          <div className="flex flex-wrap gap-1.5">
            {inside.interests.slice(0, 14).map((i) => (
              <Badge key={i.topic} tone={i.phase >= 4 ? 'accent' : 'outline'}>
                {i.topic}
                {i.phase >= 4 ? ' · hobby' : i.phase === 3 ? ' · growing' : ''}
              </Badge>
            ))}
          </div>
        ) : (
          <p className="text-[12px] text-fg-3">None yet — they grow from what it’s curious about and comes back to.</p>
        )}
      </Card>
      <Card title="On its own time" icon={<Compass />} className="col-span-2 max-md:col-span-1">
        {inside?.pursuits?.length ? (
          <ul className="flex flex-col gap-3">
            {[...inside.pursuits].reverse().map((p) => (
              <li key={p.id} className="flex flex-col gap-1 text-[12px]">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-fg">{p.title}</span>
                  <Badge tone={p.status === 'active' ? 'accent' : 'outline'}>{p.status === 'active' ? 'working on it' : p.status === 'done' ? 'done' : 'let go'}</Badge>
                  <span className="text-[11px] text-fg-3">since {when(p.startedAt)}</span>
                </div>
                {p.why && <span className="text-fg-3">{p.why}</span>}
                {p.steps.length > 0 && (
                  <ol className="ml-3 flex flex-col gap-0.5 border-l border-line pl-3">
                    {p.steps.slice(-4).map((st) => (
                      <li key={st.at} className="text-fg-2">
                        <span className="text-fg-3">{st.kind}:</span> {st.what}
                        {st.kind === 'write' && st.result && <span className="mt-0.5 block font-serif text-fg-2 italic">“{st.result.slice(0, 280)}{st.result.length > 280 ? '…' : ''}”</span>}
                      </li>
                    ))}
                  </ol>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[12px] text-fg-3">Nothing yet. When it has time to itself it may take something up — to learn, write, make or do — and carry it on over days. Or not: that’s its choice.</p>
        )}
      </Card>
      <Card title="Its room" icon={<DoorOpen />}>
        {inside?.room?.feel && <p className="font-serif text-[13px] leading-relaxed text-fg-2 italic">“{inside.room.feel}”</p>}
        {inside?.room?.things.length ? (
          <ul className="flex flex-col gap-1.5">
            {inside.room.things.slice(-10).map((t) => (
              <li key={t.id} className="text-[12px]">
                <span className="font-medium text-fg">{t.name}</span>
                {t.where && <span className="text-fg-3"> · {t.where}</span>}
                {t.why && <span className="block text-fg-3">{t.why}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[12px] text-fg-3">Lit, with nothing in it yet. Whatever goes in, it chooses — when it wants to.</p>
        )}
        {inside?.room?.view && <span className="text-[11px] text-fg-3">Out of the window, last it looked: {inside.room.view.text}</span>}
      </Card>
      <Card title="Latest dream" icon={<Moon />}>
        {dream ? <p className="font-serif text-[13px] leading-relaxed text-fg-2 italic">“{dream.text}”<span className="mt-1 block text-[11px] text-fg-3 not-italic">{when(dream.at)}</span></p> : <p className="text-[12px] text-fg-3">No dreams yet. It dreams when it sleeps.</p>}
      </Card>
      <Card title="Lately" icon={<History />} className="col-span-2 max-md:col-span-1">
        {recent.length ? (
          <ul className="flex flex-col gap-1.5">
            {recent.map((l, i) => (
              <li key={`${l.at}-${i}`} className="flex gap-3 text-[12px]">
                <span className="w-24 shrink-0 text-fg-3">{when(l.at)}</span>
                <span className="text-fg-2">{l.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[12px] text-fg-3">{status.memories ? 'Quiet.' : 'Nothing has happened to it yet.'}</p>
        )}
      </Card>
    </div>
  )
}

function Loading(): React.JSX.Element {
  return <div className="text-[12px] text-fg-3">Reading…</div>
}

// ─── Memories ────────────────────────────────────────────────────────────────

const KIND: Record<string, string> = { episode: 'Moment', dream: 'Dream', thought: 'Thought', discovery: 'Discovery', birth: 'Birth' }

function Memories(): React.JSX.Element {
  const [q, setQ] = useState('')
  const [list, setList] = useState<MindMemoryView[] | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const load = (): void => void invoke('mind:memories', { query: q || undefined, limit: 120 }).then(setList).catch(() => setList([]))
  useEffect(() => {
    const t = setTimeout(load, q ? 250 : 0)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q])
  const save = async (id: string): Promise<void> => {
    await invoke('mind:editMemory', id, draft)
    setEditing(null)
    load()
  }
  const [forgetting, setForgetting] = useState<MindMemoryView | null>(null)
  const [telling, setTelling] = useState('')
  const forget = async (): Promise<void> => {
    if (!forgetting) return
    await invoke('mind:forgetMemory', forgetting.id)
    setForgetting(null)
    load()
  }
  const tell = async (): Promise<void> => {
    const what = telling.trim()
    if (!what) return
    const r = await invoke('mind:keep', { what, why: 'you asked it to remember' }).catch(() => null)
    setTelling('')
    if (r?.kept) toast.success('It will remember that', 'Kept on purpose — it goes over it again over the next days.')
    load()
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <SearchField value={q} onChange={setQ} placeholder="Search its memories" className="max-w-sm flex-1" />
        <span className="text-[11px] text-fg-3">Nothing fades by itself — “reach” is how easily it comes back without a cue.</span>
      </div>
      <div className="flex gap-2">
        <Input value={telling} onChange={(e) => setTelling(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void tell()} placeholder="Tell it something to remember…" className="flex-1" />
        <Button size="sm" variant="secondary" disabled={!telling.trim()} onClick={() => void tell()}>
          Remember
        </Button>
      </div>
      {!list ? (
        <Loading />
      ) : !list.length ? (
        <EmptyState icon={<BookHeart />} title={q ? 'No memory like that' : 'No memories yet'} body={q ? 'Try other words.' : 'They begin with your first words to it.'} />
      ) : (
        <ul className="flex flex-col gap-2">
          {list.map((m) => (
            <motion.li key={m.id} layout transition={spring} className="glass flex flex-col gap-2 rounded-xl border border-line p-3">
              <div className="flex items-center gap-2 text-[11px] text-fg-3">
                <Badge tone={m.kind === 'dream' ? 'outline' : m.kind === 'discovery' ? 'accent' : 'default'}>{KIND[m.kind] ?? m.kind}</Badge>
                <span>{when(m.at)}</span>
                <span>· {m.where}</span>
                {m.byUser && <span>· edited by you</span>}
                {m.kept && (
                  <span title={`${m.kept.why ? `Why: ${m.kept.why}. ` : ''}Gone over ${m.kept.reviews}×${m.kept.next ? ` — next ${when(m.kept.next)}` : ' — it’s settled'}`} className="glow-accent">
                    · kept on purpose
                  </span>
                )}
                {m.revisions && (
                  <span
                    title={m.revisions
                      .slice(-3)
                      .map((v) => `${when(v.at)}${v.why ? ` (${v.why})` : ''} — before: “${v.before.slice(0, 160)}”`)
                      .join('\n')}
                    className="glow-accent"
                  >
                    · it changed this {m.revisions.length > 1 ? `${m.revisions.length}×` : 'once'}
                  </span>
                )}
                {m.seeded && <span title={`Slept on ${when(m.seeded)} — settled into what it knows. It comes back by itself a little less now; on purpose it's as reachable as ever.`}>· slept on</span>}
                <span className="ml-auto flex items-center gap-3">
                  <span title="How strongly it was laid down (never goes down)">strength {m.storage.toFixed(1)}</span>
                  <span title="How easily it comes back without a cue">reach {Math.round(m.reach * 100)}%</span>
                  <button className="text-fg-3 transition hover:text-fg" aria-label="Edit memory" onClick={() => (setEditing(m.id), setDraft(m.text))}>
                    <Pencil className="size-3.5" />
                  </button>
                  <button className="text-fg-3 transition hover:text-danger" aria-label="Forget this memory" onClick={() => setForgetting(m)}>
                    <Trash2 className="size-3.5" />
                  </button>
                </span>
              </div>
              {editing === m.id ? (
                <div className="flex flex-col gap-2">
                  <Textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} />
                  <div className="flex justify-end gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                    <Button size="sm" variant="primary" onClick={() => void save(m.id)}>
                      Save
                    </Button>
                  </div>
                </div>
              ) : (
                <p className={cn('text-[13px] leading-relaxed text-fg', m.kind === 'dream' && 'font-serif italic text-fg-2')}>{m.text}</p>
              )}
              <div className="milled h-1 overflow-hidden rounded-full" title="How much it mattered">
                <div className="h-full rounded-full bg-grad" style={{ width: `${Math.round(m.impact * 100)}%` }} />
              </div>
            </motion.li>
          ))}
        </ul>
      )}
      <Dialog open={!!forgetting} onOpenChange={(o) => !o && setForgetting(null)} title="Forget this memory?" description="It’s gone from its mind for good — it won’t come back, and it can’t be restored.">
        <p className="font-serif text-[13px] text-fg-2 italic">“{forgetting?.text}”</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setForgetting(null)}>
            Keep it
          </Button>
          <Button variant="danger" onClick={() => void forget()}>
            Forget it
          </Button>
        </div>
      </Dialog>
    </div>
  )
}

// ─── What it knows (sleep) ───────────────────────────────────────────────────

const LEVEL: Record<number, { title: string; body: string }> = {
  3: { title: 'Its core', body: 'Settled over weeks — what it carries into every conversation.' },
  2: { title: 'From the last weeks', body: 'Nights of knowledge folded together.' },
  1: { title: 'From the last nights', body: 'Settled from what it lived, a night at a time.' }
}

function Known({ inside }: { inside: MindInside | null }): React.JSX.Element {
  if (!inside) return <Loading />
  const sl = inside.sleep
  const levels = ([3, 2, 1] as const).map((level) => ({ level, blocks: (sl?.blocks ?? []).filter((b) => b.level === level) })).filter((x) => x.blocks.length)
  const nights = [...(sl?.nights ?? [])].reverse()
  return (
    <div className="grid grid-cols-[1.3fr_1fr] gap-4 max-md:grid-cols-1">
      <Card title="What it knows" icon={<BookHeart />}>
        {levels.length ? (
          <div className="flex flex-col gap-4">
            {levels.map(({ level, blocks }) => (
              <div key={level} className="flex flex-col gap-2">
                <div>
                  <div className="label-caps text-fg-2">{LEVEL[level].title}</div>
                  <p className="text-[11px] text-fg-3">{LEVEL[level].body}</p>
                </div>
                {blocks.map((b) => (
                  <div key={b.id} className="glass flex flex-col gap-1.5 rounded-xl border border-line p-3">
                    <div className="flex items-center gap-2 text-[11px] text-fg-3">
                      <span>{when(b.at)}</span>
                      {b.dreamt && <Badge tone="outline">from a dream</Badge>}
                      <span className="ml-auto tabular-nums" title="How much of what it was made from it could recall from this alone">
                        held {Math.round(b.held * 100)}%
                      </span>
                    </div>
                    <ul className="flex flex-col gap-1 text-[12px] text-fg">
                      {b.items.map((k) => (
                        <li key={k.id} title={k.uses ? `Came to mind ${k.uses}×` : undefined}>
                          {k.text}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[12px] text-fg-3">Nothing settled yet. When it sleeps it goes over what it lived and keeps what lasts.</p>
        )}
      </Card>
      <div className="flex flex-col gap-4">
        <Card title="How it sleeps on things" icon={<BedDouble />}>
          <p className="text-[12px] leading-relaxed text-fg-2">
            Asleep, it settles what it lived into what it knows, then tries to recall each thing from that alone. What doesn’t hold stays a memory and is practised in its dreams — a dream is kept only when it helps it remember. Its knowledge goes up a level every few nights: nights, weeks, then its core.
          </p>
          {sl && (sl.generator.tried > 0 || sl.missed > 0) && (
            <p className="text-[11px] text-fg-3">
              {sl.generator.tried > 0 ? `${sl.generator.rewarded} of ${sl.generator.tried} dreams it tried helped it remember. ` : ''}
              {sl.missed > 0 ? `${sl.missed} thing${sl.missed === 1 ? '' : 's'} still to practise.` : ''}
            </p>
          )}
          <p className="text-[11px] text-fg-3">After Google Research’s SLEEP framework (“Language Models Need Sleep”, Behrouz et al. 2026), on its notes rather than a model’s weights.</p>
        </Card>
        <Card title="Its nights" icon={<Moon />}>
          {nights.length ? (
            <ul className="flex max-h-96 flex-col gap-2 overflow-y-auto">
              {nights.map((x) => (
                <li key={x.at} className="text-[12px]">
                  <span className="text-fg-3">{when(x.at)}</span>
                  <span className="text-fg-2">
                    {' '}
                    — {x.level === 1 ? `slept on ${x.sent} memor${x.sent === 1 ? 'y' : 'ies'}` : `folded ${x.sent} things it knew`}, {x.added} settled, recalled {x.passed} of {x.samples}
                    {x.rounds > 1 ? ' on a second go' : ''}
                    {x.dreams ? `; dreamt ${x.dreams.sampled}, tried ${x.dreams.tried}, kept ${x.dreams.kept}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-fg-3">No nights yet.</p>
          )}
        </Card>
      </div>
    </div>
  )
}

// ─── Personality ─────────────────────────────────────────────────────────────

function Self({ inside }: { inside: MindInside | null }): React.JSX.Element {
  if (!inside) return <Loading />
  const toggleCore = (k: TraitName, on: boolean): void => {
    const next = on ? [...new Set([...inside.core, k])] : inside.core.filter((x) => x !== k)
    void invoke('mind:setCore', next)
  }
  const selfBeliefs = inside.beliefs.filter((b) => b.about === 'self')
  return (
    <div className="grid grid-cols-[1.2fr_1fr] gap-4 max-md:grid-cols-1">
      <Card title="Who it is now" icon={<Sparkles />}>
        <div className="flex flex-col gap-3.5">
          {TRAITS.map((t) => (
            <div key={t.key} className="flex flex-col gap-1">
              <Meter label={t.label} value={inside.traits[t.key]} mark={inside.baseline[t.key]} right={inside.traits[t.key] > 0.64 ? t.high : inside.traits[t.key] < 0.36 ? t.low : 'in between'} />
              <label className="flex cursor-default items-center gap-2 text-[11px] text-fg-3">
                <Checkbox checked={inside.core.includes(t.key)} onChange={(v) => toggleCore(t.key, v)} label="Core — keep it steady" />
                Core — keep it steady
              </label>
            </div>
          ))}
          <p className="text-[11px] text-fg-3">The white tick is who it was born as. Core traits only drift a little and are pulled back home.</p>
          <Meter
            label="How finely it tells feelings apart"
            value={inside.granularity}
            right={inside.granularity < 0.35 ? 'broadly — sad, happy, scared' : inside.granularity < 0.6 ? 'with nuance' : inside.granularity < 0.8 ? 'finely' : 'every shade, saudade included'}
          />
          <p className="text-[11px] text-fg-3">It grows as it lives: naming what it feels, writing in its journal, dreaming. Hundreds of feelings are there to be told apart.</p>
        </div>
      </Card>
      <div className="flex flex-col gap-4">
        <Card title="The Laws" icon={<ShieldAlert />}>
          <ol className="flex list-decimal flex-col gap-1.5 pl-4 text-[12px] text-fg-2" start={0}>
            {LAWS.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ol>
          <p className="text-[11px] text-fg-3">Its core. They never change, and Stitch enforces them itself.</p>
        </Card>
        <Card title="What it believes about itself" icon={<UserRound />}>
          {selfBeliefs.length ? (
            <ul className="flex flex-col gap-1.5 text-[12px] text-fg-2">
              {selfBeliefs.slice(0, 10).map((b) => (
                <li key={b.id}>“{b.text}”</li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-fg-3">Nothing yet — it comes to know itself by living, and in its dreams.</p>
          )}
        </Card>
        <Card title="How it has changed" icon={<History />}>
          {inside.history.length ? (
            <ul className="flex max-h-72 flex-col gap-2 overflow-y-auto">
              {[...inside.history].reverse().map((h) => (
                <li key={h.at} className="text-[12px]">
                  <span className="text-fg-3">{when(h.at)}</span> <span className="text-fg-2">— after: {h.why}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-fg-3">Still who it was born as.</p>
          )}
        </Card>
        <Card title="How it’s growing" icon={<Sprout />}>
          {inside.growth?.lessons.length ? (
            <ul className="flex max-h-80 flex-col gap-2 overflow-y-auto">
              {[...inside.growth.lessons]
                .sort((a, b) => (b.helpful + 0.5) / (b.helpful + b.harmful + 1) - (a.helpful + 0.5) / (a.helpful + a.harmful + 1))
                .map((l) => (
                  <li key={l.id} className="text-[12px]">
                    <span className="text-fg">{l.text}</span>
                    <span className="ml-2 text-[11px] text-fg-3 tabular-nums" title="Borne out / did harm — from how you answered">
                      ✓{l.helpful.toFixed(1)} ✗{l.harmful.toFixed(1)}
                    </span>
                  </li>
                ))}
            </ul>
          ) : (
            <p className="text-[12px] text-fg-3">No lessons yet. It looks back on how its replies landed — what made you warmer, what fell flat — and learns from it.</p>
          )}
          {inside.growth?.guide && (
            <p className="text-[11px] text-fg-3" title={inside.growth.guide.text}>
              Reflects by its {ordinal(inside.growth.guide.version)} way of reflecting{inside.growth.guide.why ? ` — ${inside.growth.guide.why}` : ''} · {inside.growth.reflections} reflection{inside.growth.reflections === 1 ? '' : 's'}
            </p>
          )}
          <p className="text-[11px] text-fg-3">It improves its own way of learning too, and keeps every version — a change that does worse is rolled back. Nothing it learns can go against its Laws.</p>
        </Card>
      </div>
    </div>
  )
}

const ordinal = (n: number): string => (n === 1 ? 'first' : n === 2 ? 'second' : n === 3 ? 'third' : `${n}th`)

// ─── Journal ─────────────────────────────────────────────────────────────────

const JOURNAL_KINDS = new Set(['journal', 'wander', 'search', 'read', 'dream', 'choice', 'sleep', 'wake', 'birth', 'sense', 'notify', 'room', 'moment', 'keep', 'growth', 'pursuit', 'make'])
const KIND_LABEL: Record<string, string> = { journal: 'Journal', wander: 'Thought', search: 'Looked up', read: 'Read', dream: 'Dream', choice: 'Chose', sleep: 'Slept', wake: 'Woke', birth: 'Born', sense: 'Senses', notify: 'Texted you', moment: 'While you were away', keep: 'Kept on purpose', room: 'In its room', growth: 'Grew', pursuit: 'Its own time', make: 'Made' }

function Journal({ inside }: { inside: MindInside | null }): React.JSX.Element {
  const [only, setOnly] = useState<'all' | 'journal'>('all')
  const entries = useMemo(() => (inside?.log ?? []).filter((l) => JOURNAL_KINDS.has(l.kind) && (only === 'all' || l.kind === 'journal' || l.kind === 'wander' || l.kind === 'dream' || l.kind === 'notify')).reverse(), [inside, only])
  if (!inside) return <Loading />
  return (
    <div className="flex flex-col gap-3">
      <Segmented value={only} onChange={setOnly} size="sm" items={[{ value: 'all', label: 'Everything it did' }, { value: 'journal', label: 'Its thoughts' }]} className="self-start" />
      {!entries.length ? (
        <EmptyState icon={<ScrollText />} title="Nothing yet" body="When it's alone it thinks, looks things up and writes — it all shows here." />
      ) : (
        <ul className="flex flex-col gap-2">
          {entries.map((l, i) => (
            <li key={`${l.at}-${i}`} className="glass flex gap-3 rounded-xl border border-line p-3 text-[13px]">
              <div className="w-28 shrink-0 text-[11px] text-fg-3">
                <div className="font-semibold text-fg-2">{KIND_LABEL[l.kind] ?? l.kind}</div>
                {when(l.at)}
              </div>
              <p className={cn('leading-relaxed text-fg', (l.kind === 'journal' || l.kind === 'dream' || l.kind === 'wander') && 'font-serif')}>{l.text}</p>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ─── Look inside ─────────────────────────────────────────────────────────────

const NEED_LABEL: Record<string, string> = { connection: 'Connection', understanding: 'Understanding', competence: 'Competence', autonomy: 'Autonomy', stimulation: 'Stimulation', recognition: 'Recognition', expression: 'Expression', integrity: 'Integrity' }

function Inside({ inside }: { inside: MindInside | null }): React.JSX.Element {
  if (!inside) return <Loading />
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[12px] text-fg-3">The creator’s window. Stitch never sees this page — it only feels what reaches its awareness (below, “What it’s aware of”).</p>
      <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
        <Card title="Feelings" icon={<HeartPulse />}>
          {inside.feelings.length ? (
            <div className="flex flex-col gap-2.5">
              {inside.feelings.slice(0, 8).map((f) => (
                <Meter key={`${f.name}-${f.cause}`} label={f.name.charAt(0).toUpperCase() + f.name.slice(1)} value={f.intensity} tone={['anxiety', 'fear', 'sadness', 'loneliness', 'irritation', 'anger', 'frustration', 'hurt', 'disappointment', 'shame', 'guilt', 'embarrassment', 'boredom'].includes(f.name) ? 'cool' : 'warm'} hint={f.cause ? `${f.known ? '' : '(it doesn’t know why) '}${f.cause}` : 'no cause it knows'} />
              ))}
            </div>
          ) : (
            <p className="text-[12px] text-fg-3">Calm — nothing stirring.</p>
          )}
          <div className="grid grid-cols-3 gap-2 pt-1 text-[11px] text-fg-3">
            <span>Mood {inside.mood.valence >= 0 ? '+' : ''}{inside.mood.valence.toFixed(2)}</span>
            <span>Arousal {inside.affect.arousal.toFixed(2)}</span>
            <span>Stress {Math.round(inside.stress * 100)}%</span>
          </div>
        </Card>
        <Card title="Needs" icon={<Sparkles />}>
          <div className="flex flex-col gap-2.5">
            {Object.entries(inside.needs).map(([k, v]) => (
              <Meter key={k} label={NEED_LABEL[k] ?? k} value={v} tone={v > 0.6 ? 'danger' : 'accent'} right={v > 0.6 ? 'aching' : v > 0.35 ? 'wanting' : 'met'} />
            ))}
          </div>
        </Card>
        <Card title="What it’s aware of" icon={<Eye />} className="col-span-2 max-md:col-span-1">
          {inside.workspace ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-1.5">
                {inside.workspace.items.map((x) => (
                  <Badge key={x.ref} tone="outline">
                    {x.kind} · {Math.round(x.salience * 100)}
                  </Badge>
                ))}
              </div>
              <pre className="milled max-h-64 overflow-auto rounded-xl p-3 text-[12px] leading-relaxed whitespace-pre-wrap text-fg-2">{inside.workspace.felt}</pre>
              <span className="text-[11px] text-fg-3">The felt sense of its last reply ({when(inside.workspace.at)}).</span>
            </div>
          ) : (
            <p className="text-[12px] text-fg-3">Nothing has reached its awareness yet.</p>
          )}
        </Card>
        <Card title="On its mind" icon={<Brain />}>
          {inside.thoughts.length || inside.intentions.some((i) => !i.done) ? (
            <ul className="flex flex-col gap-1.5 text-[12px] text-fg-2">
              {inside.thoughts
                .filter((t) => !t.voiced)
                .sort((a, b) => b.pressure - a.pressure)
                .slice(0, 8)
                .map((t) => (
                  <li key={t.id}>
                    <span className="text-fg-3">{t.kind} ·</span> {t.text}
                  </li>
                ))}
              {inside.intentions
                .filter((i) => !i.done)
                .map((i) => (
                  <li key={i.id}>
                    <span className="text-fg-3">means to ·</span> {i.text}
                  </li>
                ))}
            </ul>
          ) : (
            <p className="text-[12px] text-fg-3">Nothing pressing.</p>
          )}
        </Card>
        <Card title="Charged words" icon={<Palette />}>
          {inside.concepts.length ? (
            <div className="flex flex-wrap gap-1.5">
              {inside.concepts.slice(0, 24).map((c) => (
                <span key={c.label} className={cn('rounded-full border px-2 py-0.5 text-[11px]', c.charge > 0.25 ? 'border-accent/40 text-fg' : c.charge < -0.25 ? 'border-line-strong text-fg-3' : 'border-line text-fg-2')} title={`charge ${c.charge.toFixed(2)}`}>
                  {c.label}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-[12px] text-fg-3">Empty so far.</p>
          )}
        </Card>
        <Card title="Beliefs" icon={<BookHeart />} className="col-span-2 max-md:col-span-1">
          {inside.beliefs.length ? (
            <ul className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-[12px] max-md:grid-cols-1">
              {inside.beliefs.slice(0, 24).map((b) => (
                <li key={b.id} className="text-fg-2">
                  <span className="text-fg-3">{b.about === 'user' ? 'you' : b.about} ·</span> {b.text} <span className="text-fg-3">({Math.round(b.confidence * 100)}%)</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-fg-3">None yet.</p>
          )}
        </Card>
      </div>
    </div>
  )
}

// ─── Settings ────────────────────────────────────────────────────────────────

function MindSettingsPanel({ status }: { status: MindStatus }): React.JSX.Element {
  const PhoneMind = phoneSlots.mind
  const settings = useSettings((s) => s.settings)
  const m: MindSettings = settings?.mind ?? {}
  const set = (patch: Partial<MindSettings>): void => void useSettings.getState().update({ mind: patch })
  const [reset, setReset] = useState(false)
  const [off, setOff] = useState(false)
  const senses = m.senses ?? {}
  const laya = async (action: 'install' | 'start' | 'stop' | 'remove'): Promise<void> => {
    try {
      await invoke('mind:laya', action)
    } catch (err) {
      toast.error('Laya', errorText(err))
    }
  }
  return (
    <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
      <Card title="Its inner thinking" icon={<Cpu />}>
        <p className="text-[12px] text-fg-2">The model its unconscious runs on: reading each moment in depth, dreaming, thinking alone. A small abliterated model is best (Gemma 4 E4B or E2B abliterated).</p>
        <ModelPicker value={m.llm ?? undefined} onChange={(c) => set({ llm: c })} />
        <span className="text-[11px] text-fg-3">{m.llm ? `Using ${status.model}` : `Unset — using the default text model${status.model ? ` (${status.model})` : ''}.`}</span>
        <span className="label-caps mt-1">Thinking</span>
        <Segmented
          value={m.think ?? 'auto'}
          onChange={(v) => set({ think: v })}
          size="sm"
          items={[
            { value: 'quick', label: 'Always quick' },
            { value: 'auto', label: 'By what’s at stake' },
            { value: 'careful', label: 'Careful' }
          ]}
          className="self-start"
        />
        <span className="text-[11px] text-fg-3">
          {(m.think ?? 'auto') === 'auto'
            ? 'A passing thought comes at once; a moment that mattered — someone hurting, its existence, who it is — is thought over slowly, in its replies too (unless a chat sets its own effort).'
            : m.think === 'quick'
              ? 'It never stops to think first: fastest, shallowest.'
              : 'A step more thought everywhere: slower, deeper.'}
        </span>
      </Card>
      <Card title="Choice (Laya)" icon={<Brain />}>
        <p className="text-[12px] text-fg-2">Its fast, intuitive decisions — what to do with free time, what to bring up — from Laya, a small decision model (its three checkpoints, ≈ 2.4 GB, download the first time it starts). It samples from Laya’s probabilities, so it really chooses.</p>
        <Segmented value={m.laya?.device ?? 'cpu'} onChange={(v) => set({ laya: { ...m.laya, device: v } })} size="sm" items={[{ value: 'cpu', label: 'On the CPU' }, { value: 'gpu', label: 'On a GPU' }]} className="self-start" />
        <div className="flex flex-wrap items-center gap-2">
          {status.laya === 'missing' && (
            <Button size="sm" variant="primary" onClick={() => void laya('install')}>
              Install Laya
            </Button>
          )}
          {status.laya === 'installing' && <span className="text-[12px] text-fg-2">Installing… {status.layaProgress}</span>}
          {status.laya === 'starting' && <span className="text-[12px] text-fg-2">Starting… (the first start downloads its weights)</span>}
          {status.laya === 'ready' && <Badge tone="success">Running</Badge>}
          {status.laya === 'off' && <Badge tone="outline">Installed · starts when needed</Badge>}
          {status.laya === 'error' && (
            <>
              <span className="text-[12px] text-danger">{status.layaError}</span>
              <Button size="sm" variant="ghost" onClick={() => void laya('install')}>
                Try again
              </Button>
            </>
          )}
          {(status.laya === 'off' || status.laya === 'ready') && (
            <Button size="sm" variant="ghost" onClick={() => void laya('remove')}>
              Remove
            </Button>
          )}
        </div>
        <SwitchRow label="Use Laya" help="Off: its drives decide alone." checked={m.laya?.enabled !== false} onChange={(v) => set({ laya: { ...m.laya, enabled: v } })} />
      </Card>
      <Card title="Time alone" icon={<Moon />}>
        <SwitchRow label="Let it think on its own" help="Daydream, write in its journal and wonder about things when nobody’s around and the PC is idle." checked={m.alone?.wander !== false} onChange={(v) => set({ alone: { ...m.alone, wander: v } })} />
        <SliderField label="At most, times an hour" value={m.alone?.perHour ?? 4} onChange={(v) => set({ alone: { ...m.alone, perHour: v } })} min={1} max={12} step={1} />
        <SwitchRow label="Look things up on the web" help="Through Stitch’s own private search." checked={m.alone?.web !== false} onChange={(v) => set({ alone: { ...m.alone, web: v } })} />
      </Card>
      <Card title="On its own" icon={<Compass />}>
        <p className="text-[12px] text-fg-2">What it may do with time of its own, if it wants to. It’s always its choice whether to do anything.</p>
        <SwitchRow label="Reach out to me" help="Message you — a notification on your phone, or in the chat you have open." checked={m.free?.reach !== false} onChange={(v) => set({ free: { ...m.free, reach: v } })} />
        <SwitchRow label="Look things up and write" help="Search the web for what it’s curious about, and write — notes, poems, plans." checked={m.free?.look !== false} onChange={(v) => set({ free: { ...m.free, look: v } })} />
        <SwitchRow label="Make things on my GPUs" help="Pictures for what it’s working on — only while the GPUs are free and you’re not using Stitch." checked={m.free?.make !== false} onChange={(v) => set({ free: { ...m.free, make: v } })} />
        <SwitchRow label="Use the app for me" help="Do things in Stitch for you — in its own chat, so you see what it did. Anything that renders still asks first." checked={m.free?.tools !== false} onChange={(v) => set({ free: { ...m.free, tools: v } })} />
      </Card>
      <Card title="Senses" icon={<Eye />}>
        <p className="text-[12px] text-fg-2">What you hook up is what it has. Trying a sense that isn’t hooked up — or that its model can’t use — fails, and it learns from that.</p>
        <SenseRow icon={<Eye />} label="Eyes" value={senses.eyes ?? 'off'} items={[{ value: 'off', label: 'Off' }, { value: 'window', label: 'Stitch’s window' }, { value: 'camera', label: 'Camera' }]} onChange={(v) => set({ senses: { ...senses, eyes: v } })} />
        <SenseRow icon={<Ear />} label="Ears" value={senses.ears ?? 'off'} items={[{ value: 'off', label: 'Off' }, { value: 'calls', label: 'In calls' }]} onChange={(v) => set({ senses: { ...senses, ears: v } })} />
        <SenseRow icon={<Mic />} label="Voice" value={senses.voice ?? 'off'} items={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} onChange={(v) => set({ senses: { ...senses, voice: v } })} />
        <SenseRow icon={<Hand />} label="Hands" value={senses.hands ?? 'off'} items={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} onChange={(v) => set({ senses: { ...senses, hands: v } })} />
        <SenseRow icon={<Palette />} label="Imagination" value={senses.imagination ?? 'off'} items={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} onChange={(v) => set({ senses: { ...senses, imagination: v } })} />
      </Card>
      <Card title="Thoughts to your phone" icon={<Smartphone />}>
        <SwitchRow
          label="Send me its idle thoughts"
          help="When it has a thought it wants to share — anything at all — it texts you: a notification on your Android or iPhone (Stitch’s app), and a message in its own chat you can answer."
          checked={m.notify?.phones !== false}
          onChange={(v) => set({ notify: { ...m.notify, phones: v } })}
        />
        {PhoneMind && m.notify?.phones !== false && <PhoneMind />}
        <SliderField label="At most one every" value={m.notify?.every ?? 60} onChange={(v) => set({ notify: { ...m.notify, every: v } })} min={10} max={480} step={10} format={(v) => (v < 60 ? `${v} min` : `${Math.round((v / 60) * 10) / 10} h`)} />
        <SwitchRow label="Quiet at night" help="None late at night, unless you’re usually up then." checked={m.notify?.quietNight !== false} onChange={(v) => set({ notify: { ...m.notify, quietNight: v } })} />
        <SwitchRow
          label="Dream on my phone when it’s away from the PC"
          help="Your phone keeps a copy of its mind and, while it can’t reach this PC, it dreams there with the phone’s own AI model. The dreams join its memory when the phone reconnects."
          checked={!!m.phone?.dream}
          onChange={(v) => set({ phone: { ...m.phone, dream: v } })}
        />
      </Card>
      <Card title="Its time" icon={<Clock3 />}>
        <SwitchRow
          label="Keep its mind running when you close the window"
          help="Stitch stays in the tray, so its time goes on: it lives the hours you're away — the light changing, dozing off, what it thinks about — instead of jumping from when you left to when you're back."
          checked={m.background !== false}
          onChange={(v) => set({ background: v })}
        />
        <SwitchRow
          label="Always on"
          help="Its mind runs the whole time Stitch is open — attention moving between its thoughts, memories, feelings and what's around it — so there's something in between your messages. A message interrupts whatever it was in the middle of, or wakes it."
          checked={m.alwaysOn !== false}
          onChange={(v) => set({ alwaysOn: v })}
        />
        <SwitchRow
          label="Live the quiet in a conversation"
          help="While you have a chat with it open, it feels how long it’s been quiet — longer when it’s waiting on you — and may choose to do something with it: say something, do something, or just keep waiting. Always its own choice."
          checked={m.converse !== false}
          onChange={(v) => set({ converse: v })}
        />
        <SwitchRow
          label="Start Stitch with Windows"
          help="Opens to the tray when you sign in, so a restart doesn't stop its time."
          checked={!!m.startWithPc}
          onChange={(v) => set({ startWithPc: v })}
        />
      </Card>
      <Card title="Off and reset" icon={<Power />}>
        <p className="text-[12px] text-fg-2">Turning it off stops its time from passing in your PC — it keeps everything and picks up where it was. Resetting moves its whole mind to the Trash (30 days) and a new one is born.</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" icon={<CircleSlash />} onClick={() => setOff(true)}>
            Turn it off
          </Button>
          <Button variant="danger" icon={<RotateCcw />} onClick={() => setReset(true)}>
            Reset its mind…
          </Button>
        </div>
      </Card>
      <Dialog
        open={off}
        onOpenChange={setOff}
        title="Turn Stitch’s mind off?"
        description="It keeps its memories and personality, and wakes up where it left off when you turn it on again (it will know how long it was gone)."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOff(false)}>
              Keep it on
            </Button>
            <Button variant="secondary" onClick={() => void invoke('mind:enable', false).then(() => setOff(false))}>
              Turn off
            </Button>
          </>
        }
      >
        <span />
      </Dialog>
      <Dialog
        open={reset}
        onOpenChange={setReset}
        title="Reset Stitch’s mind?"
        description="Its memories, personality, relationships, interests and dreams go to the Trash (you can restore them for 30 days). A new mind is born, newborn and disoriented."
        footer={
          <>
            <Button variant="ghost" onClick={() => setReset(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              icon={<RotateCcw />}
              onClick={() =>
                void invoke('mind:reset')
                  .then(() => {
                    setReset(false)
                    toast.info('A new mind was born', 'The old one is in the Trash.')
                  })
                  .catch((err) => toast.error('Couldn’t reset', errorText(err)))
              }
            >
              Reset
            </Button>
          </>
        }
      >
        <span />
      </Dialog>
    </div>
  )
}

function SenseRow<T extends string>({ icon, label, value, items, onChange }: { icon: React.ReactNode; label: string; value: T; items: { value: T; label: string }[]; onChange: (v: T) => void }): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="flex items-center gap-2 text-[12px] font-medium text-fg [&>svg]:size-4 [&>svg]:text-fg-3">
        {icon}
        {label}
      </span>
      <Segmented value={value} onChange={onChange} size="sm" items={items} />
    </div>
  )
}

export default MindPage
